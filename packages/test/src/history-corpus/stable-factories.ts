import type { ReplayWorkerOptions } from '@temporalio/worker';
import { createTestWorkflowBundle } from '../helpers-integration';

export async function makeStableReplay0(): Promise<ReplayWorkerOptions> { return { workflowBundle: await createTestWorkflowBundle({ workflowsPath: require.resolve('../workflows/default-activity-wf'),  }) }; }

export async function makeStableReplay1(): Promise<ReplayWorkerOptions> { return { workflowBundle: await createTestWorkflowBundle({ workflowsPath: require.resolve('../test-integration-cancellation-scopes'), workflowInterceptorModules: [require.resolve('../test-integration-cancellation-scopes')], }) }; }

export async function makeStableReplay2(): Promise<ReplayWorkerOptions> { return { workflowBundle: await createTestWorkflowBundle({ workflowsPath: require.resolve('../test-integration-workflow-start'), workflowInterceptorModules: [require.resolve('../test-integration-workflow-start')], }) }; }

export async function makeStableReplay3(): Promise<ReplayWorkerOptions> { return { workflowBundle: await createTestWorkflowBundle({ workflowsPath: require.resolve('../test-integration-workflows-with-recorded-logs'),  }) }; }

export async function makeStableReplay4(): Promise<ReplayWorkerOptions> { return { workflowBundle: await createTestWorkflowBundle({ workflowsPath: require.resolve('../test-integration-update'),  }) }; }
