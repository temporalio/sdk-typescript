import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { WorkflowHandle } from '@temporalio/client';
import { waitUntil } from './helpers';
import { testWorkflowHistory } from './helpers-history';
import { timeoutIsolation } from './workflows/timeout-isolation';

// Fixtures are produced by v1.27.0 (0ab195b72d886d97c7e34b2e5b0992e11de2f19e),
// with its pinned Core and dependencies, not by the fixed SDK. To recapture on that tag:
// TEMPORAL_CAPTURE_HISTORY=1.27.0 RUN_INTEGRATION_TESTS=true \
//   pnpm ava lib/test-timeout-isolation-replay.js
// Normal runs only replay. The first two histories must succeed both before and after #2787;
// the third documents corruption that already failed replay before the fix.

async function waitForTimer(handle: WorkflowHandle): Promise<void> {
  await waitUntil(
    async () => (await handle.fetchHistory()).events?.some((event) => event.timerStartedEventAttributes) ?? false,
    10_000
  );
}

testWorkflowHistory({
  title: 'timeoutIsolation clears a pending timer and starts another',
  sdkVersion: '1.27.0',
  filename: 'timeout-isolation-clear-pending-sdk-1.27.0.json',
  workflowsPath: require.resolve('./workflows/timeout-isolation'),
  async generate(client, taskQueue) {
    const handle = await client.workflow.start(timeoutIsolation, {
      taskQueue,
      workflowId: randomUUID(),
      workflowExecutionTimeout: '30s',
      args: [true],
    });
    await waitForTimer(handle);
    await handle.signal('decide');
    assert.equal(await handle.result(), 'decided');
    const history = await handle.fetchHistory();
    assert.equal(history.events?.filter((event) => event.timerCanceledEventAttributes).length, 1);
    return history;
  },
});

testWorkflowHistory({
  title: 'timeoutIsolation clears an already-fired timer and starts another',
  sdkVersion: '1.27.0',
  filename: 'timeout-isolation-clear-fired-sdk-1.27.0.json',
  workflowsPath: require.resolve('./workflows/timeout-isolation'),
  async generate(client, taskQueue) {
    const handle = await client.workflow.start(timeoutIsolation, {
      taskQueue,
      workflowId: randomUUID(),
      workflowExecutionTimeout: '30s',
      args: [true],
    });
    assert.equal(await handle.result(), 'timed out');
    const history = await handle.fetchHistory();
    assert.equal(history.events?.filter((event) => event.timerCanceledEventAttributes).length, 0);
    return history;
  },
});

testWorkflowHistory({
  title: 'timeoutIsolation cross-run corruption already fails replay before the fix',
  sdkVersion: '1.27.0',
  filename: 'timeout-isolation-cross-run-corruption-sdk-1.27.0.json',
  workflowsPath: require.resolve('./workflows/timeout-isolation'),
  // A's history never recorded its cancellation. Replaying A alone already fails on v1.27.0;
  // moving the map onto Activator prevents corruption, but cannot repair this existing history.
  expectedReplayError: /Timer machine does not handle this event: HistoryEvent\(id: 10, WorkflowExecutionCompleted\)/,
  async generate(client, taskQueue) {
    const options = { taskQueue, workflowExecutionTimeout: 30_000, args: [] as [] };
    const first = await client.workflow.start(timeoutIsolation, { ...options, workflowId: randomUUID() });
    await waitForTimer(first);
    const second = await client.workflow.start(timeoutIsolation, { ...options, workflowId: randomUUID() });
    try {
      await waitForTimer(second);
      await first.signal('decide');
      assert.equal(await first.result(), 'decided');
      const history = await first.fetchHistory();
      assert.equal(history.events?.filter((event) => event.timerCanceledEventAttributes).length, 0);
      return history;
    } finally {
      await second.terminate('SDK-702 history capture cleanup');
    }
  },
});
