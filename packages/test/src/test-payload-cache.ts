import test, { type ExecutionContext } from 'ava';
import Long from 'long';
import type { MetricCounter, MetricMeter, MetricTags, Payload, PayloadCache } from '@temporalio/common';
import { ExternalStorage, METADATA_ENCODING_KEY, ValueError } from '@temporalio/common';
import {
  Client,
  Connection,
  type ConnectionLike,
  InternalConnectionLikeSymbol,
  WorkflowClient,
  type WorkflowClientOptions,
} from '@temporalio/client';
import {
  decodeReferencePayload,
  externalStorageClaimCacheKey,
  externalStorageRetrieveVisitOptions,
  externalStorageStoreVisitOptions,
  ExternalStorageRunner,
  InMemoryPayloadCache,
  type NamespacedPayloadCache,
  withPayloadCacheMetrics,
} from '@temporalio/common/internal/internal-non-workflow';
import { encode } from '@temporalio/common/encoding';
import { temporal } from '@temporalio/proto';
import { testDriverOperationLimit, makeFakeDriver } from './extstore-fake-driver';

const PayloadProto = temporal.api.common.v1.Payload;

/** A payload whose accounted size equals `bytes` exactly (no metadata). */
function payloadOfSize(bytes: number, fill = 0): Payload {
  return { data: new Uint8Array(bytes).fill(fill) };
}

/** A reference-worthy payload above the External Storage threshold used in these tests. */
function makePayload(bodyBytes: number, fill = 0): Payload {
  return {
    metadata: { [METADATA_ENCODING_KEY]: encode('binary/plain') },
    data: new Uint8Array(bodyBytes).fill(fill),
  };
}

function assertPayloadEqual(t: ExecutionContext, actual: Payload, expected: Payload): void {
  t.deepEqual(PayloadProto.encode(actual).finish(), PayloadProto.encode(expected).finish());
}

// InMemoryPayloadCache ////////////////////////////////////////////////////////////////////////////

test('InMemoryPayloadCache round-trips a stored payload', async (t) => {
  const cache = new InMemoryPayloadCache({ maxTotalBytes: 1000 });
  const p = payloadOfSize(10);
  t.true(await cache.set('k', p));
  assertPayloadEqual(t, (await cache.get('k'))!, p);
});

test('InMemoryPayloadCache resolves undefined on a miss', async (t) => {
  const cache = new InMemoryPayloadCache({ maxTotalBytes: 1000 });
  t.is(await cache.get('absent'), undefined);
});

test('InMemoryPayloadCache rejects an entry larger than its total budget', async (t) => {
  const fits = payloadOfSize(10);
  const cache = new InMemoryPayloadCache({ maxTotalBytes: PayloadProto.encode(fits).pos });
  t.true(await cache.set('fits', fits));
  t.false(await cache.set('toobig', payloadOfSize(11)));
  t.is(await cache.get('toobig'), undefined);
  t.truthy(await cache.get('fits'));
});

test('InMemoryPayloadCache evicts least-recently-used entries to stay under the byte budget', async (t) => {
  const payload = payloadOfSize(10);
  const cache = new InMemoryPayloadCache({ maxTotalBytes: PayloadProto.encode(payload).pos * 3 });
  await cache.set('a', payloadOfSize(10));
  await cache.set('b', payloadOfSize(10));
  await cache.set('c', payloadOfSize(10));
  await cache.set('d', payloadOfSize(10));
  t.is(await cache.get('a'), undefined);
  t.truthy(await cache.get('b'));
  t.truthy(await cache.get('c'));
  t.truthy(await cache.get('d'));
});

test('InMemoryPayloadCache.get promotes an entry to most-recently-used', async (t) => {
  const payload = payloadOfSize(10);
  const cache = new InMemoryPayloadCache({ maxTotalBytes: PayloadProto.encode(payload).pos * 3 });
  await cache.set('a', payloadOfSize(10));
  await cache.set('b', payloadOfSize(10));
  await cache.set('c', payloadOfSize(10));
  t.truthy(await cache.get('a')); // 'a' is now most-recently-used, 'b' is LRU
  await cache.set('d', payloadOfSize(10)); // evicts 'b', not 'a'
  t.truthy(await cache.get('a'));
  t.is(await cache.get('b'), undefined);
});

test('InMemoryPayloadCache.set on an existing key does not double-count bytes', async (t) => {
  const payloadA = payloadOfSize(10);
  const payloadB = payloadOfSize(2);
  const maxTotalBytes = PayloadProto.encode(payloadA).pos + PayloadProto.encode(payloadB).pos;
  const cache = new InMemoryPayloadCache({ maxTotalBytes });
  await cache.set('a', payloadA);
  await cache.set('a', payloadA);
  t.true(await cache.set('b', payloadB));
  t.truthy(await cache.get('a'));
  t.truthy(await cache.get('b'));
});

test('InMemoryPayloadCache does not share entry bytes with the caller that stored them', async (t) => {
  const cache = new InMemoryPayloadCache({ maxTotalBytes: 1000 });
  const original = { data: new Uint8Array([1, 2, 3]), metadata: { enc: new Uint8Array([9]) } };
  await cache.set('k', original);

  original.data[0] = 99;
  original.metadata.enc[0] = 99;

  const cached = (await cache.get('k'))!;
  t.is(cached.data![0], 1);
  t.is(cached.metadata!.enc![0], 9);
});

test('InMemoryPayloadCache does not share entry bytes with the caller that read them', async (t) => {
  const cache = new InMemoryPayloadCache({ maxTotalBytes: 1000 });
  await cache.set('k', { data: new Uint8Array([1, 2, 3]) });

  const first = (await cache.get('k'))!;
  first.data![0] = 99;

  const second = (await cache.get('k'))!;
  t.is(second.data![0], 1);
});

test('InMemoryPayloadCache clones the complete payload', async (t) => {
  const cache = new InMemoryPayloadCache({ maxTotalBytes: 1000 });
  const original: Payload = {
    data: new Uint8Array([1]),
    externalPayloads: [{ sizeBytes: Long.fromNumber(42) }],
  };
  await cache.set('k', original);

  original.externalPayloads![0]!.sizeBytes = Long.fromNumber(99);
  const first = (await cache.get('k'))!;
  t.true(Long.fromValue(first.externalPayloads![0]!.sizeBytes!).equals(42));

  first.externalPayloads![0]!.sizeBytes = Long.fromNumber(100);
  const second = (await cache.get('k'))!;
  t.true(Long.fromValue(second.externalPayloads![0]!.sizeBytes!).equals(42));
});

test('InMemoryPayloadCache does not retain the backing buffer of a partial view', async (t) => {
  const cache = new InMemoryPayloadCache({ maxTotalBytes: 1000 });
  const backing = new Uint8Array(100_000).fill(9);
  // What protobuf decoding hands us: a small window onto a much larger buffer.
  const view = backing.subarray(10, 30);
  t.is(view.buffer.byteLength, 100_000);

  await cache.set('k', { data: view });
  const cached = (await cache.get('k'))!;
  t.deepEqual(cached.data, view);
  t.true(cached.data!.buffer.byteLength < backing.buffer.byteLength);
});

test('InMemoryPayloadCache budgets a partial view by its own length, not its buffer', async (t) => {
  const backing = new Uint8Array(100_000);
  const payload = { data: backing.subarray(0, 10) };
  const cache = new InMemoryPayloadCache({ maxTotalBytes: PayloadProto.encode(payload).pos });
  t.true(await cache.set('k', { data: backing.subarray(0, 10) }));
});

test('InMemoryPayloadCache does not apply a per-entry fraction to the default budget', async (t) => {
  const cache = new InMemoryPayloadCache();
  t.true(await cache.set('fits', payloadOfSize(16 * 1024 * 1024)));
});

test('InMemoryPayloadCache bounds zero-byte entries by count', async (t) => {
  const cache = new InMemoryPayloadCache({ maxTotalBytes: 1000, maxEntries: 2 });
  await cache.set('a', {});
  await cache.set('b', {});
  await cache.set('c', {});

  t.is(await cache.get('a'), undefined);
  t.truthy(await cache.get('b'));
  t.truthy(await cache.get('c'));
});

for (const [name, value] of [
  ['maxTotalBytes', -1],
  ['maxTotalBytes', Number.NaN],
  ['maxTotalBytes', Number.POSITIVE_INFINITY],
  ['maxTotalBytes', 1.5],
  ['maxEntries', -1],
  ['maxEntries', Number.NaN],
  ['maxEntries', Number.POSITIVE_INFINITY],
  ['maxEntries', 1.5],
] as const) {
  test(`InMemoryPayloadCache rejects invalid ${name}: ${value}`, (t) => {
    t.throws(() => new InMemoryPayloadCache({ [name]: value }), { instanceOf: ValueError });
  });
}

test('externalStorageClaimCacheKey is independent of claim key insertion order', (t) => {
  const first = externalStorageClaimCacheKey('ns', 's3', { bucket: 'abc', key: '1' });
  const reordered = externalStorageClaimCacheKey('ns', 's3', { key: '1', bucket: 'abc' });

  t.is(
    externalStorageClaimCacheKey('my-ns', 'aws-s3', { bucket: 'abc', key: '1' }),
    'v0/temporal/extstore/5:my-ns6:aws-s36:bucket3:abc3:key1:1'
  );
  t.is(reordered, first);
  t.not(externalStorageClaimCacheKey('other-ns', 's3', { bucket: 'abc', key: '1' }), first);
  t.not(externalStorageClaimCacheKey('ns', 'gcs', { bucket: 'abc', key: '1' }), first);
  t.not(externalStorageClaimCacheKey('ns', 's3', { bucket: 'abc', key: '2' }), first);
  t.not(
    externalStorageClaimCacheKey('ns', 's3', { a: '1:b1:2' }),
    externalStorageClaimCacheKey('ns', 's3', { a: '1', b: '2' })
  );
  t.is(externalStorageClaimCacheKey('ns', 'd', { k: 'é' }), 'v0/temporal/extstore/2:ns1:d1:k2:é');
  t.is(
    externalStorageClaimCacheKey('ns', 'd', { '\uFF01': 'a', '\u{1D11E}': 'b' }),
    'v0/temporal/extstore/2:ns1:d3:！1:a4:𝄞1:b'
  );
});

// ExternalStorageRunner integration ///////////////////////////////////////////////////////////////

test('separate visits share a payload cache without sharing a runner', async (t) => {
  const driver = makeFakeDriver({ name: 's3' });
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 96 });
  const payloadCache = { cache: new InMemoryPayloadCache(), namespace: 'ns' };
  const original = makePayload(256, 7);

  const reference = await externalStorageStoreVisitOptions({
    namespace: 'ns',
    externalStorage,
    payloadCache,
    driverOperationLimit: testDriverOperationLimit(),
  }).transformPayload(original, undefined);
  const restored = await externalStorageRetrieveVisitOptions({
    externalStorage,
    payloadCache,
    driverOperationLimit: testDriverOperationLimit(),
  }).transformPayload(reference, undefined);

  assertPayloadEqual(t, restored, original);
  t.is(driver.retrieveCalls.length, 0);
});

function runnerWith(cache: PayloadCache | false) {
  const driver = makeFakeDriver({ name: 's3' });
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 96 });
  const payloadCache = cache && { cache, namespace: 'ns' };
  return {
    driver,
    externalStorage,
    runner: new ExternalStorageRunner(externalStorage, {
      payloadCache,
      driverOperationLimit: testDriverOperationLimit(),
    }),
  };
}

test('store populates the cache so a later retrieve skips the driver', async (t) => {
  const { driver, runner } = runnerWith(new InMemoryPayloadCache());
  const original = makePayload(256, 7);
  const [reference] = await runner.store([original], { namespace: 'ns' });

  const [restored] = await runner.retrieve([reference]);
  assertPayloadEqual(t, restored, original);
  t.is(driver.retrieveCalls.length, 0); // served from cache, driver never queried
});

test('a cold-cache retrieve falls back to the driver, then warms the cache', async (t) => {
  const { driver, runner } = runnerWith(new InMemoryPayloadCache());
  const [reference] = await runner.store([makePayload(256, 3)], { namespace: 'ns' });

  // Fresh runner with an empty cache: the store-side population did not reach it.
  const cold = new ExternalStorageRunner(new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 96 }), {
    payloadCache: { cache: new InMemoryPayloadCache(), namespace: 'ns' },
    driverOperationLimit: testDriverOperationLimit(),
  });
  await cold.retrieve([reference]);
  t.is(driver.retrieveCalls.length, 1); // miss -> one driver fetch

  await cold.retrieve([reference]);
  t.is(driver.retrieveCalls.length, 1); // now warm -> no second fetch
});

test('a mixed-cache retrieve only sends misses to the driver', async (t) => {
  const { driver, externalStorage } = runnerWith(false);
  const writer = new ExternalStorageRunner(externalStorage, {
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
  });
  const originalPayloads = [makePayload(256, 3), makePayload(256, 7)];
  const references = await writer.store(originalPayloads, { namespace: 'ns' });

  const cache = new InMemoryPayloadCache();
  const cachedReference = decodeReferencePayload(references[0]!);
  await cache.set(
    externalStorageClaimCacheKey('ns', cachedReference.driverName, cachedReference.claimData),
    originalPayloads[0]!
  );

  const reader = new ExternalStorageRunner(externalStorage, {
    payloadCache: { cache, namespace: 'ns' },
    driverOperationLimit: testDriverOperationLimit(),
  });
  const restoredPayloads = await reader.retrieve(references);

  for (const [index, payload] of restoredPayloads.entries()) {
    assertPayloadEqual(t, payload, originalPayloads[index]!);
  }
  t.is(driver.retrieveCalls.length, 1);
  t.is(driver.retrieveCalls[0]!.claims.length, 1);
});

test('a payload cached under one namespace is not found by a runner for another namespace', async (t) => {
  const driver = makeFakeDriver({ name: 's3' });
  const externalStorage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 96 });
  const cache = new InMemoryPayloadCache();
  const writer = new ExternalStorageRunner(externalStorage, {
    payloadCache: { cache, namespace: 'ns-a' },
    driverOperationLimit: testDriverOperationLimit(),
  });
  const reader = new ExternalStorageRunner(externalStorage, {
    payloadCache: { cache, namespace: 'ns-b' },
    driverOperationLimit: testDriverOperationLimit(),
  });
  const original = makePayload(256, 7);
  const [reference] = await writer.store([original], { namespace: 'ns-a' });

  const [restored] = await reader.retrieve([reference]);
  assertPayloadEqual(t, restored, original);
  t.is(driver.retrieveCalls.length, 1);
});

test('with no cache, every retrieve queries the driver', async (t) => {
  const { driver, runner } = runnerWith(false);
  const [reference] = await runner.store([makePayload(256)], { namespace: 'ns' });

  await runner.retrieve([reference]);
  await runner.retrieve([reference]);
  t.is(driver.retrieveCalls.length, 2);
});

test('a cache that fails on get is treated as a miss', async (t) => {
  const failing: PayloadCache = {
    get: () => Promise.reject(new Error('cache backend down')),
    set: () => Promise.resolve(true),
  };
  const { driver, runner } = runnerWith(failing);
  const [reference] = await runner.store([makePayload(256, 5)], { namespace: 'ns' });

  const [restored] = await runner.retrieve([reference]);
  t.deepEqual(restored, makePayload(256, 5)); // fell through to the driver, correct bytes
  t.is(driver.retrieveCalls.length, 1);
});

test('a cache that fails on set neither blocks nor fails the store', async (t) => {
  const failing: PayloadCache = {
    get: () => Promise.resolve(undefined),
    set: () => Promise.reject(new Error('cache backend down')),
  };
  const { runner } = runnerWith(failing);

  const stored = await runner.store([makePayload(256)], { namespace: 'ns' });
  t.truthy(stored[0]);
});

test('a cache that never settles on set does not delay the store', async (t) => {
  const neverSettles: PayloadCache = {
    get: () => Promise.resolve(undefined),
    set: () => new Promise(() => {}),
  };
  const { runner } = runnerWith(neverSettles);

  // Populating the cache is an optimization for later reads; awaiting it here would hang the store.
  const [reference] = await runner.store([makePayload(256)], { namespace: 'ns' });
  t.truthy(reference);
});

test('withPayloadCacheMetrics records cache outcomes without changing the cache contract', async (t) => {
  const records = new Map<string, { value: number; tags?: MetricTags }[]>();
  const meter: MetricMeter = {
    createCounter(name): MetricCounter {
      const counterRecords: { value: number; tags?: MetricTags }[] = [];
      records.set(name, counterRecords);
      const counter: MetricCounter = {
        name,
        kind: 'counter',
        valueType: 'int',
        add(value, tags) {
          counterRecords.push({ value, tags });
        },
        withTags() {
          return counter;
        },
      };
      return counter;
    },
    createHistogram() {
      throw new Error('Not implemented');
    },
    createGauge() {
      throw new Error('Not implemented');
    },
    withTags() {
      return this;
    },
  };
  const payload = payloadOfSize(10);
  const cache = withPayloadCacheMetrics(
    new InMemoryPayloadCache({ maxTotalBytes: PayloadProto.encode(payload).pos }),
    meter
  );

  await cache.set('hit', payload);
  await cache.get('hit');
  await cache.set('too-big', payloadOfSize(11));

  t.deepEqual(records.get('payload_cache_lookup_hit'), [{ value: 1, tags: undefined }]);
  t.deepEqual(records.get('payload_cache_lookup_hit_bytes'), [
    { value: PayloadProto.encode(payload).pos, tags: undefined },
  ]);
  t.deepEqual(records.get('payload_cache_rejection'), [{ value: 1, tags: { reason: 'declined' } }]);
});

test('Client shares a custom payload cache across subclients', (t) => {
  const payloadCache: PayloadCache = {
    get: () => Promise.resolve(undefined),
    set: () => Promise.resolve(true),
  };
  const client = new Client({ payloadCache });

  t.is(client.options.payloadCache, payloadCache);
  t.is(client.workflow.options.payloadCache, payloadCache);
  t.is(client.activity.options.payloadCache, payloadCache);
  t.is(client.schedule.options.payloadCache, payloadCache);
  t.is(client.taskQueue.options.payloadCache, payloadCache);
  t.is(client.nexus.options.payloadCache, payloadCache);
});

test('standalone clients have no payload cache by default or when disabled', (t) => {
  t.is(new WorkflowClient().options.payloadCache, false);
  t.is(new WorkflowClient({ payloadCache: false }).options.payloadCache, false);
});

test("a client rebuilt from another client's options keeps its payload cache setting", (t) => {
  const disabled = new WorkflowClient({ payloadCache: false });
  t.is(new WorkflowClient(disabled.options).options.payloadCache, false);

  const enabled = new WorkflowClient({ payloadCache: new InMemoryPayloadCache() });
  t.is(new WorkflowClient(enabled.options).options.payloadCache, enabled.options.payloadCache);
});

test('Client disables the payload cache across subclients', (t) => {
  const client = new Client({ payloadCache: false });

  t.is(client.options.payloadCache, false);
  t.is(client.workflow.options.payloadCache, false);
  t.is(client.activity.options.payloadCache, false);
  t.is(client.schedule.options.payloadCache, false);
  t.is(client.taskQueue.options.payloadCache, false);
  t.is(client.nexus.options.payloadCache, false);
});

/** A meter that records every counter update along with its composed tags. */
function recordingMeter(records: { name: string; value: number; tags: MetricTags }[], baseTags: MetricTags = {}) {
  const meter: MetricMeter = {
    createCounter(name): MetricCounter {
      const counter = (counterTags: MetricTags): MetricCounter => ({
        name,
        kind: 'counter',
        valueType: 'int',
        add(value, tags) {
          records.push({ name, value, tags: { ...baseTags, ...counterTags, ...tags } });
        },
        withTags(tags) {
          return counter({ ...counterTags, ...tags });
        },
      });
      return counter({});
    },
    createHistogram() {
      throw new Error('Not implemented');
    },
    createGauge() {
      throw new Error('Not implemented');
    },
    withTags(tags) {
      return recordingMeter(records, { ...baseTags, ...tags });
    },
  };
  return meter;
}

function connectionWithMeter(metricMeter: MetricMeter): ConnectionLike {
  const connection = Connection.lazy();
  Object.defineProperty(connection, InternalConnectionLikeSymbol, { value: { metricMeter } });
  return connection;
}

/** Exposes the payload cache a {@link WorkflowClient} uses for its operations. */
class PayloadCacheProbeClient extends WorkflowClient {
  constructor(options: WorkflowClientOptions) {
    super(options);
  }

  get operationPayloadCache(): NamespacedPayloadCache | false {
    return this.payloadCache;
  }
}

test("a client records payload cache metrics with its connection's meter, tagged with namespace", async (t) => {
  const records: { name: string; value: number; tags: MetricTags }[] = [];
  const payload = payloadOfSize(10);
  const client = new PayloadCacheProbeClient({
    connection: connectionWithMeter(recordingMeter(records)),
    namespace: 'my-namespace',
    payloadCache: new InMemoryPayloadCache({ maxTotalBytes: PayloadProto.encode(payload).pos }),
  });
  const { cache, namespace } = client.operationPayloadCache as NamespacedPayloadCache;

  t.is(namespace, 'my-namespace');
  await cache.set('hit', payload);
  await cache.get('hit');
  await cache.set('too-big', payloadOfSize(11));

  t.deepEqual(records, [
    { name: 'payload_cache_lookup_hit', value: 1, tags: { namespace: 'my-namespace' } },
    {
      name: 'payload_cache_lookup_hit_bytes',
      value: PayloadProto.encode(payload).pos,
      tags: { namespace: 'my-namespace' },
    },
    { name: 'payload_cache_rejection', value: 1, tags: { namespace: 'my-namespace', reason: 'declined' } },
  ]);
});

test('a client on a connection without a meter still caches payloads', async (t) => {
  const payloadCache = new InMemoryPayloadCache();
  const client = new PayloadCacheProbeClient({ connection: Connection.lazy(), payloadCache });
  const { cache } = client.operationPayloadCache as NamespacedPayloadCache;
  const payload = payloadOfSize(10);

  t.is(client.options.payloadCache, payloadCache);
  t.true(await cache.set('key', payload));
  assertPayloadEqual(t, (await cache.get('key'))!, payload);
});

test("a client rebuilt from another client's options records each lookup once", async (t) => {
  const records: { name: string; value: number; tags: MetricTags }[] = [];
  const connection = connectionWithMeter(recordingMeter(records));
  const client = new Client({ connection, payloadCache: new InMemoryPayloadCache() });
  const rebuilt = new PayloadCacheProbeClient({ ...client.workflow.options, connection });
  const { cache } = rebuilt.operationPayloadCache as NamespacedPayloadCache;

  await cache.set('hit', payloadOfSize(10));
  await cache.get('hit');

  t.deepEqual(
    records.filter(({ name }) => name === 'payload_cache_lookup_hit'),
    [{ name: 'payload_cache_lookup_hit', value: 1, tags: { namespace: 'default' } }]
  );
});
