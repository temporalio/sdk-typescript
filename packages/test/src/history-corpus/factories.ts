import type { ReplayWorkerOptions } from '@temporalio/worker';
import { createTestWorkflowBundle } from '../helpers-integration';

export async function makeDefaultReplay(): Promise<ReplayWorkerOptions> {
  return { workflowBundle: await createTestWorkflowBundle({ workflowsPath: require.resolve('../workflows') }) };
}

export async function makeDefaultActivityReplay(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../workflows/default-activity-wf'),
    }),
  };
}

export async function makeActivitiesReplay(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-integration-activities'),
      workflowInterceptorModules: [require.resolve('../test-integration-activities')],
    }),
  };
}

export async function makeCancellationScopesReplay(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-integration-cancellation-scopes'),
      workflowInterceptorModules: [require.resolve('../test-integration-cancellation-scopes')],
    }),
  };
}

export async function makeWorkflowStartReplay(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-integration-workflow-start'),
      workflowInterceptorModules: [require.resolve('../test-integration-workflow-start')],
    }),
  };
}

export async function makeRecordedLogsReplay(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-integration-workflows-with-recorded-logs'),
    }),
  };
}
