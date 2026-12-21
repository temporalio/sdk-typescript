import * as grpc from '@grpc/grpc-js';
import test from 'ava';
import { AsyncCompletionClient } from '../async-completion-client';
import { Connection } from '../connection';
import { ActivityCompletionError, isGrpcCancelledError, isGrpcDeadlineError } from '../errors';

function makeGrpcServiceError(code: grpc.status, details: string): grpc.ServiceError {
  return Object.assign(new Error(details), {
    code,
    details,
    metadata: new grpc.Metadata(),
  });
}

test('AsyncCompletionClient preserves gRPC error cause on ActivityCompletionError', async (t) => {
  const cases = [
    {
      code: grpc.status.DEADLINE_EXCEEDED,
      details: 'Deadline exceeded',
      check: isGrpcDeadlineError,
    },
    {
      code: grpc.status.CANCELLED,
      details: 'Cancelled',
      check: isGrpcCancelledError,
    },
  ];

  for (const { code, details, check } of cases) {
    const connection = Connection.lazy();
    t.teardown(() => connection.close());

    const grpcErr = makeGrpcServiceError(code, details);
    connection.workflowService.respondActivityTaskCompleted = Object.assign(async () => {
      throw grpcErr;
    }, connection.workflowService.respondActivityTaskCompleted);

    const client = new AsyncCompletionClient({ connection });
    const err = await t.throwsAsync(() => client.complete(new Uint8Array([1]), 'ok'), {
      instanceOf: ActivityCompletionError,
      message: details,
    });
    t.is(err?.cause, grpcErr);
    t.true(check(err));
  }
});
