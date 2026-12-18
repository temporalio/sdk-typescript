/**
 * Integration tests for payload cache metrics recorded by Workers and by clients on a `NativeConnection`.
 */
import { randomUUID } from 'node:crypto';
import { ExternalStorage } from '@temporalio/common';
import { InMemoryPayloadCache, MetricsBuffer, type BufferedMetricUpdate } from '@temporalio/worker';
import * as activities from './activities';
import { makeFakeDriver } from './extstore-fake-driver';
import { helpers, makeTestFunction } from './helpers-integration';
import { externalStorageOffload, externalStorageQueryable, finishSignal, getBlobQuery } from './workflows';

const buffer = new MetricsBuffer({ maxBufferSize: 10_000, useSecondsForDurations: false });

const test = makeTestFunction({
  workflowsPath: require.resolve('./workflows'),
  runtimeOpts: { telemetryOptions: { metrics: { buffer } } },
});

/** Payload cache lookup hits recorded since the previous call. */
function takeCacheHits(): BufferedMetricUpdate[] {
  return Array.from(buffer.retrieveUpdates()).filter((update) =>
    update.metric.name.endsWith('payload_cache_lookup_hit')
  );
}

test.serial('Worker task handling records payload cache hits tagged with namespace and taskQueue', async (t) => {
  const { createWorker, startWorkflow, taskQueue } = helpers(t);
  const externalStorage = new ExternalStorage({ drivers: [makeFakeDriver()], payloadSizeThreshold: 1024 });
  const worker = await createWorker({
    activities,
    dataConverter: { externalStorage },
    payloadCache: new InMemoryPayloadCache(),
  });
  takeCacheHits();

  const handle = await startWorkflow(externalStorageOffload, { args: [4096] });
  await worker.runUntil(handle.result());

  const hits = takeCacheHits();
  t.true(hits.length > 0);
  for (const hit of hits) {
    t.deepEqual(hit.attributes, { namespace: worker.options.namespace, taskQueue });
  }
});

test.serial('Worker.client records each payload cache hit once, tagged with namespace only', async (t) => {
  const { createWorker, taskQueue } = helpers(t);
  const externalStorage = new ExternalStorage({ drivers: [makeFakeDriver()], payloadSizeThreshold: 1024 });
  const worker = await createWorker({ dataConverter: { externalStorage }, payloadCache: new InMemoryPayloadCache() });
  const client = worker.client!;

  await worker.runUntil(async () => {
    const handle = await client.workflow.start(externalStorageQueryable, {
      taskQueue,
      workflowId: randomUUID(),
      args: [4096],
    });
    takeCacheHits();
    await handle.query(getBlobQuery);

    const hits = takeCacheHits();
    t.is(
      hits.reduce((sum, hit) => sum + hit.value, 0),
      1
    );
    t.deepEqual(hits[0].attributes, { namespace: worker.options.namespace });

    await handle.signal(finishSignal);
    await handle.result();
  });
});
