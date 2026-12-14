import v8 from 'node:v8';
import vm from 'node:vm';
import { AsyncLocalStorage as AsyncLocalStorageOriginal } from 'node:async_hooks';
import assert from 'node:assert';
import { atob, btoa } from 'node:buffer';
import * as nodeUrl from 'node:url';
import { URL, URLSearchParams } from 'node:url';
import { TextDecoder, TextEncoder } from 'node:util';
import { SourceMapConsumer } from 'source-map';
import { cutoffStackTrace, IllegalStateError, convertDeploymentVersion } from '@temporalio/common';
import { suggestContinueAsNewReasonsFromProto } from '@temporalio/common/internal/internal-non-workflow';
import { tsToMs } from '@temporalio/common/lib/time';
import { coresdk } from '@temporalio/proto';
import type { SinkCall, StackTraceFileLocation } from '@temporalio/workflow';
import type * as internals from '@temporalio/workflow/internal/worker-interface';
import { type Activator, SdkFlags } from '@temporalio/workflow/internal';
import { UnhandledRejectionError } from '../errors';
import { isBun } from './bun';
import type { Workflow } from './interface';
import type { WorkflowBundleWithSourceMapAndFilename } from './workflow-worker-thread/input';

const unformattedStackTraceSymbol = Symbol('__temporal_unformatted_stack_trace');
type UnformattedStackTraceError = Error & { [unformattedStackTraceSymbol]?: true };

// Best effort to catch unhandled rejections from workflow code.
// We crash the thread if we cannot find the culprit.
export function setUnhandledRejectionHandler(getWorkflowByRunId: (runId: string) => BaseVMWorkflow | undefined): void {
  process.on('unhandledRejection', (err, promise) => {
    const activator = getActivator(promise);
    const runId = activator?.info?.runId;
    if (runId !== undefined) {
      const workflow = getWorkflowByRunId(runId);
      if (workflow !== undefined) {
        workflow.setUnhandledRejection(new UnhandledRejectionError(`Unhandled Promise rejection: ${err}`, err));
        return;
      }
    }

    console.error('An Unhandled Promise rejection could not be associated to a Workflow Run', { runId, error: err });
    throw new UnhandledRejectionError(
      `Unhandled Promise rejection for unknown Workflow Run id='${runId}': ${err}`,
      err
    );
  });
}

/**
 * Replace Node's generic VM timeout error with the TMPRL1101 deadlock diagnostic shared by all Temporal SDKs,
 * so that users can find and act on it. Other errors are returned unchanged.
 */
export function toDeadlockErrorIfVmTimeout(err: unknown, isolateExecutionTimeoutMs: number): unknown {
  if ((err as { code?: unknown } | null)?.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') return err;
  const timeoutError = err as Error;
  const deadlockError = new Error(
    `[TMPRL1101] Potential deadlock detected: workflow didn't yield within ${isolateExecutionTimeoutMs}ms ` +
      `(${timeoutError.message}). Workflow code must not block, busy-loop, or run long CPU-bound work ` +
      `without awaiting. See https://github.com/temporalio/rules/blob/main/rules/TMPRL1101.md`
  );
  // Reuse Node's stack so the failure recorded in history doesn't gain the worker's own frames.
  deadlockError.stack = timeoutError.stack?.replace(timeoutError.message, () => deadlockError.message);
  return deadlockError;
}

/**
 * Variant of {@link cutoffStackTrace} that works with FileLocation, keep this in sync with the original implementation
 */
function cutoffStructuredStackTrace(stackTrace: StackTraceFileLocation[]): void {
  stackTrace.shift();
  if (stackTrace[0]?.function_name === 'initAll' && stackTrace[0].file_path === 'node:internal/promise_hooks') {
    stackTrace.shift();
  }
  const idx = stackTrace.findIndex(({ function_name, file_path }) => {
    return (
      function_name &&
      file_path &&
      ((/^Activator\.\S+NextHandler$/.test(function_name) &&
        /.*[\\/]workflow[\\/](?:src|lib)[\\/]internals\.[jt]s$/.test(file_path)) ||
        (/Script\.runInContext/.test(function_name) && /^node:vm|vm\.js$/.test(file_path)))
    );
  });
  if (idx > -1) {
    stackTrace.splice(idx);
  }
}

function getActivator(promise: Promise<any>): Activator | undefined {
  // Access the global scope associated with the promise (unique per workflow - vm.context)
  // See for reference https://github.com/patriksimek/vm2/issues/32
  const ctor = promise.constructor.constructor;
  return ctor('return globalThis.__TEMPORAL_ACTIVATOR__')();
}

/**
 * Internal helper to format callsite "name" portion in stack trace
 */
function formatCallsiteName(callsite: NodeJS.CallSite): string | null {
  const typeName = callsite.getTypeName();
  const methodName = callsite.getMethodName();
  const functionName = callsite.getFunctionName();
  const isConstructor = callsite.isConstructor();

  return typeName && methodName
    ? `${typeName}.${methodName}`
    : isConstructor && functionName
      ? `new ${functionName}`
      : functionName;
}

/**
 * Inject global objects as well as console.[log|...] into a vm context.
 */
export function injectGlobals(context: vm.Context): void {
  const sandboxGlobalThis = context as typeof globalThis;

  const globals: Record<string, unknown> = {
    URL,
    URLSearchParams,
    assert,
    TextEncoder,
    TextDecoder,
    AbortController,
    atob,
    btoa,
  };
  // URLPattern is only available on Node 23.8+; leave it undefined in the sandbox on older versions.
  const URLPattern = (nodeUrl as { URLPattern?: unknown }).URLPattern;
  if (URLPattern !== undefined) {
    globals.URLPattern = URLPattern;
  }
  for (const [k, v] of Object.entries(globals)) {
    Object.defineProperty(sandboxGlobalThis, k, { value: v, writable: false, enumerable: true, configurable: false });
  }

  const consoleMethods = ['log', 'warn', 'error', 'info', 'debug'] as const;
  type ConsoleMethod = (typeof consoleMethods)[number];
  function makeConsoleFn(level: ConsoleMethod) {
    return function (...args: unknown[]) {
      if (sandboxGlobalThis.__TEMPORAL_ACTIVATOR__ === undefined) {
        // This should not happen in a normal execution environment, but this is
        // often handy while debugging the SDK, and costs nothing to keep around.
        console[level](`[not in workflow context]`, ...args);
      } else {
        const { info } = sandboxGlobalThis.__TEMPORAL_ACTIVATOR__!;
        if (info.unsafe.isReplayingHistoryEvents) return;
        console[level](`[${info.workflowType}(${info.workflowId})]`, ...args);
      }
    };
  }
  const consoleObject = Object.fromEntries(consoleMethods.map((level) => [level, makeConsoleFn(level)]));
  Object.defineProperty(sandboxGlobalThis, 'console', {
    value: consoleObject,
    writable: true,
    enumerable: false,
    configurable: true,
  });

  class AsyncLocalStorage extends AsyncLocalStorageOriginal<any> {
    constructor(private name: string = 'anonymous') {
      super();

      const activator = sandboxGlobalThis.__TEMPORAL_ACTIVATOR__;
      if (activator) {
        activator.workflowSandboxDestructors.push(this.disable.bind(this));
      } else {
        if (sandboxGlobalThis.__temporal_globalSandboxDestructors === undefined)
          Object.defineProperty(sandboxGlobalThis, '__temporal_globalSandboxDestructors', {
            value: [],
            writable: false,
            enumerable: false,
            configurable: false,
          });
        sandboxGlobalThis.__temporal_globalSandboxDestructors!.push(this.disable.bind(this));
      }
    }

    disable(): void {
      super.disable();
    }
  }
  Object.defineProperty(sandboxGlobalThis, 'AsyncLocalStorage', {
    value: AsyncLocalStorage,
    writable: false,
    enumerable: true,
    configurable: false,
  });

  vm.runInContext(
    `if (typeof Symbol.dispose !== 'symbol') Object.defineProperty(Symbol, 'dispose', { value: Symbol.for('nodejs.dispose'), writable: false, enumerable: false, configurable: false });
     if (typeof Symbol.asyncDispose !== 'symbol') Object.defineProperty(Symbol, 'asyncDispose', { value: Symbol.for('nodejs.asyncDispose'), writable: false, enumerable: false, configurable: false });`,
    context
  );
}

// Bun may accept a host hook but never call it for promises in a Workflow VM.
// Probe the same realm boundary and stack formatter once per Worker thread.
function canCaptureWorkflowStacks(): boolean {
  const initialized = new WeakSet<Promise<unknown>>();
  const settled = new WeakSet<Promise<unknown>>();
  const stop = v8.promiseHooks.createHook({
    init: (promise) => initialized.add(promise),
    settled: (promise) => settled.add(promise),
  });
  try {
    const { promise, error } = vm.runInNewContext('({ promise: Promise.resolve(), error: new Error() })') as {
      promise: Promise<void>;
      error: UnformattedStackTraceError;
    };
    error[unformattedStackTraceSymbol] = true;
    return initialized.has(promise) && settled.has(promise) && Array.isArray(error.stack);
  } finally {
    stop();
  }
}

/**
 * Global handlers for overriding stack trace preparation and promise hooks
 */
export class GlobalHandlers {
  currentStackTrace: StackTraceFileLocation[] | undefined = undefined;
  bundleFilenameToSourceMapConsumer = new Map<string, SourceMapConsumer>();
  origPrepareStackTrace = Error.prepareStackTrace;
  private stopPromiseHook = () => {};
  private readonly outerError = Error;
  promiseHookInstalled = false;
  installed = false;

  async addWorkflowBundle(workflowBundle: WorkflowBundleWithSourceMapAndFilename): Promise<void> {
    const { sourceMap } = workflowBundle;
    // source-map >= 0.7.5 percent-encodes the source paths it returns. Escaping `%` first makes
    // `decodeURIComponent` an exact inverse, so a path is reported as written on every version.
    const sourceMapConsumer = await new SourceMapConsumer({
      ...sourceMap,
      sources: sourceMap.sources.map((source) => source.replaceAll('%', '%25')),
    });
    this.bundleFilenameToSourceMapConsumer.set(workflowBundle.filename, sourceMapConsumer);
  }

  removeWorkflowBundle(workflowBundle: WorkflowBundleWithSourceMapAndFilename): void {
    this.bundleFilenameToSourceMapConsumer.delete(workflowBundle.filename);
  }

  /**
   * Set the global hooks, this method is idempotent
   */
  install(): void {
    if (!this.installed) {
      this.overridePrepareStackTrace();
      this.setPromiseHook();
      this.installed = true;
    }
  }

  /**
   * Unset all installed global hooks
   *
   * This method is not called anywhere since we typically install the hooks in a separate thread which is cleaned up
   * after worker shutdown. Is debug mode we don't clean these up but that should be insignificant.
   */
  uninstall(): void {
    this.stopPromiseHook();
    this.promiseHookInstalled = false;
    Error.prepareStackTrace = this.origPrepareStackTrace;
    this.installed = false;
  }

  private overridePrepareStackTrace(): void {
    // V8 permits arbitrary return values here; only our marked captures receive raw call sites.
    // See https://v8.dev/docs/stack-trace-api#customizing-stack-traces.
    Error.prepareStackTrace = (err, stackTraces) => {
      if ((err as UnformattedStackTraceError)[unformattedStackTraceSymbol]) {
        return stackTraces as unknown as string;
      }
      if (this.origPrepareStackTrace && err instanceof this.outerError) {
        return this.origPrepareStackTrace(err, stackTraces);
      }
      return this.formatStackTrace(err, stackTraces);
    };
  }

  private formatStackTrace(err: Error, stackTraces: NodeJS.CallSite[]): string {
    // Collect structured locations alongside the formatted stack for promise diagnostics.
    this.currentStackTrace = [];
    const converted = stackTraces.map((callsite) => {
      const line = callsite.getLineNumber();
      const column = callsite.getColumnNumber();
      const filename = callsite.getFileName();
      const sourceMapConsumer = filename && this.bundleFilenameToSourceMapConsumer.get(filename);
      if (sourceMapConsumer && line && column) {
        const pos = sourceMapConsumer.originalPositionFor({ line, column });
        const source = pos.source === null ? null : decodeURIComponent(pos.source);

        const name = pos.name || formatCallsiteName(callsite);
        this.currentStackTrace?.push({
          file_path: source ?? undefined,
          function_name: name ?? undefined,
          line: pos.line ?? undefined,
          column: pos.column ?? undefined,
          internal_code: false,
        });

        return name
          ? `    at ${name} (${source}:${pos.line}:${pos.column})`
          : `    at ${source}:${pos.line}:${pos.column}`;
      } else {
        const name = formatCallsiteName(callsite);

        this.currentStackTrace?.push({
          file_path: filename ?? undefined,
          function_name: name ?? undefined,
          line: line ?? undefined,
          column: column ?? undefined,
          internal_code: false,
        });
        return `    at ${callsite}`;
      }
    });
    return `${err}\n${converted.join('\n')}`;
  }

  private setPromiseHook(): void {
    // Track Promise aggregators like `race` and `all` to link their internally created promises
    let currentAggregation: Promise<unknown> | undefined = undefined;

    // This also is set globally for the isolate (worker thread), which is insignificant unless the worker is run in debug mode
    try {
      if (isBun && !canCaptureWorkflowStacks()) {
        console.warn('Disabling stack traces because the runtime cannot capture stacks in a Workflow VM.');
        return;
      }
      this.stopPromiseHook = v8.promiseHooks.createHook({
        init: (promise: Promise<unknown>, parent: Promise<unknown>) => {
          // Only run in workflow context
          const activator = getActivator(promise);
          if (!activator) return;
          const store = activator.promiseStackStore;
          // TODO: hide this somehow: defineProperty + symbol
          (promise as any).runId = activator.info.runId;
          const fn = promise.constructor.constructor;
          const errorLookup = fn('return globalThis.Error') as () => ErrorConstructor;
          const captured = new (errorLookup())() as UnformattedStackTraceError;
          captured[unformattedStackTraceSymbol] = true;
          const raw = captured.stack as unknown as NodeJS.CallSite[];
          if (!Array.isArray(raw)) return;
          let resolved: { formatted: string; structured: StackTraceFileLocation[] } | undefined;
          const resolve = () => {
            if (!resolved) {
              const formatted = cutoffStackTrace(
                this.formatStackTrace(captured, raw).replace(
                  /^Error\n\s*at [^\n]+\n(\s*at initAll \(node:internal\/promise_hooks:\d+:\d+\)\n)?/,
                  ''
                )
              );
              const structured = this.currentStackTrace ?? [];
              cutoffStructuredStackTrace(structured);
              resolved = { formatted, structured };
            }
            return resolved;
          };
          let stackTrace = {
            get formatted() {
              return resolve().formatted;
            },
            get structured() {
              return resolve().structured;
            },
          };
          let frameIndex = 1;
          if (
            raw[frameIndex]?.getFunctionName() === 'initAll' &&
            raw[frameIndex]?.getFileName() === 'node:internal/promise_hooks'
          )
            frameIndex++;
          const first = raw[frameIndex];
          const second = raw[frameIndex + 1];
          const isAggregation = (callsite: NodeJS.CallSite | undefined) =>
            callsite?.getFileName() === null &&
            /^(Function|Promise)\.(race|all|allSettled|any)$/.test(formatCallsiteName(callsite) ?? '');
          if (
            currentAggregation &&
            first?.getFileName() === null &&
            formatCallsiteName(first) === 'Promise.then' &&
            isAggregation(second)
          ) {
            // Skip internal promises created by the aggregator and link directly.
            promise = currentAggregation;
            stackTrace = store.promiseToStack.get(currentAggregation) ?? stackTrace;
          } else if (isAggregation(first)) {
            currentAggregation = promise;
          } else {
            currentAggregation = undefined;
          }
          // This is weird but apparently it happens
          if (promise === parent) {
            return;
          }

          store.promiseToStack.set(promise, stackTrace);
          // In case of Promise.race and friends we might have multiple "parents"
          const parents = store.childToParent.get(promise) ?? new Set();
          if (parent) {
            parents.add(parent);
          }
          store.childToParent.set(promise, parents);
        },
        settled(promise: Promise<unknown>) {
          // Only run in workflow context
          const store = getActivator(promise)?.promiseStackStore;
          if (!store) return;
          store.childToParent.delete(promise);
          store.promiseToStack.delete(promise);
        },
      }) as () => void;
      this.promiseHookInstalled = true;
    } catch (_) {
      // v8.promiseHooks.createHook is not available in bun and Node.js < 16.14.0.
      // That's ok, collecting stack trace is an optional feature anyway.
      //
      // FIXME: This should be sent to logs, not the console… but we don't have access to it here.
      console.warn('v8.promiseHooks.createHook is not available; stack trace collection will be disabled.');
    }
  }
}

export const globalHandlers = new GlobalHandlers();

export type WorkflowModule = typeof internals;

/**
 * A Workflow implementation using Node.js' built-in `vm` module.
 */
export abstract class BaseVMWorkflow implements Workflow {
  unhandledRejection: unknown;

  constructor(
    readonly runId: string,
    protected context: vm.Context | undefined,
    protected activator: Activator,
    readonly workflowModule: WorkflowModule
  ) {}

  /**
   * Send request to the Workflow runtime's worker-interface
   */
  async getAndResetSinkCalls(): Promise<SinkCall[]> {
    return this.activator.getAndResetSinkCalls();
  }

  /**
   * Send request to the Workflow runtime's worker-interface
   */
  public async activate(
    activation: coresdk.workflow_activation.IWorkflowActivation
  ): Promise<coresdk.workflow_completion.IWorkflowActivationCompletion> {
    try {
      if (this.context === undefined) throw new IllegalStateError('Workflow isolate context uninitialized');
      if (!activation.jobs) throw new TypeError('Expected workflow activation jobs to be defined');

      // Queries are particular in many ways, and Core guarantees that a single activation will not
      // contain both queries and other jobs. So let's handle them separately.
      const [queries, nonQueries] = partition(activation.jobs, ({ queryWorkflow }) => queryWorkflow != null);
      if (queries.length > 0) {
        if (nonQueries.length > 0) throw new TypeError('Got both queries and other jobs in a single activation');
        return this.activateQueries(activation);
      }

      // Update the activator's state in preparation for a non-query activation.
      // This is done early, so that we can then rely on the activator while processing the activation.
      if (activation.timestamp == null)
        throw new TypeError('Expected activation.timestamp to be set for non-query activation');
      this.activator.now = tsToMs(activation.timestamp);
      // Updates can only change state once accepted, which is recorded when that happens
      this.activator.checkConditions = activation.jobs.some(({ doUpdate }) => doUpdate == null);
      this.activator.mutateWorkflowInfo((info) => ({
        ...info,
        historyLength: activation.historyLength as number,
        // Exact truncation for multi-petabyte histories
        // historySize === 0 means WFT was generated by pre-1.20.0 server, and the history size is unknown
        historySize: activation.historySizeBytes?.toNumber() ?? 0,
        continueAsNewSuggested: activation.continueAsNewSuggested ?? false,
        targetWorkerDeploymentVersionChanged: activation.targetWorkerDeploymentVersionChanged ?? false,
        suggestedContinueAsNewReasons: suggestContinueAsNewReasonsFromProto(activation.suggestContinueAsNewReasons),
        currentBuildId: activation.deploymentVersionForCurrentTask?.buildId ?? '',
        currentDeploymentVersion: convertDeploymentVersion(activation.deploymentVersionForCurrentTask),
        unsafe: {
          ...info.unsafe,
          isReplaying: activation.isReplaying ?? false,
          isReplayingHistoryEvents: activation.isReplaying ?? false,
        },
      }));
      this.activator.addKnownFlags(activation.availableInternalFlags ?? []);
      if (activation.lastSdkVersion) this.activator.sdkVersion = activation.lastSdkVersion;

      // Initialization of the workflow must happen before anything else. Yet, keep the init job in
      // place in the list as we'll use it as a marker to know when to start the workflow function.
      const initWorkflowJob = activation.jobs.find((job) => job.initializeWorkflow != null)?.initializeWorkflow;
      if (initWorkflowJob) {
        this.workflowModule.initialize(initWorkflowJob);
      }

      const hasSignals = activation.jobs.some(({ signalWorkflow }) => signalWorkflow != null);
      const doSingleBatch = !hasSignals || this.activator.hasFlag(SdkFlags.ProcessWorkflowActivationJobsAsSingleBatch);

      const [patches, nonPatches] = partition(activation.jobs, ({ notifyHasPatch }) => notifyHasPatch != null);
      for (const { notifyHasPatch } of patches) {
        if (notifyHasPatch == null) throw new TypeError('Expected notifyHasPatch to be set');
        this.activator.notifyHasPatch(notifyHasPatch);
      }

      if (doSingleBatch) {
        // updateRandomSeed requires the same special handling as patches (before anything else, and don't
        // unblock conditions after each job). Unfortunately, prior to ProcessWorkflowActivationJobsAsSingleBatch,
        // they were handled as regular jobs, making it unsafe to properly handle that job above, with patches.
        const [updateRandomSeed, rest] = partition(nonPatches, ({ updateRandomSeed }) => updateRandomSeed != null);
        if (updateRandomSeed.length > 0)
          this.activator.updateRandomSeed(updateRandomSeed[updateRandomSeed.length - 1]!.updateRandomSeed!);
        this.workflowModule.activate(
          coresdk.workflow_activation.WorkflowActivation.fromObject({ ...activation, jobs: rest })
        );
        this.tryUnblockConditionsAndMicrotasks();
      } else {
        const [signals, nonSignals] = partition(
          nonPatches,
          // Move signals to a first batch; all the rest goes in a second batch.
          ({ signalWorkflow }) => signalWorkflow != null
        );

        // Loop and invoke each batch, waiting for microtasks to complete after each batch.
        let batchIndex = 0;
        for (const jobs of [signals, nonSignals]) {
          if (jobs.length === 0) continue;
          this.workflowModule.activate(
            coresdk.workflow_activation.WorkflowActivation.fromObject({ ...activation, jobs }),
            batchIndex++
          );
          this.tryUnblockConditionsAndMicrotasks();
        }
      }

      const completion = this.workflowModule.concludeActivation();

      // Give unhandledRejection handler a chance to be triggered.
      await new Promise(setImmediate);
      if (this.unhandledRejection) throw this.unhandledRejection;

      return completion;
    } catch (err) {
      return {
        runId: this.activator.info.runId,
        // FIXME: Calling `activator.errorToFailure()` directly from outside the VM is unsafe, as it
        // depends on the `failureConverter` and `payloadConverter`, which may be customized and
        // therefore aren't guaranteed not to access `global` or to cause scheduling microtasks.
        // Admitingly, the risk is very low, so we're leaving it as is for now.
        failed: { failure: this.activator.errorToFailure(err) },
      };
    }
  }

  private async activateQueries(
    activation: coresdk.workflow_activation.IWorkflowActivation
  ): Promise<coresdk.workflow_completion.IWorkflowActivationCompletion> {
    this.activator.mutateWorkflowInfo((info) => ({
      ...info,
      unsafe: {
        ...info.unsafe,
        isReplaying: true,
        // Queries are live read-only operations, not replay of history events
        isReplayingHistoryEvents: false,
      },
    }));
    this.workflowModule.activate(activation);
    const completion = this.workflowModule.concludeActivation();
    return completion;
  }

  /**
   * If called (by an external unhandledRejection handler), activations will fail with provided error.
   */
  public setUnhandledRejection(err: unknown): void {
    if (this.activator) {
      // This is very unlikely to make a difference, as unhandled rejections should be reported
      // on the next macro task of the outer execution context (i.e. not inside the VM), at which
      // point we are done handling the workflow activation anyway. But just in case, copying the
      // error to the activator will ensure that any attempt to make progress in the workflow
      // VM will immediately fail.
      this.activator.workflowTaskError = err;
    }
    this.unhandledRejection = err;
  }

  /**
   * Call into the Workflow context to attempt to unblock any blocked conditions and microtasks.
   *
   * This is performed in a loop, going in and out of the VM, allowing microtasks to be processed
   * between each iteration of the outer loop, until there are no more conditions to unblock.
   */
  protected tryUnblockConditionsAndMicrotasks(): void {
    for (;;) {
      const numUnblocked = this.workflowModule.tryUnblockConditions();
      if (numUnblocked === 0) break;
    }
  }

  /**
   * Do not use this Workflow instance after this method has been called.
   */
  public abstract dispose(): Promise<void>;
}

function partition<T>(arr: T[], predicate: (x: T) => boolean): [T[], T[]] {
  const truthy = Array<T>();
  const falsy = Array<T>();
  arr.forEach((v) => (predicate(v) ? truthy : falsy).push(v));
  return [truthy, falsy];
}
