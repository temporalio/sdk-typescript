import { promisify } from 'node:util';
import test from 'ava';
import * as grpc from '@grpc/grpc-js';
import { defaultPayloadConverter } from '@temporalio/common';
import { temporal } from '@temporalio/proto';
import { Connection } from '../connection';
import { WorkflowClient } from '../workflow-client';
import { WorkflowContinuedAsNewError } from '../errors';

import service = temporal.api.workflowservice.v1;

const prefix = '/temporal.api.workflowservice.v1.WorkflowService/';
const definition: grpc.ServiceDefinition = {
  startWorkflowExecution: {
    path: `${prefix}StartWorkflowExecution`,
    requestStream: false,
    responseStream: false,
    requestSerialize: (value: service.IStartWorkflowExecutionRequest) =>
      Buffer.from(service.StartWorkflowExecutionRequest.encode(value).finish()),
    requestDeserialize: (value: Buffer) => service.StartWorkflowExecutionRequest.decode(value),
    responseSerialize: (value: service.IStartWorkflowExecutionResponse) =>
      Buffer.from(service.StartWorkflowExecutionResponse.encode(value).finish()),
    responseDeserialize: (value: Buffer) => service.StartWorkflowExecutionResponse.decode(value),
  },
  getWorkflowExecutionHistory: {
    path: `${prefix}GetWorkflowExecutionHistory`,
    requestStream: false,
    responseStream: false,
    requestSerialize: (value: service.IGetWorkflowExecutionHistoryRequest) =>
      Buffer.from(service.GetWorkflowExecutionHistoryRequest.encode(value).finish()),
    requestDeserialize: (value: Buffer) => service.GetWorkflowExecutionHistoryRequest.decode(value),
    responseSerialize: (value: service.IGetWorkflowExecutionHistoryResponse) =>
      Buffer.from(service.GetWorkflowExecutionHistoryResponse.encode(value).finish()),
    responseDeserialize: (value: Buffer) => service.GetWorkflowExecutionHistoryResponse.decode(value),
  },
};

async function setup(reuse: boolean, continueAsNew: boolean) {
  const requests: Array<{ workflowId: string | null | undefined; runId: string | null | undefined }> = [];
  let latestRun = 'run-original';
  const server = new grpc.Server();
  server.addService(definition, {
    startWorkflowExecution(
      _call: grpc.ServerUnaryCall<service.IStartWorkflowExecutionRequest, service.IStartWorkflowExecutionResponse>,
      callback: grpc.sendUnaryData<service.IStartWorkflowExecutionResponse>
    ) {
      // Reuse the business ID before the client can poll history.
      latestRun = reuse ? 'run-newer' : 'run-original';
      callback(null, { runId: 'run-original' });
    },
    getWorkflowExecutionHistory(
      call: grpc.ServerUnaryCall<
        service.IGetWorkflowExecutionHistoryRequest,
        service.IGetWorkflowExecutionHistoryResponse
      >,
      callback: grpc.sendUnaryData<service.IGetWorkflowExecutionHistoryResponse>
    ) {
      requests.push({ workflowId: call.request.execution?.workflowId, runId: call.request.execution?.runId });
      const runId = call.request.execution?.runId || latestRun;
      const event =
        runId === 'run-original' && continueAsNew
          ? { workflowExecutionContinuedAsNewEventAttributes: { newExecutionRunId: 'run-successor' } }
          : {
              workflowExecutionCompletedEventAttributes: {
                result: { payloads: [defaultPayloadConverter.toPayload(runId)] },
              },
            };
      callback(null, { history: { events: [event] } });
    },
  });
  const port = await promisify(server.bindAsync.bind(server))('127.0.0.1:0', grpc.ServerCredentials.createInsecure());
  const connection = Connection.lazy({ address: `127.0.0.1:${port}` });
  return {
    client: new WorkflowClient({ connection }),
    requests,
    close: async () => {
      await connection.close();
      server.forceShutdown();
    },
  };
}

const workflowId = 'business-id';
const options = { workflowId, taskQueue: 'test' };

for (const reuse of [false, true]) {
  for (const continuation of [false, true]) {
    test(`execute and start().result() preserve run identity (reuse=${reuse}, continueAsNew=${continuation})`, async (t) => {
      const { client, requests, close } = await setup(reuse, continuation);
      t.teardown(close);
      const expected = continuation ? 'run-successor' : 'run-original';
      const expectedRequests = (continuation ? ['run-original', 'run-successor'] : ['run-original']).map((runId) => ({
        workflowId,
        runId,
      }));
      t.is(await client.execute('workflow', options), expected);
      t.deepEqual(requests.splice(0), expectedRequests);
      const handle = await client.start('workflow', options);
      t.is(await handle.result(), expected);
      t.deepEqual(requests.splice(0), expectedRequests);
      if (reuse) {
        t.is(await client.result(workflowId), 'run-newer');
        t.deepEqual(requests.splice(0), [{ workflowId, runId: '' }]);
      }
    });
  }
}

test('execute and start().result() honor followRuns=false', async (t) => {
  const { client, requests, close } = await setup(true, true);
  t.teardown(close);
  const error = await t.throwsAsync(client.execute('workflow', { ...options, followRuns: false }), {
    instanceOf: WorkflowContinuedAsNewError,
  });
  t.is(error?.newExecutionRunId, 'run-successor');
  t.deepEqual(requests.splice(0), [{ workflowId, runId: 'run-original' }]);
  const handle = await client.start('workflow', { ...options, followRuns: false });
  const handleError = await t.throwsAsync(handle.result(), { instanceOf: WorkflowContinuedAsNewError });
  t.is(handleError?.newExecutionRunId, 'run-successor');
  t.deepEqual(requests, [{ workflowId, runId: 'run-original' }]);
});
