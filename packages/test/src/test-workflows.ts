import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import type { ExecutionContext, TestFn } from 'ava';
import anyTest from 'ava';
import dedent from 'dedent';
import Long from 'long';
import type { Logger, Payload, VersioningOverride } from '@temporalio/common';
import {
  ApplicationFailure,
  defaultFailureConverter,
  defaultPayloadConverter,
  SdkComponent,
  toPayloads,
  TypedSearchAttributes,
} from '@temporalio/common';
import { msToTs } from '@temporalio/common/time';
import { coresdk, temporal } from '@temporalio/proto';
import {
  enhancedStackTraceQuery,
  sleep as workflowSleep,
  stackTraceQuery,
  type EnhancedStackTrace,
  type WorkflowInfo,
} from '@temporalio/workflow';
import { bundleWorkflowCode, DefaultLogger, LogTimestamp, type LogEntry } from '@temporalio/worker';
import {
  invokePatchActivationCallback,
  parseWorkflowCode,
  type ReusableVMWorkflow,
  ReusableVMWorkflowCreator,
  ThreadedVMWorkflowCreator,
  type VMWorkflow,
  VMWorkflowCreator,
  type WorkflowBundleWithSourceMapAndFilename,
  type WorkflowCreator,
} from '@temporalio/worker/internal';
import type { PatchActivationCallback, PatchActivationInput } from '@temporalio/worker';
import { createUnsafeRandomSource, type SdkFlag, SdkFlags } from '@temporalio/workflow/internal';
import * as activityFunctions from './activities';
import { isBun, cleanStackTrace, compareStackTrace, REUSE_V8_CONTEXT, u8 } from './helpers';
import type { ProcessedSignal } from './workflows';

export interface Context {
  workflow: VMWorkflow | ReusableVMWorkflow;
  logs: unknown[][];
  workflowType: string;
  startTime: number;
  runId: string;
  workflowCreator: TestVMWorkflowCreator | TestReusableVMWorkflowCreator;
  workflowBundle: WorkflowBundleWithSourceMapAndFilename;
}

const test = anyTest as TestFn<Context>;

function injectCustomConsole(logsGetter: (runId: string) => unknown[][], context: vm.Context) {
  vm.runInContext('if (typeof Temporal !== "undefined") Temporal.Now.unsupported = () => 0;', context);
  context.console = {
    log(...args: unknown[]) {
      const { runId } = context.__TEMPORAL_ACTIVATOR__.info;
      logsGetter(runId).push(args);
    },
  };
}

class TestVMWorkflowCreator extends VMWorkflowCreator {
  public logs: Record<string, unknown[][]> = {};

  override injectGlobals(context: vm.Context) {
    super.injectGlobals(context);
    injectCustomConsole((runId) => this.logs[runId], context);
  }
}

class TestReusableVMWorkflowCreator extends ReusableVMWorkflowCreator {
  public logs: Record<string, unknown[][]> = {};

  override injectGlobals(context: vm.Context) {
    super.injectGlobals(context);
    injectCustomConsole((runId) => this.logs[runId], context);
  }
}

test.before(async (t) => {
  const workflowsPath = path.join(__dirname, 'workflows');
  const workflowBundle = parseWorkflowCode((await bundleWorkflowCode({ workflowsPath })).code);
  t.context.workflowBundle = workflowBundle;
  // FIXME: isolateExecutionTimeoutMs used to be 200 ms, but that's causing
  //        lot of flakes on CI. Revert this after investigation / resolution.
  t.context.workflowCreator = REUSE_V8_CONTEXT
    ? await TestReusableVMWorkflowCreator.create(workflowBundle, 400, new Set())
    : await TestVMWorkflowCreator.create(workflowBundle, 400, new Set());
});

test.after.always(async (t) => {
  await t.context.workflowCreator.destroy();
});

test.beforeEach(async (t) => {
  const { workflowCreator } = t.context;
  const workflowType = t.title.match(/\S+$/)![0];
  const runId = t.title;
  const logs = new Array<unknown[]>();
  workflowCreator.logs[runId] = logs;
  const startTime = Date.now();
  const workflow = await createWorkflow(workflowType, runId, startTime, workflowCreator);

  t.context = {
    logs,
    runId,
    workflowType,
    workflowCreator,
    workflowBundle: t.context.workflowBundle,
    startTime,
    workflow,
  };
});

test.afterEach(async (t) => {
  await t.context.workflow?.dispose();
});

async function createWorkflow(
  workflowType: string,
  runId: string,
  startTime: number,
  workflowCreator: WorkflowCreator
) {
  const workflow = (await workflowCreator.createWorkflow({
    info: makeWorkflowInfo(workflowType, runId),
    randomnessSeed: Long.fromInt(1337).toBytes(),
    now: startTime,
    showStackTraceSources: true,
  })) as VMWorkflow;
  return workflow;
}

function makeWorkflowInfo(workflowType: string, runId: string): WorkflowInfo {
  return {
    workflowType,
    runId,
    workflowId: 'test-workflowId',
    namespace: 'default',
    firstExecutionRunId: runId,
    originalExecutionRunId: runId,
    attempt: 1,
    taskTimeoutMs: 1000,
    taskQueue: 'test',
    searchAttributes: {},
    typedSearchAttributes: new TypedSearchAttributes(),
    historyLength: 3,
    historySize: 300,
    continueAsNewSuggested: false,
    targetWorkerDeploymentVersionChanged: false,
    unsafe: {
      isReplaying: false,
      isReplayingHistoryEvents: false,
      now: Date.now,
      random: createUnsafeRandomSource(Math.random),
    },
    startTime: new Date(),
    runStartTime: new Date(),
  };
}

async function activate(t: ExecutionContext<Context>, activation: coresdk.workflow_activation.IWorkflowActivation) {
  const { workflow, runId } = t.context;

  // Core guarantees the following jobs ordering:
  //   initWf -> patches -> update random seed -> signals+update -> others -> Resolve LA
  // reference: github.com/temporalio/sdk-rust/blob/a8150d5c7c3fc1bfd5a941fd315abff1556cd9dc/core/src/worker/workflow/mod.rs#L1363-L1378
  // Tests are likely to fail if we artifically make an activation that does not follow that order
  const jobs: coresdk.workflow_activation.IWorkflowActivationJob[] = activation.jobs ?? [];
  function getPriority(job: coresdk.workflow_activation.IWorkflowActivationJob) {
    if (job.initializeWorkflow) return 0;
    if (job.notifyHasPatch) return 1;
    if (job.updateRandomSeed) return 2;
    if (job.signalWorkflow || job.doUpdate) return 3;
    if (job.resolveActivity && job.resolveActivity.isLocal) return 5;
    return 4;
  }
  jobs.reduce((prevPriority: number, currJob) => {
    const currPriority = getPriority(currJob);
    if (prevPriority > currPriority) {
      throw new Error('Jobs are not correctly sorted');
    }
    return currPriority;
  }, 0);

  // Core always sets originating_event_id on SignalWorkflow (the Signaled event), plus
  // original_execution_run_id on InitializeWorkflow. Protobuf defaults the signal id to 0, which
  // lang rejects as invalid; fill anything a test omitted so these activations stay shaped like
  // what Core would actually hand out.
  let nextSignaledEventId = 2;
  for (const job of jobs) {
    if (job.initializeWorkflow) {
      if (!job.initializeWorkflow.originalExecutionRunId) {
        job.initializeWorkflow.originalExecutionRunId = runId;
      }
    }
    if (job.signalWorkflow && isUnsetEventId(job.signalWorkflow.originatingEventId)) {
      job.signalWorkflow.originatingEventId = Long.fromNumber(nextSignaledEventId++);
    }
  }

  const completion = await workflow.activate(coresdk.workflow_activation.WorkflowActivation.fromObject(activation));
  t.deepEqual(completion.runId, runId);
  return completion;
}

function isUnsetEventId(eventId: Long | number | null | undefined): boolean {
  return eventId == null || Long.fromValue(eventId).isZero();
}

function compareCompletion(
  t: ExecutionContext<Context>,
  req: coresdk.workflow_completion.IWorkflowActivationCompletion,
  expected: coresdk.workflow_completion.IWorkflowActivationCompletion
) {
  const stackTraces = extractFailureStackTraces(req, expected);
  omitUnspecifiedEventGroupMarkers(req, expected);
  t.deepEqual(
    coresdk.workflow_completion.WorkflowActivationCompletion.create(req).toJSON(),
    coresdk.workflow_completion.WorkflowActivationCompletion.create({
      ...expected,
      runId: t.context.runId,
    }).toJSON()
  );

  if (stackTraces) {
    for (const { actual, expected } of stackTraces) {
      compareStackTrace(t, actual, expected);
    }
  }
}

// Implicit signal/update markers now appear on commands issued from those handlers. These tests
// predate that field and do not assert it; drop it unless the expected command listed markers.
function omitUnspecifiedEventGroupMarkers(
  req: coresdk.workflow_completion.IWorkflowActivationCompletion,
  expected: coresdk.workflow_completion.IWorkflowActivationCompletion
): void {
  const reqCommands = req.successful?.commands;
  const expectedCommands = expected.successful?.commands;
  if (!reqCommands || !expectedCommands || reqCommands.length !== expectedCommands.length) {
    return;
  }
  for (let i = 0; i < reqCommands.length; i++) {
    if (reqCommands[i] != null && expectedCommands[i]?.eventGroupMarkers == null) {
      delete reqCommands[i]!.eventGroupMarkers;
    }
  }
}

// Extracts failure stack traces from completions if structure matches, leaving them unchanged if structure differs.
// We leave them unchanged on structure differences as ava's `deepEqual` provides a better failure message.
function extractFailureStackTraces(
  req: coresdk.workflow_completion.IWorkflowActivationCompletion,
  expected: coresdk.workflow_completion.IWorkflowActivationCompletion
): { actual: string; expected: string }[] | undefined {
  const reqCommands = req.successful?.commands;
  const expectedCommands = expected.successful?.commands;
  if (!reqCommands || !expectedCommands || reqCommands.length !== expectedCommands.length) {
    return;
  }

  function getStackTrace(command: coresdk.workflow_commands.IWorkflowCommand | null | undefined): string | undefined {
    return (
      command?.failWorkflowExecution?.failure?.stackTrace ?? command?.respondToQuery?.failed?.stackTrace ?? undefined
    );
  }

  function deleteStackTrace(command: coresdk.workflow_commands.IWorkflowCommand | null | undefined): void {
    if (command?.failWorkflowExecution?.failure?.stackTrace) {
      delete command.failWorkflowExecution.failure.stackTrace;
    }
    if (command?.respondToQuery?.failed?.stackTrace) {
      delete command.respondToQuery.failed.stackTrace;
    }
  }

  for (let commandIndex = 0; commandIndex < reqCommands.length; commandIndex++) {
    const reqStack = getStackTrace(reqCommands[commandIndex]);
    const expectedStack = getStackTrace(expectedCommands[commandIndex]);
    if (typeof reqStack !== typeof expectedStack) {
      return;
    }
  }
  const stackTraces: { actual: string; expected: string }[] = [];
  for (let commandIndex = 0; commandIndex < reqCommands.length; commandIndex++) {
    const reqStack = getStackTrace(reqCommands[commandIndex]);
    const expectedStack = getStackTrace(expectedCommands[commandIndex]);
    if (reqStack && expectedStack) {
      stackTraces.push({ actual: reqStack, expected: expectedStack });
      deleteStackTrace(reqCommands[commandIndex]);
      deleteStackTrace(expectedCommands[commandIndex]);
    }
  }
  return stackTraces;
}

function makeSuccess(
  commands: coresdk.workflow_commands.IWorkflowCommand[] = [makeCompleteWorkflowExecution()],
  usedInternalFlags: SdkFlag[] = []
): coresdk.workflow_completion.IWorkflowActivationCompletion {
  return {
    successful: {
      commands,
      usedInternalFlags: usedInternalFlags.map((x) => x.id),
    },
  };
}

function makeStartWorkflow(
  workflowType: string,
  args?: Payload[],
  timestamp: number = Date.now()
): coresdk.workflow_activation.IWorkflowActivation {
  return makeActivation(timestamp, makeInitializeWorkflowJob(workflowType, args));
}

function makeInitializeWorkflowJob(
  workflowType: string,
  args?: Payload[]
): { initializeWorkflow: coresdk.workflow_activation.IInitializeWorkflow } {
  return {
    initializeWorkflow: {
      workflowId: 'test-workflowId',
      workflowType,
      arguments: args,
    },
  };
}

/**
 * Creates a Failure object for a cancelled activity
 */
function makeActivityCancelledFailure(activityId: string, activityType: string) {
  return {
    cause: {
      canceledFailureInfo: {},
    },
    activityFailureInfo: {
      activityId,
      identity: 'test',
      activityType: { name: activityType },
      retryState: temporal.api.enums.v1.RetryState.RETRY_STATE_CANCEL_REQUESTED,
    },
  };
}
function makeActivation(
  timestamp: number = Date.now(),
  ...jobs: coresdk.workflow_activation.IWorkflowActivationJob[]
): coresdk.workflow_activation.IWorkflowActivation {
  return {
    runId: 'test-runId',
    timestamp: msToTs(timestamp),
    jobs,
  };
}

function makeFireTimer(seq: number, timestamp: number = Date.now()): coresdk.workflow_activation.IWorkflowActivation {
  return makeActivation(timestamp, makeFireTimerJob(seq));
}

function makeFireTimerJob(seq: number): coresdk.workflow_activation.IWorkflowActivationJob {
  return {
    fireTimer: { seq },
  };
}

function makeResolveActivityJob(
  seq: number,
  result: coresdk.activity_result.IActivityResolution
): coresdk.workflow_activation.IWorkflowActivationJob {
  return {
    resolveActivity: { seq, result },
  };
}

function makeResolveActivity(
  seq: number,
  result: coresdk.activity_result.IActivityResolution,
  timestamp: number = Date.now()
): coresdk.workflow_activation.IWorkflowActivation {
  return makeActivation(timestamp, makeResolveActivityJob(seq, result));
}

function makeNotifyHasPatchJob(patchId: string): coresdk.workflow_activation.IWorkflowActivationJob {
  return {
    notifyHasPatch: { patchId },
  };
}

function makeQueryWorkflow(
  queryId: string,
  queryType: string,
  queryArgs: any[],
  timestamp: number = Date.now()
): coresdk.workflow_activation.IWorkflowActivation {
  return makeActivation(timestamp, makeQueryWorkflowJob(queryId, queryType, ...queryArgs));
}

function makeQueryWorkflowJob(
  queryId: string,
  queryType: string,
  ...queryArgs: any[]
): coresdk.workflow_activation.IWorkflowActivationJob {
  return {
    queryWorkflow: {
      queryId,
      queryType,
      arguments: toPayloads(defaultPayloadConverter, ...queryArgs),
    },
  };
}

async function makeSignalWorkflow(
  signalName: string,
  args: any[],
  timestamp: number = Date.now()
): Promise<coresdk.workflow_activation.IWorkflowActivation> {
  return makeActivation(timestamp, makeSignalWorkflowJob(signalName, args));
}

let nextMockSignaledEventId = 2;

function makeSignalWorkflowJob(
  signalName: string,
  args: any[] = []
): coresdk.workflow_activation.IWorkflowActivationJob {
  return {
    signalWorkflow: {
      signalName,
      input: toPayloads(defaultPayloadConverter, ...args),
      originatingEventId: Long.fromNumber(nextMockSignaledEventId++),
    },
  };
}

function makeCompleteWorkflowExecution(result?: Payload): coresdk.workflow_commands.IWorkflowCommand {
  result ??= { metadata: { encoding: u8('binary/null') } };
  return {
    completeWorkflowExecution: { result },
  };
}

function makeFailWorkflowExecution(
  message: string,
  stackTrace: string,
  type = 'Error',
  nonRetryable = true
): coresdk.workflow_commands.IWorkflowCommand {
  return {
    failWorkflowExecution: {
      failure: { message, stackTrace, applicationFailureInfo: { type, nonRetryable }, source: 'TypeScriptSDK' },
    },
  };
}

function makeScheduleActivityCommand(
  attrs: coresdk.workflow_commands.IScheduleActivity
): coresdk.workflow_commands.IWorkflowCommand {
  return {
    scheduleActivity: attrs,
  };
}

function makeCancelActivityCommand(seq: number, _reason?: string): coresdk.workflow_commands.IWorkflowCommand {
  return {
    requestCancelActivity: { seq },
  };
}

function makeStartTimerCommand(
  attrs: coresdk.workflow_commands.IStartTimer
): coresdk.workflow_commands.IWorkflowCommand {
  return {
    startTimer: attrs,
  };
}

function makeCancelTimerCommand(
  attrs: coresdk.workflow_commands.ICancelTimer
): coresdk.workflow_commands.IWorkflowCommand {
  return {
    cancelTimer: attrs,
  };
}

function makeRespondToQueryCommand(
  respondToQuery: coresdk.workflow_commands.IQueryResult
): coresdk.workflow_commands.IWorkflowCommand {
  return {
    respondToQuery,
  };
}

function makeSetPatchMarker(myPatchId: string, deprecated: boolean): coresdk.workflow_commands.IWorkflowCommand {
  return {
    setPatchMarker: {
      patchId: myPatchId,
      deprecated,
    },
  };
}

function makeUpdateActivationJob(
  id: string,
  protocolInstanceId: string,
  name: string,
  input: unknown[]
): coresdk.workflow_activation.IWorkflowActivationJob {
  return {
    doUpdate: {
      id,
      protocolInstanceId,
      name,
      input: toPayloads(defaultPayloadConverter, ...input),
    },
  };
}

function makeUpdateAcceptedResponse(id: string): coresdk.workflow_commands.IWorkflowCommand {
  return {
    updateResponse: {
      protocolInstanceId: id,
      accepted: {},
    },
  };
}

function makeUpdateCompleteResponse(id: string, result: unknown): coresdk.workflow_commands.IWorkflowCommand {
  return {
    updateResponse: {
      protocolInstanceId: id,
      completed: defaultPayloadConverter.toPayload(result),
    },
  };
}

test('random', async (t) => {
  const { logs, workflowType } = t.context;
  {
    const req = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(t, req, makeSuccess([makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(1) })]));
  }
  {
    const req = await activate(
      t,
      makeActivation(
        undefined,
        { updateRandomSeed: { randomnessSeed: Long.fromNumber(7331) } },
        { fireTimer: { seq: 1 } }
      )
    );
    compareCompletion(t, req, makeSuccess());
  }
  t.deepEqual(logs, [[0.8380154962651432], ['a50eca73-ff3e-4445-a512-2330c2f4f86e'], [0.18803317612037063]]);
});

test('successString', async (t) => {
  const { workflowType } = t.context;
  const req = await activate(t, makeStartWorkflow(workflowType));
  compareCompletion(t, req, makeSuccess([makeCompleteWorkflowExecution(defaultPayloadConverter.toPayload('success'))]));
});

test('continueAsNewSuggested', async (t) => {
  const { workflowType } = t.context;
  const activation = makeStartWorkflow(workflowType);
  activation.continueAsNewSuggested = true;
  const req = await activate(t, activation);
  compareCompletion(t, req, makeSuccess([makeCompleteWorkflowExecution(defaultPayloadConverter.toPayload(true))]));
});

function cleanWorkflowFailureStackTrace(
  req: coresdk.workflow_completion.IWorkflowActivationCompletion,
  commandIndex = 0
) {
  req.successful!.commands![commandIndex].failWorkflowExecution!.failure!.stackTrace = cleanStackTrace(
    req.successful!.commands![commandIndex].failWorkflowExecution!.failure!.stackTrace!
  );
  return req;
}

function cleanWorkflowQueryFailureStackTrace(
  req: coresdk.workflow_completion.IWorkflowActivationCompletion,
  commandIndex = 0
) {
  req.successful!.commands![commandIndex].respondToQuery!.failed!.stackTrace = cleanStackTrace(
    req.successful!.commands![commandIndex].respondToQuery!.failed!.stackTrace!
  );
  return req;
}

test('throwAsync', async (t) => {
  const { workflowType } = t.context;
  const req = cleanWorkflowFailureStackTrace(await activate(t, makeStartWorkflow(workflowType)));
  compareCompletion(
    t,
    req,
    makeSuccess([
      makeFailWorkflowExecution(
        'failure',
        isBun
          ? dedent`
          ApplicationFailure: failure
              at nonRetryable (test/workflow-bundle-$HASH.js)
              at throwAsync (test/workflow-bundle-$HASH.js)
          `
          : dedent`
          ApplicationFailure: failure
              at $CLASS.nonRetryable (common/src/failure.ts)
              at throwAsync (test/src/workflows/throw-async.ts)
          `
      ),
    ])
  );
});

// Bun does not apply the bundle's source map to Workflow stack traces.
(isBun ? test.skip : test)('stack trace paths preserve special characters: throwWithSpecialCharacters', async (t) => {
  const completion = cleanWorkflowFailureStackTrace(await activate(t, makeStartWorkflow(t.context.workflowType)));
  compareCompletion(
    t,
    completion,
    makeSuccess([
      makeFailWorkflowExecution(
        'failure',
        dedent`
          ApplicationFailure: failure
              at $CLASS.nonRetryable (common/src/failure.ts)
              at throwWithSpecialCharacters (test/src/workflows/throw é %41.ts)
        `
      ),
    ])
  );
});

// Bun does not support the promise hooks used to capture Workflow stack traces.
(isBun ? test.skip : test)(
  'enhanced stack trace paths preserve special characters: sleepWithSpecialCharacters',
  async (t) => {
    await activate(t, makeStartWorkflow(t.context.workflowType));
    const completion = await activate(t, makeQueryWorkflow('stack', '__enhanced_stack_trace', []));
    const response = completion.successful!.commands![0].respondToQuery!.succeeded!.response!;
    const { stacks, sources } = defaultPayloadConverter.fromPayload<EnhancedStackTrace>(response);
    const sourcePath = path.resolve(__dirname, '../src/workflows/throw é %41.ts');

    const location = stacks
      .flatMap((stack) => stack.locations)
      .find((location) => location.function_name === 'sleepWithSpecialCharacters');
    t.is(location?.file_path, sourcePath);
    t.deepEqual(sources[sourcePath], [{ line_offset: 0, content: readFileSync(sourcePath, 'utf8') }]);
  }
);

test('date', async (t) => {
  const { startTime, logs, workflowType } = t.context;
  const req = await activate(t, makeStartWorkflow(workflowType, undefined, startTime));
  compareCompletion(t, req, makeSuccess());
  t.deepEqual(logs, [[startTime], [startTime], [true], [true], [true], [true], [true]]);
});

test('asyncWorkflow', async (t) => {
  const { workflowType } = t.context;
  const req = await activate(t, makeStartWorkflow(workflowType));
  compareCompletion(t, req, makeSuccess([makeCompleteWorkflowExecution(defaultPayloadConverter.toPayload('async'))]));
});

test('deferredResolve', async (t) => {
  const { logs, workflowType } = t.context;
  const req = await activate(t, makeStartWorkflow(workflowType));
  compareCompletion(t, req, makeSuccess());
  t.deepEqual(logs, [[1], [2]]);
});

test('sleeper', async (t) => {
  const { logs, workflowType } = t.context;
  {
    const req = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(t, req, makeSuccess([makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(100) })]));
  }
  {
    const req = await activate(t, makeFireTimer(1));
    compareCompletion(t, req, makeSuccess());
  }
  t.deepEqual(logs, [['slept']]);
});

test('with ms string - sleeper', async (t) => {
  const { logs, workflowType } = t.context;
  {
    const req = await activate(t, makeStartWorkflow(workflowType, [defaultPayloadConverter.toPayload('10s')]));
    compareCompletion(t, req, makeSuccess([makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs('10s') })]));
  }
  {
    const req = await activate(t, makeFireTimer(1));
    compareCompletion(t, req, makeSuccess());
  }
  t.deepEqual(logs, [['slept']]);
});

test('setTimeoutAfterMicroTasks', async (t) => {
  const { logs, workflowType } = t.context;
  {
    const req = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(t, req, makeSuccess([makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(100) })]));
  }
  {
    const req = await activate(t, makeFireTimer(1));
    compareCompletion(t, req, makeSuccess());
  }
  t.deepEqual(logs, [['slept']]);
});

test('promiseThenPromise', async (t) => {
  const { logs, workflowType } = t.context;
  const req = await activate(t, makeStartWorkflow(workflowType));
  compareCompletion(t, req, makeSuccess());
  t.deepEqual(logs, [[2]]);
});

test('rejectPromise', async (t) => {
  const { logs, workflowType } = t.context;
  const req = await activate(t, makeStartWorkflow(workflowType));
  compareCompletion(t, req, makeSuccess());
  t.deepEqual(logs, [[true], [true]]);
});

test('promiseAll', async (t) => {
  const { logs, workflowType } = t.context;
  const req = await activate(t, makeStartWorkflow(workflowType));
  compareCompletion(t, req, makeSuccess());
  t.deepEqual(logs, [[1, 2, 3], [1, 2, 3], [1, 2, 3], ['wow']]);
});

test('tasksAndMicrotasks', async (t) => {
  const { logs, workflowType } = t.context;
  {
    const req = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(
      t,
      req,
      makeSuccess(
        [makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(1) })],
        [SdkFlags.NonCancellableScopesAreShieldedFromPropagation]
      )
    );
  }
  {
    const req = await activate(t, makeFireTimer(1));
    compareCompletion(
      t,
      req,
      makeSuccess([makeCompleteWorkflowExecution()], [SdkFlags.NonCancellableScopesAreShieldedFromPropagation])
    );
  }
  t.deepEqual(logs, [['script start'], ['script end'], ['promise1'], ['promise2'], ['setTimeout']]);
});

test('trailingTimer', async (t) => {
  const { logs, workflowType } = t.context;
  {
    const completion = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(1) }),
        makeStartTimerCommand({ seq: 2, startToFireTimeout: msToTs(1) }),
      ])
    );
  }
  {
    const completion = await activate(t, makeActivation(undefined, makeFireTimerJob(1), makeFireTimerJob(2)));
    // Note that the trailing timer does not get scheduled since the workflow completes
    // after the first timer is triggered causing the second one to be dropped.
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeStartTimerCommand({ seq: 3, startToFireTimeout: msToTs(1) }),
        makeCompleteWorkflowExecution(defaultPayloadConverter.toPayload('first')),
      ])
    );
  }
  t.deepEqual(logs, []);
});

test('promiseRace', async (t) => {
  const { logs, workflowType } = t.context;
  {
    const req = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(
      t,
      req,
      makeSuccess([
        makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(20) }),
        makeStartTimerCommand({ seq: 2, startToFireTimeout: msToTs(30) }),
      ])
    );
  }
  {
    const req = await activate(t, makeActivation(undefined, makeFireTimerJob(1), makeFireTimerJob(2)));
    compareCompletion(t, req, makeSuccess());
  }
  t.deepEqual(logs, [[1], [1], [1], [1], [20], ['wow']]);
});

test('race', async (t) => {
  const { logs, workflowType } = t.context;
  {
    const req = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(
      t,
      req,
      makeSuccess([
        makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(10) }),
        makeStartTimerCommand({ seq: 2, startToFireTimeout: msToTs(11) }),
      ])
    );
  }
  {
    const req = await activate(t, makeFireTimer(1));
    compareCompletion(t, req, makeSuccess([]));
  }
  {
    const req = await activate(t, makeFireTimer(2));
    compareCompletion(t, req, makeSuccess());
  }
  t.deepEqual(logs, [[1], [2], [3]]);
});

test('importer', async (t) => {
  const { logs, workflowType } = t.context;
  {
    const req = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(
      t,
      req,
      makeSuccess(
        [makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(10) })],
        [SdkFlags.NonCancellableScopesAreShieldedFromPropagation]
      )
    );
  }
  {
    const req = await activate(t, makeFireTimer(1));
    compareCompletion(
      t,
      req,
      makeSuccess([makeCompleteWorkflowExecution()], [SdkFlags.NonCancellableScopesAreShieldedFromPropagation])
    );
  }
  t.deepEqual(logs, [['slept']]);
});

test('argsAndReturn', async (t) => {
  const { workflowType } = t.context;
  const req = await activate(
    t,
    makeStartWorkflow(workflowType, [
      {
        metadata: { encoding: u8('json/plain') },
        data: u8(JSON.stringify('Hello')),
      },
      {
        metadata: { encoding: u8('binary/null') },
      },
      {
        metadata: { encoding: u8('binary/plain') },
        data: u8('world'),
      },
    ])
  );
  compareCompletion(
    t,
    req,
    makeSuccess([
      makeCompleteWorkflowExecution({
        metadata: { encoding: u8('json/plain') },
        data: u8(JSON.stringify('Hello, world')),
      }),
    ])
  );
});

test('invalidOrFailedQueries', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(t, completion, makeSuccess());
  }
  {
    const completion = cleanWorkflowQueryFailureStackTrace(
      await activate(t, makeQueryWorkflow('3', 'invalidAsyncMethod', []))
    );
    const expectedStackTrace = 'DeterminismViolationError: Query handlers should not return a Promise';
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeRespondToQueryCommand({
          queryId: '3',
          failed: {
            message: 'Query handlers should not return a Promise',
            source: 'TypeScriptSDK',
            stackTrace: expectedStackTrace,
            applicationFailureInfo: {
              type: 'DeterminismViolationError',
              nonRetryable: false,
            },
          },
        }),
      ])
    );
  }
  {
    const completion = cleanWorkflowQueryFailureStackTrace(await activate(t, makeQueryWorkflow('3', 'fail', [])));
    const expectedStackTrace = isBun
      ? dedent`
          Error: fail
              at <anonymous> (test/workflow-bundle-$HASH.js)
        `
      : dedent`
          Error: fail
              at test/src/workflows/invalid-or-failed-queries.ts
        `;
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeRespondToQueryCommand({
          queryId: '3',
          failed: {
            source: 'TypeScriptSDK',
            message: 'fail',
            stackTrace: expectedStackTrace,
            applicationFailureInfo: {
              type: 'Error',
              nonRetryable: false,
            },
          },
        }),
      ])
    );
  }
});

test('interruptableWorkflow', async (t) => {
  const { workflowType } = t.context;
  {
    const req = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(t, req, makeSuccess([]));
  }
  {
    const req = cleanWorkflowFailureStackTrace(
      await activate(t, await makeSignalWorkflow('interrupt', ['just because']))
    );
    // The stack trace is weird here and might confuse users, it might be a JS limitation
    // since the Error stack trace is generated in the constructor.
    const expectedStackTrace = isBun
      ? dedent`
        ApplicationFailure: just because
            at retryable (test/workflow-bundle-$HASH.js)
            at <anonymous> (test/workflow-bundle-$HASH.js)
        `
      : dedent`
        ApplicationFailure: just because
            at $CLASS.retryable (common/src/failure.ts)
            at test/src/workflows/interrupt-signal.ts
        `;
    compareCompletion(
      t,
      req,
      makeSuccess(
        [makeFailWorkflowExecution('just because', expectedStackTrace, 'Error', false)],
        [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]
      )
    );
  }
});

test('failSignalWorkflow', async (t) => {
  const { workflowType } = t.context;
  {
    const req = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(t, req, makeSuccess([makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(100000) })]));
  }
  {
    const req = cleanWorkflowFailureStackTrace(await activate(t, await makeSignalWorkflow('fail', [])));
    const expectedStackTrace = isBun
      ? dedent`
        ApplicationFailure: Signal failed
            at nonRetryable (test/workflow-bundle-$HASH.js)
            at <anonymous> (test/workflow-bundle-$HASH.js)
        `
      : dedent`
        ApplicationFailure: Signal failed
            at $CLASS.nonRetryable (common/src/failure.ts)
            at test/src/workflows/fail-signal.ts
        `;
    compareCompletion(
      t,
      req,
      makeSuccess(
        [makeFailWorkflowExecution('Signal failed', expectedStackTrace, 'Error')],
        [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]
      )
    );
  }
});

test('asyncFailSignalWorkflow', async (t) => {
  const { workflowType } = t.context;
  {
    const req = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(t, req, makeSuccess([makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(100000) })]));
  }
  {
    const req = await activate(t, await makeSignalWorkflow('fail', []));
    compareCompletion(
      t,
      req,
      makeSuccess(
        [makeStartTimerCommand({ seq: 2, startToFireTimeout: msToTs(100) })],
        [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]
      )
    );
  }
  {
    const req = cleanWorkflowFailureStackTrace(await activate(t, makeFireTimer(2)));
    const expectedStackTrace = isBun
      ? dedent`
        ApplicationFailure: Signal failed
            at nonRetryable (test/workflow-bundle-$HASH.js)
            at <anonymous> (test/workflow-bundle-$HASH.js)
        `
      : dedent`
        ApplicationFailure: Signal failed
            at $CLASS.nonRetryable (common/src/failure.ts)
            at test/src/workflows/async-fail-signal.ts
        `;
    compareCompletion(
      t,
      req,
      makeSuccess(
        [makeFailWorkflowExecution('Signal failed', expectedStackTrace, 'Error')],
        [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]
      )
    );
  }
});

test('cancelWorkflow', async (t) => {
  const url = 'https://temporal.io';
  const { workflowType } = t.context;
  {
    const req = await activate(t, makeStartWorkflow(workflowType, toPayloads(defaultPayloadConverter, url)));
    compareCompletion(
      t,
      req,
      makeSuccess([
        makeScheduleActivityCommand({
          seq: 1,
          activityId: '1',
          activityType: 'httpGet',
          arguments: toPayloads(defaultPayloadConverter, url),
          startToCloseTimeout: msToTs('10m'),
          taskQueue: 'test',
          doNotEagerlyExecute: false,
          versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
        }),
      ])
    );
  }
  {
    const req = await activate(t, makeActivation(undefined, { cancelWorkflow: {} }));
    compareCompletion(t, req, makeSuccess([makeCancelActivityCommand(1)]));
  }
  {
    const req = await activate(
      t,
      makeActivation(undefined, {
        resolveActivity: {
          seq: 1,
          result: {
            cancelled: {
              failure: makeActivityCancelledFailure('1', 'httpGet'),
            },
          },
        },
      })
    );
    compareCompletion(
      t,
      req,
      makeSuccess([
        makeScheduleActivityCommand({
          seq: 3,
          activityId: '3',
          activityType: 'httpGet',
          arguments: toPayloads(defaultPayloadConverter, url),
          startToCloseTimeout: msToTs('10m'),
          taskQueue: 'test',
          doNotEagerlyExecute: false,
          versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
        }),
      ])
    );
  }
  const result = defaultPayloadConverter.toPayload(await activityFunctions.httpGet(url));
  {
    const req = await activate(
      t,
      makeActivation(undefined, {
        resolveActivity: {
          seq: 3,
          result: { completed: { result } },
        },
      })
    );
    compareCompletion(t, req, makeSuccess([makeCompleteWorkflowExecution(result)]));
  }
});

test('cancel - unblockOrCancel', async (t) => {
  const { workflowType, logs } = t.context;
  {
    const completion = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(t, completion, makeSuccess([]));
  }
  {
    const completion = await activate(t, makeActivation(undefined, { cancelWorkflow: {} }));
    compareCompletion(t, completion, makeSuccess());
  }
  t.deepEqual(logs, [['Blocked'], ['Cancelled']]);
});

test('unblock - unblockOrCancel', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(t, completion, makeSuccess([]));
  }
  {
    const completion = await activate(t, makeQueryWorkflow('1', 'isBlocked', []));
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeRespondToQueryCommand({
          queryId: '1',
          succeeded: { response: defaultPayloadConverter.toPayload(true) },
        }),
      ])
    );
  }
  {
    const completion = await activate(t, await makeSignalWorkflow('unblock', []));
    compareCompletion(t, completion, makeSuccess(undefined, [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]));
  }
  {
    const completion = await activate(t, makeQueryWorkflow('2', 'isBlocked', []));
    compareCompletion(
      t,
      completion,
      makeSuccess(
        [
          makeRespondToQueryCommand({
            queryId: '2',
            succeeded: { response: defaultPayloadConverter.toPayload(false) },
          }),
        ],
        [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]
      )
    );
  }
});

test('cancelTimer', async (t) => {
  const { workflowType, logs } = t.context;
  const req = await activate(t, makeStartWorkflow(workflowType));
  compareCompletion(
    t,
    req,
    makeSuccess([
      makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(1) }),
      makeCancelTimerCommand({ seq: 1 }),
      makeCompleteWorkflowExecution(),
    ])
  );
  t.deepEqual(logs, [['Timer cancelled 👍']]);
});

test('cancelTimerAltImpl', async (t) => {
  const { workflowType, logs } = t.context;
  const req = await activate(t, makeStartWorkflow(workflowType));
  compareCompletion(
    t,
    req,
    makeSuccess([
      makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(1) }),
      makeCancelTimerCommand({ seq: 1 }),
      makeCompleteWorkflowExecution(),
    ])
  );
  t.deepEqual(logs, [['Timer cancelled 👍']]);
});

test('nonCancellable', async (t) => {
  const { workflowType } = t.context;
  const url = 'https://temporal.io';
  const result = defaultPayloadConverter.toPayload({ test: true });
  {
    const completion = await activate(t, makeStartWorkflow(workflowType, [defaultPayloadConverter.toPayload(url)]));
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeScheduleActivityCommand({
          seq: 1,
          activityId: '1',
          activityType: 'httpGetJSON',
          arguments: toPayloads(defaultPayloadConverter, url),
          startToCloseTimeout: msToTs('10m'),
          taskQueue: 'test',
          doNotEagerlyExecute: false,
          versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
        }),
      ])
    );
  }
  {
    const completion = await activate(t, makeResolveActivity(1, { completed: { result } }));
    compareCompletion(t, completion, makeSuccess([makeCompleteWorkflowExecution(result)]));
  }
});

test('resumeAfterCancellation', async (t) => {
  const { workflowType } = t.context;
  const url = 'https://temporal.io';
  const result = defaultPayloadConverter.toPayload({ test: true });
  {
    const completion = await activate(t, makeStartWorkflow(workflowType, [defaultPayloadConverter.toPayload(url)]));
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeScheduleActivityCommand({
          seq: 1,
          activityId: '1',
          activityType: 'httpGetJSON',
          arguments: toPayloads(defaultPayloadConverter, url),
          startToCloseTimeout: msToTs('10m'),
          taskQueue: 'test',
          doNotEagerlyExecute: false,
          versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
        }),
      ])
    );
  }
  {
    const completion = await activate(t, makeActivation(undefined, { cancelWorkflow: {} }));
    compareCompletion(t, completion, makeSuccess([]));
  }
  {
    const completion = await activate(t, makeResolveActivity(1, { completed: { result } }));
    compareCompletion(t, completion, makeSuccess([makeCompleteWorkflowExecution(result)]));
  }
});

test('handleExternalWorkflowCancellationWhileActivityRunning', async (t) => {
  const { workflowType } = t.context;
  const url = 'https://temporal.io';
  const data = { content: 'new HTML content' };
  {
    const completion = await activate(
      t,
      makeStartWorkflow(workflowType, toPayloads(defaultPayloadConverter, url, data) ?? [])
    );

    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeScheduleActivityCommand({
          seq: 1,
          activityId: '1',
          activityType: 'httpPostJSON',
          arguments: toPayloads(defaultPayloadConverter, url, data),
          startToCloseTimeout: msToTs('10m'),
          taskQueue: 'test',
          doNotEagerlyExecute: false,
          versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
        }),
      ])
    );
  }
  {
    const completion = await activate(t, makeActivation(undefined, { cancelWorkflow: {} }));
    compareCompletion(t, completion, makeSuccess([makeCancelActivityCommand(1)]));
  }
  {
    const completion = await activate(
      t,
      makeResolveActivity(1, { cancelled: { failure: { canceledFailureInfo: {} } } })
    );
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeScheduleActivityCommand({
          seq: 2,
          activityId: '2',
          activityType: 'cleanup',
          arguments: toPayloads(defaultPayloadConverter, url),
          startToCloseTimeout: msToTs('10m'),
          taskQueue: 'test',
          doNotEagerlyExecute: false,
          versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
        }),
      ])
    );
  }
  {
    const completion = await activate(
      t,
      makeResolveActivity(2, { completed: { result: defaultPayloadConverter.toPayload(undefined) } })
    );
    compareCompletion(t, completion, makeSuccess([{ cancelWorkflowExecution: {} }]));
  }
});

test('nestedCancellation', async (t) => {
  const { workflowType } = t.context;
  const url = 'https://temporal.io';
  {
    const completion = await activate(t, makeStartWorkflow(workflowType, [defaultPayloadConverter.toPayload(url)]));

    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeScheduleActivityCommand({
          seq: 1,
          activityId: '1',
          activityType: 'setup',
          startToCloseTimeout: msToTs('10m'),
          taskQueue: 'test',
          doNotEagerlyExecute: false,
          versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
        }),
      ])
    );
  }
  {
    const completion = await activate(
      t,
      makeResolveActivity(1, { completed: { result: defaultPayloadConverter.toPayload(undefined) } })
    );

    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(1000) }),
        makeScheduleActivityCommand({
          seq: 2,
          activityId: '2',
          activityType: 'httpPostJSON',
          arguments: toPayloads(defaultPayloadConverter, url, { some: 'data' }),
          startToCloseTimeout: msToTs('10m'),
          taskQueue: 'test',
          doNotEagerlyExecute: false,
          versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
        }),
      ])
    );
  }
  {
    const completion = await activate(t, makeFireTimer(1));
    compareCompletion(t, completion, makeSuccess([makeCancelActivityCommand(2)]));
  }
  const failure = makeActivityCancelledFailure('2', 'httpPostJSON');
  {
    const completion = await activate(t, makeResolveActivity(2, { cancelled: { failure } }));
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeScheduleActivityCommand({
          activityId: '3',
          seq: 3,
          activityType: 'cleanup',
          arguments: toPayloads(defaultPayloadConverter, url),
          startToCloseTimeout: msToTs('10m'),
          taskQueue: 'test',
          doNotEagerlyExecute: false,
          versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
        }),
      ])
    );
  }
  {
    const completion = await activate(
      t,
      makeResolveActivity(3, { completed: { result: defaultPayloadConverter.toPayload(undefined) } })
    );
    compareCompletion(
      t,
      completion,
      makeSuccess([
        {
          failWorkflowExecution: { failure },
        },
      ])
    );
  }
});

test('sharedCancellationScopes', async (t) => {
  const { workflowType } = t.context;
  const result = { some: 'data' };
  {
    const completion = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(
      t,
      completion,
      makeSuccess(
        await Promise.all(
          [1, 2].map(async (idx) =>
            makeScheduleActivityCommand({
              seq: idx,
              activityId: `${idx}`,
              activityType: 'httpGetJSON',
              arguments: toPayloads(defaultPayloadConverter, `http://url${idx}.ninja`),
              startToCloseTimeout: msToTs('10m'),
              taskQueue: 'test',
              doNotEagerlyExecute: false,
              versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
            })
          )
        )
      )
    );
  }
  {
    const completion = await activate(
      t,
      makeResolveActivity(2, { completed: { result: defaultPayloadConverter.toPayload(result) } })
    );
    compareCompletion(
      t,
      completion,
      makeSuccess([makeCompleteWorkflowExecution(defaultPayloadConverter.toPayload(result))])
    );
  }
});

test('nonCancellableAwaitedInRootScope', async (t) => {
  const { workflowType } = t.context;
  const result = { some: 'data' };
  {
    const completion = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeScheduleActivityCommand({
          seq: 1,
          activityId: '1',
          activityType: 'httpGetJSON',
          arguments: toPayloads(defaultPayloadConverter, `http://example.com`),
          startToCloseTimeout: msToTs('10m'),
          taskQueue: 'test',
          doNotEagerlyExecute: false,
          versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
        }),
      ])
    );
  }
  {
    // Workflow ignores cancellation
    const completion = await activate(t, makeActivation(undefined, { cancelWorkflow: {} }));
    compareCompletion(t, completion, makeSuccess([]));
  }
  {
    const completion = await activate(
      t,
      makeResolveActivity(1, { completed: { result: defaultPayloadConverter.toPayload(result) } })
    );
    compareCompletion(
      t,
      completion,
      makeSuccess([makeCompleteWorkflowExecution(defaultPayloadConverter.toPayload(result))])
    );
  }
});

test('cancellationScopesWithCallbacks', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(
      t,
      completion,
      makeSuccess(
        [makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(10) })],
        [SdkFlags.NonCancellableScopesAreShieldedFromPropagation]
      )
    );
  }
  {
    const completion = await activate(t, makeActivation(undefined, { cancelWorkflow: {} }));
    compareCompletion(
      t,
      completion,
      makeSuccess(
        [{ cancelTimer: { seq: 1 } }, { cancelWorkflowExecution: {} }],
        [SdkFlags.NonCancellableScopesAreShieldedFromPropagation]
      )
    );
  }
});

test('cancellationScopes', async (t) => {
  const { workflowType, logs } = t.context;
  {
    const req = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(t, req, makeSuccess([makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(3) })]));
  }
  {
    const req = await activate(t, makeFireTimer(1));
    compareCompletion(
      t,
      req,
      makeSuccess([
        makeStartTimerCommand({ seq: 2, startToFireTimeout: msToTs(3) }),
        makeStartTimerCommand({ seq: 3, startToFireTimeout: msToTs(3) }),
        makeCancelTimerCommand({ seq: 2 }),
      ])
    );
  }
  {
    const req = await activate(t, makeFireTimer(3));
    compareCompletion(t, req, makeSuccess([makeStartTimerCommand({ seq: 4, startToFireTimeout: msToTs(3) })]));
  }
  {
    const req = await activate(t, makeActivation(undefined, { cancelWorkflow: {} }));
    compareCompletion(t, req, makeSuccess([makeCancelTimerCommand({ seq: 4 }), makeCompleteWorkflowExecution()]));
  }
  t.deepEqual(logs, [
    ['Scope cancelled 👍'],
    ['Exception was propagated 👍'],
    ['Scope 2 was not cancelled 👍'],
    ['Scope cancelled 👍'],
    ['Exception was propagated 👍'],
  ]);
});

test('childAndNonCancellable', async (t) => {
  const { workflowType } = t.context;
  {
    const req = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(t, req, makeSuccess([makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(5) })]));
  }
  {
    const req = await activate(t, makeFireTimer(1));
    compareCompletion(t, req, makeSuccess());
  }
});

const childDeploymentVersion = { deploymentName: 'deployment', buildId: 'build' };
const childVersioningOverrides: {
  name: string;
  override: VersioningOverride | undefined;
  proto: temporal.api.workflow.v1.IVersioningOverride | undefined;
}[] = [
  { name: 'none', override: undefined, proto: undefined },
  {
    name: 'pinned',
    override: { pinnedTo: childDeploymentVersion },
    proto: { pinned: { version: childDeploymentVersion, behavior: 1 } },
  },
  { name: 'auto-upgrade', override: 'AUTO_UPGRADE', proto: { autoUpgrade: true } },
  {
    name: 'one-time',
    override: { oneTimeTo: childDeploymentVersion },
    proto: { oneTime: { targetDeploymentVersion: childDeploymentVersion } },
  },
];

for (const useStartChild of [false, true]) {
  const api = useStartChild ? 'startChild' : 'executeChild';
  for (const { name, override, proto } of childVersioningOverrides) {
    test(`${api} encodes ${name} childWorkflowVersioningOverride`, async (t) => {
      const completion = await activate(
        t,
        makeStartWorkflow(t.context.workflowType, toPayloads(defaultPayloadConverter, override, useStartChild))
      );
      t.is(completion.successful?.commands?.length, 1);
      const command = completion.successful!.commands![0].startChildWorkflowExecution!;
      t.is(command.workflowId, 'child-workflow');
      t.is(command.workflowType, 'successString');
      const encoded = command.versioningOverride
        ? temporal.api.workflow.v1.VersioningOverride.create(command.versioningOverride).toJSON()
        : undefined;
      const expected = proto ? temporal.api.workflow.v1.VersioningOverride.create(proto).toJSON() : undefined;
      t.deepEqual(encoded, expected);
    });
  }

  test(`${api} rejects invalid override with a typed error childWorkflowVersioningOverride`, async (t) => {
    await activate(
      t,
      makeStartWorkflow(
        t.context.workflowType,
        toPayloads(defaultPayloadConverter, { pinnedTo: childDeploymentVersion }, useStartChild)
      )
    );
    const completion = await activate(
      t,
      makeActivation(Date.now(), {
        resolveChildWorkflowExecutionStart: {
          seq: 1,
          failed: {
            cause:
              coresdk.child_workflow.StartChildWorkflowExecutionFailedCause
                .START_CHILD_WORKFLOW_EXECUTION_FAILED_CAUSE_INVALID_VERSIONING_OVERRIDE,
            workflowId: 'child-workflow',
            workflowType: 'successString',
          },
        },
      })
    );
    compareCompletion(
      t,
      completion,
      makeSuccess([makeCompleteWorkflowExecution(defaultPayloadConverter.toPayload('invalid versioning override'))])
    );
  });
}

test('partialNonCancellable', async (t) => {
  const { workflowType, logs } = t.context;
  {
    const req = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(
      t,
      req,
      makeSuccess([
        makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(5) }),
        makeStartTimerCommand({ seq: 2, startToFireTimeout: msToTs(3) }),
      ])
    );
  }
  {
    const req = await activate(t, makeFireTimer(2));
    compareCompletion(t, req, makeSuccess([makeStartTimerCommand({ seq: 3, startToFireTimeout: msToTs(2) })]));
  }
  {
    const req = await activate(t, makeActivation(undefined, { cancelWorkflow: {} }));
    compareCompletion(
      t,
      req,
      makeSuccess([
        makeCancelTimerCommand({ seq: 3 }),
        makeStartTimerCommand({ seq: 4, startToFireTimeout: msToTs(10) }),
      ])
    );
  }
  {
    const req = await activate(t, makeFireTimer(1));
    compareCompletion(t, req, makeSuccess([makeStartTimerCommand({ seq: 5, startToFireTimeout: msToTs(1) })]));
  }
  {
    const req = await activate(t, makeFireTimer(4));
    compareCompletion(t, req, makeSuccess());
  }
  t.deepEqual(logs, [['Workflow cancelled']]);
});

test('nonCancellableInNonCancellable', async (t) => {
  const { workflowType, logs } = t.context;
  {
    const req = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(
      t,
      req,
      makeSuccess([
        makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(2) }),
        makeStartTimerCommand({ seq: 2, startToFireTimeout: msToTs(1) }),
      ])
    );
  }
  {
    const req = await activate(t, makeFireTimer(2));
    compareCompletion(t, req, makeSuccess([]));
  }
  {
    const req = await activate(t, makeFireTimer(1));
    compareCompletion(t, req, makeSuccess());
  }
  t.deepEqual(logs, [['Timer 1 finished 👍'], ['Timer 0 finished 👍']]);
});

test('cancellationErrorIsPropagated', async (t) => {
  const { workflowType, logs } = t.context;
  const req = cleanWorkflowFailureStackTrace(await activate(t, makeStartWorkflow(workflowType)), 2);
  const expectedStackTrace = isBun
    ? dedent`
      CancelledFailure: Cancellation scope cancelled
          at cancel (test/workflow-bundle-$HASH.js)
          at <anonymous> (test/workflow-bundle-$HASH.js)
          at runInContext (test/workflow-bundle-$HASH.js)
          at cancellationErrorIsPropagated (test/workflow-bundle-$HASH.js)
      `
    : dedent`
      CancelledFailure: Cancellation scope cancelled
          at CancellationScope.cancel (workflow/src/cancellation-scope.ts)
          at test/src/workflows/cancellation-error-is-propagated.ts
          at CancellationScope.runInContext (workflow/src/cancellation-scope.ts)
          at CancellationScope.run (workflow/src/cancellation-scope.ts)
          at $CLASS.cancellable (workflow/src/cancellation-scope.ts)
          at cancellationErrorIsPropagated (test/src/workflows/cancellation-error-is-propagated.ts)
      `;
  compareCompletion(
    t,
    req,
    makeSuccess([
      makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(1) }),
      makeCancelTimerCommand({ seq: 1 }),
      {
        failWorkflowExecution: {
          failure: {
            message: 'Cancellation scope cancelled',
            stackTrace: expectedStackTrace,
            canceledFailureInfo: {},
            source: 'TypeScriptSDK',
          },
        },
      },
    ])
  );
  t.deepEqual(logs, []);
});

test('cancelActivityAfterFirstCompletion', async (t) => {
  const url = 'https://temporal.io';
  const { workflowType, logs } = t.context;
  {
    const req = await activate(t, makeStartWorkflow(workflowType, toPayloads(defaultPayloadConverter, url)));
    compareCompletion(
      t,
      req,
      makeSuccess([
        makeScheduleActivityCommand({
          seq: 1,
          activityId: '1',
          activityType: 'httpGet',
          arguments: toPayloads(defaultPayloadConverter, url),
          startToCloseTimeout: msToTs('10m'),
          taskQueue: 'test',
          doNotEagerlyExecute: false,
          versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
        }),
      ])
    );
  }
  {
    const req = await activate(
      t,
      makeResolveActivity(1, { completed: { result: defaultPayloadConverter.toPayload('response1') } })
    );
    compareCompletion(
      t,
      req,
      makeSuccess([
        makeScheduleActivityCommand({
          seq: 2,
          activityId: '2',
          activityType: 'httpGet',
          arguments: toPayloads(defaultPayloadConverter, url),
          startToCloseTimeout: msToTs('10m'),
          taskQueue: 'test',
          doNotEagerlyExecute: false,
          versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
        }),
      ])
    );
  }
  {
    const req = await activate(t, makeActivation(undefined, { cancelWorkflow: {} }));
    compareCompletion(t, req, makeSuccess([]));
  }
  {
    const req = await activate(
      t,
      makeResolveActivity(2, { completed: { result: defaultPayloadConverter.toPayload('response2') } })
    );
    compareCompletion(
      t,
      req,
      makeSuccess([makeCompleteWorkflowExecution(defaultPayloadConverter.toPayload(['response1', 'response2']))])
    );
  }
  t.deepEqual(logs, [['Workflow cancelled while waiting on non cancellable scope']]);
});

test('multipleActivitiesSingleTimeout', async (t) => {
  const urls = ['https://slow-site.com/', 'https://slow-site.org/'];
  const { workflowType } = t.context;
  {
    const completion = await activate(
      t,
      makeStartWorkflow(workflowType, toPayloads(defaultPayloadConverter, urls, 1000))
    );
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(1000) }),
        ...(await Promise.all(
          urls.map(async (url, index) =>
            makeScheduleActivityCommand({
              seq: index + 1,
              activityId: `${index + 1}`,
              activityType: 'httpGetJSON',
              arguments: toPayloads(defaultPayloadConverter, url),
              startToCloseTimeout: msToTs('1s'),
              taskQueue: 'test',
              doNotEagerlyExecute: false,
              versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
            })
          )
        )),
      ])
    );
  }
  {
    const completion = await activate(t, makeFireTimer(1));
    compareCompletion(t, completion, makeSuccess([makeCancelActivityCommand(1), makeCancelActivityCommand(2)]));
  }
  const failure1 = makeActivityCancelledFailure('1', 'httpGetJSON');
  const failure2 = makeActivityCancelledFailure('2', 'httpGetJSON');
  {
    const completion = await activate(
      t,
      makeActivation(
        undefined,
        { resolveActivity: { seq: 1, result: { cancelled: { failure: failure1 } } } },
        { resolveActivity: { seq: 2, result: { cancelled: { failure: failure2 } } } }
      )
    );
    compareCompletion(t, completion, makeSuccess([{ failWorkflowExecution: { failure: failure1 } }]));
  }
});

test('resolve activity with result - http', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeScheduleActivityCommand({
          seq: 1,
          activityId: '1',
          activityType: 'httpGet',
          arguments: toPayloads(defaultPayloadConverter, 'https://temporal.io'),
          startToCloseTimeout: msToTs('1 minute'),
          taskQueue: 'test',
          doNotEagerlyExecute: false,
          versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
        }),
      ])
    );
  }
  const result = '<html><body>hello from https://temporal.io</body></html>';
  {
    const completion = await activate(
      t,
      makeResolveActivity(1, { completed: { result: defaultPayloadConverter.toPayload(result) } })
    );

    compareCompletion(
      t,
      completion,
      makeSuccess([makeCompleteWorkflowExecution(defaultPayloadConverter.toPayload(result))])
    );
  }
});

test('resolve activity with failure - http', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeScheduleActivityCommand({
          seq: 1,
          activityId: '1',
          activityType: 'httpGet',
          arguments: toPayloads(defaultPayloadConverter, 'https://temporal.io'),
          startToCloseTimeout: msToTs('1 minute'),
          taskQueue: 'test',
          doNotEagerlyExecute: false,
          versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
        }),
      ])
    );
  }

  const failure = ApplicationFailure.nonRetryable('Connection timeout', 'MockError');
  failure.stack = failure.stack?.split('\n')[0];

  {
    const completion = await activate(
      t,
      makeResolveActivity(1, {
        failed: {
          failure: defaultFailureConverter.errorToFailure(failure, defaultPayloadConverter),
        },
      })
    );
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeFailWorkflowExecution('Connection timeout', 'ApplicationFailure: Connection timeout', 'MockError'),
      ])
    );
  }
});

test('globalOverrides', async (t) => {
  const { workflowType, logs } = t.context;
  const now = 12345;
  {
    const completion = await activate(t, makeStartWorkflow(workflowType, undefined, now));
    compareCompletion(t, completion, makeSuccess());
  }
  const expectedLogs: unknown[][] = [
    'WeakRef' /* First error happens on startup */,
    'FinalizationRegistry',
    'WeakRef',
  ].map((type) => [
    `DeterminismViolationError: ${type} cannot be used in Workflows because v8 GC is non-deterministic`,
  ]);
  if ((globalThis as any).Temporal !== undefined) {
    expectedLogs.push([now], [now], ['1970-01-01T00:00:12.345'], ['1970-01-01'], ['00:00:12.345']);
    expectedLogs.push(['DeterminismViolationError: Temporal.Now.unsupported is not supported in Workflows']);
  }
  t.deepEqual(logs, expectedLogs);
});

test('logAndTimeout', async (t) => {
  const { workflowType, workflow } = t.context;
  const completion = await activate(t, makeStartWorkflow(workflowType));
  const expectedMessage =
    "[TMPRL1101] Potential deadlock detected: workflow didn't yield within 400ms " +
    '(Script execution timed out after 400ms). Workflow code must not block, busy-loop, or run long CPU-bound work ' +
    'without awaiting. See https://github.com/temporalio/rules/blob/main/rules/TMPRL1101.md';
  const expectedStackTrace = `Error: ${expectedMessage}`;
  // Clean the stack trace for comparison
  if (completion.failed?.failure?.stackTrace) {
    completion.failed.failure.stackTrace = cleanStackTrace(completion.failed.failure.stackTrace);
  }
  compareCompletion(t, completion, {
    failed: {
      failure: {
        message: expectedMessage,
        source: 'TypeScriptSDK',
        stackTrace: expectedStackTrace,
        cause: undefined,
      },
    },
  });
  const calls = await workflow.getAndResetSinkCalls();
  // Ignore LogTimestamp and workflowInfo for the purpose of this comparison
  calls.forEach((call) => {
    delete call.args[1]?.[LogTimestamp];
    delete (call as any).workflowInfo;
  });
  t.deepEqual(calls, [
    {
      ifaceName: '__temporal_logger',
      fnName: 'debug',
      args: [
        'Workflow started',
        {
          namespace: 'default',
          runId: 'beforeEach hook for logAndTimeout',
          taskQueue: 'test',
          workflowId: 'test-workflowId',
          workflowType: 'logAndTimeout',
          sdkComponent: SdkComponent.worker,
        },
      ],
    },
    {
      ifaceName: '__temporal_logger',
      fnName: 'info',
      args: [
        'logging before getting stuck',
        {
          namespace: 'default',
          runId: 'beforeEach hook for logAndTimeout',
          taskQueue: 'test',
          workflowId: 'test-workflowId',
          workflowType: 'logAndTimeout',
          sdkComponent: SdkComponent.workflow,
        },
      ],
    },
  ]);
});

test('continueAsNewSameWorkflow', async (t) => {
  const { workflowType } = t.context;
  {
    const req = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(
      t,
      req,
      makeSuccess([
        {
          continueAsNewWorkflowExecution: {
            workflowType,
            taskQueue: 'test',
            arguments: toPayloads(defaultPayloadConverter, 'signal'),
            backoffStartInterval: msToTs('1ms'),
            versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
          },
        },
      ])
    );
  }
});

test('not-replay patchedWorkflow', async (t) => {
  const { logs, workflowType } = t.context;
  {
    const req = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(
      t,
      req,
      makeSuccess([
        makeSetPatchMarker('my-change-id', false),
        makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(100) }),
      ])
    );
  }
  {
    const req = await activate(t, makeFireTimer(1));
    compareCompletion(t, req, makeSuccess([makeCompleteWorkflowExecution()]));
  }
  t.deepEqual(logs, [['has change'], ['has change 2']]);
});

interface RunPatchedWorkflowWithCallbackOptions {
  threaded?: boolean;
  initialActivation?: coresdk.workflow_activation.IWorkflowActivation;
  workflowType?: string;
  logger?: Logger;
  isolateExecutionTimeoutMs?: number;
}

async function runPatchedWorkflowWithCallback(
  t: ExecutionContext<Context>,
  callback: PatchActivationCallback,
  {
    threaded = false,
    initialActivation,
    workflowType = 'patchedWorkflow',
    logger = new DefaultLogger('ERROR'),
    isolateExecutionTimeoutMs = 400,
  }: RunPatchedWorkflowWithCallbackOptions = {}
): Promise<{ first: coresdk.workflow_completion.IWorkflowActivationCompletion; calls: PatchActivationInput[] }> {
  const calls: PatchActivationInput[] = [];
  const recordingCallback: PatchActivationCallback = (input) => {
    calls.push(input);
    return callback(input);
  };
  // VM creators share source maps by bundle filename, so the temporary creator needs its own key
  // to avoid removing the suite-wide creator's source map when it is destroyed.
  const workflowBundle = {
    ...t.context.workflowBundle,
    filename: `${t.context.workflowBundle.filename}-${t.context.runId}`,
  };
  let creator: WorkflowCreator;
  if (threaded) {
    creator = await ThreadedVMWorkflowCreator.create({
      workflowBundle,
      threadPoolSize: 1,
      isolateExecutionTimeoutMs,
      reuseV8Context: REUSE_V8_CONTEXT,
      registeredActivityNames: new Set(),
      logger,
      patchActivationCallback: recordingCallback,
    });
  } else {
    const internalCallback = (info: WorkflowInfo, patchId: string) =>
      invokePatchActivationCallback(recordingCallback, info, patchId);
    if (REUSE_V8_CONTEXT) {
      creator = await TestReusableVMWorkflowCreator.create(
        workflowBundle,
        isolateExecutionTimeoutMs,
        new Set(),
        internalCallback
      );
    } else {
      creator = await TestVMWorkflowCreator.create(
        workflowBundle,
        isolateExecutionTimeoutMs,
        new Set(),
        internalCallback
      );
    }
  }
  const runId = t.context.runId;
  if (creator instanceof TestVMWorkflowCreator || creator instanceof TestReusableVMWorkflowCreator) {
    creator.logs[runId] = [];
  }
  const workflow = await createWorkflow(workflowType, runId, Date.now(), creator);
  try {
    const first = await workflow.activate(initialActivation ?? makeStartWorkflow(workflowType));
    if (first.successful?.commands?.some((command) => command.startTimer !== undefined)) {
      await workflow.activate(makeFireTimer(1));
    }
    return { first, calls };
  } finally {
    await workflow.dispose();
    await creator.destroy();
  }
}

test('patch activation callback true patchedWorkflow', async (t) => {
  const { first, calls } = await runPatchedWorkflowWithCallback(t, () => true);
  compareCompletion(
    t,
    first,
    makeSuccess([
      makeSetPatchMarker('my-change-id', false),
      makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(100) }),
    ])
  );
  t.is(calls.length, 1);
  t.is(calls[0]?.workflowInfo.workflowId, 'test-workflowId');
  t.is(calls[0]?.patchId, 'my-change-id');
});

test('patch activation callback false patchedWorkflow', async (t) => {
  const { first, calls } = await runPatchedWorkflowWithCallback(t, () => false);
  compareCompletion(t, first, makeSuccess([makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(100) })]));
  t.is(calls.length, 1);
});

test('patch activation callback validates result patchedWorkflow', async (t) => {
  const { first } = await runPatchedWorkflowWithCallback(t, () => 'yes' as unknown as boolean, { threaded: true });
  t.regex(first.failed?.failure?.message ?? '', /patchActivationCallback must return a boolean, got string/);
});

test('patch activation callback uses the same Worker snapshot in debug and threaded modes patchedWorkflow', async (t) => {
  const expectedObservation = {
    inputFrozen: true,
    infoFrozen: true,
    startTimeIsDate: true,
    typedSearchAttributesRestored: true,
    nowWorks: true,
    randomWorks: true,
  };
  const observations: Array<Record<string, boolean>> = [];
  for (const threaded of [false, true]) {
    let sideEffects = 0;
    const { first } = await runPatchedWorkflowWithCallback(
      t,
      (input) => {
        sideEffects++;
        observations.push({
          inputFrozen: Object.isFrozen(input),
          infoFrozen: Object.isFrozen(input.workflowInfo),
          startTimeIsDate: input.workflowInfo.startTime instanceof Date,
          typedSearchAttributesRestored: input.workflowInfo.typedSearchAttributes instanceof TypedSearchAttributes,
          nowWorks: Number.isFinite(input.workflowInfo.unsafe.now()),
          randomWorks: input.workflowInfo.unsafe.random.random() >= 0,
        });
        t.throws(() => workflowSleep(1), { message: /Workflow Execution/ });
        return false;
      },
      { threaded }
    );
    t.falsy(first.failed);
    t.is(sideEffects, 1);
  }
  t.is(observations.length, 2);
  for (const observation of observations) {
    t.deepEqual(observation, expectedObservation);
  }
});

test('patch activation callback receives a detached WorkflowInfo snapshot patchedWorkflow', (t) => {
  const workflowInfo = makeWorkflowInfo('patchedWorkflow', 'snapshot-run-id');
  workflowInfo.searchAttributes.SnapshotKeywordField = ['original'];
  invokePatchActivationCallback(
    (input) => {
      (input.workflowInfo.searchAttributes.SnapshotKeywordField as string[]).push('callback');
      return false;
    },
    workflowInfo,
    'my-change-id'
  );
  t.deepEqual(workflowInfo.searchAttributes.SnapshotKeywordField, ['original']);
});

test('threaded patch activation callback preserves closures patchedWorkflow', async (t) => {
  let invoked = 0;
  const { first, calls } = await runPatchedWorkflowWithCallback(
    t,
    () => {
      invoked++;
      return false;
    },
    { threaded: true }
  );
  t.falsy(first.failed);
  t.is(invoked, 1);
  t.is(calls.length, 1);
});

// Bun does not count time spent waiting for a main-thread callback toward the Workflow VM timeout.
(isBun ? test.skip : test.serial)(
  'slow patch activation callback blocks the Worker and counts toward isolate timeout patchedWorkflow',
  async (t) => {
    const isolateExecutionTimeoutMs = 100;
    const delayMs = 200;
    let callbackDurationMs = 0;
    let mainThreadTimerFired = false;
    let mainThreadTimerFiredBeforeCallbackReturned = false;
    let mainThreadTimer: Promise<void> | undefined;
    const { first, calls } = await runPatchedWorkflowWithCallback(
      t,
      () => {
        mainThreadTimer = new Promise((resolve) => {
          setTimeout(() => {
            mainThreadTimerFired = true;
            resolve();
          }, 0);
        });
        const startedAt = Date.now();
        do {
          callbackDurationMs = Date.now() - startedAt;
        } while (callbackDurationMs <= delayMs);
        mainThreadTimerFiredBeforeCallbackReturned = mainThreadTimerFired;
        return false;
      },
      { threaded: true, isolateExecutionTimeoutMs }
    );

    await mainThreadTimer;
    t.true(callbackDurationMs > isolateExecutionTimeoutMs);
    t.false(mainThreadTimerFiredBeforeCallbackReturned);
    t.true(mainThreadTimerFired);
    t.regex(
      first.failed?.failure?.message ?? '',
      new RegExp(`Script execution timed out after ${isolateExecutionTimeoutMs}ms`)
    );
    t.is(calls.length, 1);
  }
);

test('history patch marker bypasses patch activation callback patchedWorkflow', async (t) => {
  const initialActivation: coresdk.workflow_activation.IWorkflowActivation = {
    runId: 'test-runId',
    timestamp: msToTs(Date.now()),
    isReplaying: true,
    jobs: [makeInitializeWorkflowJob('patchedWorkflow'), makeNotifyHasPatchJob('my-change-id')],
  };
  const { first, calls } = await runPatchedWorkflowWithCallback(t, () => false, { initialActivation });
  t.falsy(first.failed);
  t.is(calls.length, 0);
});

test('replay without marker defers patch activation callback until live activation patchedWorkflow', async (t) => {
  const initialActivation: coresdk.workflow_activation.IWorkflowActivation = {
    runId: 'test-runId',
    timestamp: msToTs(Date.now()),
    isReplaying: true,
    jobs: [makeInitializeWorkflowJob('patchedWorkflow')],
  };
  const { first, calls } = await runPatchedWorkflowWithCallback(
    t,
    (input) => {
      t.false(input.workflowInfo.unsafe.isReplaying);
      return false;
    },
    { initialActivation }
  );
  t.falsy(first.failed);
  t.is(calls.length, 1);
});

test('deprecated patch bypasses patch activation callback deprecatePatchWorkflow', async (t) => {
  const { first, calls } = await runPatchedWorkflowWithCallback(
    t,
    () => {
      throw new Error('Patch activation callback should not be called');
    },
    { workflowType: 'deprecatePatchWorkflow' }
  );
  compareCompletion(t, first, makeSuccess([makeSetPatchMarker('my-change-id', true), makeCompleteWorkflowExecution()]));
  t.is(calls.length, 0);
});

test('threaded patch activation callback logs complete errors before returning a compact failure patchedWorkflow', async (t) => {
  const entries: LogEntry[] = [];
  const logger = new DefaultLogger('WARN', (entry) => entries.push(entry));
  const callbackError = new Error('callback failure with stack');
  const { first } = await runPatchedWorkflowWithCallback(
    t,
    () => {
      throw callbackError;
    },
    { threaded: true, logger }
  );

  t.regex(first.failed?.failure?.message ?? '', /Error: callback failure with stack/);
  t.is(entries.length, 1);
  t.is(entries[0]?.level, 'WARN');
  t.is(entries[0]?.message, 'Patch activation callback failed');
  t.is(entries[0]?.meta?.error, callbackError);
  t.is(entries[0]?.meta?.workflowId, 'test-workflowId');
  t.is(entries[0]?.meta?.runId, t.context.runId);
  t.is(entries[0]?.meta?.workflowType, 'patchedWorkflow');
  t.is(entries[0]?.meta?.patchId, 'my-change-id');
  t.truthy(callbackError.stack);
});

test('replay-no-marker patchedWorkflow', async (t) => {
  const { logs, workflowType } = t.context;
  {
    const act: coresdk.workflow_activation.IWorkflowActivation = {
      runId: 'test-runId',
      timestamp: msToTs(Date.now()),
      isReplaying: true,
      jobs: [makeInitializeWorkflowJob(workflowType)],
    };
    const completion = await activate(t, act);
    compareCompletion(t, completion, makeSuccess([makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(100) })]));
  }
  {
    const act: coresdk.workflow_activation.IWorkflowActivation = {
      runId: 'test-runId',
      timestamp: msToTs(Date.now()),
      isReplaying: true,
      jobs: [makeFireTimerJob(1)],
    };
    const completion = await activate(t, act);
    compareCompletion(t, completion, makeSuccess([makeCompleteWorkflowExecution()]));
  }
  t.deepEqual(logs, [['no change'], ['no change 2']]);
});

test('replay-no-marker-then-not-replay patchedWorkflow', async (t) => {
  const { logs, workflowType } = t.context;
  {
    const act: coresdk.workflow_activation.IWorkflowActivation = {
      runId: 'test-runId',
      timestamp: msToTs(Date.now()),
      isReplaying: true,
      jobs: [makeInitializeWorkflowJob(workflowType)],
    };
    const completion = await activate(t, act);
    compareCompletion(t, completion, makeSuccess([makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(100) })]));
  }
  // For this second activation we are no longer replaying, let core know we have the marker
  {
    const completion = await activate(t, makeFireTimer(1));
    compareCompletion(
      t,
      completion,
      makeSuccess([makeSetPatchMarker('my-change-id', false), makeCompleteWorkflowExecution()])
    );
  }
  t.deepEqual(logs, [['no change'], ['has change 2']]);
});

test('replay-with-marker patchedWorkflow', async (t) => {
  const { logs, workflowType } = t.context;
  {
    const act: coresdk.workflow_activation.IWorkflowActivation = {
      runId: 'test-runId',
      timestamp: msToTs(Date.now()),
      isReplaying: true,
      jobs: [makeInitializeWorkflowJob(workflowType), makeNotifyHasPatchJob('my-change-id')],
    };
    const completion = await activate(t, act);
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeSetPatchMarker('my-change-id', false),
        makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(100) }),
      ])
    );
  }
  {
    const completion = await activate(t, makeFireTimer(1));
    compareCompletion(t, completion, makeSuccess([makeCompleteWorkflowExecution()]));
  }
  t.deepEqual(logs, [['has change'], ['has change 2']]);
});

// A worker that records a patch marker live gets no `notifyHasPatch` for it. If it later catches up
// its cached run over tasks another worker ran, `patched()` must still return the live decision.
test('not-replay-then-replay-no-marker patchedTimerWorkflow', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeSetPatchMarker('my-change-id', false),
        makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(100) }),
      ])
    );
  }
  {
    const act: coresdk.workflow_activation.IWorkflowActivation = {
      runId: 'test-runId',
      timestamp: msToTs(Date.now()),
      isReplaying: true,
      jobs: [makeFireTimerJob(1)],
    };
    const completion = await activate(t, act);
    compareCompletion(t, completion, makeSuccess([makeStartTimerCommand({ seq: 2, startToFireTimeout: msToTs(200) })]));
  }
});

test('deprecatePatchWorkflow', async (t) => {
  const { logs, workflowType } = t.context;
  {
    const completion = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(
      t,
      completion,
      makeSuccess([makeSetPatchMarker('my-change-id', true), makeCompleteWorkflowExecution()])
    );
  }
  t.deepEqual(logs, [['has change']]);
});

test('patchedTopLevel', async (t) => {
  const { workflowType, logs } = t.context;
  const completion = await activate(t, makeStartWorkflow(workflowType));
  compareCompletion(t, completion, makeSuccess());
  t.deepEqual(logs, [[['Patches cannot be used before Workflow starts']]]);
});

test('tryToContinueAfterCompletion', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = cleanWorkflowFailureStackTrace(await activate(t, makeStartWorkflow(workflowType)));
    const expectedStackTrace = isBun
      ? dedent`
        ApplicationFailure: fail before continue
            at nonRetryable (test/workflow-bundle-$HASH.js)
            at tryToContinueAfterCompletion (test/workflow-bundle-$HASH.js)
        `
      : dedent`
        ApplicationFailure: fail before continue
            at $CLASS.nonRetryable (common/src/failure.ts)
            at tryToContinueAfterCompletion (test/src/workflows/try-to-continue-after-completion.ts)
        `;
    compareCompletion(
      t,
      completion,
      makeSuccess([makeFailWorkflowExecution('fail before continue', expectedStackTrace)])
    );
  }
});

test('failUnlessSignaledBeforeStart', async (t) => {
  const { workflowType } = t.context;
  const completion = await activate(
    t,
    makeActivation(undefined, makeInitializeWorkflowJob(workflowType), makeSignalWorkflowJob('someShallPass'))
  );
  compareCompletion(t, completion, makeSuccess(undefined, [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]));
});

test('conditionWaiter', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(t, completion, makeSuccess([makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(1) })]));
  }
  {
    const completion = await activate(t, makeFireTimer(1));
    compareCompletion(
      t,
      completion,
      makeSuccess([makeStartTimerCommand({ seq: 2, startToFireTimeout: msToTs('1s') })])
    );
  }
  {
    const completion = await activate(t, makeFireTimer(2));
    compareCompletion(t, completion, makeSuccess([makeCompleteWorkflowExecution()]));
  }
});

test('conditionRacer', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(
      t,
      completion,
      makeSuccess([makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs('1s') })])
    );
  }
  {
    const completion = await activate(
      t,
      makeActivation(Date.now(), makeSignalWorkflowJob('unblock'), makeFireTimerJob(1))
    );
    compareCompletion(
      t,
      completion,
      makeSuccess(
        [makeCompleteWorkflowExecution(defaultPayloadConverter.toPayload(true))],
        [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]
      )
    );
  }
});

test('signalHandlersCanBeCleared', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(
      t,
      completion,
      makeSuccess([makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs('20ms') })])
    );
  }
  {
    const completion = await activate(
      t,
      makeActivation(
        Date.now(),
        makeSignalWorkflowJob('unblock'),
        makeSignalWorkflowJob('unblock'),
        makeSignalWorkflowJob('unblock')
      )
    );
    compareCompletion(t, completion, makeSuccess([], [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]));
  }
  {
    const completion = await activate(t, makeFireTimer(1));
    compareCompletion(
      t,
      completion,
      makeSuccess(
        [makeStartTimerCommand({ seq: 2, startToFireTimeout: msToTs('1ms') })],
        [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]
      )
    );
  }
  {
    const completion = await activate(t, makeFireTimer(2));
    compareCompletion(
      t,
      completion,
      makeSuccess(
        [makeStartTimerCommand({ seq: 3, startToFireTimeout: msToTs('1ms') })],
        [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]
      )
    );
  }
  {
    const completion = await activate(t, makeFireTimer(3));
    compareCompletion(
      t,
      completion,
      makeSuccess(
        [makeCompleteWorkflowExecution(defaultPayloadConverter.toPayload(111))],
        [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]
      )
    );
  }
});

test('waitOnUser', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(
      t,
      completion,
      makeSuccess([makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs('30 days') })])
    );
  }
  {
    const completion = await activate(t, await makeSignalWorkflow('completeUserInteraction', []));
    compareCompletion(t, completion, makeSuccess(undefined, [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]));
  }
});

test('scopeCancelledWhileWaitingOnExternalWorkflowCancellation', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(t, makeStartWorkflow(workflowType));
    compareCompletion(
      t,
      completion,
      makeSuccess([
        {
          requestCancelExternalWorkflowExecution: {
            seq: 1,
            workflowExecution: { namespace: 'default', workflowId: 'irrelevant' },
          },
        },
        {
          setPatchMarker: { deprecated: false, patchId: '__temporal_internal_connect_external_handle_cancel_to_scope' },
        },
        {
          completeWorkflowExecution: { result: defaultPayloadConverter.toPayload(undefined) },
        },
      ])
    );
  }
});

for (const firstQuery of [stackTraceQuery.name, enhancedStackTraceQuery.name]) {
  (isBun ? test.skip : test)(`stack diagnostics starting with ${firstQuery} stackTracer`, async (t) => {
    await activate(t, makeStartWorkflow(t.context.workflowType));
    const results = new Map<string, string | EnhancedStackTrace>();
    for (const query of [firstQuery, stackTraceQuery.name, enhancedStackTraceQuery.name]) {
      const completion = await activate(t, makeQueryWorkflow('qid', query, []));
      const response = completion.successful?.commands?.[0]?.respondToQuery;
      t.falsy(response?.failed);
      results.set(
        query,
        defaultPayloadConverter.fromPayload(response!.succeeded!.response!) as string | EnhancedStackTrace
      );
    }

    const formatted = results.get(stackTraceQuery.name) as string;
    const enhanced = results.get(enhancedStackTraceQuery.name) as EnhancedStackTrace;
    t.regex(formatted, /at (Function|Promise)\.all \(<anonymous>\)/);
    t.regex(formatted, /at stackTracer \(.*stack-tracer\.ts:16:32\)/);
    t.false(formatted.includes('node:internal/promise_hooks'));
    t.is(enhanced.sdk.name, 'typescript');
    t.is(enhanced.stacks.length, formatted.split('\n\n').length);
    const location = enhanced.stacks.flatMap((stack) => stack.locations).find((l) => l.function_name === 'stackTracer');
    t.like(location, { line: 16, column: 32, internal_code: false });
    t.regex(location!.file_path!, /[\\/]test[\\/]src[\\/]workflows[\\/]stack-tracer\.ts$/);
    t.true(enhanced.sources[location!.file_path!][0].content.includes('export async function stackTracer'));
  });
}

test('query not found - successString', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(t, makeActivation(undefined, makeInitializeWorkflowJob(workflowType)));
    compareCompletion(
      t,
      completion,
      makeSuccess([makeCompleteWorkflowExecution(defaultPayloadConverter.toPayload('success'))])
    );
  }
  {
    const completion = cleanWorkflowQueryFailureStackTrace(
      await activate(t, makeActivation(undefined, makeQueryWorkflowJob('qid', 'not-found')))
    );
    const expectedStackTrace =
      'ReferenceError: Workflow did not register a handler for not-found. Registered queries: [__stack_trace __enhanced_stack_trace __temporal_workflow_metadata]';
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeRespondToQueryCommand({
          queryId: 'qid',
          failed: {
            message:
              'Workflow did not register a handler for not-found. Registered queries: [__stack_trace __enhanced_stack_trace __temporal_workflow_metadata]',
            source: 'TypeScriptSDK',
            stackTrace: expectedStackTrace,
            applicationFailureInfo: {
              type: 'ReferenceError',
              nonRetryable: false,
            },
          },
        }),
      ])
    );
  }
});

test('Buffered signals are dispatched to correct handler and in correct order - signalsOrdering', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(
      t,
      makeActivation(
        undefined,
        makeInitializeWorkflowJob(workflowType),
        makeSignalWorkflowJob('non-existant', [1]),
        makeSignalWorkflowJob('signalA', [2]),
        makeSignalWorkflowJob('signalA', [3]),
        makeSignalWorkflowJob('signalC', [4]),
        makeSignalWorkflowJob('signalB', [5]),
        makeSignalWorkflowJob('non-existant', [6]),
        makeSignalWorkflowJob('signalB', [7])
      )
    );

    // Signal handlers will be registered in the following order:
    //
    // Registration of handler A => Processing of signalA#2
    // Deregistration of handler A => No more processing of signalA
    // Registration of handler B => Processing of signalB#5, signalB#7
    // Registration of default handler => Processing of the rest of signals, in numeric order
    // Registration of handler C => No signal pending for handler C

    compareCompletion(
      t,
      completion,
      makeSuccess(
        [
          makeCompleteWorkflowExecution(
            defaultPayloadConverter.toPayload([
              { handler: 'signalA', args: [2] },
              { handler: 'signalB', args: [5] },
              { handler: 'signalB', args: [7] },
              { handler: 'default', signalName: 'non-existant', args: [1] },
              { handler: 'default', signalName: 'signalA', args: [3] },
              { handler: 'default', signalName: 'signalC', args: [4] },
              { handler: 'default', signalName: 'non-existant', args: [6] },
            ] as ProcessedSignal[])
          ),
        ],
        [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]
      )
    );
  }
});

test('A signal whose arguments cannot be decoded is dropped - signalsOrdering', async (t) => {
  const { workflowType } = t.context;
  const undecodable = makeSignalWorkflowJob('signalB', []);
  undecodable.signalWorkflow!.input = [{ metadata: { encoding: u8('json/plain') }, data: u8('{not valid json') }];

  const completion = await activate(
    t,
    makeActivation(
      undefined,
      makeInitializeWorkflowJob(workflowType),
      undecodable,
      makeSignalWorkflowJob('signalB', [5])
    )
  );

  // The poison signal is dropped; the valid signal that follows it is still delivered.
  compareCompletion(
    t,
    completion,
    makeSuccess(
      [makeCompleteWorkflowExecution(defaultPayloadConverter.toPayload([{ handler: 'signalB', args: [5] }]))],
      [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]
    )
  );
});

test('Buffered signals dispatch is reentrant  - signalsOrdering2', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(
      t,
      makeActivation(
        undefined,
        makeInitializeWorkflowJob(workflowType),
        makeSignalWorkflowJob('non-existant', [1]),
        makeSignalWorkflowJob('signalA', [2]),
        makeSignalWorkflowJob('signalA', [3]),
        makeSignalWorkflowJob('signalB', [4]),
        makeSignalWorkflowJob('signalB', [5]),
        makeSignalWorkflowJob('signalC', [6]),
        makeSignalWorkflowJob('signalC', [7])
      )
    );
    compareCompletion(
      t,
      completion,
      makeSuccess(
        [
          makeCompleteWorkflowExecution(
            defaultPayloadConverter.toPayload([
              { handler: 'signalA', args: [2] },
              { handler: 'signalB', args: [4] },
              { handler: 'signalC', args: [6] },
              { handler: 'default', signalName: 'non-existant', args: [1] },
              { handler: 'signalA', args: [3] },
              { handler: 'signalB', args: [5] },
              { handler: 'signalC', args: [7] },
            ] as ProcessedSignal[])
          ),
        ],
        [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]
      )
    );
  }
});

// Validate that issue #1474 is fixed in 1.11.0+
test("Pending promises can't unblock between signals and updates - 1.11.0+ - signalUpdateOrderingWorkflow", async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(t, {
      ...makeActivation(undefined, makeInitializeWorkflowJob(workflowType), {
        doUpdate: { name: 'fooUpdate', protocolInstanceId: '1', runValidator: false, id: 'first' },
      }),
      isReplaying: false,
    });
    compareCompletion(
      t,
      completion,
      makeSuccess([
        { updateResponse: { protocolInstanceId: '1', accepted: {} } },
        { updateResponse: { protocolInstanceId: '1', completed: defaultPayloadConverter.toPayload(1) } },
      ])
    );
  }

  {
    const completion = await activate(t, {
      ...makeActivation(undefined, makeSignalWorkflowJob('fooSignal'), {
        doUpdate: { name: 'fooUpdate', protocolInstanceId: '2', id: 'second' },
      }),
      isReplaying: false,
    });
    compareCompletion(
      t,
      completion,
      makeSuccess(
        [
          { updateResponse: { protocolInstanceId: '2', accepted: {} } },
          { updateResponse: { protocolInstanceId: '2', completed: defaultPayloadConverter.toPayload(3) } },
          { completeWorkflowExecution: { result: defaultPayloadConverter.toPayload(3) } },
        ],
        [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]
      )
    );
  }
});

// Validate that issue #1474 legacy behavior is maintained when replaying from pre-1.11.0 history
test("Pending promises can't unblock between signals and updates - pre-1.11.0 - signalUpdateOrderingWorkflow", async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(t, {
      ...makeActivation(undefined, makeInitializeWorkflowJob(workflowType), {
        doUpdate: { name: 'fooUpdate', protocolInstanceId: '1', runValidator: false, id: 'first' },
      }),
      isReplaying: true,
    });
    compareCompletion(
      t,
      completion,
      makeSuccess([
        { updateResponse: { protocolInstanceId: '1', accepted: {} } },
        { updateResponse: { protocolInstanceId: '1', completed: defaultPayloadConverter.toPayload(1) } },
      ])
    );
  }

  {
    const completion = await activate(t, {
      ...makeActivation(undefined, makeSignalWorkflowJob('fooSignal'), {
        doUpdate: { name: 'fooUpdate', protocolInstanceId: '2', id: 'second' },
      }),
      isReplaying: true,
    });
    compareCompletion(
      t,
      completion,
      makeSuccess([
        { completeWorkflowExecution: { result: defaultPayloadConverter.toPayload(2) } },
        { updateResponse: { protocolInstanceId: '2', accepted: {} } },
        { updateResponse: { protocolInstanceId: '2', completed: defaultPayloadConverter.toPayload(3) } },
      ])
    );
  }
});

test('Signals/Updates/Activities/Timers have coherent promise completion ordering (no signal) - pre-1.11.0 compatibility - signalsActivitiesTimersPromiseOrdering', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(t, {
      ...makeActivation(undefined, makeInitializeWorkflowJob(workflowType)),
      isReplaying: true,
    });
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(100) }),
        makeScheduleActivityCommand({
          seq: 1,
          activityId: '1',
          activityType: 'myActivity',
          scheduleToCloseTimeout: msToTs('10s'),
          taskQueue: 'test-activity',
          doNotEagerlyExecute: false,
          versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
        }),
      ])
    );
  }
  {
    const completion = await activate(t, {
      ...makeActivation(
        undefined,
        { doUpdate: { id: 'first', name: 'aaUpdate', protocolInstanceId: '1' } },
        makeFireTimerJob(1),
        makeResolveActivityJob(1, { completed: {} })
      ),
      isReplaying: true,
    });
    compareCompletion(
      t,
      completion,
      makeSuccess([
        { updateResponse: { protocolInstanceId: '1', accepted: {} } },
        { updateResponse: { protocolInstanceId: '1', completed: defaultPayloadConverter.toPayload(undefined) } },
        makeCompleteWorkflowExecution(defaultPayloadConverter.toPayload([false, true, true, true])),
      ])
    );
  }
});

test('Signals/Updates/Activities/Timers have coherent promise completion ordering (w/ signals) - pre-1.11.0 compatibility - signalsActivitiesTimersPromiseOrdering', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(t, {
      ...makeActivation(undefined, makeInitializeWorkflowJob(workflowType)),
      isReplaying: true,
    });
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(100) }),
        makeScheduleActivityCommand({
          seq: 1,
          activityId: '1',
          activityType: 'myActivity',
          scheduleToCloseTimeout: msToTs('10s'),
          taskQueue: 'test-activity',
          doNotEagerlyExecute: false,
          versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
        }),
      ])
    );
  }
  {
    const completion = await activate(t, {
      ...makeActivation(
        undefined,
        makeSignalWorkflowJob('aaSignal', []),
        { doUpdate: { id: 'first', name: 'aaUpdate', protocolInstanceId: '1' } },
        makeFireTimerJob(1),
        makeResolveActivityJob(1, { completed: {} })
      ),
      isReplaying: true,
    });
    compareCompletion(
      t,
      completion,
      makeSuccess([
        // Note the missing update responses here; this is due to #1474. The fact that the activity
        // and timer completions have not been observed before the workflow completed is a related but
        // distinct issue. But are resolved by the ProcessWorkflowActivationJobsAsSingleBatch fix.
        makeCompleteWorkflowExecution(defaultPayloadConverter.toPayload([true, false, false, false])),
        { updateResponse: { protocolInstanceId: '1', accepted: {} } },
        { updateResponse: { protocolInstanceId: '1', completed: defaultPayloadConverter.toPayload(undefined) } },
      ])
    );
  }
});

test('Signals/Updates/Activities/Timers have coherent promise completion ordering (w/ signals) - signalsActivitiesTimersPromiseOrdering', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(t, {
      ...makeActivation(undefined, makeInitializeWorkflowJob(workflowType)),
    });
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(100) }),
        makeScheduleActivityCommand({
          seq: 1,
          activityId: '1',
          activityType: 'myActivity',
          scheduleToCloseTimeout: msToTs('10s'),
          taskQueue: 'test-activity',
          doNotEagerlyExecute: false,
          versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
        }),
      ])
    );
  }
  {
    const completion = await activate(t, {
      ...makeActivation(
        undefined,
        makeSignalWorkflowJob('aaSignal', []),
        { doUpdate: { id: 'first', name: 'aaUpdate', protocolInstanceId: '1' } },
        makeFireTimerJob(1),
        makeResolveActivityJob(1, { completed: {} })
      ),
    });
    compareCompletion(
      t,
      completion,
      makeSuccess(
        [
          { updateResponse: { protocolInstanceId: '1', accepted: {} } },
          { updateResponse: { protocolInstanceId: '1', completed: defaultPayloadConverter.toPayload(undefined) } },
          makeCompleteWorkflowExecution(defaultPayloadConverter.toPayload([true, true, true, true])),
        ],
        [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]
      )
    );
  }
});

test('Signals/Updates/Activities/Timers - Trace promises completion order - pre-1.11.0 compatibility - signalsActivitiesTimersPromiseOrderingTracer', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(t, {
      ...makeActivation(undefined, makeInitializeWorkflowJob(workflowType)),
      isReplaying: true,
    });
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(1) }),
        makeScheduleActivityCommand({
          seq: 1,
          activityId: '1',
          activityType: 'myActivity',
          scheduleToCloseTimeout: msToTs('1s'),
          taskQueue: 'test',
          doNotEagerlyExecute: false,
          versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
        }),
      ])
    );
  }
  {
    const completion = await activate(t, {
      ...makeActivation(
        undefined,
        makeSignalWorkflowJob('aaSignal', ['signal1']),
        makeUpdateActivationJob('first', '1', 'aaUpdate', ['update1']),
        makeSignalWorkflowJob('aaSignal', ['signal2']),
        makeUpdateActivationJob('second', '2', 'aaUpdate', ['update2']),
        makeFireTimerJob(1),
        makeResolveActivityJob(1, { completed: {} })
      ),
      isReplaying: true,
    });
    compareCompletion(
      t,
      completion,
      makeSuccess([
        { updateResponse: { protocolInstanceId: '1', accepted: {} } },
        { updateResponse: { protocolInstanceId: '2', accepted: {} } },
        { updateResponse: { protocolInstanceId: '1', completed: defaultPayloadConverter.toPayload(undefined) } },
        { updateResponse: { protocolInstanceId: '2', completed: defaultPayloadConverter.toPayload(undefined) } },
        makeCompleteWorkflowExecution(
          defaultPayloadConverter.toPayload(
            [
              // Signals first (sync part, then microtasks)
              'signal1.sync, signal2.sync',
              'signal1.1, signal2.1, signal1.2, signal2.2, signal1.3, signal2.3, signal1.4, signal2.4',

              // Then update (sync part first), then microtasks for update+timers+activities
              'update1.sync, update2.sync',
              'update1.1, update2.1, timer.1, activity.1',
              'update1.2, update2.2, timer.2, activity.2',
              'update1.3, update2.3, timer.3, activity.3',
              'update1.4, update2.4, timer.4, activity.4',
            ].flatMap((x) => x.split(', '))
          )
        ),
      ])
    );
  }
});

test('Signals/Updates/Activities/Timers - Trace promises completion order - 1.11.0+ - signalsActivitiesTimersPromiseOrderingTracer', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(t, {
      ...makeActivation(undefined, makeInitializeWorkflowJob(workflowType)),
    });
    compareCompletion(
      t,
      completion,
      makeSuccess([
        makeStartTimerCommand({ seq: 1, startToFireTimeout: msToTs(1) }),
        makeScheduleActivityCommand({
          seq: 1,
          activityId: '1',
          activityType: 'myActivity',
          scheduleToCloseTimeout: msToTs('1s'),
          taskQueue: 'test',
          doNotEagerlyExecute: false,
          versioningIntent: coresdk.common.VersioningIntent.UNSPECIFIED,
        }),
      ])
    );
  }
  {
    const completion = await activate(t, {
      ...makeActivation(
        undefined,
        makeSignalWorkflowJob('aaSignal', ['signal1']),
        makeUpdateActivationJob('first', '1', 'aaUpdate', ['update1']),
        makeSignalWorkflowJob('aaSignal', ['signal2']),
        makeUpdateActivationJob('second', '2', 'aaUpdate', ['update2']),
        makeFireTimerJob(1),
        makeResolveActivityJob(1, { completed: {} })
      ),
    });
    compareCompletion(
      t,
      completion,
      makeSuccess(
        [
          { updateResponse: { protocolInstanceId: '1', accepted: {} } },
          { updateResponse: { protocolInstanceId: '2', accepted: {} } },
          { updateResponse: { protocolInstanceId: '1', completed: defaultPayloadConverter.toPayload(undefined) } },
          { updateResponse: { protocolInstanceId: '2', completed: defaultPayloadConverter.toPayload(undefined) } },
          makeCompleteWorkflowExecution(
            defaultPayloadConverter.toPayload(
              [
                'signal1.sync, update1.sync, signal2.sync, update2.sync',
                'signal1.1, update1.1, signal2.1, update2.1, timer.1, activity.1',
                'signal1.2, update1.2, signal2.2, update2.2, timer.2, activity.2',
                'signal1.3, update1.3, signal2.3, update2.3, timer.3, activity.3',
                'signal1.4, update1.4, signal2.4, update2.4, timer.4, activity.4',
              ].flatMap((x) => x.split(', '))
            )
          ),
        ],
        [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]
      )
    );
  }
});

test('Buffered updates are dispatched in the correct order - updatesOrdering', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(
      t,
      makeActivation(
        undefined,
        makeInitializeWorkflowJob(workflowType),
        makeUpdateActivationJob('1', '1', 'non-existant', [1]),
        makeUpdateActivationJob('2', '2', 'updateA', [2]),
        makeUpdateActivationJob('3', '3', 'updateA', [3]),
        makeUpdateActivationJob('4', '4', 'updateC', [4]),
        makeUpdateActivationJob('5', '5', 'updateB', [5]),
        makeUpdateActivationJob('6', '6', 'non-existant', [6]),
        makeUpdateActivationJob('7', '7', 'updateB', [7])
      )
    );

    // The activation above:
    // - initializes the workflow
    // - buffers all its updates (we attempt update jobs first, but since there are no handlers, they get buffered)
    // - enters the workflow code
    // - workflow code sets handler for updateA
    //   - handler is registered for updateA
    //   - we attempt to dispatch buffered updates
    //     - buffered updates for handler A are *accepted* but not executed
    //    (executing an update is a promise/async, so it instead goes on the node event queue)
    // - we continue/re-enter the workflow code
    // - ...and do the same pattern for updateB, the default update handler, the updateC
    // - once updates have been accepted, node processes the waiting events in its queue (the waiting updates)
    //   - these are processesed in FIFO order, so we get execution for updateA, then updateB, the default handler, then updateC

    // As such, the expected order of these updates is the order that the handlers were registered.
    // Note that because the default handler was registered *before* updateC, all remaining buffered updates were dispatched
    // to it, including the update for updateC.

    compareCompletion(
      t,
      completion,
      makeSuccess(
        [
          // FIFO accepted order
          makeUpdateAcceptedResponse('2'),
          makeUpdateAcceptedResponse('3'),
          makeUpdateAcceptedResponse('5'),
          makeUpdateAcceptedResponse('7'),
          makeUpdateAcceptedResponse('1'),
          makeUpdateAcceptedResponse('4'),
          makeUpdateAcceptedResponse('6'),
          // FIFO executed order
          makeUpdateCompleteResponse('2', { handler: 'updateA', args: [2] }),
          makeUpdateCompleteResponse('3', { handler: 'updateA', args: [3] }),
          makeUpdateCompleteResponse('5', { handler: 'updateB', args: [5] }),
          makeUpdateCompleteResponse('7', { handler: 'updateB', args: [7] }),
          makeUpdateCompleteResponse('1', { handler: 'default', updateName: 'non-existant', args: [1] }),
          // updateC handled by default handler.
          makeUpdateCompleteResponse('4', { handler: 'default', updateName: 'updateC', args: [4] }),
          makeUpdateCompleteResponse('6', { handler: 'default', updateName: 'non-existant', args: [6] }),
          // No expected update response from updateC handler
          makeCompleteWorkflowExecution(),
        ]
        // [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]
      )
    );
  }
});

test('Buffered updates are reentrant - updatesAreReentrant', async (t) => {
  const { workflowType } = t.context;
  {
    const completion = await activate(
      t,
      makeActivation(
        undefined,
        makeInitializeWorkflowJob(workflowType),
        makeUpdateActivationJob('1', '1', 'non-existant', [1]),
        makeUpdateActivationJob('2', '2', 'updateA', [2]),
        makeUpdateActivationJob('3', '3', 'updateA', [3]),
        makeUpdateActivationJob('4', '4', 'updateC', [4]),
        makeUpdateActivationJob('5', '5', 'updateB', [5]),
        makeUpdateActivationJob('6', '6', 'non-existant', [6]),
        makeUpdateActivationJob('7', '7', 'updateB', [7]),
        makeUpdateActivationJob('8', '8', 'updateC', [8])
      )
    );

    // The activation above:
    // - initializes the workflow
    // - buffers all its updates (we attempt update jobs first, but since there are no handlers, they get buffered)
    // - enters the workflow code
    // - workflow code sets handler for updateA
    //   - handler is registered for updateA
    //   - we attempt to dispatch buffered updates
    //     - buffered updates for handler A are *accepted* but not executed
    //    (executing an update is a promise/async, so it instead goes on the node event queue)
    //  - however, there is no more workflow code, node dequues event queue and we immediately run the update handler
    //    (we begin executing the update which...)
    //    - deletes the current handler and registers the next one (updateB)
    //  - this pattern repeats (updateA -> updateB -> updateC -> default) until there are no more updates to handle
    //  - at this point, all updates have been accepted and are executing
    //  - due to the call order in the workflow, the completion order of the updates follows the call stack, LIFO

    // This workflow is interesting in that updates are accepted FIFO, but executed LIFO

    compareCompletion(
      t,
      completion,
      makeSuccess(
        [
          // FIFO accepted order
          makeUpdateAcceptedResponse('2'),
          makeUpdateAcceptedResponse('5'),
          makeUpdateAcceptedResponse('4'),
          makeUpdateAcceptedResponse('1'),
          makeUpdateAcceptedResponse('3'),
          makeUpdateAcceptedResponse('7'),
          makeUpdateAcceptedResponse('8'),
          makeUpdateAcceptedResponse('6'),
          // LIFO executed order
          makeUpdateCompleteResponse('6', { handler: 'default', updateName: 'non-existant', args: [6] }),
          makeUpdateCompleteResponse('8', { handler: 'updateC', args: [8] }),
          makeUpdateCompleteResponse('7', { handler: 'updateB', args: [7] }),
          makeUpdateCompleteResponse('3', { handler: 'updateA', args: [3] }),
          makeUpdateCompleteResponse('1', { handler: 'default', updateName: 'non-existant', args: [1] }),
          makeUpdateCompleteResponse('4', { handler: 'updateC', args: [4] }),
          makeUpdateCompleteResponse('5', { handler: 'updateB', args: [5] }),
          makeUpdateCompleteResponse('2', { handler: 'updateA', args: [2] }),
          makeCompleteWorkflowExecution(),
        ]
        // [SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch]
      )
    );
  }
});
