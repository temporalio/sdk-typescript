/* oxlint-disable typescript/no-unused-vars */

import test from 'ava';
import type {
  ExternalWorkflowHandle,
  ChildWorkflowHandle,
  Workflow,
  ChildWorkflowOptions,
  SignalDefinition,
} from '@temporalio/workflow';
import { defineSignal, defineQuery, defineUpdate, startChild, executeChild } from '@temporalio/workflow';
import type { Client, ScheduleHandle, WorkflowHandle } from '@temporalio/client';
import { WorkflowUpdateStage } from '@temporalio/client';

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

test('Generic workflow and signal arguments type safety', (t) => {
  function _genericHelpers<W extends Workflow, S extends any[]>(
    client: Client,
    scheduleHandle: ScheduleHandle,
    workflow: W,
    args: Parameters<W>,
    readonlyArgs: Readonly<Parameters<W>>,
    signal: SignalDefinition<S>,
    signalArgs: S
  ) {
    void client.workflow.start(workflow, { taskQueue: 'q', workflowId: 'id', args });
    void client.workflow.start(workflow, { taskQueue: 'q', workflowId: 'id', args: readonlyArgs });
    void client.workflow.execute(workflow, { taskQueue: 'q', workflowId: 'id', args });
    void client.workflow.signalWithStart(workflow, {
      taskQueue: 'q',
      workflowId: 'id',
      args,
      signal,
      signalArgs,
    });
    void startChild(workflow, { args });
    void executeChild(workflow, { args });
    void client.schedule.create({
      scheduleId: 's',
      spec: {},
      action: { type: 'startWorkflow', workflowType: workflow, taskQueue: 'q', args },
    });
    void scheduleHandle.update((prev) => ({
      ...prev,
      action: { type: 'startWorkflow', workflowType: workflow, taskQueue: 'q', args },
    }));

    // @ts-expect-error: args required for generic workflow
    void client.workflow.start(workflow, { taskQueue: 'q', workflowId: 'id' });
    // @ts-expect-error: wrong args type for generic workflow
    void client.workflow.start(workflow, { taskQueue: 'q', workflowId: 'id', args: [123] });
    // @ts-expect-error: args required for generic child workflow
    void startChild(workflow, {});
    // @ts-expect-error: signalArgs required for generic signal
    void client.workflow.signalWithStart(workflow, { taskQueue: 'q', workflowId: 'id', args, signal });
    void client.schedule.create({
      scheduleId: 's',
      spec: {},
      // @ts-expect-error: args required for generic scheduled workflow
      action: { type: 'startWorkflow', workflowType: workflow, taskQueue: 'q' },
    });
    void scheduleHandle.update((prev) => ({
      ...prev,
      // @ts-expect-error: args required for generic scheduled workflow update
      action: { type: 'startWorkflow', workflowType: workflow, taskQueue: 'q' },
    }));
  }

  function _concreteChecks(
    client: Client,
    wfNoArgs: () => Promise<void>,
    wfWithArgs: (a: string, b: number) => Promise<void>,
    sigNoArgs: SignalDefinition<[]>,
    sigWithArgs: SignalDefinition<[string]>
  ) {
    void client.workflow.start(wfNoArgs, { taskQueue: 'q', workflowId: 'id' });
    void client.workflow.start(wfWithArgs, { taskQueue: 'q', workflowId: 'id', args: ['a', 1] });
    // @ts-expect-error: missing required args
    void client.workflow.start(wfWithArgs, { taskQueue: 'q', workflowId: 'id' });
    // @ts-expect-error: wrong arg types
    void client.workflow.start(wfWithArgs, { taskQueue: 'q', workflowId: 'id', args: [1, 'a'] });
    void client.workflow.signalWithStart(wfNoArgs, { taskQueue: 'q', workflowId: 'id', signal: sigNoArgs });
    void client.workflow.signalWithStart(wfNoArgs, {
      taskQueue: 'q',
      workflowId: 'id',
      signal: sigWithArgs,
      signalArgs: ['ok'],
    });
    // @ts-expect-error: missing required signalArgs
    void client.workflow.signalWithStart(wfNoArgs, { taskQueue: 'q', workflowId: 'id', signal: sigWithArgs });
    void client.workflow.signalWithStart(wfNoArgs, {
      taskQueue: 'q',
      workflowId: 'id',
      signal: sigWithArgs,
      // @ts-expect-error: wrong signalArgs type
      signalArgs: [123],
    });
    void client.schedule.create({
      scheduleId: 's',
      spec: {},
      action: { type: 'startWorkflow', workflowType: wfNoArgs, taskQueue: 'q' },
    });
    void client.schedule.create({
      scheduleId: 's',
      spec: {},
      // @ts-expect-error: missing required args on concrete scheduled workflow
      action: { type: 'startWorkflow', workflowType: wfWithArgs, taskQueue: 'q' },
    });
  }

  t.pass();
});
