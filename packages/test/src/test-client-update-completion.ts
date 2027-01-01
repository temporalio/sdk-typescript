import * as path from 'node:path';
import * as util from 'node:util';
import test from 'ava';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { Connection, WorkflowClient, WorkflowUpdateFailedError, WorkflowUpdateStage } from '@temporalio/client';
import { ApplicationFailure } from '@temporalio/common';
import type { PayloadCodec, SerializationContext } from '@temporalio/common';

const protoRoot = path.resolve(__dirname, '../../core-bridge/sdk-core/crates/protos/protos/api_upstream');
const descriptor = grpc.loadPackageDefinition(
  protoLoader.loadSync(path.join(protoRoot, 'temporal/api/workflowservice/v1/service.proto'), {
    includeDirs: [protoRoot],
  })
) as any;
const nexusContext = { endpoint: 'endpoint', service: 'service', operation: 'operation' };
const success = {
  success: { payloads: [{ metadata: { encoding: Buffer.from('json/plain') }, data: Buffer.from('"value"') }] },
};

type Scenario = { immediate?: boolean; failure?: boolean; explicitRun?: boolean };

async function setup(scenario: Scenario) {
  const polls: any[] = [];
  const updates: any[] = [];
  const contexts: (SerializationContext | undefined)[] = [];
  let interceptions = 0;
  const outcome = scenario.failure
    ? {
        failure: {
          message: 'update failed',
          applicationFailureInfo: { type: 'TestFailure', details: success.success },
        },
      }
    : success;
  const server = new grpc.Server();
  server.addService(descriptor.temporal.api.workflowservice.v1.WorkflowService.service, {
    updateWorkflowExecution(call: grpc.ServerUnaryCall<any, any>, callback: grpc.sendUnaryData<any>) {
      updates.push(call.request);
      callback(null, {
        stage: scenario.immediate ? 3 : 2,
        updateRef: {
          workflowExecution: { workflowId: 'workflow', runId: 'run-accepted' },
          updateId: call.request.request.meta.updateId,
        },
        ...(scenario.immediate ? { outcome, propagatedNexusSerializationContext: nexusContext } : {}),
      });
    },
    pollWorkflowExecutionUpdate(call: grpc.ServerUnaryCall<any, any>, callback: grpc.sendUnaryData<any>) {
      polls.push(call.request);
      if (call.request.updateRef.workflowExecution.runId !== 'run-accepted') {
        callback({ code: grpc.status.NOT_FOUND, message: 'latest execution has no update' });
        return;
      }
      callback(null, { outcome, propagatedNexusSerializationContext: nexusContext });
    },
  });
  const port = await util.promisify(server.bindAsync.bind(server))(
    '127.0.0.1:0',
    grpc.ServerCredentials.createInsecure()
  );
  const connection = Connection.lazy({ address: `127.0.0.1:${port}` });
  const codec: PayloadCodec = {
    async encode(payloads) {
      return payloads;
    },
    async decode(payloads, context) {
      contexts.push(context);
      return payloads;
    },
  };
  const client = new WorkflowClient({
    connection,
    dataConverter: { payloadCodecs: [codec] },
    interceptors: [
      {
        async startUpdate(input, next) {
          interceptions++;
          const output = await next(input);
          return { ...output, updateId: 'admitted-update' };
        },
      },
    ],
  });
  return {
    handle: client.getHandle('workflow', scenario.explicitRun ? 'run-accepted' : undefined),
    polls,
    updates,
    contexts,
    interceptions: () => interceptions,
    async close() {
      await connection.close();
      server.forceShutdown();
    },
  };
}

for (const scenario of [
  { name: 'reused workflow ID', options: {} },
  { name: 'explicit run handle', options: { explicitRun: true } },
  { name: 'immediate outcome', options: { immediate: true } },
  { name: 'failure outcome', options: { failure: true } },
] as const) {
  test(`executeUpdate uses the admitted execution and outcome: ${scenario.name}`, async (t) => {
    const mock = await setup(scenario.options);
    try {
      const result = mock.handle.executeUpdate('update', {
        updateId: 'requested-update',
        typeInfo: {
          outputType: {
            transferTypeConverter: {
              fromTransferType: (v: string) => `converted:${v}`,
              toTransferType: (v: string) => v,
            },
          },
        },
      });
      if ('failure' in scenario.options) {
        const error = await t.throwsAsync(result, { instanceOf: WorkflowUpdateFailedError });
        t.true(error?.cause instanceof ApplicationFailure);
        t.is(error?.cause?.message, 'update failed');
        t.deepEqual((error?.cause as ApplicationFailure | undefined)?.details, ['value']);
        t.deepEqual(mock.contexts, [{ type: 'nexus', ...nexusContext }]);
      } else {
        t.is(await result, 'converted:value');
        t.deepEqual(mock.contexts, [{ type: 'nexus', ...nexusContext }]);
      }
      t.is(mock.interceptions(), 1);
      t.is(mock.updates.length, 1);
      t.is(mock.updates[0].request.meta.updateId, 'requested-update');
      t.is(
        mock.updates[0].workflowExecution.runId || undefined,
        'explicitRun' in scenario.options ? 'run-accepted' : undefined
      );
      t.is(mock.polls.length, 'immediate' in scenario.options ? 0 : 1);
      if (mock.polls.length) {
        t.like(mock.polls[0], {
          updateRef: {
            workflowExecution: { workflowId: 'workflow', runId: 'run-accepted' },
            updateId: 'admitted-update',
          },
        });
      }
    } finally {
      await mock.close();
    }
  });
}

test('startUpdate at ACCEPTED returns before polling and its handle polls on result', async (t) => {
  const mock = await setup({});
  try {
    const handle = await mock.handle.startUpdate('update', { waitForStage: WorkflowUpdateStage.ACCEPTED });
    t.is(handle.workflowRunId, 'run-accepted');
    t.is(mock.polls.length, 0);
    t.is(await handle.result(), 'value');
    t.is(mock.polls.length, 1);
  } finally {
    await mock.close();
  }
});
