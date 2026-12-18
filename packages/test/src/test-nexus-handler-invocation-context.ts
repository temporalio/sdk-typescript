import test from 'ava';
import * as nexus from 'nexus-rpc';
import { defaultPayloadConverter } from '@temporalio/common';
import {
  cancellationSignal,
  operationInfo,
  TemporalOperationHandler,
  TemporalOperationResult,
} from '@temporalio/nexus';
import { generateWorkflowRunOperationToken } from '@temporalio/nexus/internal';
import { ENDPOINT, SERVICE, OPERATION, makeHandler } from './helpers-nexus-handler';

for (const method of ['start', 'cancel'] as const) {
  test(`Nexus ${method} cancellation accessor returns the Worker signal`, async (t) => {
    const abortController = new AbortController();
    const interceptorSignal = AbortSignal.abort();
    const requestId = 'original-request-id';
    const checkInfo = () => {
      const info = operationInfo();
      t.is(cancellationSignal(), abortController.signal);
      t.false('cancellationSignal' in info);
      const copy: ReturnType<typeof operationInfo> = { ...info };
      t.is(copy.requestId, method === 'start' ? requestId : undefined);
    };

    const service = nexus.service(SERVICE, { [OPERATION]: nexus.operation<void, void>() });
    const handler = nexus.serviceHandler(service, {
      [OPERATION]: new TemporalOperationHandler<void, void>({
        async start() {
          checkInfo();
          return TemporalOperationResult.sync(undefined);
        },
        async cancelWorkflowRun() {
          checkInfo();
        },
      }),
    });
    const worker = makeHandler(new Map([[SERVICE, handler]]), {
      abortController,
      headers: { 'x-test': 'interceptor-header' },
      interceptors: [
        () => ({
          inbound: {
            async startOperation(input, next) {
              t.is(input.ctx.headers['x-test'], 'interceptor-header');
              return next({ ...input, ctx: { ...input.ctx, abortSignal: interceptorSignal } });
            },
            async cancelOperation(input, next) {
              t.is(input.ctx.headers['x-test'], 'interceptor-header');
              return next({ ...input, ctx: { ...input.ctx, abortSignal: interceptorSignal } });
            },
          },
        }),
      ],
    });
    const completion = await worker.run({
      taskToken: worker.taskToken,
      request: {
        endpoint: ENDPOINT,
        ...(method === 'start'
          ? { startOperation: { service: SERVICE, operation: OPERATION, requestId } }
          : {
              cancelOperation: {
                service: SERVICE,
                operation: OPERATION,
                operationToken: generateWorkflowRunOperationToken('default', 'backing-workflow'),
              },
            }),
      },
    });
    if (method === 'start') {
      t.truthy(completion.completed?.startOperation?.syncSuccess);
    } else {
      t.truthy(completion.completed?.cancelOperation);
    }
    t.throws(operationInfo, { instanceOf: ReferenceError });
    t.throws(cancellationSignal, { instanceOf: ReferenceError });
  });
}

test('concurrent Nexus handlers keep their own request ID and cancellation signal', async (t) => {
  const invocations = [
    { requestId: 'opaque/request-1', abortController: new AbortController() },
    { requestId: 'opaque/request-2', abortController: new AbortController() },
  ];
  const earlyCancellation = new Error('the first task was already canceled');
  invocations[0].abortController.abort(earlyCancellation);

  let arrivals = 0;
  let release!: () => void;
  const bothRunning = new Promise<void>((resolve) => {
    release = resolve;
  });

  const service = nexus.service(SERVICE, { [OPERATION]: nexus.operation<number, void>() });
  const handler = nexus.serviceHandler(service, {
    [OPERATION]: new TemporalOperationHandler<number, void>({
      async start(_client, input) {
        if (++arrivals === invocations.length) release();
        await bothRunning;

        const expected = invocations[input];
        const info = operationInfo();
        t.is(info.requestId, expected.requestId);
        const signal = cancellationSignal();
        t.is(signal, expected.abortController.signal);
        if (input === 0) {
          t.throws(() => signal.throwIfAborted(), { is: earlyCancellation });
        } else {
          t.false(signal.aborted);
        }
        return TemporalOperationResult.sync(undefined);
      },
    }),
  });

  await Promise.all(
    invocations.map(async ({ requestId, abortController }, input) => {
      const worker = makeHandler(new Map([[SERVICE, handler]]), { abortController });
      const completion = await worker.run({
        taskToken: worker.taskToken,
        request: {
          endpoint: ENDPOINT,
          startOperation: {
            service: SERVICE,
            operation: OPERATION,
            requestId,
            payload: defaultPayloadConverter.toPayload(input),
          },
        },
      });
      t.truthy(completion.completed?.startOperation?.syncSuccess);
    })
  );
});
