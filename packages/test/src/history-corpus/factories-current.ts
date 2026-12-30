import type { ReplayWorkerOptions } from '@temporalio/worker';
import { createTestWorkflowBundle } from '../helpers-integration';

export async function makeCurrentRecipe0(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../workflows'),
      workflowInterceptorModules: [],
    }),
  };
}

export async function makeCurrentRecipe1(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../workflows'),
      workflowInterceptorModules: [],
    }),
  };
}

export async function makeCurrentRecipe2(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../workflows'),
      workflowInterceptorModules: [],
    }),
  };
}

export async function makeCurrentRecipe3(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../workflows'),
      workflowInterceptorModules: [],
    }),
  };
}

export async function makeCurrentRecipe4(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../workflows'),
      workflowInterceptorModules: [],
    }),
  };
}

export async function makeCurrentRecipe5(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../workflows'),
      workflowInterceptorModules: [],
    }),
  };
}

export async function makeCurrentRecipe6(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../workflows/local-activities'),
      workflowInterceptorModules: [],
    }),
  };
}

export async function makeCurrentRecipe7(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-workflow-async-local-storage'),
      workflowInterceptorModules: [require.resolve('../workflows/otel-interceptors')],
    }),
  };
}

export async function makeCurrentRecipe8(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-integration-update-interceptors'),
      workflowInterceptorModules: [require.resolve('../test-integration-update-interceptors')],
    }),
  };
}

export async function makeCurrentRecipe9(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-worker-tuner'),
      workflowInterceptorModules: [],
    }),
  };
}

export async function makeCurrentRecipe10(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../integration-workflows-common'),
      workflowInterceptorModules: [],
    }),
  };
}

export async function makeCurrentRecipe11(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-typed-search-attributes.cloud-unavailable'),
      workflowInterceptorModules: [],
    }),
  };
}

export async function makeCurrentRecipe12(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-nexus-query-operation.cloud-unavailable'),
      workflowInterceptorModules: [],
    }),
  };
}

export async function makeCurrentRecipe13(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-nexus-signal-dedup.cloud-unavailable'),
      workflowInterceptorModules: [],
    }),
  };
}

export async function makeCurrentRecipe14(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-nexus-signal-linking.cloud-unavailable'),
      workflowInterceptorModules: [],
    }),
  };
}

export async function makeCurrentRecipe15(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-nexus-operation-timeouts.cloud-unavailable'),
      workflowInterceptorModules: [],
    }),
  };
}

export async function makeCurrentRecipe16(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-nexus-standalone.cloud-unavailable'),
      workflowInterceptorModules: [],
    }),
  };
}

export async function makeCurrentRecipe17(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-nexus-started-serialization-context.cloud-unavailable'),
      workflowInterceptorModules: [],
    }),
  };
}

export async function makeCurrentRecipe18(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-workflow-nexus-cancellation.cloud-unavailable'),
      workflowInterceptorModules: [],
    }),
  };
}

export async function makeCurrentRecipe19(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-nexus-temporal-operation.cloud-unavailable'),
      workflowInterceptorModules: [],
    }),
  };
}

export async function makeCurrentRecipe20(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-integration-update'),
      workflowInterceptorModules: [],
    }),
  };
}

export async function makeCurrentRecipe21(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-integration-workflow-info'),
      workflowInterceptorModules: [require.resolve('../test-integration-workflow-info')],
    }),
  };
}

export async function makeCurrentRecipe22(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-integration-workflow-start'),
      workflowInterceptorModules: [require.resolve('../test-integration-workflow-start')],
    }),
  };
}

export async function makeCurrentRecipe23(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-integration-workflows-with-recorded-logs'),
      workflowInterceptorModules: [],
    }),
  };
}

export async function makeCurrentRecipe24(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-local-activities'),
      workflowInterceptorModules: [require.resolve('../test-local-activities')],
    }),
  };
}
