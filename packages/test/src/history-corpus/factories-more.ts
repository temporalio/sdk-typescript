import type { ReplayWorkerOptions } from '@temporalio/worker';
import { workflowInterceptorModules } from '@temporalio/testing';
import { createTestWorkflowBundle } from '../helpers-integration';

export async function makeTypeInfoReplay(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../workflows/type-info'),
      workflowInterceptorModules: [
        ...workflowInterceptorModules,
        require.resolve('../workflows/type-info/interceptors'),
      ],
    }),
  };
}
export async function makeMetricsReplay(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-metrics-custom'),
      workflowInterceptorModules: [require.resolve('../test-metrics-custom')],
    }),
  };
}
export async function makeReservedPrefixesReplay(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-integration-reserved-prefixes'),
      workflowInterceptorModules: [require.resolve('../test-integration-reserved-prefixes')],
    }),
  };
}
export async function makeConnectionReplacementReplay(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-worker-connection-replacement.local'),
    }),
  };
}
export async function makeIsolationReplay(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-isolation'),
      workflowInterceptorModules: [require.resolve('../test-isolation')],
    }),
  };
}
