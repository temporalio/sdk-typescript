import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as grpc from '@grpc/grpc-js';
import { temporal } from '@temporalio/proto';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import workerPackage from '@temporalio/worker/package.json';
import { historyToJSON } from '@temporalio/common/lib/proto-utils';
import type { ReplayFactoryReference } from '../helpers-history-corpus';

type Environment = TestWorkflowEnvironment;
interface Execution {
  env: Environment;
  workflowId: string;
  runId: string;
}
interface Scope {
  id: string;
  title: string;
  registrationTitle?: string;
  factory?: ReplayFactoryReference;
  roots: Map<string, Execution>;
  errors: string[];
}
const context = new AsyncLocalStorage<Scope>();
const scopes = new Set<Scope>();
const environments = new Map<string, Environment>();
const scopeKey = Symbol('history-corpus-scope');
let installed = false;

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
      if (context.getStore()?.factory) throw new Error(`History capture requires createLocal, not ${method}`);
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
    const supported = [
      'StartWorkflowExecution',
      'SignalWithStartWorkflowExecution',
      'ExecuteMultiOperation',
      'ResetWorkflowExecution',
    ];
    if (scope && method.startsWith('/temporal.api.workflowservice.v1.WorkflowService/') && supported.includes(name)) {
      const service = temporal.api.workflowservice.v1 as any;
      const request = service[`${name}Request`].decode(args[3]);
      const env = environments.get(target(this.getChannel().getTarget()));
      const callbackIndex = args.length - 1;
      const callback = args[callbackIndex];
      args[callbackIndex] = (error: unknown, bytes: Uint8Array) => {
        if (!error) {
          try {
            assert(env, `Untracked/nonlocal connection for ${name}`);
            const response = service[`${name}Response`].decode(bytes);
            const started =
              name === 'ExecuteMultiOperation'
                ? request.operations
                    .map((op: any, i: number) => ({
                      request: op.startWorkflow,
                      response: response.responses[i]?.startWorkflow,
                    }))
                    .filter((op: any) => op.request)
                : [{ request, response }];
            for (const op of started) {
              assert(op.response?.runId, `${name} returned no concrete run ID`);
              assert.equal(op.request.namespace, env.namespace ?? 'default', 'Capture namespace mismatch');
              const workflowId =
                name === 'ResetWorkflowExecution' ? op.request.workflowExecution?.workflowId : op.request.workflowId;
              assert(workflowId, `${name} has no workflow ID`);
              const execution = { env, workflowId, runId: op.response.runId };
              scope.roots.set(key(execution), execution);
            }
          } catch (err) {
            scope.errors.push(String(err));
          }
        }
        callback(error, bytes);
      };
    }
    return (original as any).apply(this, args);
  } as typeof original;
}

export async function observeTest(
  testContext: unknown,
  factory: ReplayFactoryReference,
  title: string,
  body: () => unknown,
  registrationTitle: string = title
): Promise<void> {
  assert(!path.isAbsolute(factory.module) && !factory.module.split('/').includes('..'));
  const scope = (testContext as any)?.[scopeKey] as Scope | undefined;
  assert(scope, 'Missing test scope; use the history-enabled test function and do not replace t.context');
  scope.factory = factory;
  scope.title = title;
  scope.registrationTitle = registrationTitle;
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
  if (!scope.factory) return;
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
        pending.push({ env, workflowId: child.workflowId, runId: child.runId });
      }
      const successor =
        event.workflowExecutionContinuedAsNewEventAttributes?.newExecutionRunId ??
        event.workflowExecutionCompletedEventAttributes?.newExecutionRunId ??
        event.workflowExecutionFailedEventAttributes?.newExecutionRunId ??
        event.workflowExecutionTimedOutEventAttributes?.newExecutionRunId;
      if (successor) pending.push({ ...execution, runId: successor });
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
    await rm(path.join(directory, `${executionId}.omitted.json`), { force: true });
    const manifest = {
      schema_version: 1,
      source_revision: process.env.TEMPORAL_HISTORY_SOURCE,
      producing_sdk_version: workerPackage.version,
      producing_sdk_revision: process.env.TEMPORAL_HISTORY_PRODUCING_REVISION,
      producing_tag: process.env.TEMPORAL_HISTORY_PRODUCING_TAG || null,
      workflow_environment: 'local',
      test: scope.title,
      registration_title: scope.registrationTitle,
      test_file: process.env.TEMPORAL_HISTORY_TEST_FILE,
      replay_factory: scope.factory,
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
