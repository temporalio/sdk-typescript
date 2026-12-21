import test from 'ava';
import { defaultPayloadConverter, TypedSearchAttributes } from '@temporalio/common';
import { msToTs } from '@temporalio/common/time';
import { createUnsafeRandomSource } from '@temporalio/workflow/internal';
import { bundleWorkflowCode } from '@temporalio/worker';
import { parseWorkflowCode, ReusableVMWorkflowCreator } from '@temporalio/worker/internal';

test('reusable sandbox can release its shared AsyncLocalStorage instances', async (t) => {
  const bundle = await bundleWorkflowCode({ workflowsPath: require.resolve('./workflows/success-string') });
  const creator = await ReusableVMWorkflowCreator.create(parseWorkflowCode(bundle.code), 4000, new Set());

  await t.notThrowsAsync(() => creator.destroy());
});

test('reusable sandbox loads reflect-metadata with workflow-local state', async (t) => {
  const bundle = await bundleWorkflowCode({
    workflowsPath: require.resolve('./mocks/workflow-with-reflect-metadata'),
  });
  const creator = await ReusableVMWorkflowCreator.create(parseWorkflowCode(bundle.code), 4000, new Set());
  t.teardown(() => creator.destroy());

  const workflowType = 'workflowWithReflectMetadata';
  const now = Date.now();
  for (const runId of ['reflect-metadata-first', 'reflect-metadata-second']) {
    const workflow = await creator.createWorkflow({
      info: {
        workflowType,
        runId,
        workflowId: runId,
        namespace: 'default',
        firstExecutionRunId: runId,
        originalExecutionRunId: runId,
        attempt: 1,
        taskTimeoutMs: 1000,
        taskQueue: 'test',
        searchAttributes: {},
        typedSearchAttributes: new TypedSearchAttributes(),
        historyLength: 0,
        historySize: 0,
        continueAsNewSuggested: false,
        targetWorkerDeploymentVersionChanged: false,
        startTime: new Date(now),
        runStartTime: new Date(now),
        unsafe: {
          isReplaying: false,
          isReplayingHistoryEvents: false,
          now: Date.now,
          random: createUnsafeRandomSource(Math.random),
        },
      },
      randomnessSeed: [0],
      now,
      showStackTraceSources: false,
    });
    try {
      const completion = await workflow.activate({
        runId,
        timestamp: msToTs(now),
        jobs: [{ initializeWorkflow: { workflowType, workflowId: runId, originalExecutionRunId: runId } }],
      });
      const result = completion.successful?.commands?.[0]?.completeWorkflowExecution?.result;
      t.truthy(result, completion.failed?.failure?.message ?? undefined);
      if (result) {
        t.deepEqual(defaultPayloadConverter.fromPayload(result), [null, 'workflow metadata']);
      }
    } finally {
      await workflow.dispose();
    }
  }
});
