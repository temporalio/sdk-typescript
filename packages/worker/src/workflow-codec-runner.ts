import type {
  ActivitySerializationContext,
  ExternalStorage,
  LoadedDataConverter,
  NexusSerializationContext,
  PayloadCodec,
  SerializationContext,
  StorageDriverTargetInfo,
  WorkflowSerializationContext,
} from '@temporalio/common';
import type { ContextDeriver, Decoded, Encoded, VisitOptions } from '@temporalio/common/internal/internal-non-workflow';
import {
  decode,
  encode,
  encodeExternalStorageReferences,
  encodesExternalStorageReferences,
  externalStorageReferenceDecodeVisitOptions,
  externalStorageReferenceEncodeVisitOptions,
  limit,
  visit,
  walkWorkflowActivation,
  walkWorkflowActivationCompletion,
} from '@temporalio/common/internal/internal-non-workflow';
import { nexusSerializationContextFromProto } from '@temporalio/common/internal/internal-workflow';
import { coresdk } from '@temporalio/proto';
import {
  decodeSystemNexusOutput,
  encodeSystemNexusInput,
  isSystemNexusEnvelope,
  transformEncodedSystemNexusEnvelope,
} from './system-nexus-operations';

/**
 * Maximum number of concurrent codec calls per activation or completion.
 */
const MAX_CONCURRENT_CODEC_OPERATIONS = 20;

/**
 * The context for a scheduled Nexus operation, kept on the runner from the ScheduleNexusOperation
 * command that creates it until the activation job that resolves it consumes it.
 */
type PendingNexusContext =
  | { kind: 'nexus'; context: NexusSerializationContext }
  | {
      kind: 'system-nexus';
      service: string;
      operation: string;
      context: SerializationContext;
      storageTarget?: StorageDriverTargetInfo;
    };

/**
 * Helper class for decoding Workflow activations and encoding Workflow completions.
 */
export class WorkflowCodecRunner {
  private readonly codecOperationLimit = limit(MAX_CONCURRENT_CODEC_OPERATIONS);

  private readonly pendingCompletionContexts = {
    activity: new Map<number, ActivitySerializationContext>(),
    childWorkflowStart: new Map<number, WorkflowSerializationContext>(),
    childWorkflowComplete: new Map<number, WorkflowSerializationContext>(),
    signalWorkflow: new Map<number, WorkflowSerializationContext>(),
    cancelWorkflow: new Map<number, WorkflowSerializationContext>(),
    nexusOperation: new Map<number, PendingNexusContext>(),
  };

  /**
   * Serialization context of the Nexus operation handler that started this Workflow, if any. The
   * Workflow's result and closing failure go back to the Nexus caller, which decodes them with it.
   */
  private nexusContext?: NexusSerializationContext;

  /**
   * Serialization contexts of Updates sent by a Nexus operation handler, keyed by protocol instance
   * ID because Updates have no sequence number. An Update's result and failure go back to the Nexus
   * caller, which decodes them with it. Kept until the response that finishes the Update is encoded.
   */
  private readonly nexusUpdateContexts = new Map<string, NexusSerializationContext>();

  /**
   * For each completion that {@link encodeCompletion} returned, the context it encoded each message's
   * payloads with. The pending contexts that selected them may have changed by the time the
   * completion's External Storage references are encoded.
   */
  private readonly completionContexts = new WeakMap<
    coresdk.workflow_completion.IWorkflowActivationCompletion,
    WeakMap<object, SerializationContext>
  >();

  constructor(
    private readonly codecs: PayloadCodec[],
    public readonly workflowContext: WorkflowSerializationContext,
    private readonly codecHeaders = false
  ) {}

  /** Returns the serialization context selected for a pending System Nexus operation. */
  public systemNexusOperationContext(
    seq: number | null | undefined
  ): WorkflowSerializationContext | ActivitySerializationContext | undefined {
    const entry = seq == null ? undefined : this.pendingCompletionContexts.nexusOperation.get(seq);
    if (entry?.kind !== 'system-nexus') return undefined;
    return entry.context.type === 'nexus' ? undefined : entry.context;
  }

  public systemNexusOperationStorageTarget(seq: number | null | undefined): StorageDriverTargetInfo | undefined {
    const entry = seq == null ? undefined : this.pendingCompletionContexts.nexusOperation.get(seq);
    return entry?.kind === 'system-nexus' ? entry.storageTarget : undefined;
  }

  /** Looks up a pending context, removing it when `take` is set because its command has resolved. */
  private pendingContext<TContext>(
    map: Map<number, TContext>,
    seq: number | null | undefined,
    take: boolean
  ): TContext | undefined {
    if (seq == null) return undefined;
    const context = map.get(seq);
    if (context !== undefined && take) {
      map.delete(seq);
    }
    return context;
  }

  /**
   * Derives the serialization context of each payload in an activation. When `take` is set, each
   * pending context is removed once its command resolves.
   */
  private activationContextDeriver(
    take: boolean,
    systemResultContexts: Map<number, SerializationContext>
  ): ContextDeriver<SerializationContext | undefined> {
    let previousRun:
      | {
          continuedFailure: coresdk.workflow_activation.IInitializeWorkflow['continuedFailure'];
          lastCompletionResult: coresdk.workflow_activation.IInitializeWorkflow['lastCompletionResult'];
          context: NexusSerializationContext;
        }
      | undefined;
    return (message, typeName, context) => {
      if (
        previousRun != null &&
        (message === previousRun.continuedFailure || message === previousRun.lastCompletionResult)
      ) {
        return previousRun.context;
      }
      switch (typeName) {
        case 'coresdk.workflow_activation.InitializeWorkflow': {
          const init = message as coresdk.workflow_activation.IInitializeWorkflow;
          const nexusContext = nexusSerializationContextFromProto(init.propagatedNexusSerializationContext);
          if (nexusContext != null) {
            previousRun = {
              continuedFailure: init.continuedFailure,
              lastCompletionResult: init.lastCompletionResult,
              context: nexusContext,
            };
          }
          return context;
        }
        case 'coresdk.workflow_activation.ResolveActivity':
          return this.pendingContext(
            this.pendingCompletionContexts.activity,
            (message as coresdk.workflow_activation.IResolveActivity).seq,
            take
          );
        case 'coresdk.workflow_activation.ResolveChildWorkflowExecution':
          return this.pendingContext(
            this.pendingCompletionContexts.childWorkflowComplete,
            (message as coresdk.workflow_activation.IResolveChildWorkflowExecution).seq,
            take
          );
        case 'coresdk.workflow_activation.ResolveChildWorkflowExecutionStart':
          return this.pendingContext(
            this.pendingCompletionContexts.childWorkflowStart,
            (message as coresdk.workflow_activation.IResolveChildWorkflowExecutionStart).seq,
            take
          );
        case 'coresdk.workflow_activation.ResolveSignalExternalWorkflow':
          return this.pendingContext(
            this.pendingCompletionContexts.signalWorkflow,
            (message as coresdk.workflow_activation.IResolveSignalExternalWorkflow).seq,
            take
          );
        case 'coresdk.workflow_activation.ResolveRequestCancelExternalWorkflow':
          return this.pendingContext(
            this.pendingCompletionContexts.cancelWorkflow,
            (message as coresdk.workflow_activation.IResolveRequestCancelExternalWorkflow).seq,
            take
          );
        case 'coresdk.workflow_activation.ResolveNexusOperationStart': {
          const start = message as coresdk.workflow_activation.IResolveNexusOperationStart;
          const seq = start.seq;
          if (seq == null) return context;
          const pending = this.pendingCompletionContexts.nexusOperation.get(seq);
          if (take && start.failed != null) {
            // A failed start is terminal: Core never sends a ResolveNexusOperation for it, so
            // release the pending context here rather than leaving it to a resolution that will
            // never arrive. Any other status only starts the operation, so the context is left
            // in place for its eventual resolution to consume.
            this.pendingCompletionContexts.nexusOperation.delete(seq);
          }
          return pending?.context ?? context;
        }
        case 'coresdk.workflow_activation.ResolveNexusOperation': {
          const seq = (message as coresdk.workflow_activation.IResolveNexusOperation).seq;
          return (
            (seq != null ? systemResultContexts.get(seq) : undefined) ??
            this.pendingContext(this.pendingCompletionContexts.nexusOperation, seq, take)?.context ??
            context
          );
        }
        default:
          return context;
      }
    };
  }

  /**
   * Decodes the activation's marked External Storage references in place, each with the context
   * {@link decodeActivation} decodes that payload with, without consuming any pending context.
   */
  public async decodeActivationReferences(
    activation: coresdk.workflow_activation.IWorkflowActivation,
    externalStorage: ExternalStorage | undefined
  ): Promise<void> {
    if (this.codecs.length === 0) return;
    await visit(
      activation,
      walkWorkflowActivation,
      externalStorageReferenceDecodeVisitOptions({
        externalStorage,
        codecs: this.codecs,
        deriveContext: this.activationContextDeriver(false, new Map()),
        initialContext: this.workflowContext,
      })
    );
  }

  private activityContext(
    command: coresdk.workflow_commands.IScheduleActivity | coresdk.workflow_commands.IScheduleLocalActivity,
    isLocal: boolean
  ): ActivitySerializationContext {
    return {
      type: 'activity',
      namespace: this.workflowContext.namespace,
      workflowId: this.workflowContext.workflowId,
      activityId: command.activityId || undefined,
      isLocal,
    };
  }

  /**
   * Ordinary (non-System) Nexus operations convert their payloads with the operation's own context.
   * System Nexus operations carry a context of their own, derived from the request they transport,
   * so `isSystemNexus` (decided once by the envelope marker, see `encodeCompletion`) excludes them.
   */
  private nexusOperationContext(
    command: coresdk.workflow_commands.IScheduleNexusOperation,
    isSystemNexus: boolean
  ): NexusSerializationContext | undefined {
    if (isSystemNexus) return undefined;
    return {
      type: 'nexus',
      endpoint: command.endpoint ?? '',
      service: command.service ?? '',
      operation: command.operation ?? '',
    };
  }

  private childWorkflowContext(
    command: coresdk.workflow_commands.IStartChildWorkflowExecution
  ): WorkflowSerializationContext | undefined {
    if (command.workflowId == null) return undefined;
    return {
      type: 'workflow',
      namespace: command.namespace || this.workflowContext.namespace,
      workflowId: command.workflowId,
    };
  }

  private externalWorkflowContext(
    command:
      | coresdk.workflow_commands.ISignalExternalWorkflowExecution
      | coresdk.workflow_commands.IRequestCancelExternalWorkflowExecution
  ): WorkflowSerializationContext | undefined {
    const workflowId =
      command.workflowExecution?.workflowId ?? ('childWorkflowId' in command ? command.childWorkflowId : undefined);
    if (workflowId == null) return undefined;
    return {
      type: 'workflow',
      namespace: command.workflowExecution?.namespace || this.workflowContext.namespace,
      workflowId,
    };
  }

  /**
   * Run codec.decode on the Payloads in the Activation message.
   */
  public async decodeActivation<T extends coresdk.workflow_activation.IWorkflowActivation>(
    activation: T
  ): Promise<Decoded<T>> {
    const decodedActivation = coresdk.workflow_activation.WorkflowActivation.fromObject(activation);
    const initializeWorkflow = decodedActivation.jobs?.find((job) => job.initializeWorkflow)?.initializeWorkflow;
    if (initializeWorkflow != null) {
      this.nexusContext = nexusSerializationContextFromProto(initializeWorkflow.propagatedNexusSerializationContext);
    }
    for (const job of decodedActivation.jobs ?? []) {
      const context = nexusSerializationContextFromProto(job.doUpdate?.propagatedNexusSerializationContext);
      if (context != null && job.doUpdate?.protocolInstanceId) {
        this.nexusUpdateContexts.set(job.doUpdate.protocolInstanceId, context);
      }
    }
    const systemOutputs: Array<{
      result: coresdk.nexus.INexusOperationResult;
      payload: import('@temporalio/common').Payload;
      info: Extract<PendingNexusContext, { kind: 'system-nexus' }>;
    }> = [];
    const systemResultContexts = new Map<number, SerializationContext>();
    for (const job of decodedActivation.jobs ?? []) {
      const resolve = job.resolveNexusOperation;
      const seq = resolve?.seq;
      const pending = seq == null ? undefined : this.pendingCompletionContexts.nexusOperation.get(seq);
      // Ordinary Nexus entries are left for the walk to consume; only System ones are taken here.
      const info = pending?.kind === 'system-nexus' ? pending : undefined;
      if (info != null && seq != null) {
        this.pendingCompletionContexts.nexusOperation.delete(seq);
        systemResultContexts.set(seq, info.context);
      }
      const payload = resolve?.result?.completed;
      if (resolve?.result != null && payload != null && info != null) {
        systemOutputs.push({ result: resolve.result, payload, info });
        resolve.result.completed = undefined;
      }
    }
    const visitorOptions: Omit<VisitOptions<SerializationContext | undefined>, 'initialContext'> = {
      transformPayload: async (payload, context) => (await decode(this.codecs, [payload], context))[0]!,
      transformPayloads: (payloads, context) => decode(this.codecs, payloads, context),
      skipHeaders: !this.codecHeaders,
      skipSearchAttributes: true,
      limit: this.codecOperationLimit,
      deriveContext: this.activationContextDeriver(true, systemResultContexts),
    };
    await visit<coresdk.workflow_activation.IWorkflowActivation, SerializationContext | undefined>(
      decodedActivation,
      walkWorkflowActivation,
      { ...visitorOptions, initialContext: this.workflowContext }
    );
    for (const output of systemOutputs) {
      output.result.completed = await decodeSystemNexusOutput(
        output.info.service,
        output.info.operation,
        output.payload,
        output.info.context,
        visitorOptions
      );
    }
    return decodedActivation as unknown as Decoded<T>;
  }

  /**
   * Run codec.encode on the Payloads inside the Completion message.
   */
  public async encodeCompletion(
    completion: coresdk.workflow_completion.IWorkflowActivationCompletion
  ): Promise<Encoded<coresdk.workflow_completion.IWorkflowActivationCompletion>> {
    const encodedCompletion: coresdk.workflow_completion.IWorkflowActivationCompletion =
      coresdk.workflow_completion.WorkflowActivationCompletion.toObject(
        coresdk.workflow_completion.WorkflowActivationCompletion.create(completion)
      );
    const systemInputs: Array<{
      command: coresdk.workflow_commands.IScheduleNexusOperation;
      payload: import('@temporalio/common').Payload;
    }> = [];
    for (const command of encodedCompletion.successful?.commands ?? []) {
      const schedule = command.scheduleNexusOperation;
      if (schedule?.input != null && isSystemNexusEnvelope(schedule.input)) {
        systemInputs.push({ command: schedule, payload: schedule.input });
        schedule.input = undefined;
      }
    }
    const isSystemNexus = (command: coresdk.workflow_commands.IScheduleNexusOperation): boolean =>
      systemInputs.some((input) => input.command === command);
    const finishedUpdates: string[] = [];
    const messageContexts = new WeakMap<object, SerializationContext>();
    const visitorOptions: Omit<VisitOptions<SerializationContext>, 'initialContext'> = {
      transformPayload: async (payload, context) => (await encode(this.codecs, [payload], context))[0]!,
      transformPayloads: (payloads, context) => encode(this.codecs, payloads, context),
      skipHeaders: !this.codecHeaders,
      skipSearchAttributes: true,
      limit: this.codecOperationLimit,
      deriveContext: recordingContexts(messageContexts, (message, typeName, context) => {
        if (typeName !== 'coresdk.workflow_commands.WorkflowCommand') {
          if (typeName === 'coresdk.workflow_commands.ScheduleActivity') {
            return this.activityContext(message as coresdk.workflow_commands.IScheduleActivity, false);
          }
          if (typeName === 'coresdk.workflow_commands.ScheduleLocalActivity') {
            return this.activityContext(message as coresdk.workflow_commands.IScheduleLocalActivity, true);
          }
          if (typeName === 'coresdk.workflow_commands.StartChildWorkflowExecution') {
            return (
              this.childWorkflowContext(message as coresdk.workflow_commands.IStartChildWorkflowExecution) ?? context
            );
          }
          if (typeName === 'coresdk.workflow_commands.ScheduleNexusOperation') {
            const schedule = message as coresdk.workflow_commands.IScheduleNexusOperation;
            return this.nexusOperationContext(schedule, isSystemNexus(schedule)) ?? context;
          }
          if (
            typeName === 'coresdk.workflow_commands.CancelWorkflowExecution' ||
            typeName === 'coresdk.workflow_commands.CompleteWorkflowExecution' ||
            typeName === 'coresdk.workflow_commands.FailWorkflowExecution'
          ) {
            return this.nexusContext ?? context;
          }
          if (typeName === 'coresdk.workflow_commands.UpdateResponse') {
            const response = message as coresdk.workflow_commands.IUpdateResponse;
            const updateContext = response.protocolInstanceId
              ? this.nexusUpdateContexts.get(response.protocolInstanceId)
              : undefined;
            if (updateContext != null && (response.completed != null || response.rejected != null)) {
              finishedUpdates.push(response.protocolInstanceId!);
            }
            return updateContext ?? context;
          }
          if (typeName === 'coresdk.workflow_commands.SignalExternalWorkflowExecution') {
            return (
              this.externalWorkflowContext(message as coresdk.workflow_commands.ISignalExternalWorkflowExecution) ??
              context
            );
          }
          return context;
        }

        const command = message as coresdk.workflow_commands.IWorkflowCommand;
        let userMetadataContext: SerializationContext = this.workflowContext;
        const scheduleActivity = command.scheduleActivity;
        if (scheduleActivity?.seq != null) {
          const activityContext = this.activityContext(scheduleActivity, false);
          this.pendingCompletionContexts.activity.set(scheduleActivity.seq, activityContext);
          userMetadataContext = activityContext;
        }
        const scheduleLocalActivity = command.scheduleLocalActivity;
        if (scheduleLocalActivity?.seq != null) {
          const activityContext = this.activityContext(scheduleLocalActivity, true);
          this.pendingCompletionContexts.activity.set(scheduleLocalActivity.seq, activityContext);
          userMetadataContext = activityContext;
        }
        const startChild = command.startChildWorkflowExecution;
        const childContext = startChild ? this.childWorkflowContext(startChild) : undefined;
        if (startChild?.seq != null && childContext) {
          this.pendingCompletionContexts.childWorkflowStart.set(startChild.seq, childContext);
          this.pendingCompletionContexts.childWorkflowComplete.set(startChild.seq, childContext);
          userMetadataContext = childContext;
        }
        const scheduleNexus = command.scheduleNexusOperation;
        const nexusContext = scheduleNexus
          ? this.nexusOperationContext(scheduleNexus, isSystemNexus(scheduleNexus))
          : undefined;
        if (scheduleNexus?.seq != null && nexusContext) {
          this.pendingCompletionContexts.nexusOperation.set(scheduleNexus.seq, {
            kind: 'nexus',
            context: nexusContext,
          });
        }
        const signal = command.signalExternalWorkflowExecution;
        const signalContext = signal ? this.externalWorkflowContext(signal) : undefined;
        if (signal?.seq != null && signalContext) {
          this.pendingCompletionContexts.signalWorkflow.set(signal.seq, signalContext);
        }
        const cancel = command.requestCancelExternalWorkflowExecution;
        const cancelContext = cancel ? this.externalWorkflowContext(cancel) : undefined;
        if (cancel?.seq != null && cancelContext) {
          this.pendingCompletionContexts.cancelWorkflow.set(cancel.seq, cancelContext);
        }
        return userMetadataContext;
      }),
    };
    await visit<coresdk.workflow_completion.IWorkflowActivationCompletion, SerializationContext>(
      encodedCompletion,
      walkWorkflowActivationCompletion,
      { ...visitorOptions, initialContext: this.workflowContext }
    );
    this.completionContexts.set(encodedCompletion, messageContexts);
    for (const protocolInstanceId of finishedUpdates) {
      this.nexusUpdateContexts.delete(protocolInstanceId);
    }
    for (const input of systemInputs) {
      const encoded = await encodeSystemNexusInput(
        input.command.service,
        input.command.operation,
        input.payload,
        this.workflowContext,
        visitorOptions
      );
      if (encoded == null) {
        input.command.input = input.payload;
        continue;
      }
      input.command.input = encoded.payload;
      if (input.command.seq != null) {
        this.pendingCompletionContexts.nexusOperation.set(input.command.seq, {
          kind: 'system-nexus',
          service: input.command.service!,
          operation: input.command.operation!,
          context: encoded.context ?? this.workflowContext,
          storageTarget: encoded.storageTarget,
        });
      }
    }
    return encodedCompletion as Encoded<coresdk.workflow_completion.IWorkflowActivationCompletion>;
  }

  /**
   * Returns the context that {@link encodeCompletion} encoded `message` of `completion` with. An
   * Update's pending context is dropped once its response is encoded, before the completion is stored.
   */
  public completionMessageContext(
    completion: coresdk.workflow_completion.IWorkflowActivationCompletion,
    message: object
  ): SerializationContext | undefined {
    return this.completionContexts.get(completion)?.get(message);
  }

  /**
   * Encodes the External Storage references that a store visit wrote into a completion returned by
   * {@link encodeCompletion}, each with the context its stored payload was encoded with. System
   * Nexus inputs are not visited; see {@link encodeSystemNexusInputReferences}.
   */
  public async encodeCompletionReferences(
    completion: coresdk.workflow_completion.IWorkflowActivationCompletion,
    dataConverter: Pick<LoadedDataConverter, 'externalStorage' | 'payloadCodecs'>
  ): Promise<void> {
    const messageContexts = this.completionContexts.get(completion);
    await encodeExternalStorageReferences(completion, walkWorkflowActivationCompletion, dataConverter, {
      initialContext: this.workflowContext,
      deriveContext: (message, _typeName, context) => messageContexts?.get(message) ?? context,
    });
  }

  /**
   * Encodes the External Storage references that a store visit wrote into the System Nexus input of
   * `command`, from a completion returned by {@link encodeCompletion}, with the context the input
   * was encoded with.
   */
  public async encodeSystemNexusInputReferences(
    command: coresdk.workflow_commands.IScheduleNexusOperation,
    dataConverter: Pick<LoadedDataConverter, 'externalStorage' | 'payloadCodecs'>
  ): Promise<void> {
    if (command.input == null || !encodesExternalStorageReferences(dataConverter.externalStorage)) return;
    const entry = command.seq == null ? undefined : this.pendingCompletionContexts.nexusOperation.get(command.seq);
    command.input = await transformEncodedSystemNexusEnvelope(
      command.service,
      command.operation,
      command.input,
      externalStorageReferenceEncodeVisitOptions({
        codecs: dataConverter.payloadCodecs,
        initialContext: entry?.kind === 'system-nexus' ? entry.context : this.workflowContext,
      })
    );
  }
}

function recordingContexts<Ctx>(
  contexts: WeakMap<object, Ctx>,
  deriveContext: ContextDeriver<Ctx>
): ContextDeriver<Ctx> {
  return (message, typeName, context) => {
    const derived = deriveContext(message, typeName, context);
    contexts.set(message, derived);
    return derived;
  };
}
