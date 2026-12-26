import { randomUUID } from 'crypto';
import type { ExecutionContext } from 'ava';
import * as nexus from 'nexus-rpc';
import * as protoRoot from '@temporalio/proto';
import { temporal } from '@temporalio/proto';
import type { NexusOperationExecutionCount } from '@temporalio/client';
import {
  Client,
  NexusOperationAlreadyStartedError,
  NexusOperationFailureError,
  NexusOperationIdConflictPolicy,
  NexusOperationIdReusePolicy,
  type NexusClientInterceptor,
  type StartNexusOperationInput,
  type GetNexusOperationResultInput,
  type DescribeNexusOperationInput,
  type CancelNexusOperationInput,
  type TerminateNexusOperationInput,
  type ListNexusOperationsInput,
  type CountNexusOperationsInput,
} from '@temporalio/client';
import * as temporalnexus from '@temporalio/nexus';
import * as workflow from '@temporalio/workflow';
import type { SignalWithStartWorkflowRequest } from '@temporalio/workflow';
import { workflowService } from '@temporalio/workflow/internal';
import {
  CancelledFailure,
  TerminatedFailure,
  ApplicationFailure,
  SearchAttributeType,
  RawValue,
  ExternalStorage,
  type Payload,
  type PayloadCodec,
} from '@temporalio/common';
import { ExternalStorageRunner } from '@temporalio/common/internal/internal-non-workflow';
import { ProtobufBinaryPayloadConverter } from '@temporalio/common/protobufs';
import {
  SYSTEM_NEXUS_PAYLOAD_METADATA_KEY,
  SYSTEM_NEXUS_PAYLOAD_METADATA_VALUE,
} from '@temporalio/common/internal/internal-workflow';
import { generateWorkflowRunOperationToken } from '@temporalio/nexus/internal';
import type { Context } from './helpers-integration';
import { helpers, makeTestFunction } from './helpers-integration';
import { waitUntil } from './helpers';
import { testDriverOperationLimit, makeFakeDriver } from './extstore-fake-driver';
import { payloadConverter as stringManglingPayloadConverter } from './payload-converters/string-mangling-payload-converter';
import {
  assertOrder,
  assertReceipt,
  Order,
  orderTypeInfo,
  Receipt,
  receiptTypeInfo,
} from './workflows/type-info/models';

const { EventType } = temporal.api.enums.v1;

const maximalHistoryRecipe = {
  module: 'packages/test/src/history-corpus/factories-current.ts',
  export: 'makeCurrentRecipe16',
};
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
      ],
    },
  },
});

export const unblockEcho = workflow.defineUpdate<void, []>('unblockEcho');

export async function blockingEcho(input: string): Promise<string> {
  let unblocked = false;

  workflow.setHandler(unblockEcho, () => {
    unblocked = true;
  });

  await workflow.condition(() => unblocked);

  return input;
}

const testService = nexus.service('testService', {
  echo: nexus.operation<string, { value: string }>(),
  fail: nexus.operation<'application' | 'handler', string>(),
  blockingAsync: nexus.operation<{ echo: string; wfId?: string }, string>(),
});

const standaloneTypeInfoService = nexus.service('standaloneTypeInfoService', {
  convert: nexus.operation<Order, Receipt>({
    inputType: orderTypeInfo,
    outputType: receiptTypeInfo,
  }),
});

const standaloneTypeInfoServiceWithoutMetadata = nexus.service('standaloneTypeInfoService', {
  convert: nexus.operation<Order, Receipt>(),
});

// Creates a test handler and a promise that can be used to wait until the workflow
// started by blockingAsync has been started.
function makeTestHandler() {
  let markWorkflowStarted: () => void;
  const workflowStarted = new Promise<void>((resolve) => {
    markWorkflowStarted = resolve;
  });
  return {
    workflowStarted,
    handler: nexus.serviceHandler(testService, {
      async echo(_ctx, input) {
        return { value: input };
      },
      async fail(_ctx, input) {
        switch (input) {
          case 'application':
            throw ApplicationFailure.create({
              message: 'test-application-failure',
              nonRetryable: true,
            });
          case 'handler':
            throw new nexus.HandlerError(nexus.HandlerErrorType.INTERNAL, 'test-error', { retryableOverride: false });
        }
      },
      blockingAsync: new temporalnexus.WorkflowRunOperationHandler<{ echo: string; wfId?: string }, string>(
        async (ctx, input) => {
          const handle = await temporalnexus.startWorkflow(ctx, blockingEcho, {
            workflowId: input.wfId ?? randomUUID(),
            args: [input.echo],
          });
          markWorkflowStarted();
          return handle;
        }
      ),
    }),
  };
}

function makeStandaloneTypeInfoHandler() {
  return nexus.serviceHandler(standaloneTypeInfoService, {
    async convert(_ctx, input) {
      assertOrder(input);
      return new Receipt(input.id, input.totalCents + 1n);
    },
  });
}

function assertWorkflowCallbackLinksToNexusOperation(
  t: ExecutionContext<Context>,
  callbacks: temporal.api.workflow.v1.ICallbackInfo[] | null | undefined,
  namespace: string,
  operationId: string,
  operationRunId: string
): void {
  const nexusOperationLink = callbacks
    ?.flatMap((callbackInfo) => callbackInfo.callback?.links ?? [])
    .find((link) => link.nexusOperation?.operationId === operationId)?.nexusOperation;
  t.truthy(nexusOperationLink, 'expected workflow completion callback to link to the standalone Nexus operation');

  t.is(nexusOperationLink?.namespace, namespace);
  t.is(nexusOperationLink?.runId, operationRunId);
}

function assertOperationLinksToWorkflowStarted(
  t: ExecutionContext<Context>,
  links: temporal.api.common.v1.ILink[] | null | undefined,
  namespace: string,
  workflowId: string,
  workflowRunId: string
): void {
  const workflowLink = links?.find((link) => link.workflowEvent?.workflowId === workflowId)?.workflowEvent;
  t.truthy(workflowLink, 'expected Nexus operation to link to the started workflow');

  t.is(workflowLink?.namespace, namespace);
  t.is(workflowLink?.runId, workflowRunId);
  t.is(workflowLink?.eventRef?.eventType, EventType.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED);
}

test.history(maximalHistoryRecipe, 'start sync operation and get result', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const { handler } = makeTestHandler();
  const worker = await createWorker({ nexusServices: [handler] });

  await worker.runUntil(async () => {
    const svc = t.context.env.client.nexus.createServiceClient({ endpoint: endpointName, service: testService });
    const handle = await svc.startOperation(testService.operations.echo, 'hello', {
      id: 'op-' + randomUUID(),
      scheduleToCloseTimeout: '10s',
    });
    t.is(typeof handle.operationId, 'string');
    const result = await handle.result();
    t.is(result.value, 'hello');
  });
});

test('standalone Nexus worker decodes nested payloads in a marked System Nexus input', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  let decodedPayloadCount = 0;
  const codec: PayloadCodec = {
    async encode(payloads) {
      return payloads.map((payload) => ({ ...payload, data: payload.data?.map((byte) => byte + 1) }));
    },
    async decode(payloads) {
      t.true(payloads.every((payload) => payload.metadata?.[SYSTEM_NEXUS_PAYLOAD_METADATA_KEY] == null));
      decodedPayloadCount += payloads.length;
      return payloads.map((payload) => ({ ...payload, data: payload.data?.map((byte) => byte - 1) }));
    },
  };
  const encodedPayload = async (value: string): Promise<Payload> => {
    const payload = stringManglingPayloadConverter.toPayload(value);
    return (await codec.encode([payload]))[0]!;
  };
  const request = temporal.api.workflowservice.v1.SignalWithStartWorkflowExecutionRequest.create({
    workflowType: { name: 'test-workflow' },
    input: { payloads: [await encodedPayload('workflow-input')] },
    signalInput: { payloads: [await encodedPayload('signal-input')] },
    workflowId: 'target-workflow-id',
    taskQueue: { name: 'target-task-queue' },
    signalName: 'test-signal',
    namespace: t.context.env.client.options.namespace,
    workflowIdReusePolicy: temporal.api.enums.v1.WorkflowIdReusePolicy.WORKFLOW_ID_REUSE_POLICY_ALLOW_DUPLICATE,
  });
  const payload = new ProtobufBinaryPayloadConverter(protoRoot).toPayload(request)!;
  payload.metadata ??= {};
  payload.metadata[SYSTEM_NEXUS_PAYLOAD_METADATA_KEY] = SYSTEM_NEXUS_PAYLOAD_METADATA_VALUE;

  const standaloneSystemPayloadHandlerService = nexus.service('standaloneSystemPayloadService', {
    decode: nexus.operation<SignalWithStartWorkflowRequest, void>({
      inputType: workflowService.operations.signalWithStartWorkflow.inputType,
    }),
  });
  const worker = await createWorker({
    dataConverter: {
      payloadCodecs: [codec],
      payloadConverterPath: require.resolve('./payload-converters/string-mangling-payload-converter'),
    },
    nexusServices: [
      nexus.serviceHandler(standaloneSystemPayloadHandlerService, {
        async decode(_ctx, input) {
          t.is(input.workflow, 'test-workflow');
          t.deepEqual(input.args, ['workflow-input']);
          t.deepEqual(input.signalArgs, ['signal-input']);
          t.is(input.id, 'target-workflow-id');
          t.is(input.taskQueue, 'target-task-queue');
          t.is(input.signal, 'test-signal');
          t.is(input.namespace, t.context.env.client.options.namespace);
        },
      }),
    ],
  });

  await worker.runUntil(async () => {
    // Standalone clients do not run the workflow System Nexus encoder, so RawValue preserves the marked protobuf envelope.
    const standaloneSystemPayloadClientService = nexus.service('standaloneSystemPayloadService', {
      decode: nexus.operation<RawValue, void>(),
    });
    const service = t.context.env.client.nexus.createServiceClient({
      endpoint: endpointName,
      service: standaloneSystemPayloadClientService,
    });
    const result = await service.executeOperation('decode', RawValue.fromPayload(payload), {
      id: `system-payload-${randomUUID()}`,
      scheduleToCloseTimeout: '10s',
    });
    t.is(result, undefined);
  });
  t.is(decodedPayloadCount, 2);
});

test('standalone Nexus worker retrieves External Storage references nested in a marked System Nexus input', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const driver = makeFakeDriver();
  // Store the small nested payloads through a zero-threshold storage sharing the worker's driver, so the
  // worker itself does not offload its (empty) operation result.
  const offloadEverything = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 0 });
  const [inputReference, signalReference] = await new ExternalStorageRunner(offloadEverything, {
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
  }).store(
    [
      stringManglingPayloadConverter.toPayload('workflow-input'),
      stringManglingPayloadConverter.toPayload('signal-input'),
    ],
    { namespace: 'ns' }
  );
  const request = temporal.api.workflowservice.v1.SignalWithStartWorkflowExecutionRequest.create({
    workflowType: { name: 'test-workflow' },
    input: { payloads: [inputReference!] },
    signalInput: { payloads: [signalReference!] },
    workflowId: 'target-workflow-id',
    taskQueue: { name: 'target-task-queue' },
    signalName: 'test-signal',
    namespace: t.context.env.client.options.namespace,
    workflowIdReusePolicy: temporal.api.enums.v1.WorkflowIdReusePolicy.WORKFLOW_ID_REUSE_POLICY_ALLOW_DUPLICATE,
  });
  const payload = new ProtobufBinaryPayloadConverter(protoRoot).toPayload(request)!;
  payload.metadata ??= {};
  payload.metadata[SYSTEM_NEXUS_PAYLOAD_METADATA_KEY] = SYSTEM_NEXUS_PAYLOAD_METADATA_VALUE;

  const standaloneSystemPayloadHandlerService = nexus.service('standaloneSystemPayloadExtstoreService', {
    decode: nexus.operation<SignalWithStartWorkflowRequest, void>({
      inputType: workflowService.operations.signalWithStartWorkflow.inputType,
    }),
  });
  const worker = await createWorker({
    dataConverter: {
      externalStorage: new ExternalStorage({ drivers: [driver] }),
      payloadConverterPath: require.resolve('./payload-converters/string-mangling-payload-converter'),
    },
    nexusServices: [
      nexus.serviceHandler(standaloneSystemPayloadHandlerService, {
        async decode(_ctx, input) {
          t.deepEqual(input.args, ['workflow-input']);
          t.deepEqual(input.signalArgs, ['signal-input']);
        },
      }),
    ],
  });

  await worker.runUntil(async () => {
    // Standalone clients do not run the workflow System Nexus encoder, so RawValue preserves the marked protobuf envelope.
    const standaloneSystemPayloadClientService = nexus.service('standaloneSystemPayloadExtstoreService', {
      decode: nexus.operation<RawValue, void>(),
    });
    const service = t.context.env.client.nexus.createServiceClient({
      endpoint: endpointName,
      service: standaloneSystemPayloadClientService,
    });
    const result = await service.executeOperation('decode', RawValue.fromPayload(payload), {
      id: `system-payload-extstore-${randomUUID()}`,
      scheduleToCloseTimeout: '10s',
    });
    t.is(result, undefined);
  });
  t.true(driver.retrieveCalls.length > 0);
});

test.history(maximalHistoryRecipe, 'TypeInfo hydrates standalone start input and retained handle result', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const worker = await createWorker({ nexusServices: [makeStandaloneTypeInfoHandler()] });

  await worker.runUntil(async () => {
    const service = t.context.env.client.nexus.createServiceClient({
      endpoint: endpointName,
      service: standaloneTypeInfoService,
    });
    const handle = await service.startOperation(
      standaloneTypeInfoService.operations.convert,
      new Order('order-1', 41n),
      {
        id: `type-info-start-${randomUUID()}`,
        scheduleToCloseTimeout: '10s',
      }
    );
    const result = await handle.result();
    assertReceipt(result);
    t.is(result.summary(), 'order-1:42');
  });
});

test.history(
  maximalHistoryRecipe,
  'Detached standalone Nexus handles hydrate results using explicit and definition TypeInfo',
  async (t) => {
    const { createWorker, registerNexusEndpoint } = helpers(t);
    const { endpointName } = await registerNexusEndpoint();
    const worker = await createWorker({ nexusServices: [makeStandaloneTypeInfoHandler()] });

    await worker.runUntil(async () => {
      const client = t.context.env.client;
      const service = client.nexus.createServiceClient({ endpoint: endpointName, service: standaloneTypeInfoService });
      const id = `type-info-detached-${randomUUID()}`;
      const handle = await service.startOperation(
        standaloneTypeInfoService.operations.convert,
        new Order('order-1', 41n),
        { id, scheduleToCloseTimeout: '10s' }
      );

      const explicitHandle = client.nexus.getHandle<Receipt>(id, {
        runId: handle.runId,
        typeInfo: { outputType: receiptTypeInfo },
      });
      assertReceipt(await explicitHandle.result());

      const definitionHandle = client.nexus.getHandle(id, {
        operation: standaloneTypeInfoService.operations.convert,
        runId: handle.runId,
      });
      const definitionResult = await definitionHandle.result();
      assertReceipt(definitionResult);
      t.is(definitionResult.summary(), 'order-1:42');
    });
  }
);

test.history(
  maximalHistoryRecipe,
  'String standalone Nexus execute hydrates input and result using service TypeInfo',
  async (t) => {
    const { createWorker, registerNexusEndpoint } = helpers(t);
    const { endpointName } = await registerNexusEndpoint();
    const worker = await createWorker({ nexusServices: [makeStandaloneTypeInfoHandler()] });

    await worker.runUntil(async () => {
      const service = t.context.env.client.nexus.createServiceClient({
        endpoint: endpointName,
        service: standaloneTypeInfoService,
      });
      const result = await service.executeOperation('convert', new Order('order-1', 7n), {
        id: `type-info-execute-${randomUUID()}`,
        scheduleToCloseTimeout: '10s',
      });
      assertReceipt(result);
      t.is(result.summary(), 'order-1:8');
    });
  }
);

test('Standalone Nexus interceptors can supply operation TypeInfo', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const worker = await createWorker({ nexusServices: [makeStandaloneTypeInfoHandler()] });

  await worker.runUntil(async () => {
    let startInterceptorCalled = false;
    let resultInterceptorCalled = false;
    const interceptor: NexusClientInterceptor = {
      async startOperation(input, next) {
        startInterceptorCalled = true;
        return await next({ ...input, inputType: orderTypeInfo, outputType: receiptTypeInfo });
      },
      async getResult(input, next) {
        resultInterceptorCalled = true;
        return await next(input);
      },
    };
    const client = new Client({
      connection: t.context.env.connection,
      namespace: t.context.env.namespace,
      interceptors: { nexus: [interceptor] },
    });
    const service = client.nexus.createServiceClient({
      endpoint: endpointName,
      service: standaloneTypeInfoServiceWithoutMetadata,
    });

    const result = await service.executeOperation('convert', new Order('order-1', 7n), {
      id: `type-info-interceptor-${randomUUID()}`,
      scheduleToCloseTimeout: '10s',
    });
    assertReceipt(result);
    t.is(result.summary(), 'order-1:8');
    t.true(startInterceptorCalled);
    t.true(resultInterceptorCalled);
  });
});

test.history(maximalHistoryRecipe, 'start async operation and poll result', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const { handler, workflowStarted } = makeTestHandler();
  const worker = await createWorker({ nexusServices: [handler] });

  await worker.runUntil(async () => {
    const svc = t.context.env.client.nexus.createServiceClient({ endpoint: endpointName, service: testService });
    const id = randomUUID();
    const handle = await svc.startOperation(
      testService.operations.blockingAsync,
      { echo: 'async-hello', wfId: id },
      {
        id: `op-${id}`,
        scheduleToCloseTimeout: '10s',
      }
    );

    // wait for workflow to start
    await workflowStarted;

    // unblock workflow
    const wfHandle = t.context.env.client.workflow.getHandle(id);
    await wfHandle.executeUpdate(unblockEcho);

    const result = await handle.result();
    t.is(result, 'async-hello');

    const [workflowDesc, operationDesc] = await Promise.all([wfHandle.describe(), handle.describe()]);
    assertWorkflowCallbackLinksToNexusOperation(
      t,
      workflowDesc.raw.callbacks,
      t.context.env.client.options.namespace,
      operationDesc.operationId,
      operationDesc.runId
    );
    assertOperationLinksToWorkflowStarted(
      t,
      operationDesc.raw.links,
      t.context.env.client.options.namespace,
      wfHandle.workflowId,
      workflowDesc.runId
    );
  });
});

test.history(maximalHistoryRecipe, 'execute operation', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const { handler } = makeTestHandler();
  const worker = await createWorker({ nexusServices: [handler] });

  await worker.runUntil(async () => {
    const svc = t.context.env.client.nexus.createServiceClient({ endpoint: endpointName, service: testService });
    const result = await svc.executeOperation('echo', 'execute-test', {
      id: 'op-' + randomUUID(),
      scheduleToCloseTimeout: '10s',
    });
    t.is(result.value, 'execute-test');
  });
});

test.history(maximalHistoryRecipe, 'describe operation', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const { handler } = makeTestHandler();
  const worker = await createWorker({ nexusServices: [handler] });

  await worker.runUntil(async () => {
    const svc = t.context.env.client.nexus.createServiceClient({ endpoint: endpointName, service: testService });
    const handle = await svc.startOperation(testService.operations.echo, 'describe-test', {
      id: 'op-' + randomUUID(),
      scheduleToCloseTimeout: '10s',
      summary: 'test-summary',
    });
    const desc = await handle.describe();
    t.is(desc.operationId, handle.operationId);
    t.is(desc.endpoint, endpointName);
    t.is(desc.service, testService.name);
    t.is(desc.operation, 'echo');
    t.truthy(desc.scheduleTime);
    t.is(await desc.staticSummary(), 'test-summary');
  });
});

test.history(maximalHistoryRecipe, 'cancel operation', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const { handler } = makeTestHandler();
  const worker = await createWorker({ nexusServices: [handler] });

  await worker.runUntil(async () => {
    const svc = t.context.env.client.nexus.createServiceClient({ endpoint: endpointName, service: testService });
    const handle = await svc.startOperation(
      testService.operations.blockingAsync,
      { echo: 'cancel-test' },
      {
        id: 'op-' + randomUUID(),
        scheduleToCloseTimeout: '60s',
      }
    );
    await t.notThrowsAsync(handle.cancel('test cancellation'));
    const err = await t.throwsAsync(handle.result(), { instanceOf: NexusOperationFailureError });
    t.true(err?.cause instanceof CancelledFailure);
  });
});

test.history(maximalHistoryRecipe, 'terminate operation', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const { handler } = makeTestHandler();
  const worker = await createWorker({ nexusServices: [handler] });

  await worker.runUntil(async () => {
    const svc = t.context.env.client.nexus.createServiceClient({ endpoint: endpointName, service: testService });
    const handle = await svc.startOperation(
      testService.operations.blockingAsync,
      { echo: 'cancel-test' },
      {
        id: 'op-' + randomUUID(),
        scheduleToCloseTimeout: '60s',
      }
    );
    await t.notThrowsAsync(handle.terminate('test termination'));
    const err = await t.throwsAsync(handle.result(), { instanceOf: NexusOperationFailureError });
    t.true(err?.cause instanceof TerminatedFailure);
  });
});

test.history(maximalHistoryRecipe, 'count and list operations', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const { handler } = makeTestHandler();
  const worker = await createWorker({ nexusServices: [handler] });

  await worker.runUntil(async () => {
    const { client } = t.context.env;
    const svc = client.nexus.createServiceClient({ endpoint: endpointName, service: testService });
    const opIds: string[] = [];

    // Run 3 operations to completion
    await Promise.all(
      Array.from({ length: 3 }, async (_, i) => {
        const id = 'list-op-' + randomUUID();
        await svc.executeOperation(testService.operations.echo, `list-${i}`, {
          id,
          scheduleToCloseTimeout: '10s',
        });
        opIds.push(id);
      })
    );

    // Visibility has update delay, repeat query until the operation count is as expected.
    let groupedCount: NexusOperationExecutionCount = { count: 0, groups: [] };
    await waitUntil(async () => {
      groupedCount = await client.nexus.count(`Endpoint="${endpointName}" GROUP BY ExecutionStatus`);
      return groupedCount.count === 3;
    }, 10000);

    let groupTotal = 0;
    for (const group of groupedCount.groups) {
      // Groups should add up to the total count
      t.true(1 <= group.count && group.count <= groupedCount.count);
      groupTotal += group.count;
      t.true(groupTotal <= groupedCount.count);

      // All values should be of type keyword
      for (const value of group.groupValues) {
        t.is(value.type, SearchAttributeType.KEYWORD);
      }
    }
    t.is(groupTotal, groupedCount.count);

    const listed: string[] = [];
    for await (const op of client.nexus.list({ query: `Endpoint="${endpointName}"` })) {
      listed.push(op.operationId);
    }
    opIds.sort();
    listed.sort();
    t.deepEqual(listed, opIds);
  });
});

test.history(maximalHistoryRecipe, 'get handle by ID', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const { handler } = makeTestHandler();
  const worker = await createWorker({ nexusServices: [handler] });

  await worker.runUntil(async () => {
    const { client } = t.context.env;
    const svc = client.nexus.createServiceClient({ endpoint: endpointName, service: testService });
    const id = 'handle-op-' + randomUUID();
    const handle1 = await svc.startOperation(testService.operations.echo, 'handle-test', {
      id,
      scheduleToCloseTimeout: '10s',
    });
    const handle2 = client.nexus.getHandle<typeof testService.operations.echo>(id, { runId: handle1.runId });
    const result = await handle2.result();
    t.is(result.value, 'handle-test');

    // test that result() caches the value
    const secondResult = await handle2.result();
    t.is(result, secondResult);
  });
});

test.history(maximalHistoryRecipe, 'ID conflict policy USE_EXISTING returns existing run', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const { handler, workflowStarted } = makeTestHandler();
  const worker = await createWorker({ nexusServices: [handler] });

  await worker.runUntil(async () => {
    const svc = t.context.env.client.nexus.createServiceClient({ endpoint: endpointName, service: testService });
    const id = 'conflict-op-' + randomUUID();
    const wfId = `${id}-wf`;
    const h1 = await svc.startOperation(
      testService.operations.blockingAsync,
      { echo: 'first', wfId },
      {
        id,
        scheduleToCloseTimeout: '60s',
      }
    );
    const h2 = await svc.startOperation(
      testService.operations.blockingAsync,
      { echo: 'first', wfId },
      {
        id,
        scheduleToCloseTimeout: '60s',
        idConflictPolicy: NexusOperationIdConflictPolicy.USE_EXISTING,
      }
    );
    t.is(h1.operationId, h2.operationId);
    t.is(h1.runId, h2.runId);

    // wait for workflow to start
    await workflowStarted;

    // unblock workflow
    const wfHandle = t.context.env.client.workflow.getHandle(wfId);
    await wfHandle.executeUpdate(unblockEcho);

    // get result from both handles
    const h1Result = await h1.result();
    const h2Result = await h2.result();

    t.is(h1Result, 'first');
    t.is(h1Result, h2Result);
  });
});

test.history(
  maximalHistoryRecipe,
  'ID reuse policy REJECT_DUPLICATE after close throws AlreadyStartedError',
  async (t) => {
    const { createWorker, registerNexusEndpoint } = helpers(t);
    const { endpointName } = await registerNexusEndpoint();
    const { handler } = makeTestHandler();
    const worker = await createWorker({ nexusServices: [handler] });

    await worker.runUntil(async () => {
      const svc = t.context.env.client.nexus.createServiceClient({ endpoint: endpointName, service: testService });
      const id = 'reuse-op-' + randomUUID();
      const h1 = await svc.startOperation(testService.operations.echo, 'first', {
        id,
        scheduleToCloseTimeout: '10s',
      });
      await h1.result();
      await t.throwsAsync(
        svc.startOperation(testService.operations.echo, 'second', {
          id,
          scheduleToCloseTimeout: '10s',
          idReusePolicy: NexusOperationIdReusePolicy.REJECT_DUPLICATE,
        }),
        { instanceOf: NexusOperationAlreadyStartedError }
      );
    });
  }
);

test.history(maximalHistoryRecipe, 'failure propagation', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const { handler } = makeTestHandler();
  const worker = await createWorker({ nexusServices: [handler] });

  await worker.runUntil(async () => {
    const svc = t.context.env.client.nexus.createServiceClient({ endpoint: endpointName, service: testService });
    const err = await t.throwsAsync(
      svc.executeOperation(testService.operations.fail, 'application', {
        id: 'fail-op-' + randomUUID(),
        scheduleToCloseTimeout: '10s',
      }),
      { instanceOf: NexusOperationFailureError }
    );
    t.true(err?.cause instanceof nexus.HandlerError);
    t.true(err?.cause.cause instanceof ApplicationFailure);

    const handle = await svc.startOperation(testService.operations.fail, 'handler', {
      id: 'fail-op-' + randomUUID(),
      scheduleToCloseTimeout: '10s',
    });
    const handleErr = await t.throwsAsync(handle.result(), { instanceOf: NexusOperationFailureError });
    t.true(handleErr?.cause instanceof nexus.HandlerError);

    // test that result() caches the failure
    const secondHandleErr = await t.throwsAsync(handle.result(), { instanceOf: NexusOperationFailureError });
    t.is(handleErr, secondHandleErr);
  });
});

test('interceptor integration', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const { handler } = makeTestHandler();
  const worker = await createWorker({ nexusServices: [handler] });

  await worker.runUntil(async () => {
    const calls: string[] = [];
    const interceptor: NexusClientInterceptor = {
      async startOperation(input: StartNexusOperationInput, next) {
        calls.push('start');
        return await next(input);
      },
      async getResult(input: GetNexusOperationResultInput, next) {
        calls.push('getResult');
        return await next(input);
      },
      async describe(input: DescribeNexusOperationInput, next) {
        calls.push('describe');
        return await next(input);
      },
      async cancel(input: CancelNexusOperationInput, next) {
        calls.push('cancel');
        return await next(input);
      },
      async terminate(input: TerminateNexusOperationInput, next) {
        calls.push('terminate');
        return await next(input);
      },
      list(input: ListNexusOperationsInput, next) {
        calls.push('list');
        return next(input);
      },
      async count(input: CountNexusOperationsInput, next) {
        calls.push('count');
        return await next(input);
      },
    };

    const { env } = t.context;
    const client = new Client({
      connection: env.connection,
      namespace: env.namespace,
      interceptors: { nexus: [interceptor] },
    });
    const svc = client.nexus.createServiceClient({ endpoint: endpointName, service: testService });

    const id = 'interceptor-op-' + randomUUID();
    const handle = await svc.startOperation(testService.operations.echo, 'hello', {
      id,
      scheduleToCloseTimeout: '10s',
    });
    await handle.result();
    await handle.describe();

    const handle2 = await svc.startOperation(
      testService.operations.blockingAsync,
      { echo: 'hello-2' },
      {
        id: 'interceptor-op2-' + randomUUID(),
        scheduleToCloseTimeout: '60s',
      }
    );
    await handle2.cancel('interceptor test');

    const handle3 = await svc.startOperation(
      testService.operations.blockingAsync,
      { echo: 'hello-2' },
      {
        id: 'interceptor-op3-' + randomUUID(),
        scheduleToCloseTimeout: '60s',
      }
    );
    await handle3.terminate('interceptor test');
    for await (const _ of client.nexus.list({ query: `Endpoint="${endpointName}"` })) break;
    await client.nexus.count(`Endpoint="${endpointName}"`);

    t.true(calls.includes('start'), 'start called');
    t.true(calls.includes('getResult'), 'getResult called');
    t.true(calls.includes('describe'), 'describe called');
    t.true(calls.includes('cancel'), 'cancel called');
    t.true(calls.includes('terminate'), 'terminate called');
    t.true(calls.includes('list'), 'list called');
    t.true(calls.includes('count'), 'count called');
  });
});

test.history(maximalHistoryRecipe, 'WorkflowRunOperation workflow run has Nexus-Operation-Token Header', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const { handler, workflowStarted } = makeTestHandler();
  const worker = await createWorker({ nexusServices: [handler] });
  const { client } = t.context.env;

  await worker.runUntil(async () => {
    const svc = client.nexus.createServiceClient({ endpoint: endpointName, service: testService });
    const id = randomUUID();
    const handle = await svc.startOperation(
      testService.operations.blockingAsync,
      { echo: 'async-hello', wfId: id },
      {
        id: `op-${id}`,
        scheduleToCloseTimeout: '10s',
      }
    );

    // wait for workflow to start
    await workflowStarted;

    // unblock workflow
    const wfHandle = client.workflow.getHandle(id);
    await wfHandle.executeUpdate(unblockEcho);

    const result = await handle.result();
    t.is(result, 'async-hello');

    const desc = await wfHandle.describe();
    const opToken = desc.raw.callbacks?.[0].callback?.nexus?.header?.['nexus-operation-token'];
    t.is(opToken, generateWorkflowRunOperationToken(client.options.namespace, wfHandle.workflowId));
  });
});
