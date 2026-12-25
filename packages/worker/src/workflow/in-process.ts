import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediate } from 'node:timers/promises';
import { native } from '@temporalio/core-bridge';
import type { coresdk } from '@temporalio/proto';
import { type Activator, registerInProcessContext } from '@temporalio/workflow/internal';
import * as runtime from '@temporalio/workflow/internal/worker-interface';
import type { CompiledWorkerOptions } from '../worker-options';
import type { WorkflowCreateOptions, WorkflowCreator } from './interface';
import { BaseWorkflow } from './vm-shared';
import { invokePatchActivationCallback } from './patch-activation-callback';

const current = new AsyncLocalStorage<Activator>();
let initialized = false;

export class InProcessWorkflowCreator implements WorkflowCreator {
  constructor(
    private readonly registration: NonNullable<CompiledWorkerOptions['inProcessWorkflows']>,
    private readonly options: CompiledWorkerOptions
  ) {
    if (!initialized) {
      if (!process.getBuiltinModule) {
        throw new TypeError('inProcessWorkflows requires Node.js with process.getBuiltinModule');
      }
      registerInProcessContext(() => current.getStore());
      initialized = true;
    }
  }

  async createWorkflow(options: WorkflowCreateOptions): Promise<InProcessWorkflow> {
    const { loadedDataConverter, activities, patchActivationCallback } = this.options;
    const activator = runtime.createActivator({
      ...options,
      registeredActivityNames: new Set(activities.keys()),
      sourceMap: { version: 3, sources: [], names: [], mappings: '', file: '' },
      getTimeOfDay: native.getTimeOfDay,
      stackTracesEnabled: false,
      patchActivationCallback:
        patchActivationCallback && ((info, id) => invokePatchActivationCallback(patchActivationCallback, info, id)),
    });
    activator.payloadConverter = loadedDataConverter.payloadConverter;
    activator.failureConverter = loadedDataConverter.failureConverter;
    return current.run(activator, () => {
      activator.rethrowSynchronously = true;
      try {
        runtime.registerWorkflows(
          activator,
          () => this.registration.workflows,
          (this.registration.interceptors ?? []).map((interceptors) => ({ interceptors }))
        );
        return new InProcessWorkflow(options.info.runId, activator, runtime);
      } catch (err) {
        runtime.dispose();
        throw err;
      } finally {
        activator.rethrowSynchronously = false;
      }
    });
  }

  async destroy(): Promise<void> {}
}

class InProcessWorkflow extends BaseWorkflow {
  protected disposed = false;
  override async activate(activation: coresdk.workflow_activation.IWorkflowActivation) {
    return current.run(this.activator, async () => {
      this.activator.acceptingCommands = true;
      try {
        return await super.activate(activation);
      } finally {
        this.activator.acceptingCommands = false;
      }
    });
  }

  // Unlike vm.runInContext, calling a module directly does not drain microtasks.
  protected override async tryUnblockConditionsAndMicrotasks(): Promise<void> {
    do {
      await setImmediate();
    } while (runtime.tryUnblockConditions() > 0);
  }

  protected override async drainQueryMicrotasks(): Promise<void> {
    await setImmediate();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    current.run(this.activator, runtime.dispose);
  }
}
