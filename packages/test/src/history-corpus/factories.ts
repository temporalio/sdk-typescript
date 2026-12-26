import type { ReplayWorkerOptions } from '@temporalio/worker';
import { createTestWorkflowBundle } from '../helpers-integration';
import { prepareTestProtos } from './prepare-protos';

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

export async function makeLocalActivitiesReplay(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-local-activities'),
      workflowInterceptorModules: [require.resolve('../test-local-activities')],
    }),
  };
}

export async function makeUpdatesReplay(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({ workflowsPath: require.resolve('../test-integration-update') }),
  };
}

export async function makeWorkflowInfoReplay(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-integration-workflow-info'),
      workflowInterceptorModules: [require.resolve('../test-integration-workflow-info')],
    }),
  };
}

export async function makeWorkflowCancellationReplay(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({ workflowsPath: require.resolve('../test-workflow-cancellation') }),
  };
}

export async function makeFlagsReplay(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-integration-replay-and-flags'),
      workflowInterceptorModules: [require.resolve('../test-integration-replay-and-flags')],
    }),
  };
}

export async function makeProtobufReplay(): Promise<ReplayWorkerOptions> {
  await prepareTestProtos();
  const dataConverter = { payloadConverterPath: require.resolve('../payload-converters/proto-payload-converter') };
  return {
    dataConverter,
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../workflows/protobufs'),
      payloadConverterPath: dataConverter.payloadConverterPath,
    }),
  };
}

export async function makeNexusTemporalReplay(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-nexus-temporal-operation.cloud-unavailable'),
    }),
  };
}
