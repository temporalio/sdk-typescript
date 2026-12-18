import test from 'ava';
import {
  ExternalStorageDriverError,
  ExternalStorageDriverSelectorError,
  ExternalStorageReferenceError,
  ExternalStorageUnregisteredDriverError,
  ExternalStorage,
  METADATA_ENCODING_KEY,
  StorageDriverClaim,
  type Logger,
  type Payload,
  type StorageDriverSelectContext,
  type StorageDriverTargetInfo,
} from '@temporalio/common';
import {
  ExternalStorageMetricsAccumulator,
  ExternalStorageRunner,
  isReferencePayload,
  newDriverOperationLimit,
} from '@temporalio/common/internal/internal-non-workflow';
import { encode } from '@temporalio/common/encoding';
import { testDriverOperationLimit, makeFakeDriver, type FakeDriver } from './extstore-fake-driver';

/** Build a Payload whose proto-encoded size is at least `bodyBytes`. */
function makePayload(bodyBytes: number): Payload {
  return {
    metadata: { [METADATA_ENCODING_KEY]: encode('binary/plain') },
    data: new Uint8Array(bodyBytes),
  };
}

test('store leaves payloads inline when below the threshold', async (t) => {
  const driver = makeFakeDriver({ name: 's3' });
  const runner = new ExternalStorageRunner(new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 1024 }), {
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
  });
  const smallPayload = makePayload(8);

  const result = await runner.store([smallPayload], { namespace: 'ns' });

  t.is(driver.storeCalls.length, 0);
  t.deepEqual(result, [smallPayload]);
});

test('store offloads payloads above the threshold', async (t) => {
  const driver = makeFakeDriver({ name: 's3' });
  const runner = new ExternalStorageRunner(new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 32 }), {
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
  });
  const bigPayload = makePayload(128);

  const result = await runner.store([bigPayload], { namespace: 'ns' });

  t.is(driver.storeCalls.length, 1);
  t.is(driver.storeCalls[0]!.payloads.length, 1);
  t.true(isReferencePayload(result[0]!));
});

test('store with payloadSizeThreshold=0 stores every payload', async (t) => {
  const driver = makeFakeDriver({ name: 's3' });
  const runner = new ExternalStorageRunner(new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 0 }), {
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
  });
  const tinyPayload = makePayload(0);

  const result = await runner.store([tinyPayload, tinyPayload], { namespace: 'ns' });

  t.is(driver.storeCalls.length, 1);
  t.is(driver.storeCalls[0]!.payloads.length, 2);
  t.true(isReferencePayload(result[0]!));
  t.true(isReferencePayload(result[1]!));
});

// make sure store doesn't do unexpected batching or delayed delivery of payloads
test('store batches all payloads in a single store request', async (t) => {
  const driver = makeFakeDriver({ name: 's3' });
  const runner = new ExternalStorageRunner(new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 0 }), {
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
  });
  const payloadA = makePayload(2);
  const payloadB = makePayload(3);

  await runner.store([payloadA, payloadB], { namespace: 'ns' });
  t.is(driver.storeCalls.length, 1);
  await runner.store([payloadA], { namespace: 'ns' });
  await runner.store([payloadB], { namespace: 'ns' });
  t.is(driver.storeCalls.length, 3);
});

test('store selector routes to the chosen driver and groups by name', async (t) => {
  const driverA = makeFakeDriver({ name: 'a' });
  const driverB = makeFakeDriver({ name: 'b' });
  const runner = new ExternalStorageRunner(
    new ExternalStorage({
      drivers: [driverA, driverB],
      payloadSizeThreshold: 0,
      driverSelector: (_, p) => (p.data!.length % 2 === 0 ? driverA : driverB),
    }),
    { payloadCache: false, driverOperationLimit: testDriverOperationLimit() }
  );
  const evenPayloadA = makePayload(2);
  const oddPayload = makePayload(3);
  const evenPayloadB = makePayload(4);

  await runner.store([evenPayloadA, oddPayload, evenPayloadB], { namespace: 'ns' });

  t.is(driverA.storeCalls[0]!.payloads.length, 2); // evenPayloadA, evenPayloadB
  t.is(driverB.storeCalls[0]!.payloads.length, 1); // oddPayload
});

test('store selector returning null leaves the payload inline', async (t) => {
  const driver = makeFakeDriver({ name: 's3' });
  const runner = new ExternalStorageRunner(
    new ExternalStorage({
      drivers: [driver],
      payloadSizeThreshold: 0,
      driverSelector: () => null,
    }),
    { payloadCache: false, driverOperationLimit: testDriverOperationLimit() }
  );

  const originalPayload = makePayload(64);
  const result = await runner.store([originalPayload], { namespace: 'ns' });

  t.is(driver.storeCalls.length, 0);
  t.deepEqual(result, [originalPayload]);
});

test('store throws ExternalStorageUnregisteredDriverError when selector returns an unregistered driver', async (t) => {
  const registeredDriver = makeFakeDriver({ name: 'a' });
  const strangerDriver = makeFakeDriver({ name: 'a' }); // same name, different identity
  const runner = new ExternalStorageRunner(
    new ExternalStorage({
      drivers: [registeredDriver],
      payloadSizeThreshold: 0,
      driverSelector: () => strangerDriver,
    }),
    { payloadCache: false, driverOperationLimit: testDriverOperationLimit() }
  );

  await t.throwsAsync(() => runner.store([makePayload(1)], { namespace: 'ns' }), {
    instanceOf: ExternalStorageUnregisteredDriverError,
  });
});

test('store wraps driver errors in ExternalStorageDriverError', async (t) => {
  const boom = new Error('disk full');
  const driver = makeFakeDriver({ name: 's3', onStore: () => Promise.reject(boom) });
  const runner = new ExternalStorageRunner(new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 0 }), {
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
  });

  const err = await t.throwsAsync(() => runner.store([makePayload(1)], { namespace: 'ns' }), {
    instanceOf: ExternalStorageDriverError,
  });
  t.is(err?.cause, boom);
});

test('store wraps driver selector errors in ExternalStorageDriverSelectorError', async (t) => {
  const boom = new Error('no bucket for this payload');
  const driver = makeFakeDriver({ name: 's3' });
  const runner = new ExternalStorageRunner(
    new ExternalStorage({
      drivers: [driver],
      payloadSizeThreshold: 0,
      driverSelector: () => {
        throw boom;
      },
    }),
    { payloadCache: false, driverOperationLimit: testDriverOperationLimit() }
  );

  const err = await t.throwsAsync(() => runner.store([makePayload(1)], { namespace: 'ns' }), {
    instanceOf: ExternalStorageDriverSelectorError,
  });
  t.is(err?.cause, boom);
});

test('store raises ExternalStorageReferenceError on claim arity mismatch', async (t) => {
  const driver = makeFakeDriver({ name: 's3', onStore: () => [] });
  const runner = new ExternalStorageRunner(new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 0 }), {
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
  });

  await t.throwsAsync(() => runner.store([makePayload(1)], { namespace: 'ns' }), {
    instanceOf: ExternalStorageReferenceError,
  });
});

test('store aborts sibling drivers on first failure', async (t) => {
  let driverBAborted = false;
  const driverA = makeFakeDriver({ name: 'a', onStore: () => Promise.reject(new Error('boom')) });
  const driverB = makeFakeDriver({
    name: 'b',
    onStore: (payloads) =>
      new Promise((resolve, reject) => {
        const ctxAbort = driverB.storeCalls[driverB.storeCalls.length - 1]!.context.abortSignal!;
        ctxAbort.addEventListener('abort', () => {
          driverBAborted = true;
          reject(new Error('aborted'));
        });
        // never resolves on its own; only the abort path settles it
        void payloads;
        void resolve;
      }),
  });
  const runner = new ExternalStorageRunner(
    new ExternalStorage({
      drivers: [driverA, driverB],
      payloadSizeThreshold: 0,
      driverSelector: (_ctx, p) => (p.data!.length === 1 ? driverA : driverB),
    }),
    { payloadCache: false, driverOperationLimit: testDriverOperationLimit() }
  );

  await t.throwsAsync(() => runner.store([makePayload(1), makePayload(2)], { namespace: 'ns' }));
  t.true(driverBAborted);
});

test('selector and driver receive the store target and the ambient namespace', async (t) => {
  const driver = makeFakeDriver({ name: 's3' });
  const seen: StorageDriverSelectContext[] = [];
  const target: StorageDriverTargetInfo = { kind: 'workflow', namespace: 'ns', id: 'wf-id', type: 'MyWorkflow' };
  const runner = new ExternalStorageRunner(
    new ExternalStorage({
      drivers: [driver],
      payloadSizeThreshold: 0,
      driverSelector: (ctx) => {
        seen.push(ctx);
        return driver;
      },
    }),
    { payloadCache: false, driverOperationLimit: testDriverOperationLimit() }
  );

  await runner.store([makePayload(8)], { namespace: 'worker-ns', target });

  t.is(seen.length, 1);
  t.deepEqual(seen[0]!.target, target);
  t.is(seen[0]!.namespace, 'worker-ns');
  t.deepEqual(driver.storeCalls[0]!.context.target, target);
  t.is(driver.storeCalls[0]!.context.namespace, 'worker-ns');
  t.not(seen[0] as unknown, driver.storeCalls[0]!.context as unknown);
});

test('store/retrieve round-trip preserves order across drivers', async (t) => {
  const driverA = makeFakeDriver({ name: 'a' });
  const driverB = makeFakeDriver({ name: 'b' });
  const runner = new ExternalStorageRunner(
    new ExternalStorage({
      drivers: [driverA, driverB],
      payloadSizeThreshold: 0,
      driverSelector: (_, p) => (p.data!.length % 2 === 0 ? driverA : driverB),
    }),
    { payloadCache: false, driverOperationLimit: testDriverOperationLimit() }
  );

  const inputPayloads = [makePayload(2), makePayload(3), makePayload(4), makePayload(5)];
  const storedPayloads = await runner.store(inputPayloads, { namespace: 'ns' });
  t.true(storedPayloads.every(isReferencePayload));

  const retrievedPayloads = await runner.retrieve(storedPayloads);
  t.deepEqual(retrievedPayloads, inputPayloads);
});

test('store and retrieve report the same total size', async (t) => {
  const driver = makeFakeDriver({ name: 's3' });
  const storage = new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 0 });

  const uploadMetrics = new ExternalStorageMetricsAccumulator();
  const storedPayloads = await new ExternalStorageRunner(storage, {
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
  }).store([makePayload(64), makePayload(128)], {
    namespace: 'ns',
    metrics: uploadMetrics,
  });

  const downloadMetrics = new ExternalStorageMetricsAccumulator();
  await new ExternalStorageRunner(storage, {
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
  }).retrieve(storedPayloads, {
    metrics: downloadMetrics,
  });

  const uploaded = uploadMetrics.toProto()!;
  const downloaded = downloadMetrics.toProto()!;
  t.is(downloaded.payloadCount!.toNumber(), 2);
  // retrieve takes each size from its reference, so both directions report the same bytes.
  t.is(downloaded.totalSizeBytes!.toNumber(), uploaded.totalSizeBytes!.toNumber());
  t.true(downloaded.totalSizeBytes!.toNumber() > 0);
});

test('retrieve raises ExternalStorageUnregisteredDriverError when the driver name is unknown', async (t) => {
  const writerDriver = makeFakeDriver({ name: 'writer' });
  const writerRunner = new ExternalStorageRunner(
    new ExternalStorage({ drivers: [writerDriver], payloadSizeThreshold: 0 }),
    { payloadCache: false, driverOperationLimit: testDriverOperationLimit() }
  );
  const storedPayloads = await writerRunner.store([makePayload(1)], { namespace: 'ns' });

  const readerDriver = makeFakeDriver({ name: 'different-name' });
  const readerRunner = new ExternalStorageRunner(new ExternalStorage({ drivers: [readerDriver] }), {
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
  });

  await t.throwsAsync(() => readerRunner.retrieve(storedPayloads), {
    instanceOf: ExternalStorageUnregisteredDriverError,
  });
});

test('retrieve raises ExternalStorageReferenceError on payload arity mismatch', async (t) => {
  const payloadsToStore = [makePayload(1), makePayload(2)];
  const payloadsToRetrieve = [makePayload(1)];

  const writerDriver = makeFakeDriver({ name: 's3' });
  const writerRunner = new ExternalStorageRunner(
    new ExternalStorage({ drivers: [writerDriver], payloadSizeThreshold: 0 }),
    { payloadCache: false, driverOperationLimit: testDriverOperationLimit() }
  );
  const storedPayloads = await writerRunner.store(payloadsToStore, { namespace: 'ns' });

  const readerDriver = makeFakeDriver({ name: 's3', onRetrieve: () => payloadsToRetrieve });
  const readerRunner = new ExternalStorageRunner(
    new ExternalStorage({ drivers: [readerDriver], payloadSizeThreshold: 0 }),
    { payloadCache: false, driverOperationLimit: testDriverOperationLimit() }
  );

  await t.throwsAsync(() => readerRunner.retrieve(storedPayloads), {
    instanceOf: ExternalStorageReferenceError,
  });
});

test('retrieve wraps driver errors in ExternalStorageDriverError', async (t) => {
  const boom = new Error('object gone');
  const writerDriver = makeFakeDriver({ name: 's3' });
  const writerRunner = new ExternalStorageRunner(
    new ExternalStorage({ drivers: [writerDriver], payloadSizeThreshold: 0 }),
    { payloadCache: false, driverOperationLimit: testDriverOperationLimit() }
  );
  const storedPayloads = await writerRunner.store([makePayload(1)], { namespace: 'ns' });

  const readerDriver = makeFakeDriver({ name: 's3', onRetrieve: () => Promise.reject(boom) });
  const readerRunner = new ExternalStorageRunner(
    new ExternalStorage({ drivers: [readerDriver], payloadSizeThreshold: 0 }),
    { payloadCache: false, driverOperationLimit: testDriverOperationLimit() }
  );

  const err = await t.throwsAsync(() => readerRunner.retrieve(storedPayloads), {
    instanceOf: ExternalStorageDriverError,
  });
  t.is(err?.cause, boom);
});

test('retrieve only resolves reference payloads, passing others through', async (t) => {
  const driver = makeFakeDriver({ name: 's3' });
  const runner = new ExternalStorageRunner(new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 256 }), {
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
  });
  const inlineBefore = makePayload(8);
  const offloaded = makePayload(1024);
  const inlineAfter = makePayload(8);

  const storedPayloads = await runner.store([inlineBefore, offloaded, inlineAfter], { namespace: 'ns' });
  t.false(isReferencePayload(storedPayloads[0]!));
  t.true(isReferencePayload(storedPayloads[1]!));
  t.false(isReferencePayload(storedPayloads[2]!));

  const retrievedPayloads = await runner.retrieve(storedPayloads);
  t.deepEqual(retrievedPayloads, [inlineBefore, offloaded, inlineAfter]);
  t.is(driver.retrieveCalls.length, 1);
  t.is(driver.retrieveCalls[0]!.claims.length, 1);
});

test('retrieve returns payloads unchanged when none are references', async (t) => {
  const driver = makeFakeDriver({ name: 's3' });
  const runner = new ExternalStorageRunner(new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 0 }), {
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
  });
  const inlinePayloads = [makePayload(8), makePayload(16)];

  const result = await runner.retrieve(inlinePayloads);

  t.is(driver.retrieveCalls.length, 0);
  t.deepEqual(result, inlinePayloads);
});

test('retrieve batches multiple references to the same driver into one call', async (t) => {
  const driver = makeFakeDriver({ name: 's3' });
  const runner = new ExternalStorageRunner(new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 0 }), {
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
  });

  const storedPayloads = await runner.store([makePayload(1), makePayload(2), makePayload(3)], { namespace: 'ns' });
  t.true(storedPayloads.every(isReferencePayload));

  const retrievedPayloads = await runner.retrieve(storedPayloads);

  t.is(driver.retrieveCalls.length, 1);
  t.is(driver.retrieveCalls[0]!.claims.length, 3);
  t.is(retrievedPayloads.length, 3);
});

test('retrieve aborts sibling drivers on first failure', async (t) => {
  // Two drivers that store one payload each (succesfully)
  const writerA = makeFakeDriver({ name: 'a' });
  const writerB = makeFakeDriver({ name: 'b' });
  const writerRunner = new ExternalStorageRunner(
    new ExternalStorage({
      drivers: [writerA, writerB],
      payloadSizeThreshold: 0,
      driverSelector: (_ctx, p) => (p.data!.length % 2 === 0 ? writerA : writerB),
    }),
    { payloadCache: false, driverOperationLimit: testDriverOperationLimit() }
  );
  const storedPayloads = await writerRunner.store([makePayload(2), makePayload(3)], { namespace: 'ns' });

  // Attempt to retrieve payloads. Reader A fails on retrieve.
  // Reader B just "waits" until it sees abort event.
  let readerBAborted = false;
  const readerA = makeFakeDriver({ name: 'a', onRetrieve: () => Promise.reject(new Error('boom')) });
  const readerB = makeFakeDriver({
    name: 'b',
    onRetrieve: () =>
      new Promise((resolve, reject) => {
        const ctxAbort = readerB.retrieveCalls[readerB.retrieveCalls.length - 1]!.context.abortSignal!;
        ctxAbort.addEventListener('abort', () => {
          readerBAborted = true;
          reject(new Error('aborted'));
        });
        void resolve;
      }),
  });
  const readerRunner = new ExternalStorageRunner(
    new ExternalStorage({
      drivers: [readerA, readerB],
      payloadSizeThreshold: 0,
      driverSelector: () => readerA,
    }),
    { payloadCache: false, driverOperationLimit: testDriverOperationLimit() }
  );

  await t.throwsAsync(() => readerRunner.retrieve(storedPayloads));
  t.true(readerBAborted);
});

// ============================================================================
// Concurrency limits
// ============================================================================

/** Resolves after queued semaphore waiters have had a chance to settle. */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** A promise the test resolves on demand, plus a peak-concurrency counter around it. */
function makeGate(): { release: () => void; hold: <T>(produce: () => T) => Promise<T>; peak: () => number } {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  let inFlight = 0;
  let peak = 0;
  return {
    release,
    peak: () => peak,
    async hold<T>(produce: () => T): Promise<T> {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await opened;
      inFlight -= 1;
      return produce();
    },
  };
}

function makeRecordingLogger(): { logger: Logger; warnings: string[] } {
  const warnings: string[] = [];
  const noop = (): void => undefined;
  return {
    warnings,
    logger: {
      log: noop,
      trace: noop,
      debug: noop,
      info: noop,
      error: noop,
      warn: (message: string) => {
        warnings.push(message);
      },
    },
  };
}

test('maxDriverOperations is shared by every message run by one owner', async (t) => {
  const gate = makeGate();
  const driver = makeFakeDriver({
    name: 's3',
    onStore: (payloads, context) =>
      Promise.all(
        payloads.map((payload) =>
          context.limiter.permit(payload, () => gate.hold(() => new StorageDriverClaim({ id: 'x' })))
        )
      ),
  });
  const externalStorage = new ExternalStorage({
    drivers: [driver],
    payloadSizeThreshold: 0,
    concurrency: { maxDriverOperations: 3, maxOperationsPerMessage: 10 },
  });

  const ownerLimit = newDriverOperationLimit(externalStorage);
  const firstMessage = new ExternalStorageRunner(externalStorage, {
    payloadCache: false,
    driverOperationLimit: ownerLimit,
  });
  const secondMessage = new ExternalStorageRunner(externalStorage, {
    payloadCache: false,
    driverOperationLimit: ownerLimit,
  });
  const stores = [
    firstMessage.store([makePayload(8), makePayload(8), makePayload(8)], { namespace: 'ns' }),
    secondMessage.store([makePayload(8), makePayload(8), makePayload(8)], { namespace: 'ns' }),
  ];
  await flush();
  t.is(gate.peak(), 3);

  gate.release();
  await Promise.all(stores);
  t.is(gate.peak(), 3);
});

test('warns when a driver completes a store without taking a permit', async (t) => {
  const { logger, warnings } = makeRecordingLogger();
  const runner = new ExternalStorageRunner(
    new ExternalStorage({ drivers: [makeFakeDriver({ name: 's3' })], payloadSizeThreshold: 0 }),
    { payloadCache: false, driverOperationLimit: testDriverOperationLimit(), logger }
  );

  await runner.store([makePayload(8)], { namespace: 'ns' });

  t.is(warnings.length, 1);
  t.regex(warnings[0]!, /'s3' completed a store without taking a permit/);
});

test('warns when a driver completes a retrieve without taking a permit', async (t) => {
  const { logger, warnings } = makeRecordingLogger();
  const externalStorage = new ExternalStorage({
    drivers: [makeFakeDriver({ name: 's3' })],
    payloadSizeThreshold: 0,
  });
  const references = await new ExternalStorageRunner(externalStorage, {
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
  }).store([makePayload(8)], {
    namespace: 'ns',
  });

  await new ExternalStorageRunner(externalStorage, {
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
    logger,
  }).retrieve(references);

  t.is(warnings.length, 1);
  t.regex(warnings[0]!, /'s3' completed a retrieve without taking a permit/);
});

test('does not warn when a driver takes a permit', async (t) => {
  const { logger, warnings } = makeRecordingLogger();
  const driver = makeFakeDriver({
    name: 's3',
    onStore: (payloads, context) =>
      Promise.all(
        payloads.map((payload) =>
          context.limiter.permit(payload, () => Promise.resolve(new StorageDriverClaim({ id: 'x' })))
        )
      ),
  });
  const runner = new ExternalStorageRunner(new ExternalStorage({ drivers: [driver], payloadSizeThreshold: 0 }), {
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
    logger,
  });

  await runner.store([makePayload(8)], { namespace: 'ns' });

  t.deepEqual(warnings, []);
});

/** A driver whose every request takes a permit and blocks on `gate`, so peak concurrency is observable. */
function makePermittingDriver(name: string, gate: ReturnType<typeof makeGate>): FakeDriver {
  return makeFakeDriver({
    name,
    onStore: (payloads, context) =>
      Promise.all(
        payloads.map((payload) =>
          context.limiter.permit(payload, () => gate.hold(() => new StorageDriverClaim({ id: 'x' })))
        )
      ),
    onRetrieve: (claims, context) =>
      Promise.all(claims.map((claim) => context.limiter.permit(claim, () => gate.hold(() => makePayload(8))))),
  });
}

test('maxOperationsPerMessage bounds concurrent operations within one message', async (t) => {
  const gate = makeGate();
  const runner = new ExternalStorageRunner(
    new ExternalStorage({
      drivers: [makePermittingDriver('s3', gate)],
      payloadSizeThreshold: 0,
      concurrency: { maxDriverOperations: 100, maxOperationsPerMessage: 3 },
    }),
    { payloadCache: false, driverOperationLimit: testDriverOperationLimit() }
  );

  const payloadSites = Array.from({ length: 4 }, () =>
    runner.store([makePayload(8), makePayload(8), makePayload(8)], { namespace: 'ns' })
  );
  await flush();
  t.is(gate.peak(), 3);

  gate.release();
  await Promise.all(payloadSites);
  t.is(gate.peak(), 3);
});

test('maxOperationsPerMessage bounds concurrent operations on the retrieve path', async (t) => {
  const gate = makeGate();
  const externalStorage = new ExternalStorage({
    drivers: [makePermittingDriver('s3', gate)],
    payloadSizeThreshold: 0,
    concurrency: { maxDriverOperations: 100, maxOperationsPerMessage: 3 },
  });
  gate.release();
  const references = await new ExternalStorageRunner(externalStorage, {
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
  }).store(
    Array.from({ length: 6 }, () => makePayload(8)),
    { namespace: 'ns' }
  );

  const slowGate = makeGate();
  const retrieving = new ExternalStorageRunner(
    new ExternalStorage({
      drivers: [makePermittingDriver('s3', slowGate)],
      payloadSizeThreshold: 0,
      concurrency: { maxDriverOperations: 100, maxOperationsPerMessage: 3 },
    }),
    { payloadCache: false, driverOperationLimit: testDriverOperationLimit() }
  );
  const payloadSites = references.map((reference) => retrieving.retrieve([reference]));
  await flush();
  t.is(slowGate.peak(), 3);

  slowGate.release();
  await Promise.all(payloadSites);
  t.is(slowGate.peak(), 3);
});

test('each message gets its own maxOperationsPerMessage limit', async (t) => {
  const gate = makeGate();
  const externalStorage = new ExternalStorage({
    drivers: [makePermittingDriver('s3', gate)],
    payloadSizeThreshold: 0,
    concurrency: { maxDriverOperations: 100, maxOperationsPerMessage: 2 },
  });

  const firstMessage = new ExternalStorageRunner(externalStorage, {
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
  });
  const secondMessage = new ExternalStorageRunner(externalStorage, {
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
  });
  const stores = [
    firstMessage.store([makePayload(8), makePayload(8), makePayload(8)], { namespace: 'ns' }),
    secondMessage.store([makePayload(8), makePayload(8), makePayload(8)], { namespace: 'ns' }),
  ];
  await flush();
  t.is(gate.peak(), 4);

  gate.release();
  await Promise.all(stores);
  t.is(gate.peak(), 4);
});

test('separate owners do not share maxDriverOperations', async (t) => {
  const gate = makeGate();
  const externalStorage = new ExternalStorage({
    drivers: [makePermittingDriver('s3', gate)],
    payloadSizeThreshold: 0,
    concurrency: { maxDriverOperations: 2, maxOperationsPerMessage: 10 },
  });

  const clientRunner = new ExternalStorageRunner(externalStorage, {
    payloadCache: false,
    driverOperationLimit: newDriverOperationLimit(externalStorage),
  });
  const workerRunner = new ExternalStorageRunner(externalStorage, {
    payloadCache: false,
    driverOperationLimit: newDriverOperationLimit(externalStorage),
  });
  const stores = [
    clientRunner.store([makePayload(8), makePayload(8), makePayload(8)], { namespace: 'ns' }),
    workerRunner.store([makePayload(8), makePayload(8), makePayload(8)], { namespace: 'ns' }),
  ];
  await flush();
  t.is(gate.peak(), 4, 'each owner allows 2, so two owners allow 4');

  gate.release();
  await Promise.all(stores);
});
