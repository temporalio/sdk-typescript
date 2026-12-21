import test from 'ava';
import * as nexus from 'nexus-rpc';
import * as temporalnexus from '@temporalio/nexus';
import { Runtime, type WorkerOptions } from '@temporalio/worker';
import { compileWorkerOptions, toNativeWorkerOptions } from '@temporalio/worker/internal';
import { defaultOptions } from './mock-native-worker';

test('does not mistake a branded Temporal registration with getOperationHandler for a nexus.ServiceHandler', (t) => {
  const definition = nexus.service('lookup', { getOperationHandler: nexus.operation<void, void>() });
  const registration = {
    ...temporalnexus.serviceHandler(definition, { async getOperationHandler() {} }),
    getOperationHandler: 'application metadata',
  };
  const runtime = Runtime.instance();
  const compiled = compileWorkerOptions(
    { ...defaultOptions, nexusServices: [registration] },
    runtime.logger,
    runtime.metricMeter
  );
  t.is(
    compiled.nexusServiceHandlers?.get('lookup')?.getOperationHandler('getOperationHandler').name,
    'getOperationHandler'
  );
});

test('forwards the eager activity reservation limit to Core', (t) => {
  const runtime = Runtime.instance();
  const compiled = compileWorkerOptions(
    { ...defaultOptions, maxEagerActivityReservationsPerWorkflowTask: 7 },
    runtime.logger,
    runtime.metricMeter
  );

  t.is(toNativeWorkerOptions({ ...compiled, buildId: 'test-build-id' }).maxEagerActivityReservationsPerWorkflowTask, 7);
});

test('allows zero eager activity reservations to disable eager execution', (t) => {
  const runtime = Runtime.instance();
  const compiled = compileWorkerOptions(
    { ...defaultOptions, maxEagerActivityReservationsPerWorkflowTask: 0 },
    runtime.logger,
    runtime.metricMeter
  );

  t.is(toNativeWorkerOptions({ ...compiled, buildId: 'test-build-id' }).maxEagerActivityReservationsPerWorkflowTask, 0);
});

for (const value of [-1, 1.5, Number.NaN]) {
  test(`rejects invalid eager activity reservation limit ${value}`, (t) => {
    const runtime = Runtime.instance();
    t.throws(
      () =>
        compileWorkerOptions(
          { ...defaultOptions, maxEagerActivityReservationsPerWorkflowTask: value },
          runtime.logger,
          runtime.metricMeter
        ),
      {
        instanceOf: TypeError,
        message: 'maxEagerActivityReservationsPerWorkflowTask must be a non-negative integer',
      }
    );
  });
}

test('rejects a custom tuner with maxConcurrentNexusTaskExecutions', (t) => {
  const runtime = Runtime.instance();
  const slotSupplier = { type: 'fixed-size', numSlots: 7 } as const;
  const options: WorkerOptions = {
    ...defaultOptions,
    tuner: {
      workflowTaskSlotSupplier: slotSupplier,
      activityTaskSlotSupplier: slotSupplier,
      localActivityTaskSlotSupplier: slotSupplier,
      nexusTaskSlotSupplier: slotSupplier,
    },
    maxConcurrentNexusTaskExecutions: 1,
  };

  t.throws(() => compileWorkerOptions(options, runtime.logger, runtime.metricMeter), {
    instanceOf: TypeError,
    message: 'Cannot set both tuner and maxConcurrentNexusTaskExecutions',
  });
});

for (const [pollsOption, behaviorOption] of [
  ['maxConcurrentWorkflowTaskPolls', 'workflowTaskPollerBehavior'],
  ['maxConcurrentActivityTaskPolls', 'activityTaskPollerBehavior'],
  ['maxConcurrentNexusTaskPolls', 'nexusTaskPollerBehavior'],
] as const) {
  const toNative = (options: Partial<WorkerOptions>) => {
    const runtime = Runtime.instance();
    const compiled = compileWorkerOptions({ ...defaultOptions, ...options }, runtime.logger, runtime.metricMeter);
    return toNativeWorkerOptions({ ...compiled, buildId: 'test-build-id' })[behaviorOption];
  };

  test(`${pollsOption} sets the simple maximum of ${behaviorOption}`, (t) => {
    t.deepEqual(toNative({ [pollsOption]: 2 }), { type: 'simple-maximum', maximum: 2 });
    t.deepEqual(toNative({ [pollsOption]: 20 }), { type: 'simple-maximum', maximum: 20 });
  });

  test(`${pollsOption} is the default maximum of a simple-maximum ${behaviorOption}`, (t) => {
    t.deepEqual(toNative({ [pollsOption]: 2, [behaviorOption]: { type: 'simple-maximum' } }), {
      type: 'simple-maximum',
      maximum: 2,
    });
    t.deepEqual(toNative({ [pollsOption]: 2, [behaviorOption]: { type: 'simple-maximum', maximum: 3 } }), {
      type: 'simple-maximum',
      maximum: 3,
    });
  });
}
