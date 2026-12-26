import type { ExecutionContext } from 'ava';
import type { LoadedDataConverter } from '@temporalio/common';
import { defaultFailureConverter, defaultPayloadConverter } from '@temporalio/common';
import type { WorkerOptions, WorkflowBundle } from '@temporalio/worker';

import type { TestWorkflowEnvironment } from '@temporalio/testing';
import {
  configurableHelpers,
  createTestWorkflowEnvironment,
  makeConfigurableEnvironmentTestFn,
} from './helpers-integration';
import type { Worker } from './helpers';
import { ByteSkewerPayloadCodec } from './helpers';
import type { HistoryTestFn } from './helpers-history-corpus';
import { withHistoryCapture, withHistoryWorkerProfile } from './helpers-history-corpus';

// Note: re-export shared workflows (or long workflows)
export * from './workflows';

interface TestConfig {
  loadedDataConverter: LoadedDataConverter;
  env: TestWorkflowEnvironment;
  createWorkerWithDefaults: (t: ExecutionContext<TestContext>, opts?: Partial<WorkerOptions>) => Promise<Worker>;
}
interface TestContext {
  workflowBundle: WorkflowBundle;
  configs: TestConfig[];
}

const codecs = [
  { profile: 'plain', codec: undefined },
  { profile: 'byteSkewer', codec: new ByteSkewerPayloadCodec() },
];

export function makeTestFn(makeBundle: () => Promise<WorkflowBundle>): HistoryTestFn<TestContext> {
  return withHistoryCapture(
    makeConfigurableEnvironmentTestFn<TestContext>({
      createTestContext: async (_t: ExecutionContext) => {
        const configs: TestConfig[] = [];
        await Promise.all(
          codecs.map(async ({ profile, codec }) => {
            const dataConverter = { payloadCodecs: codec ? [codec] : [] };
            const loadedDataConverter = {
              payloadConverter: defaultPayloadConverter,
              payloadCodecs: codec ? [codec] : [],
              failureConverter: defaultFailureConverter,
            };

            const env = await createTestWorkflowEnvironment({
              client: { dataConverter },
            });

            configs.push({
              loadedDataConverter,
              env,
              createWorkerWithDefaults(
                t: ExecutionContext<TestContext>,
                opts?: Partial<WorkerOptions>
              ): Promise<Worker> {
                return withHistoryWorkerProfile(profile, opts, () =>
                  configurableHelpers(t, t.context.workflowBundle, env).createWorker({
                    dataConverter,
                    ...opts,
                  })
                );
              },
            });
          })
        );
        return {
          workflowBundle: await makeBundle(),
          configs,
        };
      },
      teardown: async (testContext: TestContext) => {
        for (const config of testContext.configs) {
          await config.env.teardown();
        }
      },
    })
  );
}

export const configMacro = async (
  t: ExecutionContext<TestContext>,
  testFn: (t: ExecutionContext<TestContext>, config: TestConfig) => Promise<unknown> | unknown
): Promise<void> => {
  const testPromises = t.context.configs.map(async (config) => {
    // Note: ideally, we'd like to add an annotation to the test name to indicate what codec it used
    await testFn(t, config);
  });
  await Promise.all(testPromises);
};
