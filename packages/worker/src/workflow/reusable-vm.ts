import vm from 'node:vm';
import type { Activator } from '@temporalio/workflow/internal';
import type * as internals from '@temporalio/workflow/internal/worker-interface';
import { IllegalStateError } from '@temporalio/common';
import { native } from '@temporalio/core-bridge';
import type { Workflow, WorkflowCreateOptions, WorkflowCreator } from './interface';
import type { WorkflowBundleWithSourceMapAndFilename } from './workflow-worker-thread/input';
import {
  BaseVMWorkflow,
  globalHandlers,
  injectGlobals,
  setUnhandledRejectionHandler,
  toDeadlockErrorIfVmTimeout,
} from './vm-shared';
import { isBun } from './bun';
import type { WorkflowPatchActivationCallback } from './patch-activation-callback';

interface BagHolder {
  bag: any;
}

const callIntoVmScript = new vm.Script(`__TEMPORAL_CALL_INTO_SCOPE()`);
const preloadModulesScript = new vm.Script(`__TEMPORAL__.preloadModules?.()`);
const failedToDrainErrorMessage = 'Tried to use a retired V8 context after its microtask drain failed';

function generateCallIntoScopeScript(): string {
  return `{
    const __TEMPORAL_CALL_INTO_SCOPE = () => {
      const [holder, fn, args] = globalThis.__temporal_args;
      delete globalThis.__temporal_args;

      if (globalThis.__TEMPORAL_BAG_HOLDER__ !== holder) {
        if (globalThis.__TEMPORAL_BAG_HOLDER__ !== undefined) {
          globalThis.__TEMPORAL_BAG_HOLDER__.bag = Object.getOwnPropertyDescriptors(globalThis);
        }

        const toBeDeleted = new Set(Reflect.ownKeys(globalThis));

        for (const prop of Reflect.ownKeys(holder.bag)) {
          if (holder.bag[prop].value !== globalThis[prop]) {
            Object.defineProperty(globalThis, prop, holder.bag[prop]);
          }
          toBeDeleted.delete(prop);
        }

        for (const prop of toBeDeleted) {
          delete globalThis[prop];
        }

        globalThis.__TEMPORAL_BAG_HOLDER__ = holder;
      }

      return __TEMPORAL__.api[fn](...args);
    };
    Object.defineProperty(globalThis, '__TEMPORAL_CALL_INTO_SCOPE', {
      value: __TEMPORAL_CALL_INTO_SCOPE, writable: false, enumerable: false, configurable: false
    });
  }`;
}

/**
 * Bun has inconsistent handling of numeric properties on the VM-context.
 * Writes and deletes from inside the VM global do not update the VM context.
 *
 * To work around this we replace the `globalThis` value exposed inside the VM with a proxy.
 * For numeric keys, route Object field operations to a special "numeric" properties object.
 * Non-numeric keys pass through.
 */
function generateBunNumericGlobalPropertiesWorkaroundScript(): string {
  return `{
    const __TEMPORAL_IS_NUMERIC_KEY = (key) => {
      if (typeof key !== 'string') return false;
      const num = Number(key);
      return Number.isInteger(num) && num >= 0 && String(num) === key;
    };

    const __TEMPORAL_NUMERIC_PROPERTIES = Object.create(null);
    const __TEMPORAL_REAL_GLOBAL = globalThis;
    __TEMPORAL_REAL_GLOBAL.globalThis = new Proxy(__TEMPORAL_REAL_GLOBAL, {
      get: (target, prop, receiver) => __TEMPORAL_IS_NUMERIC_KEY(prop)
        ? Reflect.get(__TEMPORAL_NUMERIC_PROPERTIES, prop)
        : Reflect.get(target, prop, receiver),
      set: (target, prop, value, receiver) => __TEMPORAL_IS_NUMERIC_KEY(prop)
        ? Reflect.set(__TEMPORAL_NUMERIC_PROPERTIES, prop, value)
        : Reflect.set(target, prop, value, receiver),
      deleteProperty: (target, prop) => __TEMPORAL_IS_NUMERIC_KEY(prop)
        ? Reflect.deleteProperty(__TEMPORAL_NUMERIC_PROPERTIES, prop)
        : Reflect.deleteProperty(target, prop),
      defineProperty: (target, prop, descriptor) => __TEMPORAL_IS_NUMERIC_KEY(prop)
        ? Reflect.defineProperty(__TEMPORAL_NUMERIC_PROPERTIES, prop, descriptor)
        : Reflect.defineProperty(target, prop, descriptor),
      getOwnPropertyDescriptor: (target, prop) => __TEMPORAL_IS_NUMERIC_KEY(prop)
        ? Reflect.getOwnPropertyDescriptor(__TEMPORAL_NUMERIC_PROPERTIES, prop)
        : Reflect.getOwnPropertyDescriptor(target, prop),
      has: (target, prop) => __TEMPORAL_IS_NUMERIC_KEY(prop)
        ? Reflect.has(__TEMPORAL_NUMERIC_PROPERTIES, prop)
        : Reflect.has(target, prop),
      ownKeys: (target) => [
        ...Reflect.ownKeys(target).filter((prop) => !__TEMPORAL_IS_NUMERIC_KEY(prop)),
        ...Reflect.ownKeys(__TEMPORAL_NUMERIC_PROPERTIES),
      ],
    });
  }`;
}

/**
 * A WorkflowCreator that creates VMWorkflows in the current isolate
 */
export class ReusableVMWorkflowCreator implements WorkflowCreator {
  /**
   * TODO(bergundy): Get rid of this static state somehow
   */
  private static unhandledRejectionHandlerHasBeenSet = false;
  static workflowByRunId = new Map<string, ReusableVMWorkflow>();

  /**
   * Optional context - this attribute is deleted upon on {@link destroy}
   *
   * Use the {@link context} getter instead
   */
  private _context?: vm.Context & typeof globalThis;
  private pristineObj?: object;
  private readonly retiredContexts = new Set<vm.Context>();
  private readonly failedToDrainContexts = new Set<vm.Context>();
  private readonly activeWorkflowsByContext = new Map<vm.Context, number>();

  constructor(
    protected readonly script: vm.Script,
    protected readonly workflowBundle: WorkflowBundleWithSourceMapAndFilename,
    protected readonly isolateExecutionTimeoutMs: number,
    /** Known activity names registered on the executing worker */
    protected readonly registeredActivityNames: Set<string>,
    protected readonly patchActivationCallback?: WorkflowPatchActivationCallback
  ) {
    if (!ReusableVMWorkflowCreator.unhandledRejectionHandlerHasBeenSet) {
      setUnhandledRejectionHandler((runId) => ReusableVMWorkflowCreator.workflowByRunId.get(runId));
      ReusableVMWorkflowCreator.unhandledRejectionHandlerHasBeenSet = true;
    }

    this.initializeContext();
  }

  private initializeContext(): void {
    const { script, isolateExecutionTimeoutMs } = this;
    this._context = vm.createContext({}, { microtaskMode: 'afterEvaluate' }) as vm.Context & typeof globalThis;
    if (isBun) {
      vm.runInContext(generateBunNumericGlobalPropertiesWorkaroundScript(), this._context, {
        timeout: isolateExecutionTimeoutMs,
        displayErrors: true,
      });
    }
    vm.runInContext(generateCallIntoScopeScript(), this._context, {
      timeout: isolateExecutionTimeoutMs,
      displayErrors: true,
    });

    const context = this.context;
    const sharedModules = new Map<string | symbol, any>();
    const __webpack_module_cache__ = new Proxy(
      {},
      {
        get: (_, p: string) => {
          // Try the shared modules first
          const sharedModule = sharedModules.get(p);
          if (sharedModule) {
            return sharedModule;
          }
          const moduleCache = context.__TEMPORAL_ACTIVATOR__?.moduleCache;
          return moduleCache?.get(p);
        },
        set: (_, p: string, val) => {
          const moduleCache = context.__TEMPORAL_ACTIVATOR__?.moduleCache;
          if (moduleCache != null) {
            moduleCache.set(p, val);
          } else {
            // Workflow has not yet been loaded, share the module
            sharedModules.set(p, val);
          }
          return true;
        },
      }
    );
    Object.defineProperty(this._context, '__webpack_module_cache__', {
      value: __webpack_module_cache__,
      writable: false,
      enumerable: false,
      configurable: false,
    });

    this.injectGlobals(this._context);

    script.runInContext(this.context);
    // Preload selected modules before any workflow activator exists so they land in the shared cache.
    preloadModulesScript.runInContext(this.context, {
      timeout: isolateExecutionTimeoutMs,
      displayErrors: true,
    });

    // The V8 context is really composed of two distinct objects: the 'this._context' object on the outside, and another
    // internal object to which we only have access from the inside, which defines the built-in global properties.
    // Node makes some attempt at keeping the two in sync, but it's not perfect. To avoid various inconsistencies,
    // we capture the global variables from the inside of the V8 context.
    this.pristineObj = vm.runInContext(`Object.getOwnPropertyDescriptors(globalThis)`, this.context);

    for (const k of [
      ...Object.getOwnPropertyNames(this.pristineObj),
      ...Object.getOwnPropertySymbols(this.pristineObj),
    ]) {
      if (k !== 'globalThis' && k !== '__temporal_globalSandboxDestructors') {
        const v: PropertyDescriptor = (this.pristineObj as any)[k];
        v.value = deepFreeze(v.value);
      }
    }

    for (const v of sharedModules.values()) deepFreeze(v);
  }

  protected get context(): vm.Context & typeof globalThis {
    const { _context } = this;
    if (_context == null) {
      throw new IllegalStateError('Tried to use v8 context after Workflow creator was destroyed');
    }
    return _context;
  }

  /**
   * Inject global objects as well as console.[log|...] into a vm context.
   *
   * Overridable for test purposes.
   */
  protected injectGlobals(context: vm.Context): void {
    injectGlobals(context);
  }

  /**
   * Create a workflow with given options
   */
  async createWorkflow(options: WorkflowCreateOptions): Promise<Workflow> {
    const context = this.context;
    const holder: BagHolder = { bag: this.pristineObj! };
    const { isolateExecutionTimeoutMs } = this;
    const initializeContext = this.initializeContext.bind(this);
    const { retiredContexts, failedToDrainContexts, activeWorkflowsByContext } = this;

    const workflowModule: WorkflowModule = new Proxy(
      {},
      {
        get(_: any, fn: string) {
          return (...args: any[]) => {
            if (failedToDrainContexts.has(context) && fn !== 'dispose') {
              throw new IllegalStateError(failedToDrainErrorMessage);
            }
            // By the time we get out of this call, all microtasks will have been executed
            context.__temporal_args = [holder, fn, args];
            try {
              return callIntoVmScript.runInContext(context, {
                timeout: isolateExecutionTimeoutMs,
                displayErrors: true,
              });
            } catch (err) {
              if ((err as { code?: unknown } | null)?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
                retiredContexts.add(context);
                // Recreate the context so stale work cannot run under a new activator.
                initializeContext();
                try {
                  // Drain leftover microtasks under the aborted workflow's own activator.
                  context.__temporal_args = [holder, 'evaluate', ['']];
                  callIntoVmScript.runInContext(context, {
                    timeout: isolateExecutionTimeoutMs,
                    displayErrors: true,
                  });
                } catch {
                  failedToDrainContexts.add(context);
                }
              }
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
      stackTracesEnabled: globalHandlers.promiseHookInstalled,
      patchActivationCallback: this.patchActivationCallback,
    });
    const activator = context.__TEMPORAL_ACTIVATOR__!;
    const onDisposed = () => {
      ReusableVMWorkflowCreator.workflowByRunId.delete(options.info.runId);
      const remaining = (activeWorkflowsByContext.get(context) ?? 1) - 1;
      if (remaining > 0) {
        activeWorkflowsByContext.set(context, remaining);
        return;
      }
      activeWorkflowsByContext.delete(context);
      if (retiredContexts.delete(context)) {
        failedToDrainContexts.delete(context);
        vm.runInContext(`__TEMPORAL__.api.destroy()`, context);
      }
    };
    const newVM = new ReusableVMWorkflow(options.info.runId, context, activator, workflowModule, onDisposed);
    activeWorkflowsByContext.set(context, (activeWorkflowsByContext.get(context) ?? 0) + 1);
    ReusableVMWorkflowCreator.workflowByRunId.set(options.info.runId, newVM);
    return newVM;
  }

  /**
   * Create a new instance, pre-compile scripts from given code.
   *
   * This method is generic to support subclassing.
   */
  public static async create<T extends typeof ReusableVMWorkflowCreator>(
    this: T,
    workflowBundle: WorkflowBundleWithSourceMapAndFilename,
    isolateExecutionTimeoutMs: number,
    registeredActivityNames: Set<string>,
    patchActivationCallback?: WorkflowPatchActivationCallback
  ): Promise<InstanceType<T>> {
    const script = new vm.Script(workflowBundle.code, { filename: workflowBundle.filename });
    globalHandlers.install(); // Call is idempotent
    await globalHandlers.addWorkflowBundle(workflowBundle);
    return new this(
      script,
      workflowBundle,
      isolateExecutionTimeoutMs,
      registeredActivityNames,
      patchActivationCallback
    ) as InstanceType<T>;
  }

  /**
   * Cleanup the pre-compiled script
   */
  public async destroy(): Promise<void> {
    try {
      vm.runInContext(`__TEMPORAL__.api.destroy()`, this.context);
    } finally {
      globalHandlers.removeWorkflowBundle(this.workflowBundle);
      delete this._context;
    }
  }
}

type WorkflowModule = typeof internals;

/**
 * A Workflow implementation using Node.js' built-in `vm` module
 */
export class ReusableVMWorkflow extends BaseVMWorkflow {
  constructor(
    runId: string,
    context: vm.Context,
    activator: Activator,
    workflowModule: WorkflowModule,
    private readonly onDisposed: () => void
  ) {
    super(runId, context, activator, workflowModule);
  }

  public async dispose(): Promise<void> {
    await new Promise(setImmediate);
    try {
      // Drain pending microtasks before disposing the activator.
      this.workflowModule.evaluate('');
    } catch (err) {
      if ((err as Error).message !== failedToDrainErrorMessage) throw err;
    } finally {
      try {
        this.workflowModule.dispose();
      } finally {
        this.onDisposed();
      }
    }
  }
}

/**
 * Call `Object.freeze()` recursively on an object.
 *
 * Note that there are limits to this approach, as traversing using getOwnPropertyXxx doesn't allow
 * reaching variables defined in internal scopes. That notably means that Map and Set classes,
 * are not frozen. Similarly, private properties and variables defined in closures are unreachable
 * and will therefore not be frozen. It is simply impossible to cover all potential cases.
 *
 * We also do not attempt to visit the prototype chain, as this would make it much harder to load
 * polyfills, and it is extremely unlikely anyway that one would modify the prototype of a built-in
 * object in a way that would have undesirable consequences (i.e. a polyfill function may actually
 * leak to another workflow context, but it wouldn't carry anything Workflow specific).
 *
 * This implementation is based on https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Object/freeze.
 * Some implementatino decisions (e.g. freezing functions, not freezing prototypes, not handling Maps
 * and Sets, etc) are specific to the Reusable VM Workflow Sandbox use case, and may not be appropriate
 * for other use cases. For that reason, it is preferable to keep this function private to this module,
 * rather than exposing it as a reusable utility in the common package.
 */
function deepFreeze<T>(object: T, visited = new WeakSet<any>()): T {
  if (object == null || visited.has(object) || (typeof object !== 'object' && typeof object !== 'function'))
    return object;
  visited.add(object);
  if (Object.isFrozen(object)) return object;

  if (typeof object === 'object') {
    // Retrieve the property names defined on object
    const propNames = [...Object.getOwnPropertyNames(object), ...Object.getOwnPropertySymbols(object)];

    // Freeze properties before freezing self
    for (const name of propNames) {
      const value = (object as any)[name];

      if (value && (typeof value === 'object' || typeof value === 'function')) {
        try {
          deepFreeze(value, visited);
        } catch (_err) {
          // This is okay, for various reasons, some objects can't be frozen, e.g. Uint8Array.
        }
      }
    }
  }

  return Object.freeze(object);
}
