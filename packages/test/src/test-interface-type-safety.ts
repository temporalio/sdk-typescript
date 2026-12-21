/* oxlint-disable typescript/no-unused-vars */

import type { EventEmitter } from 'node:events';
import test from 'ava';
import type { ExternalWorkflowHandle, ChildWorkflowHandle, Workflow, ChildWorkflowOptions } from '@temporalio/workflow';
import { defineSignal, defineQuery, defineUpdate } from '@temporalio/workflow';
import type {
  Client,
  ScheduleHandle,
  ScheduleOptions,
  ScheduleOptionsStartWorkflowAction,
  ScheduleUpdateOptions,
  WorkflowHandle,
  WorkflowStartOptions,
} from '@temporalio/client';
import { WorkflowUpdateStage } from '@temporalio/client';
import type { Worker } from '@temporalio/worker';

test('SignalDefinition Name type safety', (t) => {
  // @ts-expect-error Assert expect a type error when generic and concrete names do not match
  defineSignal<[string], 'mismatch'>('illegal value');

  const signalA = defineSignal<[string], 'a'>('a');
  const signalB = defineSignal<[string], 'b'>('b');

  type TypeAssertion = typeof signalB extends typeof signalA ? 'intermixable' : 'not-intermixable';

  const _assertion: TypeAssertion = 'not-intermixable';
  t.pass();
});

test('SignalDefinition Args type safety', (t) => {
  const signalString = defineSignal<[string]>('a');
  const signalNumber = defineSignal<[number]>('b');

  type TypeAssertion = typeof signalNumber extends typeof signalString ? 'intermixable' : 'not-intermixable';

  const _assertion: TypeAssertion = 'not-intermixable';
  t.pass();
});

test('QueryDefinition Name type safety', (t) => {
  // @ts-expect-error Assert expect a type error when generic and concrete names do not match
  defineQuery<void, [string], 'mismatch'>('illegal value');

  const queryA = defineQuery<void, [string], 'a'>('a');
  const queryB = defineQuery<void, [string], 'b'>('b');

  type TypeAssertion = typeof queryB extends typeof queryA ? 'intermixable' : 'not-intermixable';

  const _assertion: TypeAssertion = 'not-intermixable';
  t.pass();
});

test('QueryDefinition Args and Ret type safety', (t) => {
  const retVariantA = defineQuery<string>('a');
  const retVariantB = defineQuery<number>('b');

  type RetTypeAssertion = typeof retVariantB extends typeof retVariantA ? 'intermixable' : 'not-intermixable';

  const _retAssertion: RetTypeAssertion = 'not-intermixable';

  const argVariantA = defineQuery<string, [number]>('a');
  const argVariantB = defineQuery<string, [string]>('b');

  type ArgTypeAssertion = typeof argVariantB extends typeof argVariantA ? 'intermixable' : 'not-intermixable';

  const _argAssertion: ArgTypeAssertion = 'not-intermixable';
  t.pass();
});

test('UpdateDefinition Name type safety', (t) => {
  // @ts-expect-error Assert expect a type error when generic and concrete names do not match
  defineUpdate<void, [string], 'mismatch'>('illegal value');

  const updateA = defineUpdate<void, [string], 'a'>('a');
  const updateB = defineUpdate<void, [string], 'b'>('b');

  type TypeAssertion = typeof updateB extends typeof updateA ? 'intermixable' : 'not-intermixable';

  const _assertion: TypeAssertion = 'not-intermixable';
  t.pass();
});

test('UpdateDefinition Args and Ret type safety', (t) => {
  const retVariantA = defineUpdate<string>('a');
  const retVariantB = defineUpdate<number>('b');

  type RetTypeAssertion = typeof retVariantB extends typeof retVariantA ? 'intermixable' : 'not-intermixable';

  const _retAssertion: RetTypeAssertion = 'not-intermixable';

  const argVariantA = defineUpdate<string, [number]>('a');
  const argVariantB = defineUpdate<string, [string]>('b');

  type ArgTypeAssertion = typeof argVariantB extends typeof argVariantA ? 'intermixable' : 'not-intermixable';

  const _argAssertion: ArgTypeAssertion = 'not-intermixable';
  t.pass();
});

test('Can call signal on any WorkflowHandle', async (t) => {
  // This function definition is an assertion by itself. TSC will throw a compile time error if
  // the signature of the signal function is not compatible across all WorkflowHandle variants.
  async function _assertion<T extends Workflow>(
    handle: WorkflowHandle<T> | ChildWorkflowHandle<T> | ExternalWorkflowHandle
  ) {
    await handle.signal(defineSignal('signal'));
  }

  t.pass();
});

test('startUpdate and executeUpdate call signatures', async (t) => {
  // startUpdate and executeUpdate call signatures both require `args` iff update takes args.
  // startUpdate requires `waitForStage=Accepted`.
  // executeUpdate does not accept `waitForStage`.
  const nullaryUpdate = defineUpdate<string>('my-nullary-update');
  const unaryUpdate = defineUpdate<string, [number]>('my-unary-update');

  async function _assertion<T extends Workflow>(handle: WorkflowHandle<T>) {
    // @ts-expect-error: waitForStage required
    await handle.startUpdate(nullaryUpdate);
    // @ts-expect-error: waitForStage required
    await handle.startUpdate(nullaryUpdate, {});
    // @ts-expect-error: waitForStage required
    await handle.startUpdate(nullaryUpdate, { args: [] });
    // @ts-expect-error: waitForStage must be ACCEPTED
    await handle.startUpdate(nullaryUpdate, { waitForStage: WorkflowUpdateStage.ADMITTED });
    // @ts-expect-error: waitForStage must be ACCEPTED
    await handle.startUpdate(nullaryUpdate, { waitForStage: WorkflowUpdateStage.COMPLETED });
    // @ts-expect-error: waitForStage must be ACCEPTED
    await handle.startUpdate(nullaryUpdate, { waitForStage: WorkflowUpdateStage.UNSPECIFIED }); // oxlint-disable-line typescript/no-deprecated
    // @ts-expect-error: args must be empty if present
    await handle.startUpdate(nullaryUpdate, { args: [1], waitForStage: WorkflowUpdateStage.ACCEPTED });
    // valid
    await handle.startUpdate(nullaryUpdate, {
      waitForStage: WorkflowUpdateStage.ACCEPTED,
    });
    await handle.startUpdate(nullaryUpdate, {
      args: [],
      waitForStage: WorkflowUpdateStage.ACCEPTED,
    });
    // @ts-expect-error:executeUpdate doesn't accept waitForStage
    await handle.executeUpdate(nullaryUpdate, { waitForStage: WorkflowUpdateStage.ACCEPTED });
    // @ts-expect-error:executeUpdate doesn't accept waitForStage
    await handle.executeUpdate(nullaryUpdate, { waitForStage: WorkflowUpdateStage.COMPLETED });
    // valid
    await handle.executeUpdate(nullaryUpdate, {});
    await handle.executeUpdate(nullaryUpdate, { args: [] });

    // @ts-expect-error: args required
    await handle.startUpdate(unaryUpdate, {
      waitForStage: WorkflowUpdateStage.ACCEPTED,
    });
    // @ts-expect-error: args required
    await handle.startUpdate(unaryUpdate, {
      args: [],
      waitForStage: WorkflowUpdateStage.ACCEPTED,
    });
    // valid
    await handle.startUpdate(unaryUpdate, {
      args: [1],
      waitForStage: WorkflowUpdateStage.ACCEPTED,
    });
    // @ts-expect-error:executeUpdate doesn't accept waitForStage
    await handle.executeUpdate(unaryUpdate, {
      args: [1],
      waitForStage: WorkflowUpdateStage.ACCEPTED,
    });
    // valid
    await handle.executeUpdate(unaryUpdate, { args: [1] });
  }
  t.pass();
});

test('ChildWorkflowOptions workflowIdConflictPolicy', (t) => {
  const options: ChildWorkflowOptions = {
    // @ts-expect-error: workflowIdConflictPolicy is not a valid option
    workflowIdConflictPolicy: 'USE_EXISTING',
  };
  t.pass();
});

// These tests keep the schedule and Worker types as the workspace sees them; they do not reproduce the
// declaration errors of exactOptionalPropertyTypes and @types/node 25, which packages/test-declarations checks.
test('Schedule action type safety', (t) => {
  // Without exactOptionalPropertyTypes, as the workspace compiles, generic code can use the action type of a
  // generic workflow type like its start options
  function _generic<W extends Workflow>(
    client: Client,
    workflowType: W,
    action: ScheduleOptionsStartWorkflowAction<W>,
    args: Parameters<W>,
    start: Pick<WorkflowStartOptions<W>, 'taskQueue' | 'args'>,
    more: Pick<WorkflowStartOptions<W>, 'retry' | 'memo'>
  ) {
    const _args: ScheduleOptionsStartWorkflowAction<W>['args'] = args;
    const _withArgs: ScheduleOptionsStartWorkflowAction<W> = { ...action, args };
    const _fromStart: ScheduleOptionsStartWorkflowAction<W> = { type: 'startWorkflow', workflowType, ...start };
    const _withMore: ScheduleOptionsStartWorkflowAction<W> = { ...action, ...more };
    return client.schedule.create<W>({ scheduleId: 'schedule', spec: {}, action });
  }

  // update infers the type of previous and takes the action of a generic workflow type
  async function _update<W extends Workflow>(handle: ScheduleHandle, action: ScheduleOptionsStartWorkflowAction<W>) {
    await handle.update<W>((previous) => ({ ...previous, action }));
    await handle.update((previous) => ({ ...previous, state: { ...previous.state, paused: true } }));
    // @ts-expect-error: previous is a ScheduleDescription
    await handle.update((previous) => ({ ...previous, note: previous.nonexistent }));
  }

  // create infers the workflow type from the action and checks its arguments
  async function _infer(client: Client, workflow: (name: string) => Promise<void>) {
    const action = { type: 'startWorkflow', workflowType: workflow, taskQueue: 'queue' } as const;
    await client.schedule.create({ scheduleId: 'schedule', spec: {}, action: { ...action, args: ['name'] } });
    // @ts-expect-error: the workflow takes a string
    await client.schedule.create({ scheduleId: 'schedule', spec: {}, action: { ...action, args: [1] } });
    await client.schedule.create({
      scheduleId: 'schedule',
      spec: {},
      action: { ...action, args: ['name'] },
      // @ts-expect-error: unknown option
      unknown: 1,
    });
  }

  // The options take a startWorkflow action with a task queue
  type _Valid = ScheduleOptions<{ type: 'startWorkflow'; workflowType: string; taskQueue: string }>;
  // @ts-expect-error: taskQueue must be a string
  type _NoTaskQueue = ScheduleOptions<{ type: 'startWorkflow'; workflowType: string; taskQueue: undefined }>;
  type _ValidUpdate = ScheduleUpdateOptions<{ type: 'startWorkflow'; workflowType: string; taskQueue: string }>;
  // @ts-expect-error: the action must start a workflow
  type _OtherUpdate = ScheduleUpdateOptions<{ type: 'other'; workflowType: string; taskQueue: string }>;
  t.pass();
});

test('Worker subclasses can use evictionsEmitter as an EventEmitter', (t) => {
  function _assertion(Base: typeof Worker) {
    return class extends Base {
      evictionListeners(): number {
        const emitter: EventEmitter = this.evictionsEmitter;
        emitter.on('eviction', () => undefined);
        return this.evictionsEmitter.listenerCount('eviction');
      }
    };
  }
  t.pass();
});
