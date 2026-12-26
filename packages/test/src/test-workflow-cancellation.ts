import type { Macro, ErrorConstructor } from 'ava';
import { CancellationScope, sleep } from '@temporalio/workflow';
import { WorkflowFailedError } from '@temporalio/client';
import { ApplicationFailure, CancelledFailure } from '@temporalio/common';
import type { Context } from './helpers-integration';
import { makeTestFunction, helpers } from './helpers-integration';
import type { ReplayFactoryReference } from './helpers-history-corpus';

const test = makeTestFunction({
  workflowsPath: __filename,
});
const replay: ReplayFactoryReference = {
  module: 'packages/test/src/history-corpus/factories.ts',
  export: 'makeWorkflowCancellationReplay',
};

////////////////////////////////////////////////////////////////////////////////////////////////////
// Test workflow cancellation scenarios

type WorkflowCancellationScenarioOutcome = 'complete' | 'cancel' | 'fail';
type WorkflowCancellationScenarioTiming = 'immediately' | 'after-cleanup';

export async function workflowCancellationScenariosWorkflow(
  outcome: WorkflowCancellationScenarioOutcome,
  when: WorkflowCancellationScenarioTiming
): Promise<void> {
  try {
    await CancellationScope.current().cancelRequested;
  } catch (e) {
    if (!(e instanceof CancelledFailure)) {
      throw e;
    }
    if (when === 'after-cleanup') {
      await CancellationScope.nonCancellable(async () => sleep(1));
    }
    switch (outcome) {
      case 'cancel':
        throw e;
      case 'complete':
        return;
      case 'fail':
        throw ApplicationFailure.nonRetryable('Expected failure');
    }
  }
}

const testWorkflowCancellation: Macro<
  [WorkflowCancellationScenarioOutcome, WorkflowCancellationScenarioTiming, ErrorConstructor | undefined],
  Context
> = {
  exec: async (t, outcome, timing, expected) => {
    const { createWorker, startWorkflow } = helpers(t);

    const worker = await createWorker({});

    await worker.runUntil(async () => {
      const workflow = await startWorkflow(workflowCancellationScenariosWorkflow, {
        args: [outcome, timing],
      });
      await workflow.cancel();
      if (expected === undefined) {
        await workflow.result();
        t.pass();
      } else {
        const err = await t.throwsAsync(workflow.result(), {
          instanceOf: WorkflowFailedError,
        });
        t.true(err!.cause instanceof expected);
      }
    });
  },
  title: (_providedTitle = '', outcome, timing) => `workflow cancellation scenario ${outcome} ${timing}`,
};

test.history(replay, 'workflow cancellation', testWorkflowCancellation, 'complete', 'immediately', undefined);
test.history(replay, 'workflow cancellation', testWorkflowCancellation, 'complete', 'after-cleanup', undefined);
test.history(replay, 'workflow cancellation', testWorkflowCancellation, 'cancel', 'immediately', CancelledFailure);
test.history(replay, 'workflow cancellation', testWorkflowCancellation, 'cancel', 'after-cleanup', CancelledFailure);
test.history(replay, 'workflow cancellation', testWorkflowCancellation, 'fail', 'immediately', ApplicationFailure);
test.history(replay, 'workflow cancellation', testWorkflowCancellation, 'fail', 'after-cleanup', ApplicationFailure);
