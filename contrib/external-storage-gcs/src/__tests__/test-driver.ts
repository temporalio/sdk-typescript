import assert from 'node:assert';
import { createHash } from 'node:crypto';
import test from 'ava';
import * as proto from '@temporalio/proto';
import {
  ValueError,
  StorageDriverClaim,
  type Payload,
  type StorageDriverLimiter,
  type StorageDriverStoreContext,
} from '@temporalio/common';
import { GcsStorageDriver } from '../driver';
import type { GcsStorageDriverClient } from '../client';

const PayloadProto = proto.temporal.api.common.v1.Payload;
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

function makePayload(value: string): Payload {
  return { metadata: { encoding: enc('json/plain') }, data: enc(value) };
}

function payloadBytes(p: Payload): Uint8Array {
  return PayloadProto.encode(p).finish();
}

class FakeGcsClient implements GcsStorageDriverClient {
  readonly objects = new Map<string, Uint8Array>();
  saveCount = 0;
  describeValue: Record<string, string> = {};

  async save(bucket: string, object: string, data: Uint8Array): Promise<void> {
    this.saveCount += 1;
    const k = `${bucket}/${object}`;
    if (!this.objects.has(k)) this.objects.set(k, data);
  }

  async download(bucket: string, object: string): Promise<Uint8Array> {
    const value = this.objects.get(`${bucket}/${object}`);
    if (!value) throw new Error(`missing object ${bucket}/${object}`);
    return value;
  }

  describe(): Record<string, string> {
    return this.describeValue;
  }
}

/** Grants every permit immediately, so the driver can be exercised without an ExternalStorage. */
function passthroughLimiter<Item>(): StorageDriverLimiter<Item> {
  return {
    permit<T>(_item: Item, operation: () => Promise<T>): Promise<T> {
      return operation();
    },
  };
}

const workflowContext: StorageDriverStoreContext = {
  limiter: passthroughLimiter(),
  target: { kind: 'workflow', namespace: 'my-ns', type: 'MyWorkflow', id: 'wf-1', runId: 'run-1' },
};

test('store then retrieve round-trips the payload bytes', async (t) => {
  const driver = new GcsStorageDriver({ client: new FakeGcsClient(), bucket: 'b' });
  const original = makePayload('"hello"');

  const [claim] = await driver.store(workflowContext, [original]);
  assert(claim);
  const [retrieved] = await driver.retrieve({ limiter: passthroughLimiter() }, [claim]);
  assert(retrieved);

  t.deepEqual(payloadBytes(retrieved), payloadBytes(original));
});

test('object name is content-addressed and segmented by the store context', async (t) => {
  const driver = new GcsStorageDriver({ client: new FakeGcsClient(), bucket: 'b' });
  const payload = makePayload('"hello"');
  const expectedHash = createHash('sha256').update(payloadBytes(payload)).digest('hex');

  const [claim] = await driver.store(workflowContext, [payload]);
  assert(claim);

  t.is(claim.claimData.object_name, `v0/ns/my-ns/wt/MyWorkflow/wi/wf-1/ri/run-1/d/sha256/${expectedHash}`);
  t.is(claim.claimData.hash_value, expectedHash);
  t.is(claim.claimData.hash_algorithm, 'sha256');
  t.is(claim.claimData.bucket, 'b');
});

test('claim data uses snake_case keys named after GCS terminology', async (t) => {
  const driver = new GcsStorageDriver({ client: new FakeGcsClient(), bucket: 'b' });

  const [claim] = await driver.store(workflowContext, [makePayload('"hello"')]);
  assert(claim);

  t.deepEqual(Object.keys(claim.claimData).sort(), ['bucket', 'hash_algorithm', 'hash_value', 'object_name']);
});

test('retrieve accepts a claim with object and camelCase hash keys written by <= 1.22.0', async (t) => {
  const client = new FakeGcsClient();
  const driver = new GcsStorageDriver({ client, bucket: 'b' });
  const original = makePayload('"hello"');

  const [claim] = await driver.store(workflowContext, [original]);
  assert(claim?.claimData.object_name);
  const legacyClaim = new StorageDriverClaim({
    bucket: 'b',
    object: claim.claimData.object_name,
    hashAlgorithm: 'sha256',
    hashValue: createHash('sha256').update(payloadBytes(original)).digest('hex'),
  });

  const [retrieved] = await driver.retrieve({ limiter: passthroughLimiter() }, [legacyClaim]);
  assert(retrieved);

  t.deepEqual(payloadBytes(retrieved), payloadBytes(original));
});

test('object name segments percent-encode only GCS-discouraged characters', async (t) => {
  const driver = new GcsStorageDriver({ client: new FakeGcsClient(), bucket: 'b' });

  const [claim] = await driver.store(
    {
      target: {
        kind: 'workflow',
        namespace: 'payments prod',
        type: "Capture/Charge!*'()",
        id: 'order+123=abc',
        runId: 'r~1',
      },
      limiter: passthroughLimiter(),
    },
    [makePayload('"x"')]
  );
  assert(claim?.claimData.object_name);

  // Per Google's recommendations: space, + = ~ ! ' ( ) are left intact;
  // / -> %2F and * -> %2A are escaped.
  t.true(
    claim.claimData.object_name.startsWith(
      "v0/ns/payments prod/wt/Capture%2FCharge!%2A'()/wi/order+123=abc/ri/r~1/d/sha256/"
    )
  );
});

test('reserved and empty segments are encoded', async (t) => {
  const driver = new GcsStorageDriver({ client: new FakeGcsClient(), bucket: 'b' });

  // namespace '.' and type '..' are reserved object names; id is absent and runId is
  // empty. Reserved names escape to %2E / %2E%2E; empty or absent values become 'null'.
  const [claim] = await driver.store(
    { target: { kind: 'workflow', namespace: '.', type: '..', runId: '' }, limiter: passthroughLimiter() },
    [makePayload('"x"')]
  );
  assert(claim?.claimData.object_name);

  t.true(claim.claimData.object_name.startsWith('v0/ns/%2E/wt/%2E%2E/wi/null/ri/null/d/sha256/'));
});

test('with no target and no namespace, the object name uses a null namespace', async (t) => {
  const driver = new GcsStorageDriver({ client: new FakeGcsClient(), bucket: 'b' });

  const [claim] = await driver.store({ limiter: passthroughLimiter() }, [makePayload('"x"')]);
  assert(claim?.claimData.object_name);

  t.regex(claim.claimData.object_name, /^v0\/ns\/null\/d\/sha256\/[0-9a-f]{64}$/);
});

test('with no target and an empty namespace, the object name uses a null namespace', async (t) => {
  const driver = new GcsStorageDriver({ client: new FakeGcsClient(), bucket: 'b' });

  const [claim] = await driver.store({ namespace: '', limiter: passthroughLimiter() }, [makePayload('"x"')]);
  assert(claim?.claimData.object_name);

  t.regex(claim.claimData.object_name, /^v0\/ns\/null\/d\/sha256\/[0-9a-f]{64}$/);
});

test('with no target, the namespace of the storing client or worker scopes the object name', async (t) => {
  const driver = new GcsStorageDriver({ client: new FakeGcsClient(), bucket: 'b' });

  const [claim] = await driver.store({ namespace: 'team/a', limiter: passthroughLimiter() }, [makePayload('"x"')]);
  assert(claim?.claimData.object_name);

  t.regex(claim.claimData.object_name, /^v0\/ns\/team%2Fa\/d\/sha256\/[0-9a-f]{64}$/);
});

test('an unrecognized target kind falls back to the namespace of the storing client or worker', async (t) => {
  const driver = new GcsStorageDriver({ client: new FakeGcsClient(), bucket: 'b' });
  const target = { kind: 'future-kind' } as unknown as StorageDriverStoreContext['target'];

  const [claim] = await driver.store({ target, namespace: 'team-a', limiter: passthroughLimiter() }, [
    makePayload('"x"'),
  ]);
  assert(claim?.claimData.object_name);

  t.regex(claim.claimData.object_name, /^v0\/ns\/team-a\/d\/sha256\/[0-9a-f]{64}$/);
});

test('a Nexus target scopes the object name by endpoint, service and operation', async (t) => {
  const driver = new GcsStorageDriver({ client: new FakeGcsClient(), bucket: 'b' });

  const [claim] = await driver.store(
    {
      target: { kind: 'nexus', endpoint: 'my endpoint', service: 'billing/v1', operation: 'charge' },
      namespace: 'caller-ns',
      limiter: passthroughLimiter(),
    },
    [makePayload('"x"')]
  );
  assert(claim?.claimData.object_name);

  t.regex(claim.claimData.object_name, /^v0\/ep\/my endpoint\/sv\/billing%2Fv1\/op\/charge\/d\/sha256\/[0-9a-f]{64}$/);
});

test('a Nexus target without an endpoint falls back to the namespace of the storing client or worker', async (t) => {
  const driver = new GcsStorageDriver({ client: new FakeGcsClient(), bucket: 'b' });

  const [claim] = await driver.store(
    {
      target: { kind: 'nexus', service: 'billing', operation: 'charge' },
      namespace: 'handler-ns',
      limiter: passthroughLimiter(),
    },
    [makePayload('"x"')]
  );
  assert(claim?.claimData.object_name);

  t.regex(claim.claimData.object_name, /^v0\/ns\/handler-ns\/d\/sha256\/[0-9a-f]{64}$/);
});

test('a target namespace takes precedence over the namespace of the storing client or worker', async (t) => {
  const driver = new GcsStorageDriver({ client: new FakeGcsClient(), bucket: 'b' });

  const [claim] = await driver.store({ ...workflowContext, namespace: 'other-ns' }, [makePayload('"x"')]);
  assert(claim?.claimData.object_name);

  t.true(claim.claimData.object_name.startsWith('v0/ns/my-ns/wt/MyWorkflow/wi/wf-1/ri/run-1/d/sha256/'));
});

const longNamePayload = makePayload('"x"');
const longNameDigest = createHash('sha256').update(payloadBytes(longNamePayload)).digest('hex');

async function storedName(context: Omit<StorageDriverStoreContext, 'limiter'>): Promise<string> {
  const driver = new GcsStorageDriver({ client: new FakeGcsClient(), bucket: 'b' });
  const [claim] = await driver.store({ ...context, limiter: passthroughLimiter() }, [longNamePayload]);
  assert(claim?.claimData.object_name);
  return claim.claimData.object_name;
}

test('an object name of exactly 1,024 bytes is kept, and a longer one keeps only its namespace scope', async (t) => {
  const prefix = 'v0/ns/my-ns/wt/MyWorkflow/wi/';
  const suffix = `/ri/run-1/d/sha256/${longNameDigest}`;
  const id = 'x'.repeat(1024 - prefix.length - suffix.length);
  const target = { kind: 'workflow', namespace: 'my-ns', type: 'MyWorkflow', id, runId: 'run-1' } as const;

  const name = await storedName({ target });
  t.is(name, prefix + id + suffix);
  t.is(name.length, 1024);
  t.is(await storedName({ target: { ...target, id: `${id}x` } }), `v0/ns/my-ns/d/sha256/${longNameDigest}`);
});

test('the object name limit counts UTF-8 bytes for workflow and activity targets', async (t) => {
  // Each '日' is three UTF-8 bytes, so these fields only overflow when counted in bytes.
  const long = '日'.repeat(120);
  for (const kind of ['workflow', 'activity'] as const) {
    t.is(
      await storedName({
        target: { kind, namespace: 'my/ns', type: long, id: long, runId: long },
        namespace: 'caller-ns',
      }),
      `v0/ns/my%2Fns/d/sha256/${longNameDigest}`
    );
  }
});

test('a long Nexus object name keeps its endpoint scope', async (t) => {
  const long = 'x'.repeat(600);
  t.is(
    await storedName({
      target: { kind: 'nexus', endpoint: 'my endpoint', service: long, operation: long },
      namespace: 'caller-ns',
    }),
    `v0/ep/my endpoint/d/sha256/${longNameDigest}`
  );
});

test('the object name fallback keeps a namespace over the limit', async (t) => {
  const namespace = 'x'.repeat(1024);
  t.is(await storedName({ namespace }), `v0/ns/${namespace}/d/sha256/${longNameDigest}`);
  t.is(
    await storedName({ target: { kind: 'workflow', namespace, type: 'MyWorkflow' } }),
    `v0/ns/${namespace}/d/sha256/${longNameDigest}`
  );
});

test('identical payloads in the same scope deduplicate to one stored object', async (t) => {
  const client = new FakeGcsClient();
  const driver = new GcsStorageDriver({ client, bucket: 'b' });

  const [first] = await driver.store(workflowContext, [makePayload('"hello"')]);
  const [second] = await driver.store(workflowContext, [makePayload('"hello"')]);
  assert(first);
  assert(second);

  t.is(client.objects.size, 1);
  t.deepEqual(first.claimData, second.claimData);
});

test('concurrent identical payloads in one batch upload once', async (t) => {
  const client = new FakeGcsClient();
  const driver = new GcsStorageDriver({ client, bucket: 'b' });

  const [first, second] = await driver.store(workflowContext, [makePayload('"hello"'), makePayload('"hello"')]);
  assert(first);
  assert(second);

  t.is(client.saveCount, 1);
  t.is(first.claimData.object_name, second.claimData.object_name);
});

test('retrieve rejects when stored bytes fail the integrity check', async (t) => {
  const client = new FakeGcsClient();
  const driver = new GcsStorageDriver({ client, bucket: 'b' });

  const [claim] = await driver.store(workflowContext, [makePayload('"hello"')]);
  assert(claim);
  client.objects.set(`${claim.claimData.bucket}/${claim.claimData.object_name}`, enc('tampered'));

  const err = await t.throwsAsync(() => driver.retrieve({ limiter: passthroughLimiter() }, [claim]), {
    instanceOf: ValueError,
    message: /integrity check failed/,
  });
  t.false(err?.message.includes(createHash('sha256').update(enc('tampered')).digest('hex')));
});

test('store rejects payloads larger than maxPayloadSize', async (t) => {
  const driver = new GcsStorageDriver({ client: new FakeGcsClient(), bucket: 'b', maxPayloadSize: 1 });

  await t.throwsAsync(() => driver.store(workflowContext, [makePayload('"hello"')]), {
    instanceOf: ValueError,
    message: /exceeds the configured maxPayloadSize/,
  });
});

test('retrieve rejects a claim missing hash information', async (t) => {
  const client = new FakeGcsClient();
  const driver = new GcsStorageDriver({ client, bucket: 'b' });
  client.objects.set('b/some-object', payloadBytes(makePayload('"hello"')));

  const claim = new StorageDriverClaim({ bucket: 'b', object_name: 'some-object' });

  await t.throwsAsync(() => driver.retrieve({ limiter: passthroughLimiter() }, [claim]), {
    instanceOf: ValueError,
    message: /missing required content hash information/,
  });
});

test('bucket selector chooses the destination per payload', async (t) => {
  const client = new FakeGcsClient();
  const driver = new GcsStorageDriver({
    client,
    bucket: (_ctx, payload) => ((payload.data?.length ?? 0) > 4 ? 'large' : 'small'),
  });

  const [big] = await driver.store(workflowContext, [makePayload('"a-long-value"')]);
  const [small] = await driver.store(workflowContext, [makePayload('"x"')]);
  assert(big);
  assert(small);

  t.is(big.claimData.bucket, 'large');
  t.is(small.claimData.bucket, 'small');
});

test('store aborts in-flight sibling uploads when one fails', async (t) => {
  let siblingAborted = false;
  const client: GcsStorageDriverClient = {
    async save(bucket: string, _object: string, _data: Uint8Array, options) {
      if (bucket === 'fail') {
        throw new Error('boom');
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => {
        const signal = options?.abortSignal;
        if (!signal) return resolve();
        if (signal.aborted) {
          siblingAborted = true;
          return resolve();
        }
        signal.addEventListener('abort', () => {
          siblingAborted = true;
          resolve();
        });
      });
    },
    async download(): Promise<Uint8Array> {
      throw new Error('unused');
    },
  };
  const driver = new GcsStorageDriver({
    client,
    bucket: (_ctx, payload) => ((payload.data?.length ?? 0) < 5 ? 'fail' : 'ok'),
  });

  await t.throwsAsync(
    () => driver.store(workflowContext, [makePayload('"x"'), makePayload('"a-much-longer-sibling-value"')]),
    { message: /store failed/ }
  );
  t.true(siblingAborted);
});
