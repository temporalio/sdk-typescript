import test from 'ava';
import {
  ActivityFailure,
  CancelledFailure,
  defaultPayloadConverter,
  RetryState,
  type SerializationContext,
  InvalidVersioningOverrideError,
  NamespaceNotFoundError,
  WorkflowExecutionAlreadyStartedError,
} from '@temporalio/common';
import { Activator } from '../internals';
import type { WorkflowCreateOptionsInternal, WorkflowInfo } from '../interfaces';

const targetSeq = 1;
const unrelatedSeq = 2;

function makeActivator(): Activator {
  return new Activator({
    info: {
      namespace: 'default',
      workflowId: 'parent-workflow',
    } as WorkflowInfo,
    randomnessSeed: [1],
    now: 0,
    showStackTraceSources: false,
    sourceMap: {} as WorkflowCreateOptionsInternal['sourceMap'],
    registeredActivityNames: new Set(),
    getTimeOfDay: () => 0n,
    stackTracesEnabled: false,
  });
}

function seedChildWorkflowCompletions(activator: Activator): {
  resolved?: string;
  rejected?: Error;
} {
  const observed: { resolved?: string; rejected?: Error } = {};
  activator.completions.childWorkflowStart.set(targetSeq, {
    resolve(runId) {
      observed.resolved = runId;
    },
    reject(error) {
      observed.rejected = error;
    },
  });
  activator.completions.childWorkflowComplete.set(targetSeq, {
    resolve() {},
    reject() {},
  });
  activator.completions.childWorkflowComplete.set(unrelatedSeq, {
    resolve() {},
    reject() {},
  });
  return observed;
}

test('successful child Workflow start retains its completion', (t) => {
  const activator = makeActivator();
  const observed = seedChildWorkflowCompletions(activator);

  activator.resolveChildWorkflowExecutionStart({
    seq: targetSeq,
    succeeded: { runId: 'child-run-id' },
  });

  t.is(observed.resolved, 'child-run-id');
  t.is(observed.rejected, undefined);
  t.false(activator.completions.childWorkflowStart.has(targetSeq));
  t.true(activator.completions.childWorkflowComplete.has(targetSeq));
  t.true(activator.completions.childWorkflowComplete.has(unrelatedSeq));
});

test('failed child Workflow start removes its completion', (t) => {
  const activator = makeActivator();
  const observed = seedChildWorkflowCompletions(activator);

  activator.resolveChildWorkflowExecutionStart({
    seq: targetSeq,
    failed: {
      cause: 1,
      workflowId: 'child-workflow',
      workflowType: 'childWorkflow',
    },
  });

  t.true(observed.rejected instanceof WorkflowExecutionAlreadyStartedError);
  t.is(observed.resolved, undefined);
  t.false(activator.completions.childWorkflowStart.has(targetSeq));
  t.false(activator.completions.childWorkflowComplete.has(targetSeq));
  t.true(activator.completions.childWorkflowComplete.has(unrelatedSeq));
});

for (const { cause, errorClass } of [
  { cause: 2, errorClass: NamespaceNotFoundError },
  { cause: 3, errorClass: InvalidVersioningOverrideError },
]) {
  test(`failed child Workflow start rejects with ${errorClass.name} and removes its completion`, (t) => {
    const activator = makeActivator();
    const observed = seedChildWorkflowCompletions(activator);

    activator.resolveChildWorkflowExecutionStart({
      seq: targetSeq,
      failed: {
        cause,
        workflowId: 'child-workflow',
        workflowType: 'childWorkflow',
      },
    });

    t.true(observed.rejected instanceof errorClass);
    if (observed.rejected instanceof NamespaceNotFoundError) {
      t.is(observed.rejected.namespace, 'default');
    }
    if (observed.rejected instanceof InvalidVersioningOverrideError) {
      t.is(
        observed.rejected.message,
        "Invalid versioning override for Child Workflow 'child-workflow' of type 'childWorkflow'"
      );
      t.is(observed.rejected.workflowId, 'child-workflow');
      t.is(observed.rejected.workflowType, 'childWorkflow');
    }
    t.is(observed.resolved, undefined);
    t.false(activator.completions.childWorkflowStart.has(targetSeq));
    t.false(activator.completions.childWorkflowComplete.has(targetSeq));
    t.true(activator.completions.childWorkflowComplete.has(unrelatedSeq));
  });
}

test('cancelled child Workflow start removes its completion', (t) => {
  const activator = makeActivator();
  const observed = seedChildWorkflowCompletions(activator);

  activator.resolveChildWorkflowExecutionStart({
    seq: targetSeq,
    cancelled: {
      failure: {
        message: 'cancelled',
        canceledFailureInfo: {},
      },
    },
  });

  t.true(observed.rejected instanceof CancelledFailure);
  t.is(observed.resolved, undefined);
  t.false(activator.completions.childWorkflowStart.has(targetSeq));
  t.false(activator.completions.childWorkflowComplete.has(targetSeq));
  t.true(activator.completions.childWorkflowComplete.has(unrelatedSeq));
});

for (const useNexusContext of [false, true]) {
  test(`Workflow cancellation preserves details with ${useNexusContext ? 'Nexus' : 'Workflow'} context`, (t) => {
    const activator = makeActivator();
    const nexusContext = { endpoint: 'endpoint', service: 'service', operation: 'operation' };
    activator.initializeWorkflow({
      propagatedNexusSerializationContext: useNexusContext ? nexusContext : undefined,
    });
    const contexts: Array<SerializationContext | undefined> = [];
    activator.payloadConverter = {
      toPayload(value, context) {
        contexts.push(context);
        return defaultPayloadConverter.toPayload(value, context);
      },
      fromPayload: defaultPayloadConverter.fromPayload.bind(defaultPayloadConverter),
    };
    const details = [{ reason: 'shutdown' }, 42, null];
    activator.cancelWorkflow({});
    activator.handleWorkflowFailure(new CancelledFailure('cancelled', details));

    const command = activator.concludeActivation().commands[0]!;
    t.deepEqual(
      command.cancelWorkflowExecution?.details?.payloads?.map((p) => defaultPayloadConverter.fromPayload(p)),
      details
    );
    const expectedContext: SerializationContext = useNexusContext
      ? { type: 'nexus', ...nexusContext }
      : { type: 'workflow', namespace: 'default', workflowId: 'parent-workflow' };
    t.deepEqual(
      contexts,
      details.map(() => expectedContext)
    );
    t.true(activator.completed);
  });
}

for (const wrapped of [false, true]) {
  test(`Workflow cancellation keeps an empty command for ${wrapped ? 'wrapped' : 'empty'} cancellation`, (t) => {
    const activator = makeActivator();
    activator.cancelWorkflow({});
    const error = wrapped
      ? new ActivityFailure(
          'cancelled',
          'activity',
          'id',
          RetryState.CANCEL_REQUESTED,
          undefined,
          new CancelledFailure('activity cancelled', ['activity detail'])
        )
      : new CancelledFailure('cancelled');
    activator.handleWorkflowFailure(error);
    t.deepEqual(activator.concludeActivation().commands, [{ cancelWorkflowExecution: {} }]);
  });
}

test('CancelledFailure without a Workflow cancellation request still fails the Workflow', (t) => {
  const activator = makeActivator();
  activator.handleWorkflowFailure(new CancelledFailure('not requested', ['detail']));
  const command = activator.concludeActivation().commands[0]!;
  t.truthy(command.failWorkflowExecution);
  t.is(command.cancelWorkflowExecution, undefined);
});

test('concludeActivation drops commands produced after a terminal command was concluded, except query responses', (t) => {
  const activator = makeActivator();
  activator.pushCommand({ cancelWorkflowExecution: {} }, true);
  t.false(activator.terminalCommandConcluded);
  t.deepEqual(activator.concludeActivation().commands, [{ cancelWorkflowExecution: {} }]);
  t.true(activator.terminalCommandConcluded);

  // A later activation of the same Workflow Task: an Update handler finishes, a second terminal
  // command and a timer are produced, and a query is answered.
  activator.pushCommand({ updateResponse: { protocolInstanceId: 'u1', completed: {} } });
  activator.pushCommand({ completeWorkflowExecution: {} }, true);
  activator.pushCommand({ startTimer: { seq: 1 } });
  activator.pushCommand({ respondToQuery: { queryId: 'q1' } });
  t.deepEqual(activator.concludeActivation().commands, [{ respondToQuery: { queryId: 'q1' } }]);
  t.deepEqual(activator.concludeActivation().commands, []);
});

test('concludeActivation keeps the commands of the activation that produced the terminal command', (t) => {
  const activator = makeActivator();
  activator.pushCommand({ updateResponse: { protocolInstanceId: 'u1', completed: {} } });
  activator.pushCommand({ completeWorkflowExecution: {} }, true);
  t.is(activator.concludeActivation().commands.length, 2);
});
