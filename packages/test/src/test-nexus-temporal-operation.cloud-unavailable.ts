import assert from 'assert';
import { randomUUID } from 'crypto';
import type { ExecutionContext } from 'ava';
import * as nexus from 'nexus-rpc';
import { ApplicationFailure, CancelledFailure, NexusOperationFailure } from '@temporalio/common';
import type { ActivityClientInterceptor } from '@temporalio/client';
import {
  ActivityExecutionFailedError,
  NexusOperationExecutionStatus,
  NexusOperationFailureError,
  WorkflowExecutionAlreadyStartedError,
  WorkflowFailedError,
} from '@temporalio/client';
import * as temporalnexus from '@temporalio/nexus';
import { temporal } from '@temporalio/proto';
import {
  encodeOperationToken,
  generateWorkflowRunOperationToken,
  OperationTokenType,
} from '@temporalio/nexus/internal';
import * as workflow from '@temporalio/workflow';
import { Context } from '@temporalio/activity';
import type { Worker } from '@temporalio/worker';
import { type Context as IntegrationContext, helpers, makeTestFunction } from './helpers-integration';
import { innermostHandlerError } from './helpers-nexus';
import { waitUntil } from './helpers';
import { echo, throwAnError } from './activities';
import type { ReplayFactoryReference } from './helpers-history-corpus';

const { EventType } = temporal.api.enums.v1;
const replay: ReplayFactoryReference = {
  module: 'packages/test/src/history-corpus/factories.ts',
  export: 'makeNexusTemporalReplay',
};

const maximalHistoryRecipe = {
  module: 'packages/test/src/history-corpus/factories-current.ts',
  export: 'makeCurrentRecipe19',
};
const test = makeTestFunction({
  workflowsPath: __filename,
  workflowEnvironmentOpts: {
    server: {
      extraArgs: [
        '--dynamic-config-value',
        'nexusoperation.enableStandalone=true',
        '--dynamic-config-value',
        'system.refreshNexusEndpointsMinWait="0s"',
        '--dynamic-config-value',
        'history.enableChasmCallbacks=true',
        '--dynamic-config-value',
        'activity.enableCallbacks=true',
      ],
    },
  },
});

////////////////////////////////////////////////////////////////////////////////////////////////////
// Service definitions

const temporalOpService = nexus.service('temporalOperationService', {
  asyncOp: nexus.operation<string, string>(),
  syncOp: nexus.operation<string, string>(),
  doubleStartOp: nexus.operation<string, string>(),
  retryAfterFailedStartOp: nexus.operation<string, string>(),
  echoActivity: nexus.operation<string, string>(),
  failingActivity: nexus.operation<string, void>(),
  blockingActivity: nexus.operation<string, void>(),
});

const temporalCancelOpService = nexus.service('temporalCancelOperationService', {
  blockingOp: nexus.operation<string, void>(),
});

type TemporalOpServiceHandlers = nexus.ServiceHandlerFor<typeof temporalOpService.operations>;
type TemporalCancelOpServiceHandlers = nexus.ServiceHandlerFor<typeof temporalCancelOpService.operations>;

function unusedTemporalOperationHandler<I, O>(): nexus.OperationHandler<I, O> {
  return new temporalnexus.TemporalOperationHandler<I, O>({
    async start() {
      throw new nexus.HandlerError('NOT_IMPLEMENTED', 'not used by this test');
    },
  });
}

function makeTemporalOpServiceHandler(overrides: Partial<TemporalOpServiceHandlers>) {
  const handlers: TemporalOpServiceHandlers = {
    asyncOp: unusedTemporalOperationHandler(),
    syncOp: unusedTemporalOperationHandler(),
    doubleStartOp: unusedTemporalOperationHandler(),
    retryAfterFailedStartOp: unusedTemporalOperationHandler(),
    echoActivity: unusedTemporalOperationHandler(),
    failingActivity: unusedTemporalOperationHandler(),
    blockingActivity: unusedTemporalOperationHandler(),
    ...overrides,
  };
  return nexus.serviceHandler(temporalOpService, handlers);
}

function makeTemporalCancelOpServiceHandler(handlers: TemporalCancelOpServiceHandlers) {
  return nexus.serviceHandler(temporalCancelOpService, handlers);
}

////////////////////////////////////////////////////////////////////////////////////////////////////
// Caller workflows

export async function temporalAsyncOpCaller(endpoint: string): Promise<string> {
  const client = workflow.createNexusServiceClient({ endpoint, service: temporalOpService });
  return await client.executeOperation('asyncOp', 'hello');
}

export async function temporalAsyncOpInputCaller(endpoint: string, input: string): Promise<string> {
  const client = workflow.createNexusServiceClient({ endpoint, service: temporalOpService });
  return await client.executeOperation('asyncOp', input, { scheduleToCloseTimeout: '10s' });
}

export async function temporalSyncOpCaller(endpoint: string): Promise<string> {
  const client = workflow.createNexusServiceClient({ endpoint, service: temporalOpService });
  return await client.executeOperation('syncOp', 'hello');
}

export async function temporalDoubleStartOpCaller(endpoint: string): Promise<string> {
  const client = workflow.createNexusServiceClient({ endpoint, service: temporalOpService });
  return await client.executeOperation('doubleStartOp', 'hello');
}

export async function temporalRetryAfterFailedStartOpCaller(endpoint: string, workflowId: string): Promise<string> {
  const client = workflow.createNexusServiceClient({ endpoint, service: temporalOpService });
  return await client.executeOperation('retryAfterFailedStartOp', workflowId);
}

export async function temporalActivityOpCaller(endpoint: string, activityId: string): Promise<string> {
  const client = workflow.createNexusServiceClient({ endpoint, service: temporalOpService });
  return await client.executeOperation('echoActivity', activityId);
}

export async function temporalSyncOpCallerWithInput(endpoint: string, input: string): Promise<string> {
  const client = workflow.createNexusServiceClient({ endpoint, service: temporalOpService });
  return await client.executeOperation('syncOp', input);
}

export async function temporalBlockingActivityOpCaller(endpoint: string, activityId: string): Promise<void> {
  const client = workflow.createNexusServiceClient({ endpoint, service: temporalOpService });
  await client.executeOperation('blockingActivity', activityId, { scheduleToCloseTimeout: '10s' });
}

export async function temporalDefaultCancelWorkflowCaller(endpoint: string, targetWorkflowId: string): Promise<void> {
  const client = workflow.createNexusServiceClient({ endpoint, service: temporalCancelOpService });
  await client.executeOperation('blockingOp', targetWorkflowId, {
    cancellationType: 'WAIT_CANCELLATION_COMPLETED',
  });
}

////////////////////////////////////////////////////////////////////////////////////////////////////
// Target workflows

export async function echoWorkflow(input: string): Promise<string> {
  return input;
}

export async function blockingTargetWorkflow(): Promise<void> {
  await workflow.condition(() => false);
}

////////////////////////////////////////////////////////////////////////////////////////////////////
// Activities

const activities = {
  echo,
  throwAnError,
  async waitForCancellation() {
    const cx = Context.current();
    while (true) {
      await cx.sleep(300);
      await cx.heartbeat();
    }
  },
};

function createDeferred(): [promise: Promise<void>, resolve: () => void] {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return [promise, resolve];
}

// Activity cancellation is delivered through heartbeats. Without a heartbeat timeout, the default heartbeat throttle
// is 30 seconds, which can let the activity's terminal timeout win the race with cancellation in these tests.
const cancellationHeartbeatInterval = '100ms';

function createCancellationActivities(markActivityStarted: () => void) {
  return {
    ...activities,
    async waitForCancellation() {
      const cx = Context.current();
      cx.heartbeat();
      markActivityStarted();
      while (true) {
        await cx.sleep(cancellationHeartbeatInterval);
        cx.heartbeat();
      }
    },
  };
}

////////////////////////////////////////////////////////////////////////////////////////////////////
// Tests

test.history(
  maximalHistoryRecipe,
  'TemporalOperationHandler cancel delegates to provided cancelWorkflowRun handler',
  async (t) => {
    const { createWorker, registerNexusEndpoint } = helpers(t);
    const { endpointName } = await registerNexusEndpoint();
    const workflowId = randomUUID();

    let customCancelCalled = false;
    let startSignal: AbortSignal | undefined;

    const worker = await createWorker({
      nexusServices: [
        makeTemporalCancelOpServiceHandler({
          blockingOp: new temporalnexus.TemporalOperationHandler({
            async start(client, workflowId) {
              startSignal = temporalnexus.cancellationSignal();
              return await client.startWorkflow(blockingTargetWorkflow, {
                workflowId,
              });
            },
            async cancelWorkflowRun({ workflowId }) {
              const info = temporalnexus.operationInfo();
              t.is(info.service, temporalCancelOpService.name);
              t.is(info.operation, 'blockingOp');
              t.is(info.requestId, undefined);
              t.truthy(startSignal);
              const signal = temporalnexus.cancellationSignal();
              t.not(signal, startSignal);
              t.false(signal.aborted);
              const handle = temporalnexus.getClient().workflow.getHandle(workflowId);
              await handle.cancel();
              customCancelCalled = true;
            },
          }),
        }),
      ],
    });

    await worker.runUntil(async () => {
      const serviceClient = t.context.env.client.nexus.createServiceClient({
        endpoint: endpointName,
        service: temporalCancelOpService,
      });
      const operation = await serviceClient.startOperation(temporalCancelOpService.operations.blockingOp, workflowId, {
        id: 'op-' + randomUUID(),
        scheduleToCloseTimeout: '60s',
      });
      const workflowHandle = t.context.env.client.workflow.getHandle(workflowId);

      await waitUntil(async () => {
        try {
          return (await workflowHandle.describe()).status.name === 'RUNNING';
        } catch {
          return false;
        }
      }, 4000);

      await operation.cancel('test cancellation');

      await waitUntil(async () => (await operation.describe()).status === NexusOperationExecutionStatus.CANCELED, 4000);
      await waitUntil(async () => (await workflowHandle.describe()).status.name === 'CANCELLED', 4000);

      t.true(customCancelCalled);
    });
  }
);

test.history(replay, 'TemporalOperationHandler async and sync happy paths - caller workflow', async (t) => {
  const { createWorker, executeWorkflow, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const requestIds = new Set<string | undefined>();

  const worker = await createWorker({
    nexusServices: [
      makeTemporalOpServiceHandler({
        asyncOp: new temporalnexus.TemporalOperationHandler<string, string>({
          async start(client, input) {
            const info = temporalnexus.operationInfo();
            t.is(info.service, temporalOpService.name);
            t.is(info.operation, 'asyncOp');
            requestIds.add(info.requestId);
            return await client.startWorkflow(echoWorkflow, {
              workflowId: randomUUID(),
              args: [input],
            });
          },
        }),
        syncOp: new temporalnexus.TemporalOperationHandler<string, string>({
          async start(_client, input) {
            const info = temporalnexus.operationInfo();
            t.is(info.service, temporalOpService.name);
            t.is(info.operation, 'syncOp');
            requestIds.add(info.requestId);
            return input === 'wrapped' ? temporalnexus.TemporalOperationResult.sync(input) : input;
          },
        }),
      }),
    ],
  });

  await worker.runUntil(async () => {
    const asyncResult = await executeWorkflow(temporalAsyncOpCaller, {
      args: [endpointName],
    });
    t.is(asyncResult, 'hello');

    for (const input of ['direct', 'wrapped']) {
      const syncResult = await executeWorkflow(temporalSyncOpCallerWithInput, { args: [endpointName, input] });
      t.is(syncResult, input);
    }

    t.false(requestIds.has(undefined));
    t.is(requestIds.size, 3, 'independent Nexus operations have distinct request IDs');
  });
});

// A single backing-operation start, as invoked from inside a start handler. The result is
// awaited then discarded because the parameterized guard test always throws afterwards.
type StartAction = (client: temporalnexus.TemporalNexusClient, input: string) => Promise<unknown>;

const startWorkflowAction: StartAction = (client) =>
  client.startWorkflow(blockingTargetWorkflow, {
    workflowId: randomUUID(),
    workflowExecutionTimeout: '30s',
  });

const startActivityAction: StartAction = (client) =>
  client.startActivity('waitForCancellation', {
    id: randomUUID(),
    scheduleToCloseTimeout: '30s',
  });

// The shared multiple-async-start guard (withAsyncOperationStartReservation) must reject a
// second backing-operation start regardless of which start kinds are combined. Each case's
// `name` becomes part of the test title and the derived Nexus endpoint name, so it must use
// only characters the endpoint-name transform sanitizes (letters/digits/spaces/parens/hyphens);
// avoid '+', '&', etc., which leak through and fail endpoint registration. Add a row to cover a
// new combination, or a new StartAction const to cover a new start kind.
const multipleAsyncStartCases: { name: string; first: StartAction; second: StartAction }[] = [
  { name: 'workflow then workflow', first: startWorkflowAction, second: startWorkflowAction },
  { name: 'activity then activity', first: startActivityAction, second: startActivityAction },
  { name: 'workflow then activity', first: startWorkflowAction, second: startActivityAction },
  { name: 'activity then workflow', first: startActivityAction, second: startWorkflowAction },
];

for (const { name, first, second } of multipleAsyncStartCases) {
  test.history(maximalHistoryRecipe, `TemporalOperationHandler rejects multiple async starts (${name})`, async (t) => {
    const { createWorker, executeWorkflow, registerNexusEndpoint } = helpers(t);
    const { endpointName } = await registerNexusEndpoint();

    const worker = await createWorker({
      activities,
      nexusServices: [
        makeTemporalOpServiceHandler({
          doubleStartOp: new temporalnexus.TemporalOperationHandler<string, string>({
            async start(client, input) {
              await first(client, input);
              try {
                await second(client, input); // guard trips here
              } catch (err) {
                if (err instanceof nexus.HandlerError && err.type === 'INTERNAL') {
                  return temporalnexus.TemporalOperationResult.sync(err.message);
                }
                throw err;
              }
              throw new nexus.HandlerError('INTERNAL', 'expected previous error to be thrown');
            },
          }),
        }),
      ],
    });

    await worker.runUntil(async () => {
      const message = await executeWorkflow(temporalDoubleStartOpCaller, {
        args: [endpointName],
      });
      t.regex(message, /Only one async operation can be started per operation handler invocation/);
    });
  });
}

test.history(maximalHistoryRecipe, 'TemporalOperationHandler allows retry after failed async start', async (t) => {
  const { createWorker, executeWorkflow, startWorkflow, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const conflictWorkflowId = randomUUID();

  const worker = await createWorker({
    nexusServices: [
      makeTemporalOpServiceHandler({
        retryAfterFailedStartOp: new temporalnexus.TemporalOperationHandler<string, string>({
          async start(client, workflowId) {
            try {
              await client.startWorkflow(blockingTargetWorkflow, {
                workflowId,
                workflowIdConflictPolicy: 'FAIL',
              });
            } catch (err) {
              if (!(err instanceof WorkflowExecutionAlreadyStartedError)) {
                throw err;
              }
              return await client.startWorkflow(echoWorkflow, {
                workflowId: randomUUID(),
                args: [workflowId],
              });
            }
            throw new nexus.HandlerError('INTERNAL', 'Expected first workflow start to fail', {
              retryableOverride: false,
            });
          },
        }),
      }),
    ],
  });

  await worker.runUntil(async () => {
    const conflictHandle = await startWorkflow(blockingTargetWorkflow, {
      workflowId: conflictWorkflowId,
    });
    try {
      const result = await executeWorkflow(temporalRetryAfterFailedStartOpCaller, {
        args: [endpointName, conflictWorkflowId],
      });
      t.is(result, conflictWorkflowId);
    } finally {
      await conflictHandle.cancel();
    }
  });
});

test.history(
  maximalHistoryRecipe,
  'TemporalOperationHandler workflow REJECT_DUPLICATE failure is non-retryable',
  async (t) => {
    const { createWorker, startWorkflow, registerNexusEndpoint } = helpers(t);
    const { endpointName } = await registerNexusEndpoint();
    const conflictWorkflowId = randomUUID();
    let handlerInvocations = 0;

    const worker = await createWorker({
      nexusServices: [
        makeTemporalOpServiceHandler({
          asyncOp: new temporalnexus.TemporalOperationHandler<string, string>({
            async start(nexusClient, workflowId) {
              handlerInvocations++;
              return await nexusClient.startWorkflow(echoWorkflow, {
                workflowId,
                workflowIdReusePolicy: 'REJECT_DUPLICATE',
                args: [workflowId],
              });
            },
          }),
        }),
      ],
    });

    await worker.runUntil(async () => {
      const existingHandle = await startWorkflow(echoWorkflow, {
        workflowId: conflictWorkflowId,
        args: [conflictWorkflowId],
      });
      await existingHandle.result();

      const callerHandle = await startWorkflow(temporalAsyncOpInputCaller, {
        args: [endpointName, conflictWorkflowId],
      });
      const err = await t.throwsAsync(callerHandle.result(), { instanceOf: WorkflowFailedError });
      assert(err?.cause instanceof NexusOperationFailure);
      assert(err.cause.cause instanceof nexus.HandlerError);
      const inner = innermostHandlerError(err.cause.cause);
      t.is(inner.type, 'INTERNAL');
      t.false(inner.retryable);
      t.is(handlerInvocations, 1);
    });
  }
);

test.history(maximalHistoryRecipe, 'TemporalOperationHandler workflow conflict failure is non-retryable', async (t) => {
  const { createWorker, startWorkflow, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const conflictWorkflowId = randomUUID();
  let handlerInvocations = 0;

  const worker = await createWorker({
    nexusServices: [
      makeTemporalOpServiceHandler({
        asyncOp: new temporalnexus.TemporalOperationHandler<string, string>({
          async start(nexusClient, workflowId) {
            handlerInvocations++;
            return await nexusClient.startWorkflow(echoWorkflow, {
              workflowId,
              workflowIdConflictPolicy: 'FAIL',
              args: [workflowId],
            });
          },
        }),
      }),
    ],
  });

  await worker.runUntil(async () => {
    const existingHandle = await startWorkflow(blockingTargetWorkflow, {
      workflowId: conflictWorkflowId,
    });
    try {
      const callerHandle = await startWorkflow(temporalAsyncOpInputCaller, {
        args: [endpointName, conflictWorkflowId],
      });
      const err = await t.throwsAsync(callerHandle.result(), { instanceOf: WorkflowFailedError });
      assert(err?.cause instanceof NexusOperationFailure);
      assert(err.cause.cause instanceof nexus.HandlerError);
      const inner = innermostHandlerError(err.cause.cause);
      t.is(inner.type, 'INTERNAL');
      t.false(inner.retryable);
      t.is(handlerInvocations, 1);
    } finally {
      await existingHandle.cancel();
    }
  });
});

test.history(
  maximalHistoryRecipe,
  'TemporalOperationHandler activity REJECT_DUPLICATE failure is non-retryable',
  async (t) => {
    const { createWorker, startWorkflow, registerNexusEndpoint, taskQueue } = helpers(t);
    const { client } = t.context.env;
    const { endpointName } = await registerNexusEndpoint();
    const conflictActivityId = randomUUID();
    let handlerInvocations = 0;

    const worker = await createWorker({
      activities,
      nexusServices: [
        makeTemporalOpServiceHandler({
          echoActivity: new temporalnexus.TemporalOperationHandler<string, string>({
            async start(nexusClient, activityId) {
              handlerInvocations++;
              return await nexusClient.typedActivity<typeof activities>().startActivity('echo', {
                id: activityId,
                idReusePolicy: 'REJECT_DUPLICATE',
                args: [activityId],
                scheduleToCloseTimeout: '10s',
              });
            },
          }),
        }),
      ],
    });

    await worker.runUntil(async () => {
      const existingHandle = await client.activity.start<string>('echo', {
        id: conflictActivityId,
        taskQueue,
        args: [conflictActivityId],
        scheduleToCloseTimeout: '10s',
      });
      await existingHandle.result();

      const callerHandle = await startWorkflow(temporalActivityOpCaller, {
        args: [endpointName, conflictActivityId],
      });
      const err = await t.throwsAsync(callerHandle.result(), { instanceOf: WorkflowFailedError });
      assert(err?.cause instanceof NexusOperationFailure);
      assert(err.cause.cause instanceof nexus.HandlerError);
      const inner = innermostHandlerError(err.cause.cause);
      t.is(inner.type, 'INTERNAL');
      t.false(inner.retryable);
      t.is(handlerInvocations, 1);
    });
  }
);

test.serial.history(
  maximalHistoryRecipe,
  'TemporalOperationHandler activity conflict failure is non-retryable',
  async (t) => {
    const { createWorker, startWorkflow, registerNexusEndpoint, taskQueue } = helpers(t);
    const { client } = t.context.env;
    const { endpointName } = await registerNexusEndpoint();
    const conflictActivityId = randomUUID();
    const [activityStarted, markActivityStarted] = createDeferred();
    const cancellationActivities = createCancellationActivities(markActivityStarted);
    let handlerInvocations = 0;

    const worker = await createWorker({
      activities: cancellationActivities,
      defaultHeartbeatThrottleInterval: cancellationHeartbeatInterval,
      nexusServices: [
        makeTemporalOpServiceHandler({
          blockingActivity: new temporalnexus.TemporalOperationHandler<string, void>({
            async start(nexusClient, activityId) {
              handlerInvocations++;
              return await nexusClient.startActivity('waitForCancellation', {
                id: activityId,
                idConflictPolicy: 'FAIL',
                scheduleToCloseTimeout: '30s',
              });
            },
          }),
        }),
      ],
    });

    await worker.runUntil(async () => {
      const existingHandle = await client.activity.start<void>('waitForCancellation', {
        id: conflictActivityId,
        taskQueue,
        scheduleToCloseTimeout: '30s',
      });
      await activityStarted;

      try {
        const callerHandle = await startWorkflow(temporalBlockingActivityOpCaller, {
          args: [endpointName, conflictActivityId],
        });
        const err = await t.throwsAsync(callerHandle.result(), { instanceOf: WorkflowFailedError });
        assert(err?.cause instanceof NexusOperationFailure);
        assert(err.cause.cause instanceof nexus.HandlerError);
        const inner = innermostHandlerError(err.cause.cause);
        t.is(inner.type, 'INTERNAL');
        t.false(inner.retryable);
        t.is(handlerInvocations, 1);
      } finally {
        await existingHandle.cancel('test cleanup');
        await t.throwsAsync(existingHandle.result(), { instanceOf: ActivityExecutionFailedError });
      }
    });
  }
);

test.history(
  maximalHistoryRecipe,
  'Worker registers Temporal service handlers alongside Nexus RPC service handlers',
  async (t) => {
    const { createWorker, registerNexusEndpoint } = helpers(t);
    const { endpointName } = await registerNexusEndpoint();
    const service = nexus.service('greetingService', {
      greet: nexus.operation<string, string>(),
      greetExplicitly: nexus.operation<string, string>(),
    });
    const rpcService = nexus.service('farewellService', {
      farewell: nexus.operation<string, string>(),
    });

    class GreetingHandlers {
      constructor(private readonly prefix: string) {}

      async greet(client: temporalnexus.TemporalNexusClient, name: string) {
        t.is(typeof client.startWorkflow, 'function');
        const result = `${this.prefix}, ${name}`;
        return name === 'wrapped' ? temporalnexus.TemporalOperationResult.sync(result) : result;
      }

      greetExplicitly = new temporalnexus.TemporalOperationHandler({
        async start(_client, name: string) {
          return `Welcome, ${name}`;
        },
      });
    }

    const worker = await createWorker({
      nexusServices: [
        temporalnexus.serviceHandler(service, new GreetingHandlers('Hello')),
        nexus.serviceHandler(rpcService, {
          farewell: async (_context, name) => `Goodbye, ${name}`,
        }),
      ],
    });

    await worker.runUntil(async () => {
      const client = t.context.env.client.nexus.createServiceClient({ endpoint: endpointName, service });
      for (const name of ['direct', 'wrapped']) {
        t.is(
          await client.executeOperation('greet', name, { id: randomUUID(), scheduleToCloseTimeout: '10s' }),
          `Hello, ${name}`
        );
      }
      t.is(
        await client.executeOperation('greetExplicitly', 'guest', { id: randomUUID(), scheduleToCloseTimeout: '10s' }),
        'Welcome, guest'
      );
      const rpcClient = t.context.env.client.nexus.createServiceClient({ endpoint: endpointName, service: rpcService });
      t.is(
        await rpcClient.executeOperation('farewell', 'guest', { id: randomUUID(), scheduleToCloseTimeout: '10s' }),
        'Goodbye, guest'
      );
    });
  }
);

async function assertCallerCancellationCancelsBackingWorkflow(
  t: ExecutionContext<IntegrationContext>,
  worker: Worker,
  endpointName: string,
  targetWorkflowStarted: Promise<void>
): Promise<void> {
  const { startWorkflow } = helpers(t);
  const targetWorkflowId = randomUUID();

  await worker.runUntil(async () => {
    const callerHandle = await startWorkflow(temporalDefaultCancelWorkflowCaller, {
      args: [endpointName, targetWorkflowId],
    });

    await targetWorkflowStarted;

    const targetHandle = t.context.env.client.workflow.getHandle(targetWorkflowId);
    t.is((await targetHandle.describe()).status.name, 'RUNNING');

    await callerHandle.cancel();

    await waitUntil(async () => (await callerHandle.describe()).status.name === 'CANCELLED', 4000);
    await waitUntil(async () => (await targetHandle.describe()).status.name === 'CANCELLED', 4000);
  });
}

test.history(
  maximalHistoryRecipe,
  'TemporalOperationHandler default cancelWorkflowRun cancels backing workflow',
  async (t) => {
    const { createWorker, registerNexusEndpoint } = helpers(t);
    const { endpointName } = await registerNexusEndpoint();
    const [targetWorkflowStarted, markTargetWorkflowStarted] = createDeferred();

    const worker = await createWorker({
      nexusServices: [
        makeTemporalCancelOpServiceHandler({
          blockingOp: new temporalnexus.TemporalOperationHandler<string, void>({
            async start(client, workflowId) {
              const handle = await client.startWorkflow(blockingTargetWorkflow, {
                workflowId,
              });
              markTargetWorkflowStarted();
              return handle;
            },
          }),
        }),
      ],
    });

    await assertCallerCancellationCancelsBackingWorkflow(t, worker, endpointName, targetWorkflowStarted);
  }
);

test.history(
  maximalHistoryRecipe,
  'Temporal service handler functions cancel the backing workflow by default',
  async (t) => {
    const { createWorker, registerNexusEndpoint } = helpers(t);
    const { endpointName } = await registerNexusEndpoint();
    const [targetWorkflowStarted, markTargetWorkflowStarted] = createDeferred();

    const worker = await createWorker({
      nexusServices: [
        temporalnexus.serviceHandler(temporalCancelOpService, {
          async blockingOp(client, workflowId) {
            const handle = await client.startWorkflow(blockingTargetWorkflow, { workflowId });
            markTargetWorkflowStarted();
            return handle;
          },
        }),
      ],
    });

    await assertCallerCancellationCancelsBackingWorkflow(t, worker, endpointName, targetWorkflowStarted);
  }
);

test.history(
  maximalHistoryRecipe,
  'TemporalOperationHandler workflow run has Nexus-Operation-Token Header',
  async (t) => {
    const { createWorker, registerNexusEndpoint } = helpers(t);
    const { client } = t.context.env;
    const { endpointName } = await registerNexusEndpoint();

    const worker = await createWorker({
      nexusServices: [
        makeTemporalOpServiceHandler({
          asyncOp: new temporalnexus.TemporalOperationHandler<string, string>({
            async start(client, input) {
              return await client.startWorkflow(echoWorkflow, {
                workflowId: input,
                args: [input],
              });
            },
          }),
        }),
      ],
    });

    await worker.runUntil(async () => {
      const targetWorkflowId = randomUUID();
      const nexusClient = client.nexus.createServiceClient({ endpoint: endpointName, service: temporalOpService });

      const result = await nexusClient.executeOperation(temporalOpService.operations.asyncOp, targetWorkflowId, {
        id: randomUUID(),
        scheduleToCloseTimeout: '10s',
      });
      t.is(result, targetWorkflowId);

      const targetHandle = client.workflow.getHandle(targetWorkflowId);
      const desc = await targetHandle.describe();

      const opToken = desc.raw.callbacks?.[0].callback?.nexus?.header?.['nexus-operation-token'];
      t.is(opToken, generateWorkflowRunOperationToken(client.options.namespace, targetHandle.workflowId));
    });
  }
);

test.history(maximalHistoryRecipe, 'TemporalOperationHandler activity has Nexus-Operation-Token Header', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { client } = t.context.env;
  const { endpointName } = await registerNexusEndpoint();

  const worker = await createWorker({
    activities,
    nexusServices: [
      makeTemporalOpServiceHandler({
        asyncOp: new temporalnexus.TemporalOperationHandler<string, string>({
          async start(client, input) {
            return await client.typedActivity<typeof activities>().startActivity('echo', {
              id: input,
              args: [input],
              scheduleToCloseTimeout: '10s',
            });
          },
        }),
      }),
    ],
  });

  await worker.runUntil(async () => {
    const targetActivityId = randomUUID();
    const nexusClient = client.nexus.createServiceClient({ endpoint: endpointName, service: temporalOpService });

    const result = await nexusClient.executeOperation(temporalOpService.operations.asyncOp, targetActivityId, {
      id: randomUUID(),
      scheduleToCloseTimeout: '10s',
    });
    t.is(result, targetActivityId);

    const targetHandle = client.activity.getHandle(targetActivityId);
    const desc = await targetHandle.describe();

    const expectedToken = encodeOperationToken({
      t: OperationTokenType.ACTIVITY,
      ns: client.options.namespace,
      aid: targetActivityId,
    });
    const actualToken = desc.rawCallbacks?.[0].info?.callback?.nexus?.header?.['nexus-operation-token'];
    t.is(actualToken, expectedToken);
  });
});

test.history(
  maximalHistoryRecipe,
  'TemporalOperationHandler links a Workflow-invoked Nexus operation and its backing activity',
  async (t) => {
    const { createWorker, startWorkflow, registerNexusEndpoint } = helpers(t);
    const { client } = t.context.env;
    const { endpointName } = await registerNexusEndpoint();

    const worker = await createWorker({
      activities,
      nexusServices: [
        makeTemporalOpServiceHandler({
          echoActivity: new temporalnexus.TemporalOperationHandler<string, string>({
            async start(nexusClient, activityId) {
              return await nexusClient.typedActivity<typeof activities>().startActivity('echo', {
                id: activityId,
                args: [activityId],
                scheduleToCloseTimeout: '10s',
              });
            },
          }),
        }),
      ],
    });

    await worker.runUntil(async () => {
      const targetActivityId = randomUUID();
      const callerHandle = await startWorkflow(temporalActivityOpCaller, {
        args: [endpointName, targetActivityId],
      });
      t.is(await callerHandle.result(), targetActivityId);

      const callerHistory = await callerHandle.fetchHistory();
      const startedEvent = callerHistory.events?.find((event) => event.nexusOperationStartedEventAttributes != null);
      const activityLink = startedEvent?.links?.find((link) => link.activity != null)?.activity;
      const targetActivity = await client.activity.getHandle(targetActivityId).describe();

      t.is(activityLink?.namespace, client.options.namespace);
      t.is(activityLink?.activityId, targetActivityId);
      t.is(activityLink?.runId, targetActivity.activityRunId);

      const callerLink = targetActivity.rawCallbacks
        ?.flatMap((callbackInfo) => callbackInfo.info?.callback?.links ?? [])
        .find((link) => link.workflowEvent?.workflowId === callerHandle.workflowId)?.workflowEvent;
      t.truthy(callerLink, 'expected Activity completion callback to link to the caller Nexus operation');
      t.is(callerLink?.namespace, client.options.namespace);
      t.is(callerLink?.workflowId, callerHandle.workflowId);
      t.is(callerLink?.eventRef?.eventType, EventType.EVENT_TYPE_NEXUS_OPERATION_SCHEDULED);
    });
  }
);

test.history(
  maximalHistoryRecipe,
  'TemporalOperationHandler links a standalone Nexus operation and its backing activity',
  async (t) => {
    const { createWorker, registerNexusEndpoint } = helpers(t);
    const { client } = t.context.env;
    const { endpointName } = await registerNexusEndpoint();

    const worker = await createWorker({
      activities,
      nexusServices: [
        makeTemporalOpServiceHandler({
          echoActivity: new temporalnexus.TemporalOperationHandler<string, string>({
            async start(nexusClient, activityId) {
              return await nexusClient.typedActivity<typeof activities>().startActivity('echo', {
                id: activityId,
                args: [activityId],
                scheduleToCloseTimeout: '10s',
              });
            },
          }),
        }),
      ],
    });

    await worker.runUntil(async () => {
      const targetActivityId = randomUUID();
      const nexusClient = client.nexus.createServiceClient({ endpoint: endpointName, service: temporalOpService });
      const operation = await nexusClient.startOperation(temporalOpService.operations.echoActivity, targetActivityId, {
        id: randomUUID(),
        scheduleToCloseTimeout: '10s',
      });
      t.is(await operation.result(), targetActivityId);

      const [operationDescription, targetActivity] = await Promise.all([
        operation.describe(),
        client.activity.getHandle(targetActivityId).describe(),
      ]);
      const activityLink = operationDescription.raw.links?.find((link) => link.activity != null)?.activity;

      t.is(activityLink?.namespace, client.options.namespace);
      t.is(activityLink?.activityId, targetActivityId);
      t.is(activityLink?.runId, targetActivity.activityRunId);

      const nexusOperationLink = targetActivity.rawCallbacks
        ?.flatMap((callbackInfo) => callbackInfo.info?.callback?.links ?? [])
        .find((link) => link.nexusOperation?.operationId === operationDescription.operationId)?.nexusOperation;
      t.truthy(nexusOperationLink, 'expected Activity completion callback to link to the standalone Nexus operation');
      t.is(nexusOperationLink?.namespace, client.options.namespace);
      t.is(nexusOperationLink?.operationId, operationDescription.operationId);
      t.is(nexusOperationLink?.runId, operationDescription.runId);
    });
  }
);

test.history(
  maximalHistoryRecipe,
  'TemporalOperationHandler links Activities started through a raw ActivityClient - standalone caller',
  async (t) => {
    const { createWorker, registerNexusEndpoint } = helpers(t);
    const { client } = t.context.env;
    const { endpointName } = await registerNexusEndpoint();

    const worker = await createWorker({
      activities,
      nexusServices: [
        makeTemporalOpServiceHandler({
          syncOp: new temporalnexus.TemporalOperationHandler<string, string>({
            async start(nexusClient, input) {
              const { taskQueue } = temporalnexus.operationInfo();
              const [a, b] = await Promise.all([
                nexusClient.client.activity.start('echo', {
                  id: `${input}-a`,
                  args: [`${input}-a`],
                  taskQueue,
                  scheduleToCloseTimeout: '10s',
                }),
                nexusClient.client.activity.start('echo', {
                  id: `${input}-b`,
                  args: [`${input}-b`],
                  taskQueue,
                  scheduleToCloseTimeout: '10s',
                }),
              ]);
              const [resultA, resultB] = await Promise.all([a.result(), b.result()]);
              return temporalnexus.TemporalOperationResult.sync(`${resultA}|${resultB}`);
            },
          }),
        }),
      ],
    });

    await worker.runUntil(async () => {
      const input = randomUUID();
      const nexusClient = client.nexus.createServiceClient({ endpoint: endpointName, service: temporalOpService });
      const operation = await nexusClient.startOperation(temporalOpService.operations.syncOp, input, {
        id: randomUUID(),
        scheduleToCloseTimeout: '10s',
      });
      t.is(await operation.result(), `${input}-a|${input}-b`);

      const [operationDescription, activityA, activityB] = await Promise.all([
        operation.describe(),
        client.activity.getHandle(`${input}-a`).describe(),
        client.activity.getHandle(`${input}-b`).describe(),
      ]);

      // Backward: the completed operation's own description links to both Activities, not just one.
      const linkedActivityIds = operationDescription.raw.links
        ?.map((link) => link.activity)
        .filter((link): link is NonNullable<typeof link> => link != null)
        .map((link) => link.activityId);
      t.deepEqual([...(linkedActivityIds ?? [])].sort(), [`${input}-a`, `${input}-b`].sort());

      // Forward: each Activity's own record links back to the caller operation.
      for (const activity of [activityA, activityB]) {
        const nexusOperationLink = activity.rawInfo.links?.find((link) => link.nexusOperation != null)?.nexusOperation;
        t.is(nexusOperationLink?.namespace, client.options.namespace);
        t.is(nexusOperationLink?.operationId, operationDescription.operationId);
        t.is(nexusOperationLink?.runId, operationDescription.runId);
      }
    });
  }
);

test.history(
  maximalHistoryRecipe,
  'TemporalOperationHandler links Activities started through getClient() directly',
  async (t) => {
    const { createWorker, registerNexusEndpoint } = helpers(t);
    const { client } = t.context.env;
    const { endpointName } = await registerNexusEndpoint();

    const worker = await createWorker({
      activities,
      nexusServices: [
        makeTemporalOpServiceHandler({
          syncOp: new temporalnexus.TemporalOperationHandler<string, string>({
            async start(_nexusClient, input) {
              const { taskQueue } = temporalnexus.operationInfo();
              // Note: not `nexusClient.client` — the module-level `getClient()` export, which a
              // handler could reach without ever touching the TemporalNexusClient it was handed.
              const [a, b] = await Promise.all([
                temporalnexus.getClient().activity.start('echo', {
                  id: `${input}-a`,
                  args: [`${input}-a`],
                  taskQueue,
                  scheduleToCloseTimeout: '10s',
                }),
                temporalnexus.getClient().activity.start('echo', {
                  id: `${input}-b`,
                  args: [`${input}-b`],
                  taskQueue,
                  scheduleToCloseTimeout: '10s',
                }),
              ]);
              const [resultA, resultB] = await Promise.all([a.result(), b.result()]);
              return temporalnexus.TemporalOperationResult.sync(`${resultA}|${resultB}`);
            },
          }),
        }),
      ],
    });

    await worker.runUntil(async () => {
      const input = randomUUID();
      const nexusClient = client.nexus.createServiceClient({ endpoint: endpointName, service: temporalOpService });
      const operation = await nexusClient.startOperation(temporalOpService.operations.syncOp, input, {
        id: randomUUID(),
        scheduleToCloseTimeout: '10s',
      });
      t.is(await operation.result(), `${input}-a|${input}-b`);

      const [operationDescription, activityA, activityB] = await Promise.all([
        operation.describe(),
        client.activity.getHandle(`${input}-a`).describe(),
        client.activity.getHandle(`${input}-b`).describe(),
      ]);

      const linkedActivityIds = operationDescription.raw.links
        ?.map((link) => link.activity)
        .filter((link): link is NonNullable<typeof link> => link != null)
        .map((link) => link.activityId);
      t.deepEqual([...(linkedActivityIds ?? [])].sort(), [`${input}-a`, `${input}-b`].sort());

      for (const activity of [activityA, activityB]) {
        const nexusOperationLink = activity.rawInfo.links?.find((link) => link.nexusOperation != null)?.nexusOperation;
        t.is(nexusOperationLink?.namespace, client.options.namespace);
        t.is(nexusOperationLink?.operationId, operationDescription.operationId);
        t.is(nexusOperationLink?.runId, operationDescription.runId);
      }
    });
  }
);

test('TemporalOperationHandler links an Activity started from an inbound startOperation interceptor', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { client } = t.context.env;
  const { endpointName } = await registerNexusEndpoint();

  const worker = await createWorker({
    activities,
    interceptors: {
      nexus: [
        () => ({
          inbound: {
            async startOperation(input, next) {
              // Started before the operation handler itself even runs, proving the linking scope
              // covers the whole inbound-interceptor chain, not just TemporalOperationHandler.start().
              const { taskQueue } = temporalnexus.operationInfo();
              const opInput = input.input as string;
              const handle = await temporalnexus.getClient().activity.start('echo', {
                id: opInput,
                args: [opInput],
                taskQueue,
                scheduleToCloseTimeout: '10s',
              });
              await handle.result();
              return next(input);
            },
          },
        }),
      ],
    },
    nexusServices: [
      makeTemporalOpServiceHandler({
        syncOp: new temporalnexus.TemporalOperationHandler<string, string>({
          async start(_nexusClient, input) {
            return temporalnexus.TemporalOperationResult.sync(input);
          },
        }),
      }),
    ],
  });

  await worker.runUntil(async () => {
    const input = randomUUID();
    const nexusClient = client.nexus.createServiceClient({ endpoint: endpointName, service: temporalOpService });
    const operation = await nexusClient.startOperation(temporalOpService.operations.syncOp, input, {
      id: randomUUID(),
      scheduleToCloseTimeout: '10s',
    });
    t.is(await operation.result(), input);

    const [operationDescription, activity] = await Promise.all([
      operation.describe(),
      client.activity.getHandle(input).describe(),
    ]);

    const linkedActivityIds = operationDescription.raw.links
      ?.map((link) => link.activity)
      .filter((link): link is NonNullable<typeof link> => link != null)
      .map((link) => link.activityId);
    t.true((linkedActivityIds ?? []).includes(input));

    const nexusOperationLink = activity.rawInfo.links?.find((link) => link.nexusOperation != null)?.nexusOperation;
    t.is(nexusOperationLink?.namespace, client.options.namespace);
    t.is(nexusOperationLink?.operationId, operationDescription.operationId);
    t.is(nexusOperationLink?.runId, operationDescription.runId);
  });
});

test('TemporalOperationHandler preserves user-configured Activity interceptors on raw ActivityClient starts', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { client } = t.context.env;
  const { endpointName } = await registerNexusEndpoint();

  const interceptorCalls: string[] = [];
  const userInterceptor: ActivityClientInterceptor = {
    async start(input, next) {
      interceptorCalls.push('user');
      return next(input);
    },
  };

  let input = '';
  const worker = await createWorker({
    activities,
    interceptors: { client: { activity: [userInterceptor] } },
    nexusServices: [
      makeTemporalOpServiceHandler({
        syncOp: new temporalnexus.TemporalOperationHandler<string, string>({
          async start(nexusClient, opInput) {
            const { taskQueue } = temporalnexus.operationInfo();
            const handle = await nexusClient.client.activity.start('echo', {
              id: opInput,
              args: [opInput],
              taskQueue,
              scheduleToCloseTimeout: '10s',
            });
            return temporalnexus.TemporalOperationResult.sync(await handle.result());
          },
        }),
      }),
    ],
  });

  await worker.runUntil(async () => {
    input = randomUUID();
    const nexusClient = client.nexus.createServiceClient({ endpoint: endpointName, service: temporalOpService });
    const operation = await nexusClient.startOperation(temporalOpService.operations.syncOp, input, {
      id: randomUUID(),
      scheduleToCloseTimeout: '10s',
    });
    t.is(await operation.result(), input);
  });

  // The user-configured interceptor still ran for the raw ActivityClient start...
  t.deepEqual(interceptorCalls, ['user']);

  // ...and the SDK's own linking still ran too: the Activity's record links back to the operation.
  const activity = await client.activity.getHandle(input).describe();
  t.truthy(activity.rawInfo.links?.find((link) => link.nexusOperation != null));
});

test.history(
  maximalHistoryRecipe,
  'TemporalOperationHandler links Activities started through a raw ActivityClient - Workflow caller',
  async (t) => {
    const { createWorker, startWorkflow, registerNexusEndpoint } = helpers(t);
    const { client } = t.context.env;
    const { endpointName } = await registerNexusEndpoint();

    const worker = await createWorker({
      activities,
      nexusServices: [
        makeTemporalOpServiceHandler({
          syncOp: new temporalnexus.TemporalOperationHandler<string, string>({
            async start(nexusClient, input) {
              const { taskQueue } = temporalnexus.operationInfo();
              const [a, b] = await Promise.all([
                nexusClient.client.activity.start('echo', {
                  id: `${input}-a`,
                  args: [`${input}-a`],
                  taskQueue,
                  scheduleToCloseTimeout: '10s',
                }),
                nexusClient.client.activity.start('echo', {
                  id: `${input}-b`,
                  args: [`${input}-b`],
                  taskQueue,
                  scheduleToCloseTimeout: '10s',
                }),
              ]);
              const [resultA, resultB] = await Promise.all([a.result(), b.result()]);
              return temporalnexus.TemporalOperationResult.sync(`${resultA}|${resultB}`);
            },
          }),
        }),
      ],
    });

    await worker.runUntil(async () => {
      const input = randomUUID();
      const callerHandle = await startWorkflow(temporalSyncOpCallerWithInput, { args: [endpointName, input] });
      t.is(await callerHandle.result(), `${input}-a|${input}-b`);

      const callerHistory = await callerHandle.fetchHistory();
      const completedEvent = callerHistory.events?.find(
        (event) => event.nexusOperationCompletedEventAttributes != null
      );
      const linkedActivityIds = completedEvent?.links
        ?.map((link) => link.activity)
        .filter((link): link is NonNullable<typeof link> => link != null)
        .map((link) => link.activityId);
      t.deepEqual([...(linkedActivityIds ?? [])].sort(), [`${input}-a`, `${input}-b`].sort());

      for (const suffix of ['a', 'b']) {
        const activityId = `${input}-${suffix}`;
        const activity = await client.activity.getHandle(activityId).describe();
        const callerLink = activity.rawInfo.links?.find((link) => link.workflowEvent != null)?.workflowEvent;
        t.truthy(callerLink, `expected Activity ${activityId} to link back to the caller Workflow`);
        t.is(callerLink?.workflowId, callerHandle.workflowId);
        t.is(callerLink?.eventRef?.eventType, EventType.EVENT_TYPE_NEXUS_OPERATION_SCHEDULED);
      }
    });
  }
);

test.history(
  maximalHistoryRecipe,
  'TemporalOperationHandler Activity started through a raw ActivityClient is redelivery-safe',
  async (t) => {
    const { createWorker, startWorkflow, registerNexusEndpoint } = helpers(t);
    const { endpointName } = await registerNexusEndpoint();

    let activityInvocationCount = 0;
    let hasFailedOnce = false;
    const worker = await createWorker({
      activities: {
        async countedEcho(input: string): Promise<string> {
          activityInvocationCount++;
          return input;
        },
      },
      nexusServices: [
        makeTemporalOpServiceHandler({
          syncOp: new temporalnexus.TemporalOperationHandler<string, string>({
            async start(nexusClient, input) {
              const { taskQueue } = temporalnexus.operationInfo();
              // Starts through the raw Activity client, not TemporalNexusClient.startActivity().
              const handle = await nexusClient.client.activity.start('countedEcho', {
                id: input,
                args: [input],
                taskQueue,
                scheduleToCloseTimeout: '10s',
              });
              const result = await handle.result();
              if (!hasFailedOnce) {
                hasFailedOnce = true;
                // Force a Nexus-task redelivery after the Activity has already completed.
                throw new nexus.HandlerError('INTERNAL', 'inject retry', { retryableOverride: true });
              }
              return temporalnexus.TemporalOperationResult.sync(result);
            },
          }),
        }),
      ],
    });

    await worker.runUntil(async () => {
      const input = randomUUID();
      const callerHandle = await startWorkflow(temporalSyncOpCallerWithInput, { args: [endpointName, input] });
      t.is(await callerHandle.result(), input);
      t.is(activityInvocationCount, 1, 'expected the Activity to run exactly once despite the handler redelivery');
    });
  }
);

test.history(
  maximalHistoryRecipe,
  'TemporalOperationHandler Activity started through getClient() is redelivery-safe',
  async (t) => {
    const { createWorker, startWorkflow, registerNexusEndpoint } = helpers(t);
    const { endpointName } = await registerNexusEndpoint();

    let activityInvocationCount = 0;
    let hasFailedOnce = false;
    const worker = await createWorker({
      activities: {
        async countedEcho(input: string): Promise<string> {
          activityInvocationCount++;
          return input;
        },
      },
      nexusServices: [
        makeTemporalOpServiceHandler({
          syncOp: new temporalnexus.TemporalOperationHandler<string, string>({
            async start(_nexusClient, input) {
              const { taskQueue } = temporalnexus.operationInfo();
              // Not `nexusClient.client` — the module-level `getClient()` export.
              const handle = await temporalnexus.getClient().activity.start('countedEcho', {
                id: input,
                args: [input],
                taskQueue,
                scheduleToCloseTimeout: '10s',
              });
              const result = await handle.result();
              if (!hasFailedOnce) {
                hasFailedOnce = true;
                // Force a Nexus-task redelivery after the Activity has already completed.
                throw new nexus.HandlerError('INTERNAL', 'inject retry', { retryableOverride: true });
              }
              return temporalnexus.TemporalOperationResult.sync(result);
            },
          }),
        }),
      ],
    });

    await worker.runUntil(async () => {
      const input = randomUUID();
      const callerHandle = await startWorkflow(temporalSyncOpCallerWithInput, { args: [endpointName, input] });
      t.is(await callerHandle.result(), input);
      t.is(activityInvocationCount, 1, 'expected the Activity to run exactly once despite the handler redelivery');
    });
  }
);

test.history(maximalHistoryRecipe, 'TemporalOperationHandler activity links are not duplicated', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { client } = t.context.env;
  const { endpointName } = await registerNexusEndpoint();

  const worker = await createWorker({
    activities,
    nexusServices: [
      makeTemporalOpServiceHandler({
        asyncOp: new temporalnexus.TemporalOperationHandler<string, string>({
          async start(client, input) {
            return await client.typedActivity<typeof activities>().startActivity('echo', {
              id: input,
              args: [input],
              scheduleToCloseTimeout: '10s',
            });
          },
        }),
      }),
    ],
  });

  await worker.runUntil(async () => {
    const targetActivityId = randomUUID();
    const nexusClient = client.nexus.createServiceClient({ endpoint: endpointName, service: temporalOpService });
    const operation = await nexusClient.startOperation(temporalOpService.operations.asyncOp, targetActivityId, {
      id: randomUUID(),
      scheduleToCloseTimeout: '10s',
    });
    const result = await operation.result();
    t.is(result, targetActivityId);

    const desc = await client.activity.getHandle(targetActivityId).describe();
    const callback = desc.rawCallbacks?.[0].info?.callback;
    const nexusOperationLink = callback?.links?.find((link) => link.nexusOperation != null)?.nexusOperation;
    t.is(nexusOperationLink?.operationId, operation.operationId);
    t.deepEqual(desc.rawInfo.links, []);
  });
});

test.history(maximalHistoryRecipe, 'TemporalOperationHandler start typed standalone activity', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const { client } = t.context.env;

  const worker = await createWorker({
    activities,
    nexusServices: [
      makeTemporalOpServiceHandler({
        echoActivity: new temporalnexus.TemporalOperationHandler({
          async start(client, input) {
            return await client.typedActivity<typeof activities>().startActivity('echo', {
              id: randomUUID(),
              args: [input],
              scheduleToCloseTimeout: '10s',
            });
          },
        }),
      }),
    ],
  });

  await worker.runUntil(async () => {
    const nexusSvc = client.nexus.createServiceClient({ endpoint: endpointName, service: temporalOpService });
    const result = await nexusSvc.executeOperation(temporalOpService.operations.echoActivity, 'foo', {
      id: randomUUID(),
    });
    t.is(result, 'foo');
  });
});

test.history(maximalHistoryRecipe, 'TemporalOperationHandler start untyped standalone activity', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const { client } = t.context.env;

  const worker = await createWorker({
    activities,
    nexusServices: [
      makeTemporalOpServiceHandler({
        echoActivity: new temporalnexus.TemporalOperationHandler({
          async start(client, input) {
            return await client.startActivity('echo', {
              id: randomUUID(),
              args: [input],
              scheduleToCloseTimeout: '10s',
            });
          },
        }),
      }),
    ],
  });

  await worker.runUntil(async () => {
    const nexusSvc = client.nexus.createServiceClient({ endpoint: endpointName, service: temporalOpService });
    const result = await nexusSvc.executeOperation(temporalOpService.operations.echoActivity, 'foo', {
      id: randomUUID(),
    });
    t.is(result, 'foo');
  });
});

test.history(maximalHistoryRecipe, 'TemporalOperationHandler propagates backing activity failure', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const { client } = t.context.env;

  const worker = await createWorker({
    activities,
    nexusServices: [
      makeTemporalOpServiceHandler({
        failingActivity: new temporalnexus.TemporalOperationHandler<string, void>({
          async start(client, message) {
            // throwAnError(true, message) throws a non-retryable ApplicationFailure, so the
            // backing activity fails permanently and the failure propagates to the Nexus caller.
            return await client.typedActivity<typeof activities>().startActivity('throwAnError', {
              id: randomUUID(),
              args: [true, message],
              scheduleToCloseTimeout: '10s',
            });
          },
        }),
      }),
    ],
  });

  await worker.runUntil(async () => {
    const nexusSvc = client.nexus.createServiceClient({ endpoint: endpointName, service: temporalOpService });
    const err = await t.throwsAsync(
      nexusSvc.executeOperation(temporalOpService.operations.failingActivity, 'activity failed', {
        id: randomUUID(),
      }),
      { instanceOf: NexusOperationFailureError }
    );

    // The Activity's own ApplicationFailure is the operation failure's cause; the server does not
    // wrap it in a synthetic `OperationError` layer.
    const activityFailure = err?.cause;
    assert(activityFailure instanceof ApplicationFailure);
    t.is(activityFailure.message, 'activity failed');
    t.is(activityFailure.type, 'Error');
    t.true(activityFailure.nonRetryable);
  });
});

test.serial.history(maximalHistoryRecipe, 'TemporalOperationHandler cancels backing activity', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const { client } = t.context.env;

  const [activityStarted, markActivityStarted] = createDeferred();
  const cancellationActivities = createCancellationActivities(markActivityStarted);

  const worker = await createWorker({
    activities: cancellationActivities,
    defaultHeartbeatThrottleInterval: cancellationHeartbeatInterval,
    nexusServices: [
      makeTemporalOpServiceHandler({
        blockingActivity: new temporalnexus.TemporalOperationHandler({
          async start(client, input) {
            return await client.typedActivity<typeof cancellationActivities>().startActivity('waitForCancellation', {
              id: input,
              scheduleToCloseTimeout: '30s',
            });
          },
        }),
      }),
    ],
  });

  await worker.runUntil(async () => {
    const nexusSvc = client.nexus.createServiceClient({ endpoint: endpointName, service: temporalOpService });
    const targetActivityId = `wait-for-cancel-${randomUUID()}`;
    const handle = await nexusSvc.startOperation(temporalOpService.operations.blockingActivity, targetActivityId, {
      id: randomUUID(),
    });
    await activityStarted;

    const { activityRunId } = await client.activity.getHandle(targetActivityId).describe();
    const activityHandle = client.activity.getHandle(targetActivityId, activityRunId);

    await handle.cancel();

    const [activityError, operationError] = await Promise.all([
      t.throwsAsync(activityHandle.result(), { instanceOf: ActivityExecutionFailedError }),
      t.throwsAsync(handle.result(), { instanceOf: NexusOperationFailureError }),
    ]);
    t.true(
      activityError?.cause instanceof CancelledFailure,
      `Expected backing activity cancellation, got ${activityError?.cause?.name ?? 'no cause'}`
    );
    t.true(
      operationError?.cause instanceof CancelledFailure,
      `Expected Nexus operation cancellation, got ${operationError?.cause?.name ?? 'no cause'}`
    );

    t.is((await activityHandle.describe()).status, 'CANCELED');
    t.is((await handle.describe()).status, NexusOperationExecutionStatus.CANCELED);
  });
});

test.serial.history(maximalHistoryRecipe, 'TemporalOperationHandler invokes custom cancelActivity', async (t) => {
  const { createWorker, registerNexusEndpoint } = helpers(t);
  const { endpointName } = await registerNexusEndpoint();
  const { client } = t.context.env;

  const [activityStarted, markActivityStarted] = createDeferred();
  const [customCancelCalled, markCustomCancelCalled] = createDeferred();
  const cancellationActivities = createCancellationActivities(markActivityStarted);
  let canceledActivityRunId: string | undefined;

  const worker = await createWorker({
    activities: cancellationActivities,
    defaultHeartbeatThrottleInterval: cancellationHeartbeatInterval,
    nexusServices: [
      makeTemporalOpServiceHandler({
        blockingActivity: new temporalnexus.TemporalOperationHandler({
          async start(client, input) {
            return await client.typedActivity<typeof cancellationActivities>().startActivity('waitForCancellation', {
              id: input,
              scheduleToCloseTimeout: '30s',
            });
          },
          async cancelActivity({ activityId, runId }) {
            canceledActivityRunId = runId;
            const handle = temporalnexus.getClient().activity.getHandle(activityId, runId);
            await handle.cancel('test custom cancellation');
            markCustomCancelCalled();
          },
        }),
      }),
    ],
  });

  await worker.runUntil(async () => {
    const nexusSvc = client.nexus.createServiceClient({ endpoint: endpointName, service: temporalOpService });
    const targetActivityId = `wait-for-cancel-${randomUUID()}`;
    const result = await nexusSvc.startOperation(temporalOpService.operations.blockingActivity, targetActivityId, {
      id: randomUUID(),
    });

    await activityStarted;

    const { activityRunId } = await client.activity.getHandle(targetActivityId).describe();
    const activityHandle = client.activity.getHandle(targetActivityId, activityRunId);
    await result.cancel();

    await customCancelCalled;
    t.is(canceledActivityRunId, activityRunId);

    const [activityError, operationError] = await Promise.all([
      t.throwsAsync(activityHandle.result(), { instanceOf: ActivityExecutionFailedError }),
      t.throwsAsync(result.result(), { instanceOf: NexusOperationFailureError }),
    ]);
    t.true(
      activityError?.cause instanceof CancelledFailure,
      `Expected backing activity cancellation, got ${activityError?.cause?.name ?? 'no cause'}`
    );
    t.true(
      operationError?.cause instanceof CancelledFailure,
      `Expected Nexus operation cancellation, got ${operationError?.cause?.name ?? 'no cause'}`
    );

    t.is((await activityHandle.describe()).status, 'CANCELED');
    t.is((await result.describe()).status, NexusOperationExecutionStatus.CANCELED);
  });
});
