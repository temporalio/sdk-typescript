import vm from 'node:vm';
import { IllegalStateError } from '@temporalio/common';
import { native } from '@temporalio/core-bridge';
import type { Workflow, WorkflowCreateOptions, WorkflowCreator } from './interface';
import type { WorkflowBundleWithSourceMapAndFilename } from './workflow-worker-thread/input';
import type { WorkflowModule } from './vm-shared';
import {
  BaseVMWorkflow,
  globalHandlers,
  injectGlobals,
  setUnhandledRejectionHandler,
  toDeadlockErrorIfVmTimeout,
} from './vm-shared';
import type { WorkflowPatchActivationCallback } from './patch-activation-callback';

/**
 * A WorkflowCreator that creates VMWorkflows in the current isolate
 */
export class VMWorkflowCreator implements WorkflowCreator {
  private static unhandledRejectionHandlerHasBeenSet = false;
  static workflowByRunId = new Map<string, VMWorkflow>();

  script?: vm.Script;

  constructor(
    script: vm.Script,
    protected readonly workflowBundle: WorkflowBundleWithSourceMapAndFilename,
    protected readonly isolateExecutionTimeoutMs: number,
    protected readonly registeredActivityNames: Set<string>,
    protected readonly patchActivationCallback?: WorkflowPatchActivationCallback,
    protected readonly enableStackTraceQueries = false
  ) {
    if (!VMWorkflowCreator.unhandledRejectionHandlerHasBeenSet) {
      setUnhandledRejectionHandler((runId) => VMWorkflowCreator.workflowByRunId.get(runId));
      VMWorkflowCreator.unhandledRejectionHandlerHasBeenSet = true;
    }

    this.script = script;
    this.releasePromiseHook = enableStackTraceQueries ? globalHandlers.registerPromiseHook() : () => {};
  }

  private readonly releasePromiseHook: () => void;

  /**
   * Create a workflow with given options
   */
  async createWorkflow(options: WorkflowCreateOptions): Promise<Workflow> {
    const context = this.context;
    const { isolateExecutionTimeoutMs } = this;

    const workflowModule: WorkflowModule = new Proxy(
      {},
      {
        get(_: any, fn: string) {
          return (...args: any[]) => {
            // By the time we get out of this call, all microtasks will have been executed
            context.__temporal_args = args;
            try {
              return vm.runInContext(`__TEMPORAL__.api.${fn}(...__temporal_args)`, context, {
                timeout: isolateExecutionTimeoutMs,
                displayErrors: true,
              });
            } catch (err) {
              throw toDeadlockErrorIfVmTimeout(err, isolateExecutionTimeoutMs);
            }
          };
        },
      }
    );

    workflowModule.initRuntime({
      ...options,
      sourceMap: this.workflowBundle.sourceMap,
      getTimeOfDay: native.getTimeOfDay,
      registeredActivityNames: this.registeredActivityNames,
      stackTracesEnabled: this.enableStackTraceQueries && globalHandlers.promiseHookInstalled,
      patchActivationCallback: this.patchActivationCallback,
    });
    const activator = context.__TEMPORAL_ACTIVATOR__!;
    const newVM = new VMWorkflow(options.info.runId, context, activator, workflowModule);
    VMWorkflowCreator.workflowByRunId.set(options.info.runId, newVM);
    return newVM;
  }

  protected get context(): vm.Context & typeof globalThis {
    if (this.script === undefined) {
      throw new IllegalStateError('Isolate context provider was destroyed');
    }
    const context = vm.createContext({}, { microtaskMode: 'afterEvaluate' }) as vm.Context & typeof globalThis;
    this.injectGlobals(context);
    this.script.runInContext(context);
    return context;
  }

  /**
   * Inject global objects as well as console.[log|...] into a vm context.
   *
   * Overridable for test purposes.
   */
  protected injectGlobals(context: vm.Context): void {
    injectGlobals(context);
    context.__webpack_module_cache__ = {};
    // Object.defineProperty(context, '__webpack_module_cache__', {
    //   value: {},
    //   writable: false,
    //   enumerable: false,
    //   configurable: false,
    // });
  }

  /**
   * Create a new instance, pre-compile scripts from given code.
   *
   * This method is generic to support subclassing.
   */
  public static async create<T extends typeof VMWorkflowCreator>(
    this: T,
    workflowBundle: WorkflowBundleWithSourceMapAndFilename,
    isolateExecutionTimeoutMs: number,
    registeredActivityNames: Set<string>,
    patchActivationCallback?: WorkflowPatchActivationCallback,
    enableStackTraceQueries = false
  ): Promise<InstanceType<T>> {
    globalHandlers.install();
    await globalHandlers.addWorkflowBundle(workflowBundle);
    const script = new vm.Script(workflowBundle.code, { filename: workflowBundle.filename });
    return new this(
      script,
      workflowBundle,
      isolateExecutionTimeoutMs,
      registeredActivityNames,
      patchActivationCallback,
      enableStackTraceQueries
    ) as InstanceType<T>;
  }

  /**
   * Cleanup the pre-compiled script
   */
  public async destroy(): Promise<void> {
    globalHandlers.removeWorkflowBundle(this.workflowBundle);
    delete this.script;
    this.releasePromiseHook();
  }
}

/**
 * A Workflow implementation using Node.js' built-in `vm` module
 */
export class VMWorkflow extends BaseVMWorkflow {
  public async dispose(): Promise<void> {
    this.workflowModule.dispose();

    // This sandbox VM won't be reused, so we can destroy it now.
    this.workflowModule.destroy();

    VMWorkflowCreator.workflowByRunId.delete(this.runId);
    delete this.context;
  }
}
