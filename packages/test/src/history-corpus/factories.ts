import type { ReplayWorkerOptions } from '@temporalio/worker';
import { bundleWorkflowCode } from '@temporalio/worker';
import { ExternalStorage } from '@temporalio/common';
import { createTestWorkflowBundle } from '../helpers-integration';
import { ByteSkewerPayloadCodec } from '../helpers';
import { makeFakeDriver } from '../extstore-fake-driver';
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

async function multiCodecReplay(workflowsPath: string, byteSkewer: boolean): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({ workflowsPath }),
    dataConverter: { payloadCodecs: byteSkewer ? [new ByteSkewerPayloadCodec()] : [] },
  };
}

export const makeSplitOnePlainReplay = (): Promise<ReplayWorkerOptions> =>
  multiCodecReplay(require.resolve('../test-integration-split-one.cloud-pending'), false);
export const makeSplitOneByteSkewerReplay = (): Promise<ReplayWorkerOptions> =>
  multiCodecReplay(require.resolve('../test-integration-split-one.cloud-pending'), true);
export const makeSplitTwoPlainReplay = (): Promise<ReplayWorkerOptions> =>
  multiCodecReplay(require.resolve('../test-integration-split-two.cloud-pending'), false);
export const makeSplitTwoByteSkewerReplay = (): Promise<ReplayWorkerOptions> =>
  multiCodecReplay(require.resolve('../test-integration-split-two.cloud-pending'), true);
export const makeSplitThreePlainReplay = async (): Promise<ReplayWorkerOptions> => ({
  workflowBundle: await bundleWorkflowCode({ workflowsPath: require.resolve('../workflows') }),
  dataConverter: { payloadCodecs: [] },
});
export const makeSplitThreeByteSkewerReplay = async (): Promise<ReplayWorkerOptions> => ({
  workflowBundle: await bundleWorkflowCode({ workflowsPath: require.resolve('../workflows') }),
  dataConverter: { payloadCodecs: [new ByteSkewerPayloadCodec()] },
});

export async function makeDefaultMemoryStorageReplay(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({ workflowsPath: require.resolve('../workflows') }),
    payloadCache: false,
    dataConverter: {
      externalStorage: new ExternalStorage({ drivers: [makeFakeDriver()], payloadSizeThreshold: 1024 }),
    },
  };
}
export async function makeInlineMemoryStorageReplay(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({ workflowsPath: require.resolve('../workflows') }),
    payloadCache: false,
    dataConverter: {
      externalStorage: new ExternalStorage({ drivers: [makeFakeDriver()], payloadSizeThreshold: 4096 }),
    },
  };
}
export async function makeEventGroupsReplay(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-event-groups.cloud-pending'),
    }),
  };
}
export async function makeEventGroupsManglingReplay(): Promise<ReplayWorkerOptions> {
  const payloadConverterPath = require.resolve('../payload-converters/string-mangling-payload-converter');
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-event-groups.cloud-pending'),
      payloadConverterPath,
    }),
    dataConverter: { payloadConverterPath },
  };
}
export async function makeEventGroupsByteSkewerReplay(): Promise<ReplayWorkerOptions> {
  return {
    workflowBundle: await createTestWorkflowBundle({
      workflowsPath: require.resolve('../test-event-groups.cloud-pending'),
    }),
    dataConverter: { payloadCodecs: [new ByteSkewerPayloadCodec()] },
  };
}
