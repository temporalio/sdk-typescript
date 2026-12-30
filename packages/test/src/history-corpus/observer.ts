import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as grpc from '@grpc/grpc-js';
import { temporal } from '@temporalio/proto';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import workerPackage from '@temporalio/worker/package.json';
import { Worker } from '@temporalio/worker';
// The native transport's opaque handle needs the SDK's own ownership accessor.
// oxlint-disable-next-line no-restricted-imports
import { extractNativeClient } from '@temporalio/worker/lib/connection';
import { native } from '@temporalio/core-bridge';
import { historyToJSON } from '@temporalio/common/lib/proto-utils';
import type { ReplayFactoryReference, ReplayFactorySelection } from '../helpers-history-corpus';
import { snapshotStorage } from './storage';

type Environment = TestWorkflowEnvironment;
interface Execution {
  env: Environment;
  workflowId: string;
  runId: string;
  origin?: 'js-grpc' | 'native-service' | 'child' | 'successor';
}
interface Scope {
  id: string;
  title: string;
  registrationTitle?: string;
  testFile?: string;
  factory?: ReplayFactoryReference;
  profiles?: Record<string, ReplayFactoryReference>;
  roots: Map<string, Execution>;
  errors: string[];
}
const context = new AsyncLocalStorage<Scope>();
const scopes = new Set<Scope>();
const environments = new Map<string, Environment>();
const scopeKey = Symbol('history-corpus-scope');
interface WorkerBinding {
  worker: Worker;
  env?: Environment;
  namespace: string;
  taskQueue: string;
  identity: string;
  scopeId?: string;
  profile?: string;
  factory?: ReplayFactoryReference;
  changed: boolean;
}
const workerBindings = new Map<Worker, WorkerBinding>();
let installed = false;

const nonReplayOverrides = new Set([
  'activities',
  'nexusServices',
  'taskQueue',
  'namespace',
  'maxCachedWorkflows',
  'maxConcurrentWorkflowTaskExecutions',
  'maxConcurrentActivityTaskExecutions',
  'maxConcurrentLocalActivityExecutions',
  'maxConcurrentNexusTaskExecutions',
  'maxConcurrentActivityTaskPolls',
  'maxConcurrentWorkflowTaskPolls',
  'maxConcurrentNexusTaskPolls',
  'workflowTaskPollerBehavior',
  'activityTaskPollerBehavior',
  'nexusTaskPollerBehavior',
  'nonStickyToStickyPollRatio',
  'maxHeartbeatThrottleInterval',
  'defaultHeartbeatThrottleInterval',
  'enableNonLocalActivities',
  'maxActivitiesPerSecond',
  'maxTaskQueueActivitiesPerSecond',
  'maxEagerActivityReservationsPerWorkflowTask',
  'stickyQueueScheduleToStartTimeout',
]);

export function assertProfileOverrides(overrides: object | undefined): void {
  if (!context.getStore()?.profiles) return;
  const unsupported = Object.keys(overrides ?? {}).filter((name) => !nonReplayOverrides.has(name));
  assert.deepEqual(
    unsupported,
    [],
    `Replay-affecting worker overrides need a separately authored profile: ${unsupported.join(', ')}`
  );
}

export function bindWorkerProfile(worker: Worker, profile: string): void {
  const scope = context.getStore();
  if (!scope?.profiles) return;
  const factory = scope.profiles[profile];
  assert(factory, `No explicit replay factory for worker profile ${profile} in ${scope.title}`);
  const record = workerBindings.get(worker);
  assert(record && record.env, `Worker profile ${profile} has no observed owned local connection`);
  assert.equal(record.scopeId, scope.id, `Worker profile ${profile} was created outside this test scope`);
  assert(!record.factory, 'Worker replay profile cannot be rebound');
  record.factory = factory;
  record.profile = profile;
}

function replayFactoryForRun(
  scope: Scope,
  execution: Execution,
  events: temporal.api.history.v1.IHistoryEvent[]
): { factory: ReplayFactoryReference; profile?: string } {
  if (scope.factory) return { factory: scope.factory };
  assert(scope.profiles, 'No replay factory selection');
  const queue = events[0]?.workflowExecutionStartedEventAttributes?.taskQueue?.name;
  assert(queue, `Cannot attribute ${scope.title} ${execution.workflowId}/${execution.runId}: no original task queue`);
  const namespace = execution.env.namespace ?? 'default';
  const matching = [...workerBindings.values()].filter(
    (record) =>
      record.namespace === namespace && record.taskQueue === queue && (record.env === execution.env || !record.env)
  );
  assert(
    matching.length,
    `No worker binding for ${scope.title} ${execution.workflowId}/${execution.runId} queue ${queue}`
  );
  assert(
    matching.every(
      (record) =>
        record.env === execution.env &&
        record.scopeId === scope.id &&
        record.factory &&
        !record.changed &&
        record.worker.connection === execution.env.nativeConnection
    ),
    `Unknown, foreign-scope or changed worker binding for ${scope.title} ${execution.workflowId}/${execution.runId}`
  );
  const recipes = new Set(matching.map((record) => JSON.stringify(record.factory)));
  assert.equal(
    recipes.size,
    1,
    `Conflicting worker factories for ${scope.title} ${execution.workflowId}/${execution.runId} queue ${queue}`
  );
  const identities = new Set(matching.map((record) => record.identity));
  for (const event of events) {
    const task =
      event.workflowTaskStartedEventAttributes ??
      event.workflowTaskCompletedEventAttributes ??
      event.workflowTaskFailedEventAttributes;
    if (task)
      assert(
        task.identity && identities.has(task.identity),
        `Unattributed workflow-task worker for ${scope.title} ${execution.workflowId}/${execution.runId}`
      );
    const scheduled = event.workflowTaskScheduledEventAttributes?.taskQueue;
    if (scheduled?.name && scheduled.kind !== 2) {
      assert.equal(
        scheduled.name,
        queue,
        `Changed normal task queue in ${scope.title} ${execution.workflowId}/${execution.runId}`
      );
    }
  }
  return { factory: matching[0].factory!, profile: matching[0].profile };
}

export function beginScope(testContext: unknown): void {
  assert(testContext && typeof testContext === 'object', 'History capture needs an object test context');
  Object.defineProperty(testContext, scopeKey, {
    value: { id: randomUUID(), title: '', roots: new Map(), errors: [] } satisfies Scope,
  });
}

export function runInScope<T>(testContext: unknown, fn: () => T): T {
  const scope = (testContext as any)?.[scopeKey] as Scope | undefined;
  assert(scope, 'History scope lost: mutate t.context rather than replacing it during capture');
  return context.run(scope, fn);
}

function target(address: string): string {
  return address.replace(/^dns:/, '').replace(/^\/+/, '');
}

function key(execution: Execution): string {
  return JSON.stringify([execution.env.namespace ?? 'default', execution.workflowId, execution.runId]);
}

const startOperations = new Set([
  'StartWorkflowExecution',
  'SignalWithStartWorkflowExecution',
  'ExecuteMultiOperation',
  'ResetWorkflowExecution',
]);

function recordStarted(
  scope: Scope,
  env: Environment | undefined,
  name: string,
  request: any,
  bytes: Uint8Array,
  origin: Execution['origin']
): void {
  try {
    assert(env, `Untracked/nonlocal connection for ${name}`);
    const service = temporal.api.workflowservice.v1 as any;
    const response = service[`${name}Response`].decode(bytes);
    const started =
      name === 'ExecuteMultiOperation'
        ? request.operations
            .map((op: any, index: number) => ({
              request: op.startWorkflow,
              response: response.responses[index]?.startWorkflow,
            }))
            .filter((op: any) => op.request)
        : [{ request, response }];
    for (const op of started) {
      assert(op.response?.runId, `${name} returned no concrete run ID`);
      assert.equal(op.request.namespace, env.namespace ?? 'default', 'Capture namespace mismatch');
      const workflowId =
        name === 'ResetWorkflowExecution' ? op.request.workflowExecution?.workflowId : op.request.workflowId;
      assert(workflowId, `${name} has no workflow ID`);
      const execution = { env, workflowId, runId: op.response.runId, origin };
      scope.roots.set(key(execution), execution);
    }
  } catch (error) {
    scope.errors.push(String(error));
  }
}

/**
 * Observe the existing gRPC transport rather than replacing clients or workers.
 * The transport callback sees successful responses after retries, including raw
 * workflow-service calls that bypass WorkflowClient helpers.
 */
export function installObserver(): void {
  if (installed) return;
  assert(process.env.TEMPORAL_HISTORY_STAGE, 'Use the history capture launcher');
  assert.match(process.env.TEMPORAL_HISTORY_SOURCE ?? '', /^[a-f0-9]{40}$/);
  assert.equal(workerPackage.version, process.env.TEMPORAL_HISTORY_SDK, 'Capture SDK version mismatch');
  assert(!process.env.TEMPORAL_SERVICE_ADDRESS && !process.env.TEMPORAL_TEST_ENV_CONFIG_SERVER, 'Local server only');
  installed = true;
  // NativeConnection binds this function at construction, so install before
  // createLocal constructs owned connections. The native implementation is unchanged.
  const sendNative = native.clientSendWorkflowServiceRequest;
  if (sendNative)
    native.clientSendWorkflowServiceRequest = function (client, call) {
      const scope = context.getStore();
      if (!scope || !startOperations.has(call.rpc)) return sendNative(client, call);
      const env = [...environments.values()].find(
        (environment) => extractNativeClient(environment.nativeConnection) === client
      );
      const service = temporal.api.workflowservice.v1 as any;
      const request = service[`${call.rpc}Request`].decode(call.req);
      return sendNative(client, call).then((bytes) => {
        recordStarted(scope, env, call.rpc, request, bytes, 'native-service');
        return bytes;
      });
    };
  const createWorker = Worker.create;
  Worker.create = async function (...args) {
    const worker = await createWorker.apply(this, args);
    const options = args[0];
    workerBindings.set(worker, {
      worker,
      env: [...environments.values()].find((env) => env.nativeConnection === options.connection),
      namespace: options.namespace ?? 'default',
      taskQueue: options.taskQueue,
      identity: worker.options.identity,
      scopeId: context.getStore()?.id,
      changed: false,
    });
    return worker;
  };
  const connection = Object.getOwnPropertyDescriptor(Worker.prototype, 'connection');
  if (connection?.set)
    Object.defineProperty(Worker.prototype, 'connection', {
      ...connection,
      set(value) {
        const before = connection.get!.call(this);
        connection.set!.call(this, value);
        if (before !== connection.get!.call(this)) {
          const record = workerBindings.get(this);
          if (record) record.changed = true;
        }
      },
    });

  const createLocal = TestWorkflowEnvironment.createLocal;
  TestWorkflowEnvironment.createLocal = async function (...args) {
    const env = await createLocal.apply(this, args);
    environments.set(target(env.address), env);
    const teardown = env.teardown.bind(env);
    env.teardown = async () => {
      try {
        for (const scope of scopes) await collect(scope, env);
      } finally {
        environments.delete(target(env.address));
        await teardown();
      }
    };
    return env;
  };
  for (const method of ['createTimeSkipping', 'createFromExistingServer'] as const) {
    const original = TestWorkflowEnvironment[method];
    TestWorkflowEnvironment[method] = async function (this: typeof TestWorkflowEnvironment, ...args: any[]) {
      if (context.getStore()?.factory || context.getStore()?.profiles)
        throw new Error(`History capture requires createLocal, not ${method}`);
      return await (original as any).apply(this, args);
    } as typeof original;
  }

  const original = grpc.Client.prototype.makeUnaryRequest;
  // gRPC's overloaded signatures erase the request/response types here. Keep the
  // original argument list and return value intact for every unrelated RPC.
  grpc.Client.prototype.makeUnaryRequest = function (this: grpc.Client, ...args: any[]): any {
    const scope = context.getStore();
    const method = args[0] as string;
    const name = method.split('/').pop() ?? '';
    if (scope && method.startsWith('/temporal.api.workflowservice.v1.WorkflowService/') && startOperations.has(name)) {
      const service = temporal.api.workflowservice.v1 as any;
      const request = service[`${name}Request`].decode(args[3]);
      const env = environments.get(target(this.getChannel().getTarget()));
      const callbackIndex = args.length - 1;
      const callback = args[callbackIndex];
      args[callbackIndex] = (error: unknown, bytes: Uint8Array) => {
        if (!error) recordStarted(scope, env, name, request, bytes, 'js-grpc');
        callback(error, bytes);
      };
    }
    return (original as any).apply(this, args);
  } as typeof original;
}

export async function observeTest(
  testContext: unknown,
  selection: ReplayFactorySelection,
  title: string,
  body: () => unknown,
  registrationTitle: string = title,
  testFile?: string
): Promise<void> {
  const profiles = 'profiles' in selection ? selection.profiles : undefined;
  for (const factory of profiles ? Object.values(profiles) : [selection as ReplayFactoryReference]) {
    assert(!path.isAbsolute(factory.module) && !factory.module.split('/').includes('..'));
  }
  const scope = (testContext as any)?.[scopeKey] as Scope | undefined;
  assert(scope, 'Missing test scope; use the history-enabled test function and do not replace t.context');
  if (profiles) scope.profiles = profiles;
  else scope.factory = selection as ReplayFactoryReference;
  scope.title = title;
  scope.registrationTitle = registrationTitle;
  if (testFile) scope.testFile = 'lib/' + path.relative(path.resolve(__dirname, '..'), fileURLToPath(testFile));
  scopes.add(scope);
  await context.run(scope, async () => {
    const result = body();
    assert(
      !(result && typeof (result as any).subscribe === 'function'),
      'Observable test bodies need an explicit async adapter for history capture'
    );
    await result;
  });
  for (const env of environments.values()) await collect(scope, env);
  assert.deepEqual(scope.errors, [], `History capture failed for ${title}`);
}

async function collect(scope: Scope, env: Environment): Promise<void> {
  if (!scope.factory && !scope.profiles) return;
  const pending = [...scope.roots.values()].filter((execution) => execution.env === env);
  const visited = new Set<string>();
  for (const execution of pending) {
    if (visited.has(key(execution))) continue;
    visited.add(key(execution));
    const history = await env.client.workflow.getHandle(execution.workflowId, execution.runId).fetchHistory();
    const events = history.events ?? [];
    for (const event of events) {
      const child = event.childWorkflowExecutionStartedEventAttributes?.workflowExecution;
      if (child?.workflowId && child.runId) {
        pending.push({ env, workflowId: child.workflowId, runId: child.runId, origin: 'child' });
      }
      const successor =
        event.workflowExecutionContinuedAsNewEventAttributes?.newExecutionRunId ??
        event.workflowExecutionCompletedEventAttributes?.newExecutionRunId ??
        event.workflowExecutionFailedEventAttributes?.newExecutionRunId ??
        event.workflowExecutionTimedOutEventAttributes?.newExecutionRunId;
      if (successor) pending.push({ ...execution, runId: successor, origin: 'successor' });
    }
    const directory = path.join(process.env.TEMPORAL_HISTORY_STAGE!, `${process.pid}-${scope.id}`);
    await mkdir(directory, { recursive: true });
    const executionId = createHash('sha256').update(key(execution)).digest('hex');
    if (!events.some((event) => event.workflowTaskCompletedEventAttributes)) {
      await writeFile(
        path.join(directory, `${executionId}.omitted.json`),
        JSON.stringify(
          {
            test: scope.title,
            workflow_id: execution.workflowId,
            run_id: execution.runId,
            reason: 'No completed workflow task',
          },
          null,
          2
        )
      );
      continue;
    }
    const historyText = historyToJSON(history);
    const recipe = replayFactoryForRun(scope, execution, events);
    const queue = events[0]?.workflowExecutionStartedEventAttributes?.taskQueue?.name;
    const storageDrivers = [...workerBindings.values()]
      .filter(
        (record) =>
          record.env === env && record.namespace === (env.namespace ?? 'default') && record.taskQueue === queue
      )
      .flatMap((record) => record.worker.options.dataConverter?.externalStorage?.drivers ?? []);
    const storage = await snapshotStorage(history, storageDrivers, path.join(directory, `${executionId}.storage`));
    await rm(path.join(directory, `${executionId}.omitted.json`), { force: true });
    const manifest = {
      schema_version: 1,
      ...(process.env.TEMPORAL_HISTORY_RUNTIME_ARTIFACT
        ? { runtime_artifact: JSON.parse(process.env.TEMPORAL_HISTORY_RUNTIME_ARTIFACT) }
        : {}),
      source_revision: process.env.TEMPORAL_HISTORY_SOURCE,
      producing_sdk_version: workerPackage.version,
      producing_sdk_revision: process.env.TEMPORAL_HISTORY_PRODUCING_REVISION,
      producing_tag: process.env.TEMPORAL_HISTORY_PRODUCING_TAG || null,
      workflow_environment: 'local',
      test: scope.title,
      registration_title: scope.registrationTitle,
      test_file: scope.testFile ?? process.env.TEMPORAL_HISTORY_TEST_FILE,
      replay_factory: recipe.factory,
      worker_profile: recipe.profile,
      capture_origin: execution.origin,
      in_memory_storage: storage,
      namespace: env.namespace ?? 'default',
      workflow_id: execution.workflowId,
      run_id: execution.runId,
      workflow_type: events[0]?.workflowExecutionStartedEventAttributes?.workflowType?.name,
      closed: events.some(
        (event) =>
          event.workflowExecutionCompletedEventAttributes ||
          event.workflowExecutionFailedEventAttributes ||
          event.workflowExecutionCanceledEventAttributes ||
          event.workflowExecutionTerminatedEventAttributes ||
          event.workflowExecutionTimedOutEventAttributes ||
          event.workflowExecutionContinuedAsNewEventAttributes
      ),
      history_sha256: createHash('sha256').update(historyText).digest('hex'),
    };
    await writeFile(path.join(directory, `${executionId}.history.json`), historyText);
    await writeFile(path.join(directory, `${executionId}.manifest.json`), JSON.stringify(manifest, null, 2));
  }
  assert.deepEqual(scope.errors, [], `History capture failed for ${scope.title}`);
}
