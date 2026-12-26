import { randomUUID } from 'crypto';
import type { ExecutionContext } from 'ava';
import test from 'ava';
import { WorkflowClient } from '@temporalio/client';
import { toPayloads } from '@temporalio/common';
import { coresdk } from '@temporalio/proto';
import { ProtoActivityResult } from '../protos/root';
import { protoActivity } from './activities';
import { cleanOptionalStackTrace } from './helpers';
import { defaultOptions, isolateFreeWorker } from './mock-native-worker';
import { messageInstance, payloadConverter } from './payload-converters/proto-payload-converter';
import { createTestWorkflowBundle, helpers, makeTestFunction } from './helpers-integration';
import * as workflows from './workflows';
import { protobufWorkflow } from './workflows/protobufs';
import { defaultHistoryReplay, type ReplayFactoryReference } from './helpers-history-corpus';

function compareCompletion(
  t: ExecutionContext,
  actual: coresdk.activity_result.IActivityExecutionResult | null | undefined,
  expected: coresdk.activity_result.IActivityExecutionResult
) {
  if (actual?.failed?.failure) {
    const { stackTrace, ...rest } = actual.failed.failure;
    actual = { failed: { failure: { stackTrace: cleanOptionalStackTrace(stackTrace), ...rest } } };
  }
  t.deepEqual(
    coresdk.activity_result.ActivityExecutionResult.create(actual ?? undefined).toJSON(),
    coresdk.activity_result.ActivityExecutionResult.create(expected).toJSON()
  );
}

const integrationTest = makeTestFunction({ workflowsPath: require.resolve('./workflows') });
const protobufReplay: ReplayFactoryReference = {
  module: 'packages/test/src/history-corpus/factories.ts',
  export: 'makeProtobufReplay',
};

integrationTest.history(protobufReplay, 'Client and Worker work with provided dataConverter', async (t) => {
  const { createWorker, taskQueue } = helpers(t);
  const dataConverter = { payloadConverterPath: require.resolve('./payload-converters/proto-payload-converter') };
  const workflowBundle = await createTestWorkflowBundle({
    workflowsPath: require.resolve('./workflows/protobufs'),
    payloadConverterPath: dataConverter.payloadConverterPath,
  });
  const worker = await createWorker({ dataConverter, workflowBundle, activities: { protoActivity } });
  const client = new WorkflowClient({
    connection: t.context.env.client.connection,
    namespace: t.context.env.client.options.namespace,
    dataConverter,
  });
  await worker.runUntil(async () => {
    const result = await client.execute(protobufWorkflow, {
      args: [messageInstance],
      workflowId: randomUUID(),
      taskQueue,
    });

    t.deepEqual(result, ProtoActivityResult.create({ sentence: `Proto is 1 years old.` }));
  });
});

integrationTest.history(
  defaultHistoryReplay,
  'fromPayload throws on Client when receiving result from client.execute()',
  async (t) => {
    const { createWorker, taskQueue } = helpers(t);
    const worker = await createWorker();

    const client = new WorkflowClient({
      connection: t.context.env.client.connection,
      namespace: t.context.env.client.options.namespace,
      dataConverter: {
        payloadConverterPath: require.resolve('./payload-converters/payload-converter-throws-from-payload'),
      },
    });
    await worker.runUntil(
      t.throwsAsync(
        client.execute(workflows.successString, {
          taskQueue,
          workflowId: randomUUID(),
        }),
        {
          instanceOf: Error,
          message: 'test fromPayload',
        }
      )
    );
  }
);

test('Worker throws on invalid payloadConverterPath', async (t) => {
  t.throws(
    () =>
      isolateFreeWorker({
        ...defaultOptions,
        dataConverter: { payloadConverterPath: './wrong-path' },
      }),
    {
      message: /Could not find a file at the specified payloadConverterPath/,
    }
  );

  t.throws(
    () =>
      isolateFreeWorker({
        ...defaultOptions,
        dataConverter: { payloadConverterPath: require.resolve('./payload-converters/payload-converter-no-export') },
      }),
    {
      message: /Module .* does not have a `payloadConverter` named export/,
    }
  );

  t.throws(
    () =>
      isolateFreeWorker({
        ...defaultOptions,
        dataConverter: { payloadConverterPath: require.resolve('./payload-converters/payload-converter-bad-export') },
      }),
    {
      message: /payloadConverter export at .* must be an object with toPayload and fromPayload methods/,
    }
  );

  t.throws(
    () =>
      isolateFreeWorker({
        ...defaultOptions,
        dataConverter: { failureConverterPath: require.resolve('./payload-converters/payload-converter-bad-export') },
      }),
    {
      message: /Module .* does not have a `failureConverter` named export/,
    }
  );

  t.throws(
    () =>
      isolateFreeWorker({
        ...defaultOptions,
        dataConverter: { failureConverterPath: require.resolve('./payload-converters/failure-converter-bad-export') },
      }),
    {
      message: /failureConverter export at .* must be an object with errorToFailure and failureToError methods/,
    }
  );
});

test('Worker with proto data converter runs an activity and reports completion', async (t) => {
  const worker = isolateFreeWorker({
    ...defaultOptions,
    dataConverter: { payloadConverterPath: require.resolve('./payload-converters/proto-payload-converter') },
  });

  await worker.runUntil(async () => {
    const taskToken = Buffer.from(randomUUID());
    const completion = await worker.native.runActivityTask({
      taskToken,
      start: {
        activityType: 'protoActivity',
        workflowExecution: { workflowId: 'wfid', runId: 'runId' },
        input: toPayloads(payloadConverter, messageInstance),
      },
    });
    compareCompletion(t, completion.result, {
      completed: { result: payloadConverter.toPayload(await protoActivity(messageInstance)) },
    });
  });
});
