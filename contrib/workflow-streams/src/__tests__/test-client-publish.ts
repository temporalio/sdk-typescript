/**
 * Unit tests for WorkflowStreamClient publish-time conversion and buffering.
 */

import type { TestFn } from 'ava';
import anyTest from 'ava';
import type { Client, WorkflowHandle } from '@temporalio/client';
import { defaultPayloadConverter, type Payload, type PayloadConverter } from '@temporalio/common';
import { WorkflowStreamClient, type PublishInput } from '../client';
import { decodePayloadWire } from '../codec';

const test = anyTest as TestFn;

function createMockHandle() {
  const batches: PublishInput[] = [];
  const handle = {
    workflowId: 'test-workflow-id',
    async signal(_signal: unknown, input: PublishInput): Promise<void> {
      batches.push(input);
    },
  } as unknown as WorkflowHandle;
  return { handle, batches };
}

function createMockClient(handle: WorkflowHandle, payloadConverter: PayloadConverter): Client {
  return {
    workflow: {
      getHandle: () => handle,
    },
    options: {
      loadedDataConverter: {
        payloadConverter,
      },
    },
  } as unknown as Client;
}

function decodeBatches<T = unknown>(
  batches: PublishInput[],
  converter: PayloadConverter = defaultPayloadConverter
): Array<{ topic: string; data: T }> {
  return batches.flatMap((batch) =>
    batch.items.map((item) => ({
      topic: item.topic,
      data: converter.fromPayload<T>(decodePayloadWire(item.data)),
    }))
  );
}

test('publish throws synchronously on unconvertible value without dropping buffered items', async (t) => {
  const { handle, batches } = createMockHandle();
  const stream = new WorkflowStreamClient(handle, { batchInterval: 50 });
  const topic = stream.topic<unknown>('events');

  topic.publish('a');
  t.throws(() => topic.publish({ id: 1n }));
  topic.publish('b');

  // Allow the background flusher to run, then explicitly flush and dispose.
  await new Promise((r) => setTimeout(r, 120));
  await stream.flush();
  await stream[Symbol.asyncDispose]();

  t.is(batches.length, 1);
  t.is(batches[0]!.sequence, 1);
  t.deepEqual(decodeBatches(batches), [
    { topic: 'events', data: 'a' },
    { topic: 'events', data: 'b' },
  ]);
});

test('publish failure on first item leaves client clean for subsequent publishes', async (t) => {
  const { handle, batches } = createMockHandle();
  const stream = new WorkflowStreamClient(handle, { batchInterval: 50 });
  const topic = stream.topic<unknown>('events');

  t.throws(() => topic.publish({ id: 1n }));
  await stream.flush();
  t.is(batches.length, 0);

  topic.publish('ok');
  await stream.flush();
  await stream[Symbol.asyncDispose]();

  t.is(batches.length, 1);
  t.is(batches[0]!.sequence, 1);
  t.deepEqual(decodeBatches(batches), [{ topic: 'events', data: 'ok' }]);
});

test('publish snapshots mutable values at publish time', async (t) => {
  const { handle, batches } = createMockHandle();
  const stream = new WorkflowStreamClient(handle, { batchInterval: '1 hour' });
  const topic = stream.topic<{ count: number }>('events');

  const payload = { count: 1 };
  topic.publish(payload);
  payload.count = 2;
  topic.publish(payload);

  await stream.flush();
  await stream[Symbol.asyncDispose]();

  t.deepEqual(decodeBatches(batches), [
    { topic: 'events', data: { count: 1 } },
    { topic: 'events', data: { count: 2 } },
  ]);
});

test('publish uses custom client payload converter and surfaces its errors synchronously', async (t) => {
  const { handle, batches } = createMockHandle();
  const rejectingConverter: PayloadConverter = {
    toPayload<T>(value: T): Payload {
      if (value === 'bad') {
        throw new Error('cannot convert bad');
      }
      return defaultPayloadConverter.toPayload(value);
    },
    fromPayload<T>(payload: Payload): T {
      return defaultPayloadConverter.fromPayload<T>(payload);
    },
  };
  const client = createMockClient(handle, rejectingConverter);
  const stream = WorkflowStreamClient.create(client, 'test-workflow-id', { batchInterval: '1 hour' });
  const topic = stream.topic<string>('events');

  topic.publish('good-1');
  t.throws(() => topic.publish('bad'), { message: /cannot convert bad/ });
  topic.publish('good-2');

  await stream.flush();
  await stream[Symbol.asyncDispose]();

  t.deepEqual(decodeBatches(batches), [
    { topic: 'events', data: 'good-1' },
    { topic: 'events', data: 'good-2' },
  ]);
});

test('publish accepts pre-built Payload without invoking payload converter', async (t) => {
  const { handle, batches } = createMockHandle();
  const throwingConverter: PayloadConverter = {
    toPayload(): Payload {
      throw new Error('converter should not be called for pre-built Payload');
    },
    fromPayload<T>(payload: Payload): T {
      return defaultPayloadConverter.fromPayload<T>(payload);
    },
  };
  const client = createMockClient(handle, throwingConverter);
  const stream = WorkflowStreamClient.create(client, 'test-workflow-id', { batchInterval: '1 hour' });
  const topic = stream.topic<string>('events');

  const prebuilt = defaultPayloadConverter.toPayload('raw-ok');
  topic.publish(prebuilt);

  await stream.flush();
  await stream[Symbol.asyncDispose]();

  t.deepEqual(decodeBatches(batches), [{ topic: 'events', data: 'raw-ok' }]);
});

test('failed publish with forceFlush does not wake flusher or drop prior buffered items', async (t) => {
  const { handle, batches } = createMockHandle();
  const stream = new WorkflowStreamClient(handle, { batchInterval: '1 hour' });
  const topic = stream.topic<unknown>('events');

  topic.publish('first');
  t.throws(() => topic.publish({ id: 1n }, { forceFlush: true }));

  await new Promise((r) => setTimeout(r, 30));
  t.is(batches.length, 0);

  topic.publish('second');
  await stream.flush();
  await stream[Symbol.asyncDispose]();

  t.is(batches.length, 1);
  t.deepEqual(decodeBatches(batches), [
    { topic: 'events', data: 'first' },
    { topic: 'events', data: 'second' },
  ]);
});
