/**
 * Integration tests for the external storage feature.
 */
import { randomUUID } from 'node:crypto';
import type { ExecutionContext } from 'ava';
import type { ConnectionLike } from '@temporalio/client';
import { Client, InMemoryPayloadCache } from '@temporalio/client';
import type { Payload, PayloadCodec, SerializationContext } from '@temporalio/common';
import {
  defaultPayloadConverter,
  ExternalStorage,
  METADATA_ENCODING_KEY,
  type StorageDriverTargetInfo,
} from '@temporalio/common';
import { decode, encode } from '@temporalio/common/encoding';
import {
  decodeReferencePayload,
  hasReferenceMarker,
  isReferencePayload,
  setExternalStorageReferenceEncoding,
} from '@temporalio/common/internal/internal-non-workflow';
import { temporal } from '@temporalio/proto';
import { walkGetWorkflowExecutionHistoryResponse } from '@temporalio/proto/internal/payload-visitor.generated';
import { waitUntil } from '@temporalio/test-helpers';
import * as activities from './activities';
import { makeFakeDriver } from './extstore-fake-driver';
import { assertEventually, getRandomPort } from './helpers';
import type { Context as BaseContext } from './helpers-integration';
import { helpers, makeTestFunction } from './helpers-integration';
import type { ReplayFactoryReference } from './helpers-history-corpus';
import {
  externalStorageActivityInputOffload,
  externalStorageByteFidelity,
  externalStorageChildSummaryOffload,
  externalStorageContinueAsNewSource,
  externalStorageEcho,
  externalStorageHeartbeatDetailsOffload,
  externalStorageOffload,
  externalStorageParentChildOffload,
  externalStorageQueryable,
  finishSignal,
  getBlobQuery,
} from './workflows';

interface Context extends BaseContext {
  metricsPort: number;
}

const test = makeTestFunction<Context>({
  workflowsPath: require.resolve('./workflows'),
  runtimeOpts: async () => {
    const metricsPort = await getRandomPort();
    return [
      { telemetryOptions: { metrics: { prometheus: { bindAddress: `127.0.0.1:${metricsPort}` } } } },
      { metricsPort },
    ];
  },
});

const { WorkflowTaskFailedCause } = temporal.api.enums.v1;
const memoryHistory: ReplayFactoryReference = {
  module: 'packages/test/src/history-corpus/factories.ts',
  export: 'makeDefaultMemoryStorageReplay',
};
const inlineMemoryHistory: ReplayFactoryReference = {
  module: 'packages/test/src/history-corpus/factories.ts',
  export: 'makeInlineMemoryStorageReplay',
};

function requireDefined<T>(value: T | null | undefined, message: string): T {
  if (value == null) throw new Error(message);
  return value;
}

async function assertStorageFailureCounted(
  t: ExecutionContext<Context>,
  metric: 'workflow_task_execution_failed' | 'activity_execution_failed',
  taskQueue: string
): Promise<void> {
  await assertEventually(t, async (tt) => {
    const text = await (await fetch(`http://127.0.0.1:${tt.context.metricsPort}/metrics`)).text();
    const lines = text
      .split('\n')
      .filter((line) => line.startsWith(`temporal_${metric}{`) && line.includes(`task_queue="${taskQueue}"`));
    tt.true(
      lines.some((line) => line.includes('failure_reason="ExternalStorageError"')),
      `expected ${metric} with failure_reason="ExternalStorageError", got: ${JSON.stringify(lines)}`
    );
  });
}

test.history(memoryHistory, 'large activity result is offloaded to external storage and retrieved once', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);

  const driver = makeFakeDriver();
  const payloadSizeThreshold = 1024;
  const payloadSize = 4096;
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold });

  const worker = await createWorker({ activities, dataConverter: { externalStorage }, payloadCache: false });

  const handle = await startWorkflow(externalStorageOffload, { args: [payloadSize] });
  const len = await worker.runUntil(handle.result());

  t.is(len, payloadSize);
  t.is(driver.storeCalls.length, 1);
  t.is(driver.retrieveCalls.length, 1);

  const { events } = await handle.fetchHistory();
  const completedEvent = events?.find((ev) => ev.activityTaskCompletedEventAttributes);
  const resultPayload = requireDefined(
    completedEvent?.activityTaskCompletedEventAttributes?.result?.payloads?.[0],
    'expected an ActivityTaskCompleted event with a result payload'
  );
  t.true(isReferencePayload(resultPayload), 'activity result in history should be a reference payload');

  const decoded = decodeReferencePayload(resultPayload);
  t.is(decoded.driverName, driver.name);
  // sizeBytes is the encoded Payload size (data + metadata), so it only exceeds payloadSize.
  t.true(decoded.sizeBytes >= payloadSize);
  t.true(decoded.sizeBytes > payloadSizeThreshold);
});

test.history(memoryHistory, 'large activity input argument is offloaded and retrieved', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);

  const driver = makeFakeDriver();
  const payloadSize = 4096;
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });
  const worker = await createWorker({ activities, dataConverter: { externalStorage }, payloadCache: false });

  const handle = await startWorkflow(externalStorageActivityInputOffload, { args: [payloadSize] });
  const len = await worker.runUntil(handle.result());

  t.is(len, payloadSize);
  t.is(driver.storeCalls.length, 1);
  t.is(driver.retrieveCalls.length, 1);

  const { events } = await handle.fetchHistory();
  const scheduled = events?.find((ev) => ev.activityTaskScheduledEventAttributes);
  const inputPayload = requireDefined(
    scheduled?.activityTaskScheduledEventAttributes?.input?.payloads?.[0],
    'expected an ActivityTaskScheduled event with an input payload'
  );
  t.true(isReferencePayload(inputPayload), 'activity input in history should be a reference payload');
});

test.history(inlineMemoryHistory, 'payloads at or below the threshold stay inline', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);

  const driver = makeFakeDriver();
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 4096 });
  const worker = await createWorker({ activities, dataConverter: { externalStorage }, payloadCache: false });

  const smallSize = 1024;
  const handle = await startWorkflow(externalStorageOffload, { args: [smallSize] });
  const len = await worker.runUntil(handle.result());

  t.is(len, smallSize);
  t.is(driver.storeCalls.length, 0);
  t.is(driver.retrieveCalls.length, 0);

  const { events } = await handle.fetchHistory();
  const completedEvent = events?.find((ev) => ev.activityTaskCompletedEventAttributes);
  const resultPayload = requireDefined(
    completedEvent?.activityTaskCompletedEventAttributes?.result?.payloads?.[0],
    'expected an ActivityTaskCompleted event with a result payload'
  );
  t.false(isReferencePayload(resultPayload), 'below-threshold activity result should stay inline');
});

test('driverSelector routes offloaded payloads to the chosen driver', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);

  const driverA = makeFakeDriver({ name: 'a' });
  const driverB = makeFakeDriver({ name: 'b' });
  const payloadSize = 4096;
  let observedTarget: StorageDriverTargetInfo | undefined;
  let observedNamespace: string | undefined;
  const externalStorage = new ExternalStorage({
    drivers: [driverA, driverB],
    // Route on the store target. produceLargePayload runs inside a workflow, so its result carries
    // the owning workflow execution as the target.
    driverSelector: (context) => {
      observedTarget = context.target;
      observedNamespace = context.namespace;
      return context.target?.kind === 'workflow' && context.target.type === 'externalStorageOffload'
        ? driverB
        : driverA;
    },
    payloadSizeThreshold: 1024,
  });
  const worker = await createWorker({ activities, dataConverter: { externalStorage }, payloadCache: false });

  const handle = await startWorkflow(externalStorageOffload, { args: [payloadSize] });
  const len = await worker.runUntil(handle.result());

  t.is(len, payloadSize);
  t.is(observedTarget?.kind, 'workflow');
  t.is(observedTarget?.kind === 'workflow' ? observedTarget.type : undefined, 'externalStorageOffload');
  t.is(observedNamespace, t.context.env.client.options.namespace);
  t.is(driverA.storeCalls.length, 0);
  t.is(driverB.storeCalls.length, 1);
  t.is(driverB.storeCalls[0]?.context.namespace, t.context.env.client.options.namespace);
  t.is(driverB.retrieveCalls.length, 1);

  const { events } = await handle.fetchHistory();
  const completedEvent = events?.find((ev) => ev.activityTaskCompletedEventAttributes);
  const resultPayload = requireDefined(
    completedEvent?.activityTaskCompletedEventAttributes?.result?.payloads?.[0],
    'expected an ActivityTaskCompleted event with a result payload'
  );
  t.is(decodeReferencePayload(resultPayload).driverName, 'b');
});

test.history(memoryHistory, 'offloaded payload round-trips byte-for-byte', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);

  const driver = makeFakeDriver();
  const payloadSize = 4096;
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });
  const worker = await createWorker({ activities, dataConverter: { externalStorage }, payloadCache: false });

  const handle = await startWorkflow(externalStorageByteFidelity, { args: [payloadSize] });
  const bytesMatch = await worker.runUntil(handle.result());

  t.true(bytesMatch, 'retrieved bytes should exactly match the produced pattern');
  t.is(driver.storeCalls.length, 1);
  t.is(driver.retrieveCalls.length, 1);
});

test.history(memoryHistory, 'large heartbeat details are offloaded and recovered on retry', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);

  const driver = makeFakeDriver();
  const payloadSize = 4096;
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });
  const worker = await createWorker({ activities, dataConverter: { externalStorage }, payloadCache: false });

  const handle = await startWorkflow(externalStorageHeartbeatDetailsOffload, { args: [payloadSize] });
  const len = await worker.runUntil(handle.result());

  t.is(len, payloadSize);
  t.true(driver.storeCalls.length >= 1);
  t.true(driver.retrieveCalls.length >= 1);

  // The heartbeat store carried the owning workflow as its target (the activity is workflow-bound).
  const target = requireDefined(driver.storeCalls[0], 'expected a heartbeat store call').context.target;
  t.is(target?.kind, 'workflow');
  t.is(target?.kind === 'workflow' ? target.type : undefined, 'externalStorageHeartbeatDetailsOffload');
});

test.history(memoryHistory, 'child workflow input and result are offloaded in both directions', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);

  const driver = makeFakeDriver();
  const payloadSize = 4096;
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });
  const worker = await createWorker({ activities, dataConverter: { externalStorage }, payloadCache: false });

  const handle = await startWorkflow(externalStorageParentChildOffload, { args: [payloadSize] });
  const len = await worker.runUntil(handle.result());

  t.is(len, payloadSize);
  // [0] child input (parent's StartChildWorkflowExecution command), keyed under the child (its
  // runtime-generated id isn't known here, so only kind/type are asserted). [1] child result
  // (child's completion), keyed under the *parent* — a child's result is consumed by its parent.
  // The parent's own final result stays inline.
  t.is(driver.storeCalls.length, 2);
  t.is(driver.retrieveCalls.length, 2);
  const childInputTarget = driver.storeCalls[0].context.target;
  t.is(childInputTarget?.kind, 'workflow');
  t.is(childInputTarget?.kind === 'workflow' ? childInputTarget.type : undefined, 'externalStorageEcho');
  t.deepEqual(driver.storeCalls[1].context.target, {
    kind: 'workflow',
    namespace: t.context.env.client.options.namespace,
    id: handle.workflowId,
    runId: handle.firstExecutionRunId,
  });
});

test('a child workflow summary is stored with the child, and its Event Group label with the parent', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);

  const driver = makeFakeDriver();
  // Low enough to store the label, which the server limits to 400 bytes
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 256 });
  const worker = await createWorker({ activities, dataConverter: { externalStorage }, payloadCache: false });

  const childWorkflowId = `child-${randomUUID()}`;
  const summary = 's'.repeat(4096);
  const label = 'l'.repeat(300);
  const handle = await startWorkflow(externalStorageChildSummaryOffload, {
    args: [childWorkflowId, summary.length, label],
  });
  await worker.runUntil(handle.result());

  const targets = new Map(
    driver.storeCalls.flatMap(({ context, payloads }) =>
      payloads.map((payload) => [defaultPayloadConverter.fromPayload<string>(payload), context.target])
    )
  );
  const namespace = t.context.env.client.options.namespace;
  t.is(targets.size, 2);
  // The server copies the summary into the child's start event, but keeps Event Group markers only on
  // the parent's
  t.deepEqual(targets.get(summary), { kind: 'workflow', namespace, id: childWorkflowId, type: 'externalStorageEcho' });
  t.deepEqual(targets.get(label), {
    kind: 'workflow',
    namespace,
    id: handle.workflowId,
    runId: handle.firstExecutionRunId,
    type: 'externalStorageChildSummaryOffload',
  });
});

test('continue-as-new offloads a large argument keyed under the target workflow type', async (t) => {
  const { createWorker, taskQueue } = helpers(t);

  const driver = makeFakeDriver();
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });
  const sizeBytes = 4096;

  const worker = await createWorker({ dataConverter: { externalStorage }, payloadCache: false });
  const client = new Client({
    connection: t.context.env.connection,
    namespace: t.context.env.client.options.namespace,
    dataConverter: { externalStorage },
    payloadCache: false,
  });

  const workflowId = randomUUID();
  const handle = await client.workflow.start(externalStorageContinueAsNewSource, {
    taskQueue,
    workflowId,
    args: [sizeBytes],
  });
  const result = await worker.runUntil(handle.result());
  t.is(result, sizeBytes, 'the continue-as-new target should observe the full offloaded argument');

  // The ContinueAsNew argument, offloaded on the source's completion but keyed under the new run.
  t.is(driver.storeCalls.length, 1);
  t.deepEqual(driver.storeCalls[0].context.target, {
    kind: 'workflow',
    namespace: t.context.env.client.options.namespace,
    id: workflowId,
    runId: undefined,
    type: 'externalStorageContinueAsNewTarget',
  });
});

test('a transient workflow-completion store failure retries the workflow task and recovers', async (t) => {
  const { createWorker, startWorkflow, taskQueue } = helpers(t);

  // Activity input is offloaded on the workflow-task completion, so this covers the completion store.
  const driver = makeFakeDriver({ failFirstStore: true });
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });
  const worker = await createWorker({ activities, dataConverter: { externalStorage }, payloadCache: false });

  const payloadSize = 4096;
  const handle = await startWorkflow(externalStorageActivityInputOffload, { args: [payloadSize] });
  const len = await worker.runUntil(handle.result());

  t.is(len, payloadSize);
  // Not exact: a workflow-task failure evicts and replays the workflow, so the retry count can vary.
  t.true(driver.storeCalls.length >= 2);

  // Only reliable because we fail exactly once: Temporal's transient-workflow-task optimization
  // doesn't persist every consecutive WFT failure to history.
  const { events } = await handle.fetchHistory();
  const wftFailed = requireDefined(
    events?.find((ev) => ev.workflowTaskFailedEventAttributes)?.workflowTaskFailedEventAttributes,
    'expected a WorkflowTaskFailed event caused by the transient store failure'
  );
  t.true(
    wftFailed.failure?.message?.includes('failed to store payloads') ?? false,
    `WorkflowTaskFailed should reference the external storage failure, got: ${wftFailed.failure?.message}`
  );
  t.is(wftFailed.cause, WorkflowTaskFailedCause.WORKFLOW_TASK_FAILED_CAUSE_EXTERNAL_STORAGE_FAILURE);
  await assertStorageFailureCounted(t, 'workflow_task_execution_failed', taskQueue);
});

test('a transient workflow-activation retrieve failure retries the workflow task and recovers', async (t) => {
  const { createWorker, startWorkflow, taskQueue } = helpers(t);

  // Activity result is retrieved into the workflow activation, so this covers the activation retrieve.
  const driver = makeFakeDriver({ failFirstRetrieve: true });
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });
  const worker = await createWorker({ activities, dataConverter: { externalStorage }, payloadCache: false });

  const payloadSize = 4096;
  const handle = await startWorkflow(externalStorageOffload, { args: [payloadSize] });
  const len = await worker.runUntil(handle.result());

  t.is(len, payloadSize);
  // Not exact: a workflow-task failure evicts and replays the workflow, so the retry count can vary.
  t.true(driver.retrieveCalls.length >= 2);

  const { events } = await handle.fetchHistory();
  const wftFailed = requireDefined(
    events?.find((ev) => ev.workflowTaskFailedEventAttributes)?.workflowTaskFailedEventAttributes,
    'expected a WorkflowTaskFailed event caused by the transient retrieve failure'
  );
  t.true(
    wftFailed.failure?.message?.includes('failed to retrieve payloads') ?? false,
    `WorkflowTaskFailed should reference the external storage failure, got: ${wftFailed.failure?.message}`
  );
  t.is(wftFailed.cause, WorkflowTaskFailedCause.WORKFLOW_TASK_FAILED_CAUSE_EXTERNAL_STORAGE_FAILURE);
  await assertStorageFailureCounted(t, 'workflow_task_execution_failed', taskQueue);
});

test('a transient activity result store failure retries the activity and recovers', async (t) => {
  const { createWorker, startWorkflow, taskQueue } = helpers(t);

  // The activity result is offloaded on the activity-task completion; failing the first store covers
  // that path.
  const driver = makeFakeDriver({ failFirstStore: true });
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });
  const codec = new StoreFailureContextCodec();
  const worker = await createWorker({
    activities,
    dataConverter: {
      externalStorage,
      payloadCodecs: [codec],
      // Puts the failure message in a payload, so the codec sees the failure.
      failureConverterPath: require.resolve('./payload-converters/encode-common-attributes-failure-converter'),
    },
    payloadCache: false,
  });

  const payloadSize = 4096;
  const handle = await startWorkflow(externalStorageOffload, { args: [payloadSize] });
  const len = await worker.runUntil(handle.result());

  t.is(len, payloadSize);
  // Recovered activity attempts aren't recorded as history events, so the retry is observed via the
  // driver call count rather than an ActivityTaskFailed event, and the failure cause via the metric.
  t.true(driver.storeCalls.length >= 2);
  await assertStorageFailureCounted(t, 'activity_execution_failed', taskQueue);
  t.deepEqual(
    codec.failureContexts.map((context) => context?.type === 'activity' && context.workflowId),
    [handle.workflowId]
  );
});

/** Records the context each store failure's message is encoded with. */
class StoreFailureContextCodec implements PayloadCodec {
  readonly failureContexts: (SerializationContext | undefined)[] = [];

  async encode(payloads: Payload[], context?: SerializationContext): Promise<Payload[]> {
    for (const payload of payloads) {
      if (payload.data && decode(payload.data).includes('transient store failure')) this.failureContexts.push(context);
    }
    return payloads;
  }

  async decode(payloads: Payload[]): Promise<Payload[]> {
    return payloads;
  }
}

test('a transient activity input retrieve failure retries the activity and recovers', async (t) => {
  const { createWorker, startWorkflow, taskQueue } = helpers(t);

  // The activity input is offloaded, then retrieved when the worker delivers the activity task;
  // failing the first retrieve covers that path.
  const driver = makeFakeDriver({ failFirstRetrieve: true });
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });
  const worker = await createWorker({ activities, dataConverter: { externalStorage }, payloadCache: false });

  const payloadSize = 4096;
  const handle = await startWorkflow(externalStorageActivityInputOffload, { args: [payloadSize] });
  const len = await worker.runUntil(handle.result());

  t.is(len, payloadSize);
  t.true(driver.retrieveCalls.length >= 2);
  await assertStorageFailureCounted(t, 'activity_execution_failed', taskQueue);
});

test('a reference reaching a worker without external storage fails the workflow task as a storage failure', async (t) => {
  const { createWorker, taskQueue } = helpers(t);

  const driver = makeFakeDriver();
  const client = new Client({
    connection: t.context.env.connection,
    namespace: t.context.env.client.options.namespace,
    dataConverter: { externalStorage: new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 }) },
    payloadCache: false,
  });
  const worker = await createWorker();

  const handle = await client.workflow.start(externalStorageEcho, {
    taskQueue,
    workflowId: randomUUID(),
    args: [new Uint8Array(4096)],
  });
  t.is(driver.storeCalls.length, 1);

  let wftFailed: temporal.api.history.v1.IWorkflowTaskFailedEventAttributes | null | undefined;
  await worker.runUntil(
    waitUntil(async () => {
      const { events } = await handle.fetchHistory();
      wftFailed = events?.find((ev) => ev.workflowTaskFailedEventAttributes)?.workflowTaskFailedEventAttributes;
      return wftFailed != null;
    }, 10_000)
  );
  await handle.terminate();

  t.true(
    wftFailed?.failure?.message?.includes('TMPRL1105') ?? false,
    `WorkflowTaskFailed should report TMPRL1105, got: ${wftFailed?.failure?.message}`
  );
  t.is(wftFailed?.cause, WorkflowTaskFailedCause.WORKFLOW_TASK_FAILED_CAUSE_EXTERNAL_STORAGE_FAILURE);
  await assertStorageFailureCounted(t, 'workflow_task_execution_failed', taskQueue);
});

test('client offloads a large start argument and retrieves a large result', async (t) => {
  const { createWorker, taskQueue } = helpers(t);

  const driver = makeFakeDriver();
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });
  const data = new Uint8Array(4096).fill(3);

  const worker = await createWorker({ dataConverter: { externalStorage }, payloadCache: false });
  const client = new Client({
    connection: t.context.env.connection,
    namespace: t.context.env.client.options.namespace,
    dataConverter: { externalStorage },
    payloadCache: false,
  });

  const workflowId = randomUUID();
  const handle = await client.workflow.start(externalStorageEcho, { taskQueue, workflowId, args: [data] });
  const result = await worker.runUntil(handle.result());
  t.deepEqual(result, data);

  // Raw history is fetched through a converter without external storage; otherwise the references
  // below would be retrieved away before we can assert on them.
  const { events } = await t.context.env.client.workflow.getHandle(workflowId).fetchHistory();
  const startArg = events?.find((e) => e.workflowExecutionStartedEventAttributes)
    ?.workflowExecutionStartedEventAttributes?.input?.payloads?.[0];
  if (startArg == null) throw new Error('expected a start input payload');
  t.true(isReferencePayload(startArg), 'start argument should be offloaded by the client');

  const resultPayload = events?.find((e) => e.workflowExecutionCompletedEventAttributes)
    ?.workflowExecutionCompletedEventAttributes?.result?.payloads?.[0];
  if (resultPayload == null) throw new Error('expected a completed result payload');
  t.true(isReferencePayload(resultPayload), 'workflow result should be a reference before the client retrieves it');

  // [0] client-side start argument, [1] Worker-side completion result.
  t.is(driver.storeCalls.length, 2);
  t.deepEqual(driver.storeCalls[0].context.target, {
    kind: 'workflow',
    namespace: t.context.env.client.options.namespace,
    id: workflowId,
    type: 'externalStorageEcho',
  });
  t.deepEqual(driver.storeCalls[1].context.target, {
    kind: 'workflow',
    namespace: t.context.env.client.options.namespace,
    id: workflowId,
    runId: handle.firstExecutionRunId,
    type: 'externalStorageEcho',
  });
});

test('client retrieves an offloaded query result', async (t) => {
  const { createWorker, taskQueue } = helpers(t);

  const driver = makeFakeDriver();
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });
  const sizeBytes = 4096;
  const expected = new Uint8Array(sizeBytes).fill(7);

  const worker = await createWorker({ dataConverter: { externalStorage }, payloadCache: false });
  const client = new Client({
    connection: t.context.env.connection,
    namespace: t.context.env.client.options.namespace,
    dataConverter: { externalStorage },
    payloadCache: false,
  });

  const workflowId = randomUUID();
  await worker.runUntil(async () => {
    const handle = await client.workflow.start(externalStorageQueryable, { taskQueue, workflowId, args: [sizeBytes] });
    const retrievesBefore = driver.retrieveCalls.length;
    const blob = await handle.query(getBlobQuery);
    t.deepEqual(blob, expected);
    t.true(driver.retrieveCalls.length > retrievesBefore, 'client should retrieve the offloaded query result');
    await handle.signal(finishSignal);
    await handle.result();
  });
});

test('AsyncCompletionClient.complete offloads a large result', async (t) => {
  const driver = makeFakeDriver();
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });

  let recorded: temporal.api.workflowservice.v1.IRespondActivityTaskCompletedRequest | undefined;
  const connection = {
    workflowService: {
      respondActivityTaskCompleted: async (
        req: temporal.api.workflowservice.v1.IRespondActivityTaskCompletedRequest
      ) => {
        recorded = req;
      },
    },
    plugins: [],
  } as unknown as ConnectionLike;
  const client = new Client({
    connection,
    namespace: t.context.env.client.options.namespace,
    dataConverter: { externalStorage },
    payloadCache: false,
  });

  await client.activity.complete(new Uint8Array([1]), new Uint8Array(4096).fill(9));

  t.is(driver.storeCalls.length, 1);
  const payload = recorded?.result?.payloads?.[0];
  if (payload == null) throw new Error('expected a result payload');
  t.true(isReferencePayload(payload), 'the async completion result should be offloaded before sending');
  const decoded = decodeReferencePayload(payload);
  t.is(decoded.driverName, driver.name);
  t.true(decoded.sizeBytes >= 4096);
  t.deepEqual(driver.storeCalls[0].context.target, {
    kind: 'workflow',
    namespace: t.context.env.client.options.namespace,
  });
});

test('AsyncCompletionClient.complete by ID targets the Workflow for a Workflow Activity', async (t) => {
  const driver = makeFakeDriver();
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });

  const connection = {
    workflowService: { respondActivityTaskCompletedById: async () => ({}) },
    plugins: [],
  } as unknown as ConnectionLike;
  const client = new Client({
    connection,
    namespace: t.context.env.client.options.namespace,
    dataConverter: { externalStorage },
    payloadCache: false,
  });

  await client.activity.complete(
    { workflowId: 'wf-1', runId: 'run-1', activityId: 'act-1' },
    new Uint8Array(4096).fill(9)
  );

  t.is(driver.storeCalls.length, 1);
  t.deepEqual(driver.storeCalls[0].context.target, {
    kind: 'workflow',
    namespace: t.context.env.client.options.namespace,
    id: 'wf-1',
    runId: 'run-1',
  });
});

test('AsyncCompletionClient.complete by ID targets the Activity for a Standalone Activity', async (t) => {
  const driver = makeFakeDriver();
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });

  const connection = {
    workflowService: { respondActivityTaskCompletedById: async () => ({}) },
    plugins: [],
  } as unknown as ConnectionLike;
  const client = new Client({
    connection,
    namespace: t.context.env.client.options.namespace,
    dataConverter: { externalStorage },
    payloadCache: false,
  });

  await client.activity.complete({ runId: 'run-2', activityId: 'act-2' }, new Uint8Array(4096).fill(9));

  t.is(driver.storeCalls.length, 1);
  t.deepEqual(driver.storeCalls[0].context.target, {
    kind: 'activity',
    namespace: t.context.env.client.options.namespace,
    id: 'act-2',
    runId: 'run-2',
  });
});

test('signalWithStart offloads a large workflow argument and targets the workflow type', async (t) => {
  const driver = makeFakeDriver();
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });

  let req: temporal.api.workflowservice.v1.ISignalWithStartWorkflowExecutionRequest | undefined;
  const connection = {
    workflowService: {
      signalWithStartWorkflowExecution: async (
        r: temporal.api.workflowservice.v1.ISignalWithStartWorkflowExecutionRequest
      ) => {
        req = r;
        return { runId: 'run-1' };
      },
    },
    plugins: [],
  } as unknown as ConnectionLike;
  const client = new Client({
    connection,
    namespace: t.context.env.client.options.namespace,
    dataConverter: { externalStorage },
    payloadCache: false,
  });

  await client.workflow.signalWithStart('myWorkflow', {
    workflowId: 'wf-1',
    taskQueue: 'q',
    args: [new Uint8Array(4096).fill(1)],
    signal: 'mySignal',
  });

  t.is(driver.storeCalls.length, 1);
  t.true(isReferencePayload(req!.input!.payloads![0]), 'the workflow argument should be offloaded before sending');
  t.deepEqual(driver.storeCalls[0].context.target, {
    kind: 'workflow',
    namespace: t.context.env.client.options.namespace,
    id: 'wf-1',
    type: 'myWorkflow',
  });
});

test('activity-client start offloads a large input and targets the activity', async (t) => {
  const driver = makeFakeDriver();
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });

  let startReq: temporal.api.workflowservice.v1.IStartActivityExecutionRequest | undefined;
  const connection = {
    workflowService: {
      startActivityExecution: async (req: temporal.api.workflowservice.v1.IStartActivityExecutionRequest) => {
        startReq = req;
        return { runId: 'run-1' };
      },
    },
    plugins: [],
  } as unknown as ConnectionLike;
  const client = new Client({
    connection,
    namespace: t.context.env.client.options.namespace,
    dataConverter: { externalStorage },
    payloadCache: false,
  });

  await client.activity.start('myActivity', {
    id: 'act-1',
    taskQueue: 'q',
    args: [new Uint8Array(4096).fill(8)],
    scheduleToCloseTimeout: '1 minute',
    retry: { maximumAttempts: 1 },
  });

  t.is(driver.storeCalls.length, 1);
  t.true(isReferencePayload(startReq!.input!.payloads![0]), 'the activity input should be offloaded before sending');
  t.deepEqual(driver.storeCalls[0].context.target, {
    kind: 'activity',
    namespace: t.context.env.client.options.namespace,
    id: 'act-1',
    type: 'myActivity',
  });
});

test('client offloads a large workflow memo and retrieves it via describe', async (t) => {
  const { createWorker, taskQueue } = helpers(t);

  const driver = makeFakeDriver();
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });
  const memoBlob = new Uint8Array(4096).fill(5);

  const worker = await createWorker({ dataConverter: { externalStorage }, payloadCache: false });
  const client = new Client({
    connection: t.context.env.connection,
    namespace: t.context.env.client.options.namespace,
    dataConverter: { externalStorage },
    payloadCache: false,
  });

  const workflowId = randomUUID();
  const handle = await client.workflow.start(externalStorageEcho, {
    taskQueue,
    workflowId,
    args: [new Uint8Array(1)],
    memo: { blob: memoBlob },
  });
  await worker.runUntil(handle.result());

  t.true(driver.storeCalls.length >= 1, 'the large memo should have been offloaded on start');
  const description = await handle.describe();
  t.deepEqual(description.memo?.blob, memoBlob);
});

// Mocked rather than run against the ephemeral server: describing a just-created schedule there
// times out on slower CI runners (test-schedules.ts covers schedules against a real server).
test('schedule create offloads a large memo and describe retrieves it', async (t) => {
  const driver = makeFakeDriver();
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 });
  const memoBlob = new Uint8Array(4096).fill(6);

  let createReq: temporal.api.workflowservice.v1.ICreateScheduleRequest | undefined;
  const connection = {
    workflowService: {
      createSchedule: async (req: temporal.api.workflowservice.v1.ICreateScheduleRequest) => {
        createReq = req;
        return {};
      },
      describeSchedule: async () => ({
        schedule: {
          spec: {},
          action: { startWorkflow: { workflowType: { name: 'w' }, taskQueue: { name: 'q' } } },
        },
        info: { createTime: { seconds: 0, nanos: 0 } },
        memo: { fields: { blob: createReq!.memo!.fields!.blob } },
      }),
    },
    plugins: [],
  } as unknown as ConnectionLike;
  const client = new Client({
    connection,
    namespace: t.context.env.client.options.namespace,
    dataConverter: { externalStorage },
    payloadCache: false,
  });

  const handle = await client.schedule.create({
    scheduleId: 'sched-1',
    spec: {},
    action: { type: 'startWorkflow', workflowType: 'w', taskQueue: 'q' },
    memo: { blob: memoBlob },
  });

  t.is(driver.storeCalls.length, 1);
  t.true(isReferencePayload(createReq!.memo!.fields!.blob), 'schedule memo should be offloaded on create');
  const target = driver.storeCalls[0].context.target;
  t.is(target?.kind, 'workflow');
  t.is(target?.kind === 'workflow' ? target.namespace : undefined, t.context.env.client.options.namespace);
  t.is(target?.kind === 'workflow' ? target.type : undefined, 'w');

  const description = await handle.describe();
  t.deepEqual(description.memo?.blob, memoBlob);
});

test('Worker.client shares the Worker payload cache', async (t) => {
  const { createWorker } = helpers(t);
  const worker = await createWorker({ payloadCache: new InMemoryPayloadCache() });

  t.truthy(worker.options.payloadCache);
  t.is(worker.client?.options.payloadCache, worker.options.payloadCache);
  await worker.runUntil(Promise.resolve());
});

test('Worker.client disables payload caching when the Worker does', async (t) => {
  const { createWorker } = helpers(t);
  const worker = await createWorker({ payloadCache: false });

  t.is(worker.client?.options.payloadCache, false);
  await worker.runUntil(Promise.resolve());
});

const WRAPPED_ENCODING = 'binary/wrapped';

/** Wraps each payload in another, recording the context each External Storage reference is encoded with. */
class ReferenceRecordingCodec implements PayloadCodec {
  readonly referenceContexts = new Map<string, SerializationContext | undefined>();
  readonly decodedReferences: Payload[] = [];

  async encode(payloads: Payload[], context?: SerializationContext): Promise<Payload[]> {
    return payloads.map((payload) => {
      if (isReferencePayload(payload)) this.referenceContexts.set(decode(payload.data!), context);
      return {
        metadata: { [METADATA_ENCODING_KEY]: encode(WRAPPED_ENCODING) },
        data: temporal.api.common.v1.Payload.encode(payload).finish(),
      };
    });
  }

  async decode(payloads: Payload[]): Promise<Payload[]> {
    return payloads.map((payload) => {
      if (isReferencePayload(payload)) this.decodedReferences.push(payload);
      const encoding = payload.metadata?.[METADATA_ENCODING_KEY];
      if (encoding == null || decode(encoding) !== WRAPPED_ENCODING) return payload;
      const message = temporal.api.common.v1.Payload.decode(payload.data!);
      return {
        metadata: Object.fromEntries(Object.entries(message.metadata).map(([k, v]) => [k, new Uint8Array(v)])),
        data: new Uint8Array(message.data),
      };
    });
  }

  /** The context that the reference in `payload`, an encoded reference from history, was encoded with. */
  async contextOf(t: ExecutionContext, payload: Payload | null | undefined): Promise<SerializationContext | undefined> {
    if (payload == null) throw new Error('expected a payload');
    t.true(hasReferenceMarker(payload), 'a reference in history should be marked');
    t.false(isReferencePayload(payload), 'a reference in history should be encoded');
    const [reference] = await this.decode([payload]);
    t.true(isReferencePayload(reference!));
    const key = decode(reference!.data!);
    t.true(this.referenceContexts.has(key), 'the codec should have encoded the reference');
    return this.referenceContexts.get(key);
  }
}

test('the client and the Worker encode the references they write with the workflow context', async (t) => {
  const { createWorker, taskQueue } = helpers(t);
  const codec = new ReferenceRecordingCodec();
  const externalStorage = new ExternalStorage({ drivers: [makeFakeDriver()], payloadSizeThreshold: 1024 });
  const dataConverter = { externalStorage, payloadCodecs: [codec] };
  const data = new Uint8Array(4096).fill(5);

  const worker = await createWorker({ dataConverter, payloadCache: false });
  const client = new Client({
    connection: t.context.env.connection,
    namespace: t.context.env.client.options.namespace,
    dataConverter,
    payloadCache: false,
  });
  const workflowId = randomUUID();
  const handle = await client.workflow.start(externalStorageEcho, { taskQueue, workflowId, args: [data] });
  t.deepEqual(await worker.runUntil(handle.result()), data);

  const workflowContext: SerializationContext = {
    type: 'workflow',
    namespace: t.context.env.client.options.namespace,
    workflowId,
  };
  const { events } = await t.context.env.client.workflow.getHandle(workflowId).fetchHistory();
  const startArg = events?.find((e) => e.workflowExecutionStartedEventAttributes)
    ?.workflowExecutionStartedEventAttributes?.input?.payloads?.[0];
  t.deepEqual(await codec.contextOf(t, startArg), workflowContext);
  const result = events?.find((e) => e.workflowExecutionCompletedEventAttributes)
    ?.workflowExecutionCompletedEventAttributes?.result?.payloads?.[0];
  t.deepEqual(await codec.contextOf(t, result), workflowContext);
});

test('the Worker encodes activity input and result references with the activity context', async (t) => {
  const { createWorker, taskQueue } = helpers(t);
  const codec = new ReferenceRecordingCodec();
  const externalStorage = new ExternalStorage({ drivers: [makeFakeDriver()], payloadSizeThreshold: 1024 });
  const dataConverter = { externalStorage, payloadCodecs: [codec] };
  const worker = await createWorker({ activities, dataConverter, payloadCache: false });
  const client = new Client({
    connection: t.context.env.connection,
    namespace: t.context.env.client.options.namespace,
    dataConverter,
    payloadCache: false,
  });

  const inputHandle = await client.workflow.start(externalStorageActivityInputOffload, {
    taskQueue,
    workflowId: randomUUID(),
    args: [4096],
  });
  const resultHandle = await client.workflow.start(externalStorageOffload, {
    taskQueue,
    workflowId: randomUUID(),
    args: [4096],
  });
  await worker.runUntil(Promise.all([inputHandle.result(), resultHandle.result()]));

  const activityContextOf = async (workflowId: string) => {
    const { events } = await t.context.env.client.workflow.getHandle(workflowId).fetchHistory();
    const scheduled = events?.find((e) => e.activityTaskScheduledEventAttributes)?.activityTaskScheduledEventAttributes;
    return {
      events,
      context: {
        type: 'activity',
        namespace: t.context.env.client.options.namespace,
        workflowId,
        activityId: scheduled?.activityId ?? undefined,
        isLocal: false,
      } satisfies SerializationContext,
    };
  };

  const input = await activityContextOf(inputHandle.workflowId);
  const inputArg = input.events?.find((e) => e.activityTaskScheduledEventAttributes)
    ?.activityTaskScheduledEventAttributes?.input?.payloads?.[0];
  t.like(await codec.contextOf(t, inputArg), input.context);

  const output = await activityContextOf(resultHandle.workflowId);
  const activityResult = output.events?.find((e) => e.activityTaskCompletedEventAttributes)
    ?.activityTaskCompletedEventAttributes?.result?.payloads?.[0];
  t.like(await codec.contextOf(t, activityResult), output.context);
});

/** Every payload in `history`, headers included. */
async function historyPayloads(history: temporal.api.history.v1.IHistory): Promise<Payload[]> {
  const payloads: Payload[] = [];
  await Promise.all(
    walkGetWorkflowExecutionHistoryResponse(
      { history },
      {
        transformPayload: async (payload) => {
          payloads.push(payload as Payload);
          return payload;
        },
        transformPayloads: async (batch) => {
          payloads.push(...(batch as Payload[]));
          return batch;
        },
        skipHeaders: false,
        skipSearchAttributes: true,
      },
      undefined
    )
  );
  return payloads;
}

test('the client and the Worker resolve the plain references that histories from before encoding hold', async (t) => {
  const { createWorker, runReplayHistory, taskQueue } = helpers(t);
  const codec = new ReferenceRecordingCodec();
  const externalStorage = new ExternalStorage({ drivers: [makeFakeDriver()], payloadSizeThreshold: 1024 });
  setExternalStorageReferenceEncoding(externalStorage, false);
  const dataConverter = { externalStorage, payloadCodecs: [codec] };
  const data = new Uint8Array(4096).fill(5);

  const worker = await createWorker({ activities, dataConverter, payloadCache: false });
  const client = new Client({
    connection: t.context.env.connection,
    namespace: t.context.env.client.options.namespace,
    dataConverter,
    payloadCache: false,
  });
  const handles = [
    await client.workflow.start(externalStorageEcho, { taskQueue, workflowId: randomUUID(), args: [data] }),
    await client.workflow.start(externalStorageActivityInputOffload, {
      taskQueue,
      workflowId: randomUUID(),
      args: [4096],
    }),
    await client.workflow.start(externalStorageOffload, { taskQueue, workflowId: randomUUID(), args: [4096] }),
    await client.workflow.start(externalStorageParentChildOffload, {
      taskQueue,
      workflowId: randomUUID(),
      args: [4096],
    }),
  ];
  const [echoed, ...lengths] = await worker.runUntil(Promise.all(handles.map((handle) => handle.result())));
  t.deepEqual(echoed, data);
  t.deepEqual(lengths, [4096, 4096, 4096]);

  for (const handle of handles) {
    const history = await handle.fetchHistory();
    const payloads = await historyPayloads(history);
    t.true(payloads.some(isReferencePayload), `${handle.workflowId} should hold a reference`);
    t.false(payloads.some(hasReferenceMarker), `${handle.workflowId} should hold only plain references`);
    await runReplayHistory({ dataConverter }, history);
  }
  t.is(codec.referenceContexts.size, 0, 'the codec should not encode a plain reference');
  t.is(codec.decodedReferences.length, 0, 'the codec should not decode a plain reference');
});
