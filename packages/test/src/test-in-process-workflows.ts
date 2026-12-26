import test from 'ava';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { workflowInfo, workflowNow, sleep, uuid4 } from '@temporalio/workflow';
import { loadHistory, RUN_TIME_SKIPPING_TESTS } from './helpers';
import { cancelFakeProgress } from './workflows/cancel-fake-progress';

test.serial('in-process replay keeps concurrent executions and host globals independent', async (t) => {
  const history = await loadHistory('cancel_fake_progress_history.bin');
  const { random } = Math;
  const { now } = Date;
  const seen = new Map<string, string>();
  async function replay() {
    const id = workflowInfo().workflowId;
    const timestamp = workflowNow();
    await Promise.resolve();
    t.is(workflowInfo().workflowId, id);
    t.is(workflowNow(), timestamp);
    seen.set(id, uuid4());
    await cancelFakeProgress();
  }
  await Promise.all(
    ['first', 'second'].map((id) =>
      Worker.runReplayHistory({ inProcessWorkflows: { workflows: { cancelFakeProgress: replay } } }, history, id)
    )
  );
  t.deepEqual([...seen.keys()].sort(), ['first', 'second']);
  t.is(seen.get('first'), seen.get('second'));
  t.is(Date.now, now);
  t.is(Math.random, random);
  t.throws(() => workflowNow());
});

test.serial('in-process workflows reject bundle options', async (t) => {
  const history = await loadHistory('cancel_fake_progress_history.bin');
  await t.throwsAsync(
    Worker.runReplayHistory(
      {
        inProcessWorkflows: { workflows: { cancelFakeProgress } },
        workflowsPath: 'unused',
      },
      history
    ),
    { message: /cannot be combined/ }
  );
});

if (RUN_TIME_SKIPPING_TESTS) {
  test.serial('in-process worker uses workflow time for timers', async (t) => {
    const env = await TestWorkflowEnvironment.createTimeSkipping();
    try {
      async function timer() {
        const start = workflowNow();
        const id = uuid4();
        await sleep('1 hour');
        return { id, elapsed: workflowNow() - start };
      }
      const taskQueue = 'in-process-timers';
      const worker = await Worker.create({
        connection: env.nativeConnection,
        taskQueue,
        inProcessWorkflows: { workflows: { timer } },
      });
      const result = await worker.runUntil(
        env.client.workflow.execute(timer, { taskQueue, workflowId: 'in-process-clock' })
      );
      t.true(result.elapsed >= 3_600_000);
      t.regex(result.id, /^[0-9a-f-]{36}$/);
    } finally {
      await env.teardown();
    }
  });
}
