/**
 * External storage integration tests for Nexus operations.
 *
 * Lives in its own file (rather than test-integration-extstore.ts) because the caller workflow must
 * be in the bundled workflows and share the Nexus service definition with the handler, so this uses
 * `workflowsPath: __filename` like the other Nexus caller tests.
 */
import { randomUUID } from 'crypto';
import type { ExecutionContext } from 'ava';
import * as nexus from 'nexus-rpc';
import * as activity from '@temporalio/activity';
import { Client, NexusOperationFailureError, WorkflowUpdateStage } from '@temporalio/client';
import type { NexusSerializationContext, StorageDriverTargetInfo } from '@temporalio/common';
import { ApplicationFailure, ExternalStorage } from '@temporalio/common';
import * as temporalnexus from '@temporalio/nexus';
import * as workflow from '@temporalio/workflow';
import { type FakeDriver, makeFakeDriver } from './extstore-fake-driver';
import { waitUntil } from './helpers';
import type { Context } from './helpers-integration';
import { helpers, makeTestFunction } from './helpers-integration';

const test = makeTestFunction({
  workflowsPath: __filename,
  workflowEnvironmentOpts: {
    server: {
      extraArgs: [
        '--dynamic-config-value',
        'nexusoperation.enableStandalone=true',
        '--dynamic-config-value',
        'system.refreshNexusEndpointsMinWait="0s"',
        '--dynamic-config-value',
        'history.enableChasmCallbacks=true',
        '--dynamic-config-value',
        'activity.enableCallbacks=true',
        '--dynamic-config-value',
        'history.enableUpdateCallbacks=true',
      ],
    },
  },
});

const nexusSizeService = nexus.service('extstoreNexusSizeService', {
  // Takes a payload and returns its length, so a large input can be offloaded and the handler's
  // observed length proves it was retrieved intact.
  sizeOp: nexus.operation<Uint8Array, number>(),
  // Takes a size and returns a payload of that size, so a large (sync) result can be offloaded and
  // the caller's observed length proves it was retrieved intact.
  bigResultOp: nexus.operation<number, Uint8Array>(),
});

export async function extstoreNexusSizeCaller(endpoint: string, sizeBytes: number): Promise<number> {
  const client = workflow.createNexusServiceClient({ endpoint, service: nexusSizeService });
  return await client.executeOperation('sizeOp', new Uint8Array(sizeBytes));
}

export async function extstoreNexusBigResultCaller(endpoint: string, sizeBytes: number): Promise<number> {
  const client = workflow.createNexusServiceClient({ endpoint, service: nexusSizeService });
  const result = await client.executeOperation('bigResultOp', sizeBytes);
  return result.length;
}

export async function extstoreNexusSummaryCaller(endpoint: string, summarySize: number): Promise<number> {
  const client = workflow.createNexusServiceClient({ endpoint, service: nexusSizeService });
  return await client.executeOperation('sizeOp', new Uint8Array(0), { summary: 's'.repeat(summarySize) });
}

function sizeServiceHandler() {
  return nexus.serviceHandler(nexusSizeService, {
    async sizeOp(_ctx, input) {
      return input.length;
    },
    async bigResultOp(_ctx, size) {
      return new Uint8Array(size);
    },
  });
}

test('nexus operation input is offloaded and retrieved for the handler invocation', async (t) => {
  const { createWorker, startWorkflow, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();

  const driver = makeFakeDriver();
  const payloadSize = 4096;
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });

  const worker = await createWorker({
    dataConverter: { externalStorage },
    payloadCache: false,
    nexusServices: [sizeServiceHandler()],
  });

  const handle = await startWorkflow(extstoreNexusSizeCaller, { args: [endpointName, payloadSize] });
  const len = await worker.runUntil(handle.result());

  // The handler observed the full input, so the caller's operation input was offloaded on the
  // outbound command and retrieved when the worker delivered the Nexus task.
  t.is(len, payloadSize);
  t.is(driver.storeCalls.length, 1);
  t.is(driver.retrieveCalls.length, 1);
  t.deepEqual(driver.storeCalls[0]!.context.target, {
    kind: 'nexus',
    endpoint: endpointName,
    service: nexusSizeService.name,
    operation: 'sizeOp',
  });
});

test('nexus operation summary is stored with the caller workflow', async (t) => {
  const { createWorker, startWorkflow, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();

  const driver = makeFakeDriver();
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });

  const worker = await createWorker({
    dataConverter: { externalStorage },
    payloadCache: false,
    nexusServices: [sizeServiceHandler()],
  });

  const handle = await startWorkflow(extstoreNexusSummaryCaller, { args: [endpointName, 4096] });
  t.is(await worker.runUntil(handle.result()), 0);

  t.is(driver.storeCalls.length, 1);
  t.like(driver.storeCalls[0]!.context.target, { kind: 'workflow', id: handle.workflowId });
});

test('nexus operation sync result is offloaded and retrieved for the caller', async (t) => {
  const { createWorker, startWorkflow, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();

  const driver = makeFakeDriver();
  const payloadSize = 4096;
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });

  const worker = await createWorker({
    dataConverter: { externalStorage },
    payloadCache: false,
    nexusServices: [sizeServiceHandler()],
  });

  const handle = await startWorkflow(extstoreNexusBigResultCaller, { args: [endpointName, payloadSize] });
  const len = await worker.runUntil(handle.result());

  // The caller observed the full result, so the handler's sync result was offloaded on the Nexus task
  // completion and retrieved when it landed in the caller's workflow activation.
  t.is(len, payloadSize);
  t.is(driver.storeCalls.length, 1);
  t.is(driver.retrieveCalls.length, 1);
  t.deepEqual(driver.storeCalls[0]!.context.target, {
    kind: 'nexus',
    endpoint: endpointName,
    service: nexusSizeService.name,
    operation: 'bigResultOp',
  });
});

test('a transient retrieve failure on the Nexus task fails it retryably and recovers', async (t) => {
  const { createWorker, startWorkflow, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();

  // Fail the first retrieve of the handler's input, then behave normally.
  const driver = makeFakeDriver({ failFirstRetrieve: true });
  const payloadSize = 4096;
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });

  const worker = await createWorker({
    dataConverter: { externalStorage },
    payloadCache: false,
    nexusServices: [sizeServiceHandler()],
  });

  const handle = await startWorkflow(extstoreNexusSizeCaller, { args: [endpointName, payloadSize] });
  const len = await worker.runUntil(handle.result());

  // The retrieve failure failed the Nexus task retryably (the worker stayed alive); the operation was
  // retried, the retrieve succeeded, and the caller got the result.
  t.is(len, payloadSize);
  t.true(driver.retrieveCalls.length >= 2); // failed once, then succeeded on the retry
});

test('a transient store failure on the Nexus result fails it retryably and recovers', async (t) => {
  const { createWorker, startWorkflow, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();

  // Fail the first store of the handler's result, then behave normally.
  const driver = makeFakeDriver({ failFirstStore: true });
  const payloadSize = 4096;
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });

  const worker = await createWorker({
    dataConverter: { externalStorage },
    payloadCache: false,
    nexusServices: [sizeServiceHandler()],
  });

  const handle = await startWorkflow(extstoreNexusBigResultCaller, { args: [endpointName, payloadSize] });
  const len = await worker.runUntil(handle.result());

  // The store failure failed the Nexus task retryably (the worker stayed alive); the operation was
  // retried, the store succeeded, and the caller got the result.
  t.is(len, payloadSize);
  t.true(driver.storeCalls.length >= 2); // failed once, then succeeded on the retry
});

////////////////////////////////////////////////////////////////////////////////////////////////////
// Executions started, and Updates sent, by a Nexus operation handler return their outcome to the
// Nexus caller

const LARGE = 4096;

export interface NexusStartedInput {
  id: string;
  outcome: 'result' | 'failure' | 'async';
}

export async function extstoreNexusStartedWorkflow(input: NexusStartedInput): Promise<string> {
  if (input.outcome === 'failure') {
    throw ApplicationFailure.create({ message: 'failed', details: ['f'.repeat(LARGE)], nonRetryable: true });
  }
  return 'r'.repeat(LARGE);
}

export const extstoreNexusUpdate = workflow.defineUpdate<string>('extstoreNexusUpdate');
export const extstoreNexusRelease = workflow.defineSignal('extstoreNexusRelease');
export const extstoreNexusFinish = workflow.defineSignal('extstoreNexusFinish');
export const extstoreNexusUpdateRunning = workflow.defineQuery<boolean>('extstoreNexusUpdateRunning');

export async function extstoreNexusUpdatedWorkflow(): Promise<void> {
  let running = false;
  let released = false;
  let finished = false;
  // Holding the Update open keeps the operation asynchronous, so the outcome reaches the caller only
  // through the Update's response
  workflow.setHandler(extstoreNexusUpdate, async () => {
    running = true;
    await workflow.condition(() => released);
    return 'u'.repeat(LARGE);
  });
  workflow.setHandler(extstoreNexusUpdateRunning, () => running);
  workflow.setHandler(extstoreNexusRelease, () => {
    released = true;
  });
  workflow.setHandler(extstoreNexusFinish, () => {
    finished = true;
  });
  await workflow.condition(() => finished);
}

/** Task token and context of an Activity left to complete asynchronously, keyed by Activity ID. */
const asyncCompletions = new Map<string, { taskToken: Uint8Array; context?: NexusSerializationContext }>();

const activities = {
  async extstoreNexusStartedActivity(input: NexusStartedInput): Promise<string> {
    const info = activity.activityInfo();
    if (input.outcome === 'async') {
      asyncCompletions.set(input.id, { taskToken: info.taskToken, context: info.nexusSerializationContext });
      throw new activity.CompleteAsyncError();
    }
    if (info.attempt === 1) {
      activity.heartbeat('h'.repeat(LARGE));
      throw ApplicationFailure.retryable('retry');
    }
    return 'r'.repeat(LARGE);
  },
};

const nexusStartedService = nexus.service('extstoreNexusStartedService', {
  startWorkflow: nexus.operation<NexusStartedInput, string>(),
  startActivity: nexus.operation<NexusStartedInput, string>(),
  updateWorkflow: nexus.operation<{ workflowId: string; updateId: string }, string>(),
});

// Built on demand: this module is also the Workflow bundle, where the Nexus package isn't available
function nexusStartedServiceHandler() {
  return nexus.serviceHandler(nexusStartedService, {
    startWorkflow: new temporalnexus.TemporalOperationHandler<NexusStartedInput, string>({
      async start(_ctx, client, input) {
        return await client.startWorkflow(extstoreNexusStartedWorkflow, { workflowId: input.id, args: [input] });
      },
    }),
    startActivity: new temporalnexus.TemporalOperationHandler<NexusStartedInput, string>({
      async start(_ctx, client, input) {
        return await client.startActivity('extstoreNexusStartedActivity', {
          id: input.id,
          args: [input],
          startToCloseTimeout: '10s',
          retry: { initialInterval: '100ms', maximumAttempts: 2 },
        });
      },
    }),
    updateWorkflow: new temporalnexus.TemporalOperationHandler<{ workflowId: string; updateId: string }, string>({
      async start(_ctx, client, input) {
        return await client.getWorkflowHandle(input.workflowId).update(extstoreNexusUpdate, {
          updateId: input.updateId,
          waitForStage: WorkflowUpdateStage.ACCEPTED,
        });
      },
    }),
  });
}

async function setupNexusStarted(t: ExecutionContext<Context>, operation: keyof typeof nexusStartedService.operations) {
  const h = helpers(t);
  const { endpointName } = await h.registerNexusEndpoint();
  const driver = makeFakeDriver();
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });
  const client = new Client({
    connection: t.context.env.client.connection,
    namespace: t.context.env.client.options.namespace,
    dataConverter: { externalStorage },
    payloadCache: false,
  });
  const worker = await h.createWorker({
    activities,
    dataConverter: { externalStorage },
    payloadCache: false,
    nexusServices: [nexusStartedServiceHandler()],
  });
  const nexusClient = client.nexus.createServiceClient({ endpoint: endpointName, service: nexusStartedService });
  const nexusTarget: StorageDriverTargetInfo = {
    kind: 'nexus',
    endpoint: endpointName,
    service: nexusStartedService.name,
    operation,
  };
  return { client, worker, nexusClient, driver, nexusTarget, taskQueue: h.taskQueue };
}

function storeTargets(driver: FakeDriver): (StorageDriverTargetInfo | undefined)[] {
  return driver.storeCalls.map(({ context }) => context.target);
}

for (const outcome of ['result', 'failure'] as const) {
  test(`Workflow started by a Nexus handler stores its ${outcome} for the Nexus caller`, async (t) => {
    const { worker, nexusClient, driver, nexusTarget } = await setupNexusStarted(t, 'startWorkflow');
    const input: NexusStartedInput = { id: `extstore-nexus-started-${randomUUID()}`, outcome };

    await worker.runUntil(async () => {
      const operation = nexusClient.executeOperation('startWorkflow', input, { id: randomUUID() });
      if (outcome === 'result') {
        t.is(await operation, 'r'.repeat(LARGE));
      } else {
        await t.throwsAsync(operation, { instanceOf: NexusOperationFailureError });
      }
    });

    t.deepEqual(storeTargets(driver), [nexusTarget]);
  });
}

test('Update sent by a Nexus handler stores its result for the Nexus caller', async (t) => {
  const { client, worker, nexusClient, driver, nexusTarget, taskQueue } = await setupNexusStarted(t, 'updateWorkflow');

  await worker.runUntil(async () => {
    const handle = await client.workflow.start(extstoreNexusUpdatedWorkflow, {
      workflowId: `extstore-nexus-updated-${randomUUID()}`,
      taskQueue,
    });
    const operation = await nexusClient.startOperation(
      'updateWorkflow',
      { workflowId: handle.workflowId, updateId: randomUUID() },
      { id: randomUUID() }
    );
    await waitUntil(() => handle.query(extstoreNexusUpdateRunning), 10_000);
    await handle.signal(extstoreNexusRelease);
    t.is(await operation.result(), 'u'.repeat(LARGE));
    t.deepEqual(storeTargets(driver), [nexusTarget]);

    // An Update sent directly keeps the Workflow as its target
    t.is(await handle.executeUpdate(extstoreNexusUpdate), 'u'.repeat(LARGE));
    t.is(driver.storeCalls.length, 2);
    t.like(driver.storeCalls[1]!.context.target, { kind: 'workflow', id: handle.workflowId });

    await handle.signal(extstoreNexusFinish);
    await handle.result();
  });
});

test('standalone Activity started by a Nexus handler stores its result for the Nexus caller', async (t) => {
  const { worker, nexusClient, driver, nexusTarget } = await setupNexusStarted(t, 'startActivity');
  const activityId = `extstore-nexus-started-${randomUUID()}`;

  await worker.runUntil(async () => {
    const result = await nexusClient.executeOperation(
      'startActivity',
      { id: activityId, outcome: 'result' },
      { id: randomUUID() }
    );
    t.is(result, 'r'.repeat(LARGE));
  });

  // The heartbeat details go back to the Activity's next attempt, not to the Nexus caller
  const targets = storeTargets(driver);
  t.is(targets.length, 2);
  t.deepEqual(
    targets.filter((target) => target?.kind === 'nexus'),
    [nexusTarget]
  );
  t.like(
    targets.find((target) => target?.kind !== 'nexus'),
    { kind: 'activity', id: activityId }
  );
});

test('async completion of an Activity started by a Nexus handler stores its result for the Nexus caller', async (t) => {
  const { client, worker, nexusClient, driver, nexusTarget } = await setupNexusStarted(t, 'startActivity');
  const activityId = `extstore-nexus-started-${randomUUID()}`;

  await worker.runUntil(async () => {
    const operation = await nexusClient.startOperation(
      'startActivity',
      { id: activityId, outcome: 'async' },
      { id: randomUUID() }
    );
    await waitUntil(async () => asyncCompletions.has(activityId), 10_000);
    const { taskToken, context } = asyncCompletions.get(activityId)!;

    await client.activity.heartbeat(taskToken, 'h'.repeat(LARGE), { serializationContext: context });
    t.is(driver.storeCalls.length, 1);
    t.not(driver.storeCalls[0]!.context.target?.kind, 'nexus');

    await client.activity.complete(taskToken, 'r'.repeat(LARGE), { serializationContext: context });
    t.deepEqual(storeTargets(driver).slice(1), [nexusTarget]);
    t.is(await operation.result(), 'r'.repeat(LARGE));
  });
});
