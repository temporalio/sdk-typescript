/**
 * E2E integration tests for @temporalio/workflow-streams.
 *
 * Ported from sdk-python tests/contrib/stream/test_stream.py.
 */

import { randomUUID } from 'crypto';
import { cancelled } from '@temporalio/activity';
import { ApplicationFailure, defaultPayloadConverter, WorkflowNotFoundError, type Payload } from '@temporalio/common';
import type { WorkflowHandle } from '@temporalio/client';
import { Client, WorkflowClient, WorkflowUpdateFailedError } from '@temporalio/client';
import { isBun } from '@temporalio/test-helpers';
import {
  FlushTimeoutError,
  WorkflowStreamClient,
  type PollInput,
  type PollResult,
  type WorkflowStreamItem,
  type PublishEntry,
  type PublishInput,
} from '../client';
import {
  type WorkflowStreamState,
  decodePayloadWire,
  encodePayloadWire,
  workflowStreamOffsetQuery,
  workflowStreamPublishSignal,
  workflowStreamPollUpdate,
  workflowStreamPollQuery,
} from '../workflow';
import { helpers, makeTestFunction } from './helpers-integration';
import {
  activityPublishWorkflow,
  basicWorkflowStreamWorkflow,
  binaryPublishWorkflow,
  continueAsNewHelperWorkflow,
  continueAsNewTypedWorkflow,
  drainingGateWorkflow,
  flushOnExitWorkflow,
  getStateWithTtlQuery,
  maxBatchWorkflow,
  multiTopicWorkflow,
  forceFlushWorkflow,
  publisherSequencesQuery,
  truncateUpdate,
  truncateWhileParkedWorkflow,
  truncateWorkflow,
  ttlTestWorkflow,
  workflowSidePublishWorkflow,
  terminalWorkflowStreamWorkflow,
} from './workflows/workflow-streams';
import * as streamActivities from './activities/workflow-streams';

const test = makeTestFunction({
  workflowsPath: require.resolve('./workflows/workflow-streams'),
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Build a `PublishEntry` for a literal string.
 *
 * Mirrors what `WorkflowStreamClient` produces on the encode path: the default
 * payload converter wraps the bytes into a `Payload`, which is then
 * proto-serialized and base64-encoded for the wire.
 */
function entry(topic: string, data: string): PublishEntry {
  const payload = defaultPayloadConverter.toPayload(encoder.encode(data));
  return { topic, data: encodePayloadWire(payload) };
}

/** Extract the raw bytes from a binary/plain `Payload`. */
function payloadBytes(payload: Payload): Uint8Array {
  return payload.data ?? new Uint8Array(0);
}

function payloadString(payload: Payload): string {
  // defaultPayloadConverter maps Uint8Array to encoding=binary/plain (raw
  // bytes in `data`) and strings to encoding=json/plain. Handle both so
  // tests can mix the two publish paths.
  const encoding = payload.metadata?.['encoding'];
  if (encoding && decoder.decode(encoding) === 'binary/plain') {
    return decoder.decode(payloadBytes(payload));
  }
  return defaultPayloadConverter.fromPayload<string>(payload);
}

async function collectItems(
  handle: WorkflowHandle,
  topics: string[] | undefined,
  fromOffset: number,
  expectedCount: number,
  timeoutMs = 15_000
): Promise<WorkflowStreamItem[]> {
  const client = new WorkflowStreamClient(handle);
  const items: WorkflowStreamItem[] = [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const gen = client.subscribe(topics, fromOffset, { pollCooldown: 0 });
    for await (const item of gen) {
      if (controller.signal.aborted) break;
      items.push(item);
      if (items.length >= expectedCount) {
        await gen.return();
        break;
      }
    }
  } catch (err) {
    if (!controller.signal.aborted) throw err;
  } finally {
    clearTimeout(timer);
  }
  return items;
}

test('activity_publish_and_subscribe — activity publishes, client subscribes', async (t) => {
  const count = 10;
  const { createWorker, startWorkflow } = helpers(t);
  const worker = await createWorker({ activities: streamActivities });
  await worker.runUntil(async () => {
    const handle = await startWorkflow(activityPublishWorkflow, { args: [count] });
    const items = await collectItems(handle, undefined, 0, count + 1);
    t.is(items.length, count + 1);
    for (let i = 0; i < count; i++) {
      t.is(items[i]!.topic, 'events');
      t.is(payloadString(items[i]!.data), `item-${i}`);
    }
    t.is(items[count]!.topic, 'status');
    t.is(payloadString(items[count]!.data), 'activity_done');
    await handle.signal('close');
  });
});

test('binary_publish — Uint8Array publishes round-trip as binary/plain', async (t) => {
  const count = 5;
  const { createWorker, startWorkflow } = helpers(t);
  const worker = await createWorker({ activities: streamActivities });
  await worker.runUntil(async () => {
    const handle = await startWorkflow(binaryPublishWorkflow, { args: [count] });
    const items = await collectItems(handle, undefined, 0, count);
    t.is(items.length, count);
    for (let i = 0; i < count; i++) {
      const encoding = items[i]!.data.metadata?.['encoding'];
      t.is(encoding && decoder.decode(encoding), 'binary/plain');
      t.deepEqual(payloadBytes(items[i]!.data), encoder.encode(`item-${i}`));
    }
    await handle.signal('close');
  });
});

test('topic_filtering — subscriber gets only requested topics', async (t) => {
  const count = 9;
  const { createWorker, startWorkflow } = helpers(t);
  const worker = await createWorker({ activities: streamActivities });
  await worker.runUntil(async () => {
    const handle = await startWorkflow(multiTopicWorkflow, { args: [count] });

    const aItems = await collectItems(handle, ['a'], 0, 3);
    t.is(aItems.length, 3);
    t.true(aItems.every((it) => it.topic === 'a'));

    const acItems = await collectItems(handle, ['a', 'c'], 0, 6);
    t.is(acItems.length, 6);
    t.true(acItems.every((it) => it.topic === 'a' || it.topic === 'c'));

    const allItems = await collectItems(handle, undefined, 0, 9);
    t.is(allItems.length, 9);

    await handle.signal('close');
  });
});

test('subscribe_from_offset_and_per_item_offsets — non-zero starts and global offsets', async (t) => {
  const count = 5;
  const { createWorker, startWorkflow } = helpers(t);
  const worker = await createWorker();
  await worker.runUntil(async () => {
    const handle = await startWorkflow(workflowSidePublishWorkflow, { args: [count] });

    // From offset 0 — all items, offsets 0..count-1.
    const allItems = await collectItems(handle, undefined, 0, count);
    t.is(allItems.length, count);
    for (let i = 0; i < count; i++) {
      t.is(allItems[i]!.offset, i);
      t.is(payloadString(allItems[i]!.data), `item-${i}`);
    }

    // From offset 3 — items 3, 4 with offsets 3, 4.
    const laterItems = await collectItems(handle, undefined, 3, 2);
    t.is(laterItems.length, 2);
    t.is(laterItems[0]!.offset, 3);
    t.is(payloadString(laterItems[0]!.data), 'item-3');
    t.is(laterItems[1]!.offset, 4);
    t.is(payloadString(laterItems[1]!.data), 'item-4');

    await handle.signal('close');
  });
});

test('per_item_offsets_with_topic_filter — offsets are global, not per-topic', async (t) => {
  const count = 9;
  const { createWorker, startWorkflow } = helpers(t);
  const worker = await createWorker({ activities: streamActivities });
  await worker.runUntil(async () => {
    const handle = await startWorkflow(multiTopicWorkflow, { args: [count] });

    const aItems = await collectItems(handle, ['a'], 0, 3);
    t.is(aItems[0]!.offset, 0);
    t.is(aItems[1]!.offset, 3);
    t.is(aItems[2]!.offset, 6);

    const bItems = await collectItems(handle, ['b'], 0, 3);
    t.is(bItems[0]!.offset, 1);
    t.is(bItems[1]!.offset, 4);
    t.is(bItems[2]!.offset, 7);

    await handle.signal('close');
  });
});

test('poll_truncated_offset_returns_application_failure', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);
  const { env } = t.context;
  const worker = await createWorker();
  await worker.runUntil(async () => {
    const handle = await startWorkflow(truncateWorkflow, { args: [] });

    const items: PublishEntry[] = [];
    for (let i = 0; i < 5; i++) items.push(entry('events', `item-${i}`));
    await handle.signal<[PublishInput]>(workflowStreamPublishSignal, {
      items,
      publisher_id: '',
      sequence: 0,
    });
    // Truncate via update — completion is explicit.
    await handle.executeUpdate(truncateUpdate, { args: [3] });

    // Poll from offset 1 (truncated) must raise WorkflowUpdateFailedError
    // with ApplicationFailure cause of type 'TruncatedOffset'.
    const rawHandle = env.client.workflow.getHandle(handle.workflowId);
    const err = (await t.throwsAsync(
      rawHandle.executeUpdate<PollResult, [PollInput]>(workflowStreamPollUpdate, {
        args: [{ topics: [], from_offset: 1 }],
      }),
      { instanceOf: WorkflowUpdateFailedError }
    )) as WorkflowUpdateFailedError;
    t.true(err.cause instanceof ApplicationFailure);
    t.is((err.cause as ApplicationFailure).type, 'TruncatedOffset');

    // Workflow is still usable.
    const after = await collectItems(handle, undefined, 3, 2);
    t.is(after.length, 2);
    t.is(after[0]!.offset, 3);

    await handle.signal('close');
  });
});

test('poll_parked_across_truncate_sees_all_events', async (t) => {
  // Regression for #2263: a poll parked on from_offset=1 must not miss 'B'
  // when the workflow publishes 'B', truncates, and publishes 'C' in a
  // single task while the poll is parked.
  const { createWorker, startWorkflow } = helpers(t);
  const { env } = t.context;
  const worker = await createWorker();
  await worker.runUntil(async () => {
    const handle = await startWorkflow(truncateWhileParkedWorkflow, { args: [] });
    const rawHandle = env.client.workflow.getHandle(handle.workflowId);

    // Consume 'A' so the next poll starts from_offset=1.
    const first = await rawHandle.executeUpdate<PollResult, [PollInput]>(workflowStreamPollUpdate, {
      args: [{ topics: [], from_offset: 0 }],
    });
    t.is(first.items.length, 1);
    t.is(payloadString(decodePayloadWire(first.items[0]!.data)), 'A');

    // Park from_offset=1. waitForStage: 'ACCEPTED' ensures the update has
    // actually been admitted into the workflow (and is therefore blocked
    // on condition()) before we trigger the race below — otherwise the
    // signal could land first and the poll would just observe post-truncate
    // state without ever having been parked.
    const parkedUpdate = await rawHandle.startUpdate<PollResult, [PollInput]>(workflowStreamPollUpdate, {
      args: [{ topics: [], from_offset: 1 }],
      waitForStage: 'ACCEPTED',
    });
    await handle.signal('triggerContinue');

    const result = await parkedUpdate.result();
    t.deepEqual(
      result.items.map((i) => payloadString(decodePayloadWire(i.data))),
      ['B', 'C']
    );

    await handle.signal('close');
  });
});

test('subscribe_recovers_from_truncation — client auto-restarts from 0', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);
  const worker = await createWorker();
  await worker.runUntil(async () => {
    const handle = await startWorkflow(truncateWorkflow, { args: [] });

    const items: PublishEntry[] = [];
    for (let i = 0; i < 5; i++) items.push(entry('events', `item-${i}`));
    await handle.signal<[PublishInput]>(workflowStreamPublishSignal, {
      items,
      publisher_id: '',
      sequence: 0,
    });
    // Truncate via update — explicit completion.
    await handle.executeUpdate(truncateUpdate, { args: [3] });

    // subscribe() from offset 1 (truncated) — client should recover and
    // deliver items from baseOffset (3) onward.
    const received = await collectItems(handle, undefined, 1, 2);
    t.is(received.length, 2);
    t.is(received[0]!.offset, 3);

    await handle.signal('close');
  });
});

test('force_flush — forceFlush wakes flusher despite 1h interval', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const worker = await createWorker({
    activities: {
      async publishWithForceFlush(): Promise<void> {
        // Longer than the test timeout: only forceFlush can deliver before release.
        await using client = WorkflowStreamClient.fromWithinActivity({ batchInterval: '1 hour' });
        const events = client.topic<string>('events');
        events.publish('normal-0');
        events.publish('normal-1');
        events.publish('force-flush', { forceFlush: true });
        await Promise.race([released, cancelled()]);
      },
    },
  });
  await worker.runUntil(async () => {
    const handle = await startWorkflow(forceFlushWorkflow, { args: [] });
    try {
      const items = await collectItems(handle, undefined, 0, 3, 10 * 60_000);
      t.deepEqual(
        items.map((item) => payloadString(item.data)),
        ['normal-0', 'normal-1', 'force-flush']
      );
    } finally {
      // Disposal cannot flush until the subscriber has observed the items.
      release();
      await handle.signal('close');
      await handle.result();
    }
  });
});

test('dispose_flushes_on_exit — await using drains buffer', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);
  const count = 5;
  const worker = await createWorker({ activities: streamActivities });
  await worker.runUntil(async () => {
    const handle = await startWorkflow(flushOnExitWorkflow, { args: [count] });
    const items = await collectItems(handle, undefined, 0, count, 15_000);
    t.is(items.length, count);
    for (let i = 0; i < count; i++) {
      t.is(payloadString(items[i]!.data), `item-${i}`);
    }
    await handle.signal('close');
  });
});

test('max_batch_size — triggers flush without waiting for timer', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);
  const count = 7;
  const worker = await createWorker({ activities: streamActivities });
  await worker.runUntil(async () => {
    const handle = await startWorkflow(maxBatchWorkflow, { args: [count] });
    const items = await collectItems(handle, undefined, 0, count + 1, 15_000);
    t.is(items.length, count + 1);
    for (let i = 0; i < count; i++) {
      t.is(payloadString(items[i]!.data), `item-${i}`);
    }
    await handle.signal('close');
  });
});

test('dedup_rejects_duplicate_signal — same publisher+sequence is dropped', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);
  const worker = await createWorker();
  await worker.runUntil(async () => {
    const handle = await startWorkflow(basicWorkflowStreamWorkflow, { args: [] });

    await handle.signal<[PublishInput]>(workflowStreamPublishSignal, {
      items: [entry('events', 'item-0')],
      publisher_id: 'test-pub',
      sequence: 1,
    });
    await handle.signal<[PublishInput]>(workflowStreamPublishSignal, {
      items: [entry('events', 'duplicate')],
      publisher_id: 'test-pub',
      sequence: 1,
    });
    await handle.signal<[PublishInput]>(workflowStreamPublishSignal, {
      items: [entry('events', 'item-1')],
      publisher_id: 'test-pub',
      sequence: 2,
    });

    // collectItems' update call acts as a barrier — prior signals processed.
    const items = await collectItems(handle, undefined, 0, 2);
    t.is(items.length, 2);
    t.is(payloadString(items[0]!.data), 'item-0');
    t.is(payloadString(items[1]!.data), 'item-1');

    const offset = await handle.query<number>(workflowStreamOffsetQuery);
    t.is(offset, 2);

    await handle.signal('close');
  });
});

test('truncate_stream — truncate discards prefix and adjusts base', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);
  const worker = await createWorker();
  await worker.runUntil(async () => {
    const handle = await startWorkflow(truncateWorkflow, { args: [] });

    const items: PublishEntry[] = [];
    for (let i = 0; i < 5; i++) items.push(entry('events', `item-${i}`));
    await handle.signal<[PublishInput]>(workflowStreamPublishSignal, {
      items,
      publisher_id: '',
      sequence: 0,
    });

    const first = await collectItems(handle, undefined, 0, 5);
    t.is(first.length, 5);

    // Truncate via update — returns after the handler completes.
    await handle.executeUpdate(truncateUpdate, { args: [3] });

    // Offset should still be 5 (truncation moves base_offset, not tail).
    const offset = await handle.query<number>(workflowStreamOffsetQuery);
    t.is(offset, 5);

    const after = await collectItems(handle, undefined, 3, 2);
    t.is(after.length, 2);
    t.is(payloadString(after[0]!.data), 'item-3');
    t.is(payloadString(after[1]!.data), 'item-4');

    await handle.signal('close');
  });
});

test('truncate_past_end_raises_application_failure', async (t) => {
  // truncate() with an offset past the end of the log surfaces as
  // WorkflowUpdateFailedError with cause type 'TruncateOutOfRange'.
  // The workflow task must not be poisoned: a follow-up poll still works.
  const { createWorker, startWorkflow } = helpers(t);
  const worker = await createWorker();
  await worker.runUntil(async () => {
    const handle = await startWorkflow(truncateWorkflow, { args: [] });

    const items: PublishEntry[] = [];
    for (let i = 0; i < 2; i++) items.push(entry('events', `item-${i}`));
    await handle.signal<[PublishInput]>(workflowStreamPublishSignal, {
      items,
      publisher_id: '',
      sequence: 0,
    });

    // Only 2 items exist; asking to truncate to offset 5 is out of range.
    const err = (await t.throwsAsync(handle.executeUpdate(truncateUpdate, { args: [5] }), {
      instanceOf: WorkflowUpdateFailedError,
    })) as WorkflowUpdateFailedError;
    t.true(err.cause instanceof ApplicationFailure);
    t.is((err.cause as ApplicationFailure).type, 'TruncateOutOfRange');

    // Workflow task wasn't poisoned — a valid poll still completes.
    const after = await collectItems(handle, undefined, 0, 2);
    t.is(after.length, 2);

    await handle.signal('close');
  });
});

test('explicit_flush_barrier — flush() returns once items are confirmed', async (t) => {
  // flush() is a synchronization point. With a 60s batchInterval, a
  // regression that silently relies on the background timer would hang
  // (and miss the per-test timeout) rather than slow-pass.
  const { createWorker, startWorkflow } = helpers(t);
  const worker = await createWorker();
  await worker.runUntil(async () => {
    const handle = await startWorkflow(basicWorkflowStreamWorkflow, { args: [] });

    const stream = new WorkflowStreamClient(handle, { batchInterval: '60 seconds' });

    // 1. Empty-buffer flush is a no-op (must not block).
    t.is(await stream.getOffset(), 0);
    await stream.flush();
    t.is(await stream.getOffset(), 0);

    // 2. Flush makes prior publishes visible without waiting on the
    // 60s batch timer.
    const events = stream.topic('events');
    events.publish(encoder.encode('a'));
    events.publish(encoder.encode('b'));
    events.publish(encoder.encode('c'));
    await stream.flush();
    t.is(await stream.getOffset(), 3);

    // 3. Second flush with no new items is a no-op.
    await stream.flush();
    t.is(await stream.getOffset(), 3);

    await handle.signal('close');
  });
});

test('subscribe_accepts_string_topic — single-string convenience', async (t) => {
  // subscribe(topics='a') is equivalent to subscribe(topics=['a']).
  const count = 9;
  const { createWorker, startWorkflow } = helpers(t);
  const worker = await createWorker({ activities: streamActivities });
  await worker.runUntil(async () => {
    const handle = await startWorkflow(multiTopicWorkflow, { args: [count] });

    const client = new WorkflowStreamClient(handle);
    const items: WorkflowStreamItem[] = [];
    const gen = client.subscribe('a', 0, { pollCooldown: 0 });
    for await (const item of gen) {
      items.push(item);
      if (items.length >= 3) {
        await gen.return();
        break;
      }
    }
    t.is(items.length, 3);
    t.true(items.every((it) => it.topic === 'a'));

    await handle.signal('close');
  });
});

test('ttl_pruning_in_get_state — old publisher pruned, new publisher kept', async (t) => {
  // pub-old arrives first, then wall-clock gap, then pub-new. TTL=0.5s
  // prunes pub-old (~1s old) but keeps pub-new (~0s).
  //
  // The gap is generous relative to TTL (1.0s / 0.5s) so the test
  // tolerates multi-hundred-ms scheduling jitter in both directions.
  const { createWorker, startWorkflow } = helpers(t);
  const worker = await createWorker();
  await worker.runUntil(async () => {
    const handle = await startWorkflow(ttlTestWorkflow, { args: [] });

    await handle.signal<[PublishInput]>(workflowStreamPublishSignal, {
      items: [entry('events', 'old')],
      publisher_id: 'pub-old',
      sequence: 1,
    });

    // Sanity: pub-old is recorded (generous TTL retains it).
    // Generous TTL: 9999 seconds, expressed in ms.
    const before = await handle.query<WorkflowStreamState, [number]>(getStateWithTtlQuery, 9999_000);
    t.true('pub-old' in before.publisher_sequences);

    // Wall-clock gap so workflow.time() advances between the two signals.
    await new Promise((r) => setTimeout(r, 1000));

    await handle.signal<[PublishInput]>(workflowStreamPublishSignal, {
      items: [entry('events', 'new')],
      publisher_id: 'pub-new',
      sequence: 1,
    });

    // 500 ms TTL: pub-old (~1s old) is pruned, pub-new (~0s old) is kept.
    const state = await handle.query<WorkflowStreamState, [number]>(getStateWithTtlQuery, 500);
    t.false('pub-old' in state.publisher_sequences);
    t.true('pub-new' in state.publisher_sequences);
    t.is(state.log.length, 2);

    await handle.signal('close');
  });
});

test('continue_as_new_typed — log, offsets, AND dedup state survive CAN', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);
  const { env } = t.context;
  const worker = await createWorker();
  await worker.runUntil(async () => {
    const workflowId = `stream-can-${randomUUID()}`;
    const handle = await startWorkflow(continueAsNewTypedWorkflow, {
      args: [{}],
      workflowId,
    });

    // Seed publisher dedup state (pub / sequence=1) so we can verify it
    // survives CAN.
    await handle.signal<[PublishInput]>(workflowStreamPublishSignal, {
      items: [entry('events', 'item-0'), entry('events', 'item-1'), entry('events', 'item-2')],
      publisher_id: 'pub',
      sequence: 1,
    });

    const before = await collectItems(handle, undefined, 0, 3);
    t.is(before.length, 3);

    await handle.signal('triggerContinue');

    // Wait for CAN (new run-id on a fresh handle).
    const deadline = Date.now() + 10_000;
    let newRunId: string | undefined;
    while (Date.now() < deadline) {
      const fresh = env.client.workflow.getHandle(workflowId);
      const desc = await fresh.describe();
      if (desc.runId !== handle.firstExecutionRunId) {
        newRunId = desc.runId;
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    t.truthy(newRunId, 'CAN should produce a new run id');

    const newHandle = env.client.workflow.getHandle(workflowId);

    // Log contents and offsets preserved across CAN.
    const afterItems = await collectItems(newHandle, undefined, 0, 3);
    t.deepEqual(
      afterItems.map((i) => payloadString(i.data)),
      ['item-0', 'item-1', 'item-2']
    );
    t.deepEqual(
      afterItems.map((i) => i.offset),
      [0, 1, 2]
    );

    // Dedup state preserved: publisher_sequences carries {pub: 1} after CAN.
    const seqsAfterCan = await newHandle.query<Record<string, number>>(publisherSequencesQuery);
    t.deepEqual(seqsAfterCan, { pub: 1 });

    // Re-sending publisher_id='pub', sequence=1 must be rejected — log and
    // publisher_sequences unchanged.
    await newHandle.signal<[PublishInput]>(workflowStreamPublishSignal, {
      items: [entry('events', 'dup')],
      publisher_id: 'pub',
      sequence: 1,
    });
    const seqsAfterDup = await newHandle.query<Record<string, number>>(publisherSequencesQuery);
    t.deepEqual(seqsAfterDup, { pub: 1 });

    // Fresh sequence from same publisher accepted; item-3 lands at offset 3.
    await newHandle.signal<[PublishInput]>(workflowStreamPublishSignal, {
      items: [entry('events', 'item-3')],
      publisher_id: 'pub',
      sequence: 2,
    });
    const seqsAfterAccept = await newHandle.query<Record<string, number>>(publisherSequencesQuery);
    t.deepEqual(seqsAfterAccept, { pub: 2 });

    const finalItems = await collectItems(newHandle, undefined, 0, 4);
    t.deepEqual(
      finalItems.map((i) => payloadString(i.data)),
      ['item-0', 'item-1', 'item-2', 'item-3']
    );
    t.is(finalItems[3]!.offset, 3);

    await newHandle.signal('close');
  });
});

test('continue_as_new_helper — log and offsets survive CAN via WorkflowStream.continueAsNew', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);
  const { env } = t.context;
  const worker = await createWorker();
  await worker.runUntil(async () => {
    const workflowId = `stream-can-helper-${randomUUID()}`;
    const handle = await startWorkflow(continueAsNewHelperWorkflow, {
      args: [{}],
      workflowId,
    });

    await handle.signal<[PublishInput]>(workflowStreamPublishSignal, {
      items: [entry('events', 'item-0'), entry('events', 'item-1')],
      publisher_id: 'pub',
      sequence: 1,
    });

    const before = await collectItems(handle, undefined, 0, 2);
    t.is(before.length, 2);

    await handle.signal('triggerContinue');

    const deadline = Date.now() + 10_000;
    let newRunId: string | undefined;
    while (Date.now() < deadline) {
      const fresh = env.client.workflow.getHandle(workflowId);
      const desc = await fresh.describe();
      if (desc.runId !== handle.firstExecutionRunId) {
        newRunId = desc.runId;
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    t.truthy(newRunId, 'CAN should produce a new run id');

    const newHandle = env.client.workflow.getHandle(workflowId);
    const afterItems = await collectItems(newHandle, undefined, 0, 2);
    t.deepEqual(
      afterItems.map((i) => payloadString(i.data)),
      ['item-0', 'item-1']
    );
    t.deepEqual(
      afterItems.map((i) => i.offset),
      [0, 1]
    );

    await newHandle.signal('close');
  });
});

test('follow_continue_as_new — describes the polled run, not the latest', async (t) => {
  // Regression test for continue-as-new detection. followContinueAsNew must
  // describe the specific run a poll was admitted to — a rolled-over run is
  // closed with status CONTINUED_AS_NEW, whereas the latest (successor) run
  // reports RUNNING. The previous implementation described the latest run, so
  // the check never fired and a poll failure during a rollover stopped the
  // subscription instead of following it.
  //
  // Driving the exact poll-failure race deterministically is impractical (the
  // workflow drains in-flight polls before continuing-as-new), so this asserts
  // the helper's decision directly against a real post-rollover run.
  const { createWorker, startWorkflow } = helpers(t);
  const { env } = t.context;
  const worker = await createWorker();
  await worker.runUntil(async () => {
    const workflowId = `stream-can-follow-${randomUUID()}`;
    const handle = await startWorkflow(continueAsNewHelperWorkflow, {
      args: [{}],
      workflowId,
    });
    await handle.signal<[PublishInput]>(workflowStreamPublishSignal, {
      items: [entry('events', 'item-0')],
      publisher_id: 'pub',
      sequence: 1,
    });
    const oldRunId = handle.firstExecutionRunId;

    await handle.signal('triggerContinue');
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const desc = await env.client.workflow.getHandle(workflowId).describe();
      if (desc.runId !== oldRunId) break;
      await new Promise((r) => setTimeout(r, 200));
    }

    // The fix's premise: the polled (old) run reports CONTINUED_AS_NEW; the
    // latest run reports RUNNING.
    const oldDesc = await env.client.workflow.getHandle(workflowId, oldRunId).describe();
    t.is(oldDesc.status.name, 'CONTINUED_AS_NEW');
    const latestDesc = await env.client.workflow.getHandle(workflowId).describe();
    t.is(latestDesc.status.name, 'RUNNING');

    const client = WorkflowStreamClient.create(env.client, workflowId);
    const interruptedHandle = {
      ...handle,
      async startUpdate() {
        return {
          workflowRunId: oldRunId,
          async result() {
            throw new WorkflowUpdateFailedError(
              'Workflow closed during poll',
              ApplicationFailure.create({ type: 'AcceptedUpdateCompletedWorkflow' })
            );
          },
        };
      },
    } as unknown as WorkflowHandle;
    (client as unknown as { handle: WorkflowHandle }).handle = interruptedHandle;
    const subscription = client.topic<string>('events').subscribe(0, { pollCooldown: 0 });
    const first = await subscription.next();
    t.deepEqual(first.value?.data, encoder.encode('item-0'));
    await subscription.return();

    await env.client.workflow.getHandle(workflowId).signal('close');
  });
});

test('subscribe_retries_while_draining — draining poll rejection is retried, not surfaced', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);
  const { env } = t.context;
  const worker = await createWorker();
  await worker.runUntil(async () => {
    const workflowId = `stream-draining-${randomUUID()}`;
    const handle = await startWorkflow(drainingGateWorkflow, { args: [{}], workflowId });
    await handle.signal<[PublishInput]>(workflowStreamPublishSignal, {
      items: [entry('events', 'item-0')],
      publisher_id: 'pub',
      sequence: 1,
    });

    const stream = WorkflowStreamClient.create(env.client, workflowId);
    const received: WorkflowStreamItem[] = [];
    let consumeError: unknown;
    const consume = (async () => {
      for await (const item of stream.subscribe(undefined, 0, { pollCooldown: 0 })) {
        received.push(item);
      }
    })().catch((err) => {
      consumeError = err;
    });

    const waitFor = async (pred: () => boolean, timeoutMs = 10_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    };

    try {
      await waitFor(() => received.length >= 1);
      t.is(received.length, 1);

      // Detach; the subscriber's polls are now rejected with StreamDraining.
      // The subscription must keep retrying, not error out.
      await handle.signal('triggerContinue');
      await new Promise((r) => setTimeout(r, 1000));
      t.is(consumeError, undefined, 'draining rejection must not end the subscription');
      t.deepEqual(await handle.query(workflowStreamPollQuery, { topics: [], from_offset: 1 }), {
        items: [],
        next_offset: 1,
        more_ready: false,
      });

      // Release: the workflow continues-as-new; the subscription resumes on the
      // successor run and receives an item published there.
      await handle.signal('release');
      let newRun = false;
      const deadline = Date.now() + 10_000;
      while (!newRun && Date.now() < deadline) {
        const desc = await env.client.workflow.getHandle(workflowId).describe();
        newRun = desc.runId !== handle.firstExecutionRunId;
        if (!newRun) await new Promise((r) => setTimeout(r, 100));
      }
      t.true(newRun, 'CAN should produce a new run id');

      const newHandle = env.client.workflow.getHandle(workflowId);
      await newHandle.signal<[PublishInput]>(workflowStreamPublishSignal, {
        items: [entry('events', 'item-1')],
        publisher_id: 'pub',
        sequence: 2,
      });

      await waitFor(() => received.length >= 2);
      t.deepEqual(
        received.map((i) => payloadString(i.data)),
        ['item-0', 'item-1']
      );
      t.deepEqual(
        received.map((i) => i.offset),
        [0, 1]
      );
    } finally {
      // Closing the (successor) run ends the stream cleanly, so subscribe()
      // returns and the consume loop completes.
      await env.client.workflow.getHandle(workflowId).signal('close');
      await consume;
    }
  });
});

test('poll_more_ready_when_response_exceeds_size_limit — 1MB cap', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);
  const { env } = t.context;
  const worker = await createWorker();
  await worker.runUntil(async () => {
    const handle = await startWorkflow(basicWorkflowStreamWorkflow, { args: [] });

    const chunk = new Uint8Array(200_000).fill('x'.charCodeAt(0));
    const chunkPayload = defaultPayloadConverter.toPayload(chunk);
    for (let i = 0; i < 8; i++) {
      await handle.signal<[PublishInput]>(workflowStreamPublishSignal, {
        items: [{ topic: 'big', data: encodePayloadWire(chunkPayload) }],
        publisher_id: '',
        sequence: 0,
      });
    }

    // The update acts as a barrier for all prior publish signals.
    const rawHandle = env.client.workflow.getHandle(handle.workflowId);
    const first = await rawHandle.executeUpdate<PollResult, [PollInput]>(workflowStreamPollUpdate, {
      args: [{ topics: [], from_offset: 0 }],
    });
    t.is(first.more_ready, true);
    t.true(first.items.length < 8);
    t.true(first.next_offset < 8);

    // Drain the rest.
    let gathered = first.items.length;
    let offset = first.next_offset;
    let last: PollResult = first;
    while (gathered < 8) {
      last = await rawHandle.executeUpdate<PollResult, [PollInput]>(workflowStreamPollUpdate, {
        args: [{ topics: [], from_offset: offset }],
      });
      gathered += last.items.length;
      offset = last.next_offset;
    }
    t.is(gathered, 8);
    // The final poll that drained the log should set more_ready=false.
    t.is(last.more_ready, false);

    await handle.signal('close');
  });
});

test('subscribe_iterates_through_more_ready — caller sees all items', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);
  const worker = await createWorker();
  await worker.runUntil(async () => {
    const handle = await startWorkflow(basicWorkflowStreamWorkflow, { args: [] });
    const chunk = new Uint8Array(200_000).fill('x'.charCodeAt(0));
    const chunkPayload = defaultPayloadConverter.toPayload(chunk);
    for (let i = 0; i < 8; i++) {
      await handle.signal<[PublishInput]>(workflowStreamPublishSignal, {
        items: [{ topic: 'big', data: encodePayloadWire(chunkPayload) }],
        publisher_id: '',
        sequence: 0,
      });
    }
    const items = await collectItems(handle, undefined, 0, 8, 15_000);
    t.is(items.length, 8);
    for (const item of items) {
      t.is(payloadBytes(item.data).length, chunk.length);
    }
    await handle.signal('close');
  });
});

test('flush_retry_preserves_items_after_failures — behavioral retry coverage', async (t) => {
  // Inject signal failures on the handle so the client exercises its retry
  // path. Then let delivery succeed and verify items arrive in publish
  // order, exactly once — no drops, no duplicates, no reorderings.
  const { createWorker, startWorkflow } = helpers(t);
  const worker = await createWorker();
  await worker.runUntil(async () => {
    const handle = await startWorkflow(basicWorkflowStreamWorkflow, { args: [] });

    const stream = new WorkflowStreamClient(handle);
    const realSignal = handle.signal.bind(handle);
    let failRemaining = 2;
    (handle as unknown as { signal: typeof handle.signal }).signal = (async (...args: unknown[]) => {
      if (failRemaining > 0) {
        failRemaining -= 1;
        throw new Error('simulated delivery failure');
      }
      return realSignal(...(args as Parameters<typeof handle.signal>));
    }) as typeof handle.signal;

    const events = stream.topic('events');
    events.publish(encoder.encode('item-0'));
    events.publish(encoder.encode('item-1'));
    await t.throwsAsync((stream as unknown as { _doFlush(): Promise<void> })._doFlush(), {
      message: /simulated/,
    });

    // Publish more during the failed state — must not overtake the pending
    // retry on eventual delivery.
    events.publish(encoder.encode('item-2'));
    await t.throwsAsync((stream as unknown as { _doFlush(): Promise<void> })._doFlush(), {
      message: /simulated/,
    });

    // Third flush delivers the pending retry batch.
    await (stream as unknown as { _doFlush(): Promise<void> })._doFlush();
    // Fourth flush delivers the buffered 'item-2'.
    await (stream as unknown as { _doFlush(): Promise<void> })._doFlush();

    const items = await collectItems(handle, undefined, 0, 3);
    t.deepEqual(
      items.map((i) => payloadString(i.data)),
      ['item-0', 'item-1', 'item-2']
    );

    await handle.signal('close');
  });
});

// Retry running this test with Bun once https://github.com/oven-sh/bun/issues/36828 is resolved
(isBun ? test.skip : test)('flush_raises_after_max_retry_duration — timeout surfaces, client resumes', async (t) => {
  const { env } = t.context;
  const bogus = env.client.workflow.getHandle(`no-such-workflow-${randomUUID()}`);
  const client = new WorkflowStreamClient(bogus, {
    batchInterval: '100 milliseconds',
    maxRetryDuration: '200 milliseconds',
  });
  client.topic('events').publish(encoder.encode('will-be-lost'));
  // Establish the pending retry state before waiting for it to expire.
  await t.throwsAsync(client.flush(), { instanceOf: WorkflowNotFoundError });
  await new Promise((r) => setTimeout(r, 500));
  await t.throwsAsync(client[Symbol.asyncDispose](), { instanceOf: FlushTimeoutError });
});

for (const status of ['COMPLETED', 'FAILED', 'CANCELLED', 'TERMINATED', 'TIMED_OUT'] as const) {
  test(`closed_stream_${status} — cold replay retains items without history writes`, async (t) => {
    const { createWorker, startWorkflow } = helpers(t);
    const worker = await createWorker({ maxCachedWorkflows: 0 });
    await worker.runUntil(async () => {
      const handle = await startWorkflow(terminalWorkflowStreamWorkflow, {
        args: [status === 'FAILED'],
        ...(status === 'TIMED_OUT' ? { workflowRunTimeout: '2 seconds' } : {}),
      });
      t.is(await handle.query(workflowStreamOffsetQuery), 2);
      if (status === 'CANCELLED') await handle.cancel();
      else if (status === 'TERMINATED') await handle.terminate();
      else if (status !== 'TIMED_OUT') await handle.signal('close');
      if (status === 'COMPLETED') await handle.result();
      else await t.throwsAsync(handle.result());
      t.is((await handle.describe()).status.name, status);
      const before = (await handle.fetchHistory()).events?.length;
      const client = new WorkflowStreamClient(handle);
      const items: WorkflowStreamItem<string>[] = [];
      for await (const item of client.topic<string>('events').subscribe(0, { pollCooldown: 0 })) items.push(item);
      t.deepEqual(
        items.map(({ data, offset }) => [data, offset]),
        [
          ['first', 0],
          ['second', 1],
        ]
      );
      t.true((await client.subscribe(['absent'], 0).next()).done);
      t.true((await client.subscribe(undefined, 2).next()).done);
      t.is((await handle.fetchHistory()).events?.length, before);
    });
  });
}

test('poll_query — immediate, read-only and clamps truncated offsets', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);
  const worker = await createWorker();
  await worker.runUntil(async () => {
    const handle = await startWorkflow(truncateWorkflow);
    const empty = await handle.query(workflowStreamPollQuery, { topics: [], from_offset: 0 });
    t.deepEqual(empty, { items: [], next_offset: 0, more_ready: false });
    await handle.signal(workflowStreamPublishSignal, {
      items: [entry('events', 'a'), entry('events', 'b'), entry('events', 'c')],
      publisher_id: 'query-test',
      sequence: 1,
    });
    await handle.executeUpdate(truncateUpdate, { args: [2] });
    await handle.signal('close');
    await handle.result();
    const result = await handle.query(workflowStreamPollQuery, { topics: ['events'], from_offset: 1 });
    t.deepEqual(
      result.items.map(({ offset, data }) => [offset, payloadString(decodePayloadWire(data))]),
      [[2, 'c']]
    );
    const resumed = new WorkflowStreamClient(handle).topic<string>('events').subscribe(1);
    t.is((await resumed.next()).value?.offset, 2);
    t.true((await resumed.next()).done);
  });
});

test('closed_stream_pagination — delivers every response-limited page before completion', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);
  const worker = await createWorker({ maxCachedWorkflows: 0 });
  await worker.runUntil(async () => {
    const handle = await startWorkflow(basicWorkflowStreamWorkflow);
    const value = 'x'.repeat(400_000);
    for (let i = 0; i < 3; i++) {
      await handle.signal(workflowStreamPublishSignal, {
        items: [entry('events', value)],
        publisher_id: 'pages',
        sequence: i + 1,
      });
    }
    await handle.signal('close');
    await handle.result();
    const first = await handle.query(workflowStreamPollQuery, { topics: ['events'], from_offset: 0 });
    t.true(first.more_ready);
    const items: WorkflowStreamItem[] = [];
    for await (const item of new WorkflowStreamClient(handle).subscribe()) items.push(item);
    t.deepEqual(
      items.map(({ offset }) => offset),
      [0, 1, 2]
    );
    t.true(items.every(({ data }) => payloadString(data) === value));
  });
});

test('closed_stream — empty retained stream finishes immediately', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);
  const worker = await createWorker();
  await worker.runUntil(async () => {
    const handle = await startWorkflow(basicWorkflowStreamWorkflow);
    await handle.signal('close');
    await handle.result();
    t.true((await new WorkflowStreamClient(handle).subscribe().next()).done);
  });
});

test('explicit_run — reads the closed run after its workflow ID is reused', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);
  const worker = await createWorker({ maxCachedWorkflows: 0 });
  const { env } = t.context;
  await worker.runUntil(async () => {
    const workflowId = `stream-reuse-${randomUUID()}`;
    const old = await startWorkflow(workflowSidePublishWorkflow, { args: [2], workflowId });
    await old.signal('close');
    await old.result();
    const current = await startWorkflow(basicWorkflowStreamWorkflow, { workflowId });
    const pinned = env.client.workflow.getHandle(workflowId, old.firstExecutionRunId);
    const values = [];
    for await (const item of new WorkflowStreamClient(pinned).topic<string>('events').subscribe())
      values.push(item.data);
    t.deepEqual(values, ['item-0', 'item-1']);
    await current.signal('close');
    await current.result();
  });
});

test('closed_stream — honors configured query rejection', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);
  const worker = await createWorker();
  const { env } = t.context;
  await worker.runUntil(async () => {
    const handle = await startWorkflow(terminalWorkflowStreamWorkflow, { args: [false] });
    await handle.signal('close');
    await handle.result();
    const client = new WorkflowClient({
      connection: env.connection,
      namespace: env.namespace,
      queryRejectCondition: 'NOT_OPEN',
    });
    const stream = new WorkflowStreamClient(client.getHandle(handle.workflowId, handle.firstExecutionRunId));
    await t.throwsAsync(stream.subscribe().next(), { name: 'QueryRejectedError' });
  });
});

test('closed_stream — round-trips query envelopes through configured payload codecs', async (t) => {
  const { createWorker, taskQueue } = helpers(t);
  const { env } = t.context;
  const transform = (payloads: Payload[]) =>
    payloads.map((payload) => ({
      ...payload,
      data: payload.data?.map((byte) => byte ^ 0xff),
    }));
  const dataConverter = {
    payloadCodecs: [
      {
        async encode(payloads: Payload[]) {
          return transform(payloads);
        },
        async decode(payloads: Payload[]) {
          return transform(payloads);
        },
      },
    ],
  };
  const worker = await createWorker({ dataConverter, maxCachedWorkflows: 0 });
  const client = new Client({ connection: env.connection, namespace: env.namespace, dataConverter });
  await worker.runUntil(async () => {
    const handle = await client.workflow.start(terminalWorkflowStreamWorkflow, {
      workflowId: `stream-codec-${randomUUID()}`,
      taskQueue,
      args: [false],
    });
    await handle.signal('close');
    await handle.result();
    const values = [];
    for await (const item of WorkflowStreamClient.create(client, handle.workflowId)
      .topic<string>('events')
      .subscribe()) {
      values.push(item.data);
    }
    t.deepEqual(values, ['first', 'second']);
  });
});

test('closed_stream — missing poll Query handlers remain visible to upgraded clients', async (t) => {
  const { createWorker, startWorkflow } = helpers(t);
  const worker = await createWorker();
  await worker.runUntil(async () => {
    const handle = await startWorkflow(terminalWorkflowStreamWorkflow, { args: [false, false] });
    await handle.signal('close');
    await handle.result();
    await t.throwsAsync(new WorkflowStreamClient(handle).subscribe().next(), { name: 'QueryNotRegisteredError' });
  });
});
