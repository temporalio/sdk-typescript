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
import { S3StorageDriver } from '../driver';
import type { S3StorageDriverClient, S3RequestOptions } from '../client';

const PayloadProto = proto.temporal.api.common.v1.Payload;
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

function makePayload(value: string): Payload {
  return { metadata: { encoding: enc('json/plain') }, data: enc(value) };
}

function payloadBytes(p: Payload): Uint8Array {
  return PayloadProto.encode(p).finish();
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

class FakeS3Client implements S3StorageDriverClient {
  readonly objects = new Map<string, Uint8Array>();
  putCount = 0;
  describeValue: Record<string, string> = {};

  async putObject(bucket: string, key: string, data: Uint8Array): Promise<void> {
    this.putCount += 1;
    this.objects.set(`${bucket}/${key}`, data);
  }

  async objectExists(bucket: string, key: string): Promise<boolean> {
    return this.objects.has(`${bucket}/${key}`);
  }

  async getObject(bucket: string, key: string): Promise<Uint8Array> {
    const value = this.objects.get(`${bucket}/${key}`);
    if (!value) throw new Error(`missing object ${bucket}/${key}`);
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
  const driver = new S3StorageDriver({ client: new FakeS3Client(), bucket: 'b' });
  const original = makePayload('"hello"');

  const [claim] = await driver.store(workflowContext, [original]);
  assert(claim);
  const [retrieved] = await driver.retrieve({ limiter: passthroughLimiter() }, [claim]);
  assert(retrieved);

  t.deepEqual(payloadBytes(retrieved), payloadBytes(original));
});

test('key is content-addressed and segmented by the store context', async (t) => {
  const driver = new S3StorageDriver({ client: new FakeS3Client(), bucket: 'b' });
  const payload = makePayload('"hello"');

  const [claim] = await driver.store(workflowContext, [payload]);
  assert(claim?.claimData.key);

  const digest = sha256Hex(payloadBytes(payload));
  t.is(claim.claimData.key, `v0/ns/my-ns/wt/MyWorkflow/wi/wf-1/ri/run-1/d/sha256/${digest}`);
  t.is(claim.claimData.hash_value, digest);
  t.is(claim.claimData.hash_algorithm, 'sha256');
  t.is(claim.claimData.bucket, 'b');

  const [other] = await driver.store(workflowContext, [makePayload('"world"')]);
  assert(other?.claimData.key);
  t.not(other.claimData.key, claim.claimData.key);
  t.is(other.claimData.key.replace(/[0-9a-f]{64}$/, ''), claim.claimData.key.replace(/[0-9a-f]{64}$/, ''));
});

test('claim data uses the snake_case keys shared with the Go and Python S3 drivers', async (t) => {
  const driver = new S3StorageDriver({ client: new FakeS3Client(), bucket: 'b' });

  const [claim] = await driver.store(workflowContext, [makePayload('"hello"')]);
  assert(claim);

  t.deepEqual(Object.keys(claim.claimData).sort(), ['bucket', 'hash_algorithm', 'hash_value', 'key']);
});

test('retrieve accepts a claim with camelCase hash keys written by <= 1.22.0', async (t) => {
  const client = new FakeS3Client();
  const driver = new S3StorageDriver({ client, bucket: 'b' });
  const original = makePayload('"hello"');

  const [claim] = await driver.store(workflowContext, [original]);
  assert(claim?.claimData.key);
  const legacyClaim = new StorageDriverClaim({
    bucket: 'b',
    key: claim.claimData.key,
    hashAlgorithm: 'sha256',
    hashValue: sha256Hex(payloadBytes(original)),
  });

  const [retrieved] = await driver.retrieve({ limiter: passthroughLimiter() }, [legacyClaim]);
  assert(retrieved);

  t.deepEqual(payloadBytes(retrieved), payloadBytes(original));
});

test('key segments percent-encode anything outside the S3 safe set', async (t) => {
  const driver = new S3StorageDriver({ client: new FakeS3Client(), bucket: 'b' });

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
  assert(claim?.claimData.key);

  // space -> %20, / -> %2F, !*'() kept, + -> %2B, = -> %3D, ~ -> %7E
  t.true(
    claim.claimData.key.startsWith(
      "v0/ns/payments%20prod/wt/Capture%2FCharge!*'()/wi/order%2B123%3Dabc/ri/r%7E1/d/sha256/"
    )
  );
});

test('with no target and no namespace, the key uses a null namespace', async (t) => {
  const driver = new S3StorageDriver({ client: new FakeS3Client(), bucket: 'b' });

  const [claim] = await driver.store({ limiter: passthroughLimiter() }, [makePayload('"x"')]);
  assert(claim?.claimData.key);

  t.regex(claim.claimData.key, /^v0\/ns\/null\/d\/sha256\/[0-9a-f]{64}$/);
});

test('with no target and an empty namespace, the key uses a null namespace', async (t) => {
  const driver = new S3StorageDriver({ client: new FakeS3Client(), bucket: 'b' });

  const [claim] = await driver.store({ namespace: '', limiter: passthroughLimiter() }, [makePayload('"x"')]);
  assert(claim?.claimData.key);

  t.regex(claim.claimData.key, /^v0\/ns\/null\/d\/sha256\/[0-9a-f]{64}$/);
});

test('with no target, the namespace of the storing client or worker scopes the key', async (t) => {
  const driver = new S3StorageDriver({ client: new FakeS3Client(), bucket: 'b' });

  const [claim] = await driver.store({ namespace: 'team/a', limiter: passthroughLimiter() }, [makePayload('"x"')]);
  assert(claim?.claimData.key);

  t.regex(claim.claimData.key, /^v0\/ns\/team%2Fa\/d\/sha256\/[0-9a-f]{64}$/);
});

test('an unrecognized target kind falls back to the namespace of the storing client or worker', async (t) => {
  const driver = new S3StorageDriver({ client: new FakeS3Client(), bucket: 'b' });
  const target = { kind: 'future-kind' } as unknown as StorageDriverStoreContext['target'];

  const [claim] = await driver.store({ target, namespace: 'team-a', limiter: passthroughLimiter() }, [
    makePayload('"x"'),
  ]);
  assert(claim?.claimData.key);

  t.regex(claim.claimData.key, /^v0\/ns\/team-a\/d\/sha256\/[0-9a-f]{64}$/);
});

test('a Nexus target scopes the key by endpoint, service and operation', async (t) => {
  const driver = new S3StorageDriver({ client: new FakeS3Client(), bucket: 'b' });

  const [claim] = await driver.store(
    {
      target: { kind: 'nexus', endpoint: 'my endpoint', service: 'billing/v1', operation: 'charge' },
      namespace: 'caller-ns',
      limiter: passthroughLimiter(),
    },
    [makePayload('"x"')]
  );
  assert(claim?.claimData.key);

  t.regex(claim.claimData.key, /^v0\/ep\/my%20endpoint\/sv\/billing%2Fv1\/op\/charge\/d\/sha256\/[0-9a-f]{64}$/);
});

test('a Nexus target without an endpoint falls back to the namespace of the storing client or worker', async (t) => {
  const driver = new S3StorageDriver({ client: new FakeS3Client(), bucket: 'b' });

  const [claim] = await driver.store(
    {
      target: { kind: 'nexus', service: 'billing', operation: 'charge' },
      namespace: 'handler-ns',
      limiter: passthroughLimiter(),
    },
    [makePayload('"x"')]
  );
  assert(claim?.claimData.key);

  t.regex(claim.claimData.key, /^v0\/ns\/handler-ns\/d\/sha256\/[0-9a-f]{64}$/);
});

test('a target namespace takes precedence over the namespace of the storing client or worker', async (t) => {
  const driver = new S3StorageDriver({ client: new FakeS3Client(), bucket: 'b' });

  const [claim] = await driver.store({ ...workflowContext, namespace: 'other-ns' }, [makePayload('"x"')]);
  assert(claim?.claimData.key);

  t.true(claim.claimData.key.startsWith('v0/ns/my-ns/wt/MyWorkflow/wi/wf-1/ri/run-1/d/sha256/'));
});

test('missing context segments are encoded as the literal "null"', async (t) => {
  const driver = new S3StorageDriver({ client: new FakeS3Client(), bucket: 'b' });

  const [claim] = await driver.store(
    { target: { kind: 'workflow', namespace: 'my-ns' }, limiter: passthroughLimiter() },
    [makePayload('"x"')]
  );
  assert(claim?.claimData.key);

  t.true(claim.claimData.key.startsWith('v0/ns/my-ns/wt/null/wi/null/ri/null/d/sha256/'));
});

const longKeyPayload = makePayload('"x"');
const longKeyDigest = sha256Hex(payloadBytes(longKeyPayload));

async function storedKey(context: Omit<StorageDriverStoreContext, 'limiter'>): Promise<string> {
  const driver = new S3StorageDriver({ client: new FakeS3Client(), bucket: 'b' });
  const [claim] = await driver.store({ ...context, limiter: passthroughLimiter() }, [longKeyPayload]);
  assert(claim?.claimData.key);
  return claim.claimData.key;
}

test('a key of exactly 1,024 bytes is kept, and a longer one keeps only its namespace scope', async (t) => {
  const prefix = 'v0/ns/my-ns/wt/MyWorkflow/wi/';
  const suffix = `/ri/run-1/d/sha256/${longKeyDigest}`;
  const id = 'x'.repeat(1024 - prefix.length - suffix.length);
  const target = { kind: 'workflow', namespace: 'my-ns', type: 'MyWorkflow', id, runId: 'run-1' } as const;

  const key = await storedKey({ target });
  t.is(key, prefix + id + suffix);
  t.is(key.length, 1024);
  t.is(await storedKey({ target: { ...target, id: `${id}x` } }), `v0/ns/my-ns/d/sha256/${longKeyDigest}`);
});

test('escaped characters count toward the key limit for workflow and activity targets', async (t) => {
  // Each 'é' escapes to six bytes, so these fields only overflow once escaped.
  const long = 'é'.repeat(60);
  for (const kind of ['workflow', 'activity'] as const) {
    t.is(
      await storedKey({
        target: { kind, namespace: 'my/ns', type: long, id: long, runId: long },
        namespace: 'caller-ns',
      }),
      `v0/ns/my%2Fns/d/sha256/${longKeyDigest}`
    );
  }
});

test('a long Nexus key keeps its endpoint scope', async (t) => {
  const long = 'x'.repeat(600);
  t.is(
    await storedKey({
      target: { kind: 'nexus', endpoint: 'my endpoint', service: long, operation: long },
      namespace: 'caller-ns',
    }),
    `v0/ep/my%20endpoint/d/sha256/${longKeyDigest}`
  );
});

test('the key fallback keeps a namespace over the limit', async (t) => {
  const namespace = 'x'.repeat(1024);
  t.is(await storedKey({ namespace }), `v0/ns/${namespace}/d/sha256/${longKeyDigest}`);
  t.is(
    await storedKey({ target: { kind: 'workflow', namespace, type: 'MyWorkflow' } }),
    `v0/ns/${namespace}/d/sha256/${longKeyDigest}`
  );
});

test('identical payloads in the same scope deduplicate to one upload', async (t) => {
  const client = new FakeS3Client();
  const driver = new S3StorageDriver({ client, bucket: 'b' });

  await driver.store(workflowContext, [makePayload('"hello"')]);
  await driver.store(workflowContext, [makePayload('"hello"')]);

  t.is(client.putCount, 1);
});

test('concurrent identical payloads in one batch upload once', async (t) => {
  const client = new FakeS3Client();
  const driver = new S3StorageDriver({ client, bucket: 'b' });

  const [first, second] = await driver.store(workflowContext, [makePayload('"hello"'), makePayload('"hello"')]);
  assert(first);
  assert(second);

  t.is(client.putCount, 1);
  t.is(first.claimData.key, second.claimData.key);
});

test('retrieve rejects when stored bytes fail the integrity check', async (t) => {
  const client = new FakeS3Client();
  const driver = new S3StorageDriver({ client, bucket: 'b' });

  const [claim] = await driver.store(workflowContext, [makePayload('"hello"')]);
  assert(claim);
  client.objects.set(`${claim.claimData.bucket}/${claim.claimData.key}`, enc('tampered'));

  const err = await t.throwsAsync(() => driver.retrieve({ limiter: passthroughLimiter() }, [claim]), {
    instanceOf: ValueError,
    message: /integrity check failed/,
  });
  t.false(err?.message.includes(createHash('sha256').update(enc('tampered')).digest('hex')));
});

test('store rejects payloads larger than maxPayloadSize', async (t) => {
  const driver = new S3StorageDriver({ client: new FakeS3Client(), bucket: 'b', maxPayloadSize: 1 });

  await t.throwsAsync(() => driver.store(workflowContext, [makePayload('"hello"')]), {
    instanceOf: ValueError,
    message: /exceeds the configured maxPayloadSize/,
  });
});

test('retrieve rejects a claim missing hash information', async (t) => {
  const client = new FakeS3Client();
  const driver = new S3StorageDriver({ client, bucket: 'b' });
  client.objects.set('b/some-key', payloadBytes(makePayload('"hello"')));

  const claim = new StorageDriverClaim({ bucket: 'b', key: 'some-key' });

  await t.throwsAsync(() => driver.retrieve({ limiter: passthroughLimiter() }, [claim]), {
    instanceOf: ValueError,
    message: /missing required content hash information/,
  });
});

test('bucket selector chooses the destination per payload', async (t) => {
  const client = new FakeS3Client();
  const driver = new S3StorageDriver({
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
  const client: S3StorageDriverClient = {
    async objectExists() {
      return false;
    },
    async putObject(bucket: string, _key: string, _data: Uint8Array, options?: S3RequestOptions): Promise<void> {
      if (bucket === 'fail') {
        throw new Error('boom');
      }
      await new Promise<void>((resolve) => {
        options?.abortSignal?.addEventListener('abort', () => {
          siblingAborted = true;
          resolve();
        });
      });
    },
    async getObject(): Promise<Uint8Array> {
      throw new Error('unused');
    },
  };
  const driver = new S3StorageDriver({
    client,
    bucket: (_ctx, payload) => ((payload.data?.length ?? 0) < 5 ? 'fail' : 'ok'),
  });

  await t.throwsAsync(
    () => driver.store(workflowContext, [makePayload('"x"'), makePayload('"a-much-longer-sibling-value"')]),
    { message: /store failed/ }
  );
  t.true(siblingAborted);
});
