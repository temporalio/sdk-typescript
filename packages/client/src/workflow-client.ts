import { randomUUID } from 'node:crypto';
import { status as grpcStatus } from '@grpc/grpc-js';
import type {
  BaseWorkflowHandle,
  HistoryAndWorkflowId,
  QueryDefinition,
  SignalDefinition,
  SignalTypeInfo,
  UpdateDefinition,
  WithWorkflowArgs,
  Workflow,
  WorkflowResultType,
  WorkflowIdConflictPolicy,
  NexusSerializationContext,
  SerializationContext,
  WorkflowSerializationContext,
  WorkflowTypeOptions,
  PayloadTypeInfo,
  OutputTypeInfo,
  TypeInfo,
  WorkflowQueryOptions,
  WorkflowSignalOptions,
} from '@temporalio/common';
import {
  CancelledFailure,
  compileRetryPolicy,
  RetryState,
  TerminatedFailure,
  TimeoutFailure,
  TimeoutType,
  WorkflowExecutionAlreadyStartedError,
  WorkflowNotFoundError,
  encodeWorkflowIdReusePolicy,
  decodeRetryState,
  encodeWorkflowIdConflictPolicy,
  compilePriority,
  extractWorkflowTypeAndConfig,
  ExternalStorageError,
} from '@temporalio/common';
import {
  decodeArrayFromPayloads,
  decodeFromPayloadsAtIndex,
  decodeExternalStorageReferences,
  decodeOptionalFailureToOptionalError,
  decodeOptionalSinglePayload,
  encodeExternalStorageReferences,
  encodeMapToPayloads,
  encodeToPayloadsWithContext,
  encodeUserMetadata,
  externalStorageRetrieveVisitOptions,
  externalStorageStoreVisitOptions,
  visit,
  walkDescribeWorkflowExecutionResponse,
  walkExecuteMultiOperationRequest,
  walkExecuteMultiOperationResponse,
  walkGetWorkflowExecutionHistoryResponse,
  walkListWorkflowExecutionsResponse,
  walkPollWorkflowExecutionUpdateResponse,
  walkQueryWorkflowRequest,
  walkQueryWorkflowResponse,
  walkSignalWithStartWorkflowExecutionRequest,
  walkSignalWorkflowExecutionRequest,
  walkStartWorkflowExecutionRequest,
  walkTerminateWorkflowExecutionRequest,
  walkUpdateWorkflowExecutionRequest,
  walkUpdateWorkflowExecutionResponse,
} from '@temporalio/common/internal/internal-non-workflow';
import type { History } from '@temporalio/common/proto-utils';
import {
  composeInterceptors,
  encodeUnifiedSearchAttributes,
  filterNullAndUndefined,
  nexusSerializationContextFromProto,
  SymbolBasedInstanceOfError,
  type Replace,
} from '@temporalio/common/internal/internal-workflow';
import { temporal } from '@temporalio/proto';
import {
  ServiceError,
  WorkflowContinuedAsNewError,
  WorkflowFailedError,
  WorkflowUpdateFailedError,
  WorkflowUpdateRPCTimeoutOrCancelledError,
  isGrpcServiceError,
} from './errors';
import type {
  WorkflowCancelInput,
  WorkflowClientInterceptor,
  WorkflowClientInterceptors,
  WorkflowDescribeInput,
  WorkflowFetchHistoryInput,
  WorkflowListInput,
  WorkflowQueryInput,
  WorkflowSignalInput,
  WorkflowSignalWithStartInput,
  WorkflowStartInput,
  WorkflowTerminateInput,
  WorkflowStartUpdateInput,
  WorkflowStartUpdateOutput,
  WorkflowStartUpdateWithStartInput,
  WorkflowStartUpdateWithStartOutput,
  WorkflowStartOutput,
} from './interceptors';
import type {
  CountWorkflowExecution,
  DescribeWorkflowExecutionResponse,
  GetWorkflowExecutionHistoryRequest,
  InternalConnectionLike,
  QueryRejectCondition,
  RequestCancelWorkflowExecutionResponse,
  StartWorkflowExecutionRequest,
  TerminateWorkflowExecutionResponse,
  WorkflowExecution,
  WorkflowExecutionDescription,
  WorkflowExecutionInfo,
  WorkflowService,
} from './types';
import { encodeQueryRejectCondition, InternalConnectionLikeSymbol } from './types';
import type {
  WorkflowOptions,
  WorkflowSignalWithStartOptions,
  WorkflowStartOptions,
  WorkflowUpdateOptions,
} from './workflow-options';
import { compileWorkflowOptions } from './workflow-options';
import {
  decodeCountWorkflowExecutionsResponse,
  executionInfoFromRaw,
  extractWorkflowExecutionAlreadyStartedRunId,
  rethrowKnownErrorTypes,
  workflowContextDeriver,
} from './helpers';
import type { BaseClientOptions, LoadedWithDefaults, WithDefaults } from './base-client';
import { BaseClient, defaultBaseClientOptions } from './base-client';
import { mapAsyncIterable } from './iterators-utils';
import { WorkflowUpdateStage, encodeWorkflowUpdateStage } from './workflow-update-stage';
import type {
  InternalWorkflowHandle,
  InternalWorkflowQueryInput,
  InternalWorkflowSignalInput,
  InternalWorkflowStartOptions,
} from './internal';
import {
  InternalWorkflowQueryOptionsSymbol,
  InternalWorkflowSignalOptionsSymbol,
  InternalWorkflowStartOptionsSymbol,
  type InternalWorkflowUpdateOptions,
  InternalWorkflowUpdateOptionsSymbol,
} from './internal';
import { adaptWorkflowClientInterceptor } from './interceptor-adapters';

const UpdateWorkflowExecutionLifecycleStage = temporal.api.enums.v1.UpdateWorkflowExecutionLifecycleStage;

/**
 * A client side handle to a single Workflow instance.
 * It can be used to start, signal, query, wait for completion, terminate and cancel a Workflow execution.
 *
 * Given the following Workflow definition:
 * ```ts
 * export const incrementSignal = defineSignal<[number]>('increment');
 * export const getValueQuery = defineQuery<number>('getValue');
 * export const incrementAndGetValueUpdate = defineUpdate<number, [number]>('incrementAndGetValue');
 * export async function counterWorkflow(initialValue: number): Promise<void>;
 * ```
 *
 * Create a handle for running and interacting with a single Workflow:
 * ```ts
 * const client = new WorkflowClient();
 * // Start the Workflow with initialValue of 2.
 * const handle = await client.start({
 *   workflowType: counterWorkflow,
 *   args: [2],
 *   taskQueue: 'tutorial',
 * });
 * await handle.signal(incrementSignal, 2);
 * const queryResult = await handle.query(getValueQuery); // 4
 * const firstUpdateResult = await handle.executeUpdate(incrementAndGetValueUpdate, { args: [2] }); // 6
 * const secondUpdateHandle = await handle.startUpdate(incrementAndGetValueUpdate, { args: [2] });
 * const secondUpdateResult = await secondUpdateHandle.result(); // 8
 * await handle.cancel();
 * await handle.result(); // throws a WorkflowFailedError with `cause` set to a CancelledFailure.
 * ```
 */
export interface WorkflowHandle<T extends Workflow = Workflow> extends BaseWorkflowHandle<T> {
  /**
   * Start an Update and wait for the result.
   *
   * @throws {@link WorkflowUpdateFailedError} if Update validation fails or if ApplicationFailure is thrown in the Update handler.
   * @throws {@link WorkflowUpdateRPCTimeoutOrCancelledError} if this Update call timed out or was cancelled. This doesn't
   *  mean the update itself was timed out or cancelled.
   * @param def an Update definition as returned from {@link defineUpdate}
   * @param options Update arguments
   *
   * @example
   * ```ts
   * const updateResult = await handle.executeUpdate(incrementAndGetValueUpdate, { args: [2] });
   * ```
   */
  executeUpdate<Ret, Args extends [any, ...any[]], Name extends string = string>(
    def: UpdateDefinition<Ret, Args, Name> | string,
    options: WorkflowUpdateOptions & { args: Args }
  ): Promise<Ret>;

  executeUpdate<Ret, Args extends [], Name extends string = string>(
    def: UpdateDefinition<Ret, Args, Name> | string,
    options?: WorkflowUpdateOptions & { args?: Args }
  ): Promise<Ret>;

  /**
   * Start an Update and receive a handle to the Update. The Update validator (if present) is run
   * before the handle is returned.
   *
   * @throws {@link WorkflowUpdateFailedError} if Update validation fails.
   * @throws {@link WorkflowUpdateRPCTimeoutOrCancelledError} if this Update call timed out or was cancelled. This doesn't
   *  mean the update itself was timed out or cancelled.
   *
   * @param def an Update definition as returned from {@link defineUpdate}
   * @param options update arguments, and update lifecycle stage to wait for
   *
   * Currently, startUpdate always waits until a worker is accepting tasks for the workflow and the
   * update is accepted or rejected, and the options object must be at least
   * ```ts
   * {
   *   waitForStage: WorkflowUpdateStage.ACCEPTED
   * }
   * ```
   * If the update takes arguments, then the options object must additionally contain an `args`
   * property with an array of argument values.
   *
   * @example
   * ```ts
   * const updateHandle = await handle.startUpdate(incrementAndGetValueUpdate, {
   *   args: [2],
   *   waitForStage: 'ACCEPTED',
   * });
   * const updateResult = await updateHandle.result();
   * ```
   */
  startUpdate<Ret, Args extends [any, ...any[]], Name extends string = string>(
    def: UpdateDefinition<Ret, Args, Name> | string,
    options: WorkflowUpdateOptions & {
      args: Args;
      waitForStage: 'ACCEPTED';
    }
  ): Promise<WorkflowUpdateHandle<Ret>>;

  startUpdate<Ret, Args extends [], Name extends string = string>(
    def: UpdateDefinition<Ret, Args, Name> | string,
    options: WorkflowUpdateOptions & {
      args?: Args;
      waitForStage: typeof WorkflowUpdateStage.ACCEPTED;
    }
  ): Promise<WorkflowUpdateHandle<Ret>>;

  /**
   * Get a handle to an Update of this Workflow.
   */
  getUpdateHandle<Ret>(updateId: string, options?: GetWorkflowUpdateHandleOptions): WorkflowUpdateHandle<Ret>;

  /**
   * Query a running or completed Workflow.
   *
   * @param def a query definition as returned from {@link defineQuery} or query name (string)
   *
   * @example
   * ```ts
   * await handle.query(getValueQuery);
   * await handle.query<number, []>('getValue');
   * ```
   */
  query<Ret, Args extends any[] = []>(def: QueryDefinition<Ret, Args> | string, ...args: Args): Promise<Ret>;

  /**
   * Query a running or completed Workflow by Query name with additional options, including call-site TypeInfo.
   *
   * @experimental
   */
  queryWithOptions<Ret, Args extends any[] = []>(queryName: string, options: WorkflowQueryOptions<Args>): Promise<Ret>;

  /**
   * Terminate a running Workflow
   */
  terminate(reason?: string): Promise<TerminateWorkflowExecutionResponse>;

  /**
   * Cancel a running Workflow.
   *
   * When a Workflow is cancelled, the root scope throws {@link CancelledFailure} with `message: 'Workflow canceled'`.
   * That means that all cancellable scopes will throw `CancelledFailure`.
   *
   * Cancellation may be propagated to Activities depending on {@link ActivityOptions#cancellationType}, after which
   * Activity calls may throw an {@link ActivityFailure}, and `isCancellation(error)` will be true (see {@link isCancellation}).
   *
   * Cancellation may be propagated to Child Workflows depending on {@link ChildWorkflowOptions#cancellationType}, after
   * which calls to {@link executeChild} and {@link ChildWorkflowHandle#result} will throw, and `isCancellation(error)`
   * will be true (see {@link isCancellation}).
   */
  cancel(): Promise<RequestCancelWorkflowExecutionResponse>;

  /**
   * Describe the current workflow execution
   */
  describe(): Promise<WorkflowExecutionDescription>;

  /**
   * Return a workflow execution's history
   */
  fetchHistory(): Promise<History>;

  /**
   * Readonly accessor to the underlying WorkflowClient
   */
  readonly client: WorkflowClient;
}

/**
 * This interface is exactly the same as {@link WorkflowHandle} except it
 * includes the `firstExecutionRunId` returned from {@link WorkflowClient.start}.
 */
export interface WorkflowHandleWithFirstExecutionRunId<T extends Workflow = Workflow> extends WorkflowHandle<T> {
  /**
   * Run Id of the first Execution in the Workflow Execution Chain.
   */
  readonly firstExecutionRunId: string;
}

/**
 * This interface is exactly the same as {@link WorkflowHandleWithFirstExecutionRunId} except it
 * includes the `eagerlyStarted` returned from {@link WorkflowClient.start}.
 */
export interface WorkflowHandleWithStartDetails<
  T extends Workflow = Workflow,
> extends WorkflowHandleWithFirstExecutionRunId<T> {
  readonly eagerlyStarted: boolean;
}

/**
 * This interface is exactly the same as {@link WorkflowHandle} except it
 * includes the `signaledRunId` returned from `signalWithStart`.
 */
export interface WorkflowHandleWithSignaledRunId<T extends Workflow = Workflow> extends WorkflowHandle<T> {
  /**
   * The Run Id of the bound Workflow at the time of {@link WorkflowClient.signalWithStart}.
   *
   * Since `signalWithStart` may have signaled an existing Workflow Chain, `signaledRunId` might not be the
   * `firstExecutionRunId`.
   */
  readonly signaledRunId: string;
}

export interface WorkflowClientOptions extends BaseClientOptions {
  /**
   * Used to override and extend default Connection functionality
   *
   * Useful for injecting auth headers and tracing Workflow executions
   */
  interceptors?: WorkflowClientInterceptors | WorkflowClientInterceptor[];

  /**
   * Should a query be rejected by closed and failed workflows
   *
   * @default `undefined` which means that closed and failed workflows are still queryable
   */
  queryRejectCondition?: QueryRejectCondition;
}

export type LoadedWorkflowClientOptions = LoadedWithDefaults<WorkflowClientOptions>;

function defaultWorkflowClientOptions(): WithDefaults<WorkflowClientOptions> {
  return {
    ...defaultBaseClientOptions(),
    interceptors: [],
    queryRejectCondition: 'NONE',
  };
}

function assertRequiredWorkflowOptions(opts: WorkflowOptions): asserts opts is WorkflowOptions {
  if (!opts.taskQueue) {
    throw new TypeError('Missing WorkflowOptions.taskQueue');
  }
  if (!opts.workflowId) {
    throw new TypeError('Missing WorkflowOptions.workflowId');
  }
}

/**
 * Serialization context the server returned with an Update outcome, if not the Workflow's. An
 * Update sent by a Nexus operation handler encodes its outcome with the handler's Nexus context.
 */
function outcomeSerializationContext(response: {
  outcome?: temporal.api.update.v1.IOutcome | null;
  propagatedNexusSerializationContext?: temporal.api.nexus.v1.IPropagatedSerializationContext | null;
}): NexusSerializationContext | undefined {
  return response.outcome != null
    ? nexusSerializationContextFromProto(response.propagatedNexusSerializationContext)
    : undefined;
}

function ensureArgs<W extends Workflow, T extends WorkflowStartOptions<W>>(
  opts: T
): Omit<T, 'args'> & { args: unknown[] } {
  const { args, ...rest } = opts;
  return { args: (args as unknown[]) ?? [], ...rest };
}

/**
 * Options for getting a result of a Workflow execution.
 */
export interface WorkflowResultOptions<R = any> {
  /**
   * If set to true, instructs the client to follow the chain of execution before returning a Workflow's result.
   *
   * Workflow execution is chained if the Workflow has a cron schedule or continues-as-new or configured to retry
   * after failure or timeout.
   *
   * @default true
   */
  followRuns?: boolean;

  /**
   * Type information used to decode the Workflow result.
   *
   * This is only needed when getting a result from an existing Workflow handle or
   * when the Workflow definition is not available to this client.
   *
   * @experimental
   */
  typeInfo?: Replace<PayloadTypeInfo, OutputTypeInfo<R>>;
}

/**
 * Options for {@link WorkflowClient.getHandle}
 */
export interface GetWorkflowHandleOptions<R = any> extends WorkflowResultOptions<R> {
  /**
   * Workflow definitions are accepted through {@link WorkflowHandleDefinitionOptions}.
   */
  workflow?: never;

  /**
   * ID of the first execution in the Workflow execution chain.
   *
   * When getting a handle with no `runId`, pass this option to ensure some
   * {@link WorkflowHandle} methods (e.g. `terminate` and `cancel`) don't
   * affect executions from another chain.
   */
  firstExecutionRunId?: string;
}

/**
 * Options for getting a Workflow handle using a Workflow definition.
 */
export type WorkflowHandleDefinitionOptions<T extends Workflow> = Replace<
  GetWorkflowHandleOptions<WorkflowResultType<T>>,
  { workflow: T; typeInfo?: never }
>;

interface WorkflowHandleOptions extends GetWorkflowHandleOptions {
  workflowId: string;
  runId?: string;
  interceptors: WorkflowClientInterceptor[];
  /**
   * A runId to use for getting the workflow's result.
   *
   * - When creating a handle using `getHandle`, uses the provided runId or firstExecutionRunId
   * - When creating a handle using `start`, uses the returned runId (first in the chain)
   * - When creating a handle using `signalWithStart`, uses the the returned runId
   */
  runIdForResult?: string;
}

/**
 * An iterable list of WorkflowExecution, as returned by {@link WorkflowClient.list}.
 */
export interface AsyncWorkflowListIterable extends AsyncIterable<WorkflowExecutionInfo> {
  /**
   * Return an iterable of histories corresponding to this iterable's WorkflowExecutions.
   * Workflow histories will be fetched concurrently.
   *
   * Useful in batch replaying
   */
  intoHistories: (intoHistoriesOptions?: IntoHistoriesOptions) => AsyncIterable<HistoryAndWorkflowId>;
}

/**
 * A client-side handle to an Update.
 */
export interface WorkflowUpdateHandle<Ret> {
  /**
   * The ID of this Update request.
   */
  updateId: string;

  /**
   * The ID of the Workflow being targeted by this Update request.
   */
  workflowId: string;

  /**
   * The ID of the Run of the Workflow being targeted by this Update request.
   */
  workflowRunId?: string;

  /**
   * Return the result of the Update.
   * @throws {@link WorkflowUpdateFailedError} if ApplicationFailure is thrown in the Update handler.
   */
  result(): Promise<Ret>;
}

/**
 * Options for {@link WorkflowHandle.getUpdateHandle}
 */
export interface GetWorkflowUpdateHandleOptions {
  /**
   * The ID of the Run of the Workflow targeted by the Update.
   */
  workflowRunId?: string;

  /**
   * Type information used to decode the Update result.
   *
   * @experimental
   */
  typeInfo?: Pick<PayloadTypeInfo, 'outputType'>;
}

/**
 * Options for {@link WorkflowClient.list}
 */
export interface ListOptions {
  /**
   * Maximum number of results to fetch per page.
   *
   * @default depends on server config, typically 1000
   */
  pageSize?: number;
  /**
   * Query string for matching and ordering the results
   */
  query?: string;
}

/**
 * Options for {@link WorkflowClient.list().intoHistories()}
 */
export interface IntoHistoriesOptions {
  /**
   * Maximum number of workflow histories to download concurrently.
   *
   * @default 5
   */
  concurrency?: number;

  /**
   * Maximum number of workflow histories to buffer ahead, ready for consumption.
   *
   * It is recommended to set `bufferLimit` to a rasonnably low number if it is expected that the
   * iterable may be stopped before reaching completion (for example, when implementing a fail fast
   * bach replay test).
   *
   * Ignored unless `concurrency > 1`. No limit applies if set to `undefined`.
   *
   * @default unlimited
   */
  bufferLimit?: number;
}

const withStartWorkflowOperationResolve: unique symbol = Symbol();
const withStartWorkflowOperationReject: unique symbol = Symbol();
const withStartWorkflowOperationUsed: unique symbol = Symbol();

/**
 * Define how to start a workflow when using {@link WorkflowClient.startUpdateWithStart} and
 * {@link WorkflowClient.executeUpdateWithStart}. `workflowIdConflictPolicy` is required in the options.
 */
export class WithStartWorkflowOperation<T extends Workflow> {
  private [withStartWorkflowOperationUsed]: boolean = false;
  private [withStartWorkflowOperationResolve]: ((handle: WorkflowHandle<T>) => void) | undefined = undefined;
  private [withStartWorkflowOperationReject]: ((error: any) => void) | undefined = undefined;
  private workflowHandlePromise: Promise<WorkflowHandle<T>>;

  constructor(
    public workflowTypeOrFunc: string | T,
    public options: WorkflowStartOptions<T> & { workflowIdConflictPolicy: WorkflowIdConflictPolicy }
  ) {
    this.workflowHandlePromise = new Promise<WorkflowHandle<T>>((resolve, reject) => {
      this[withStartWorkflowOperationResolve] = resolve;
      this[withStartWorkflowOperationReject] = reject;
    });
    // Suppress unhandled rejection: if executeUpdateWithStart fails before any
    // response, we reject this promise AND re-throw to the caller. Without this
    // no-op catch the rejected promise has no handler and Node 15+ terminates.
    this.workflowHandlePromise.catch(() => undefined);
  }

  public async workflowHandle(): Promise<WorkflowHandle<T>> {
    return await this.workflowHandlePromise;
  }
}

/**
 * Client for starting Workflow executions and creating Workflow handles.
 *
 * Typically this client should not be instantiated directly, instead create the high level {@link Client} and use
 * {@link Client.workflow} to interact with Workflows.
 */
export class WorkflowClient extends BaseClient {
  public readonly options: LoadedWorkflowClientOptions;

  constructor(options?: WorkflowClientOptions) {
    super(options);
    this.options = {
      ...defaultWorkflowClientOptions(),
      ...filterNullAndUndefined(options ?? {}),
      loadedDataConverter: this.dataConverter,
    };
  }

  /**
   * Raw gRPC access to the Temporal service.
   *
   * **NOTE**: The namespace provided in {@link options} is **not** automatically set on requests made via this service
   * object.
   */
  get workflowService(): WorkflowService {
    return this.connection.workflowService;
  }

  protected workflowSerializationContext(workflowId: string): WorkflowSerializationContext {
    return {
      type: 'workflow',
      namespace: this.options.namespace,
      workflowId,
    };
  }

  protected async _start<T extends Workflow>(
    workflowTypeOptions: WorkflowTypeOptions,
    options: WorkflowStartOptions<T>,
    interceptors: WorkflowClientInterceptor[]
  ): Promise<WorkflowStartOutput> {
    assertRequiredWorkflowOptions(options);
    const workflowOptions = {
      ...options,
      typeInfo: workflowTypeOptions.typeInfo,
    };
    const compiledOptions = compileWorkflowOptions(ensureArgs(workflowOptions));
    const adaptedInterceptors = interceptors.map((i) => adaptWorkflowClientInterceptor(i));

    const startWithDetails = composeInterceptors(
      adaptedInterceptors,
      'startWithDetails',
      this._startWorkflowHandler.bind(this)
    );

    return startWithDetails({
      options: compiledOptions,
      headers: {},
      workflowType: workflowTypeOptions.type,
    });
  }

  protected async _signalWithStart<T extends Workflow, SA extends any[]>(
    workflowTypeOrFunc: string | T,
    options: WithWorkflowArgs<T, WorkflowSignalWithStartOptions<SA>>,
    interceptors: WorkflowClientInterceptor[]
  ): Promise<string> {
    const { signal, signalArgs, signalTypeInfo, ...rest } = options;
    let signalName: string;
    let resolvedSignalTypeInfo: SignalTypeInfo | undefined;
    if (typeof signal === 'string') {
      signalName = signal;
      resolvedSignalTypeInfo = signalTypeInfo;
    } else {
      if (signalTypeInfo !== undefined) {
        throw new TypeError(
          'Cannot provide call-site Signal TypeInfo with a Signal definition. ' +
            'Use defineSignal(..., { typeInfo }) on the Signal definition instead.'
        );
      }
      signalName = signal.name;
      resolvedSignalTypeInfo = signal.typeInfo;
    }
    const { type: workflowType, typeInfo } = extractWorkflowTypeAndConfig(workflowTypeOrFunc, rest.typeInfo);
    assertRequiredWorkflowOptions(rest);
    const workflowOptions = {
      ...rest,
      typeInfo,
    };
    const compiledOptions = compileWorkflowOptions(ensureArgs(workflowOptions));
    const signalWithStart = composeInterceptors(
      interceptors,
      'signalWithStart',
      this._signalWithStartWorkflowHandler.bind(this)
    );

    return signalWithStart({
      options: compiledOptions,
      headers: {},
      workflowType,
      signalName,
      signalArgs: signalArgs ?? [],
      signalTypeInfo: resolvedSignalTypeInfo,
    });
  }

  /**
   * Start a new Workflow execution.
   *
   * @returns a {@link WorkflowHandle} to the started Workflow
   */
  public async start<T extends Workflow>(
    workflowTypeOrFunc: string | T,
    options: WorkflowStartOptions<T>
  ): Promise<WorkflowHandleWithStartDetails<T>> {
    const { workflowId } = options;
    const interceptors = this.getOrMakeInterceptors(workflowId);
    const workflowTypeOptions = extractWorkflowTypeAndConfig(workflowTypeOrFunc, options.typeInfo);
    const wfStartOutput = await this._start(workflowTypeOptions, { ...options, workflowId }, interceptors);
    // runId is not used in handles created with `start*` calls because these
    // handles should allow interacting with the workflow if it continues as new.
    const baseHandle = this._createWorkflowHandle({
      workflowId,
      runId: undefined,
      firstExecutionRunId: wfStartOutput.runId,
      runIdForResult: wfStartOutput.runId,
      interceptors,
      followRuns: options.followRuns ?? true,
      typeInfo: workflowTypeOptions.typeInfo,
    });
    return {
      ...baseHandle,
      firstExecutionRunId: wfStartOutput.runId,
      eagerlyStarted: wfStartOutput.eagerlyStarted,
    };
  }

  /**
   * Start a new Workflow Execution and immediately send a Signal to that Workflow.
   *
   * The behavior of Signal-with-Start in the case where there is already a running Workflow with
   * the given Workflow ID depends on the {@link WorkflowIDConflictPolicy}. That is, if the policy
   * is `USE_EXISTING`, then the Signal is issued against the already existing Workflow Execution;
   * however, if the policy is `FAIL`, then an error is thrown. If no policy is specified,
   * Signal-with-Start defaults to `USE_EXISTING`.
   *
   * A Signal definition supplies its own TypeInfo. When signaling by name, provide call-site TypeInfo through
   * {@link WorkflowSignalWithStartOptions.signalTypeInfo}.
   *
   * @returns a {@link WorkflowHandle} to the started Workflow
   */
  public async signalWithStart<WorkflowFn extends Workflow, SignalArgs extends any[] = []>(
    workflowTypeOrFunc: string | WorkflowFn,
    options: WithWorkflowArgs<WorkflowFn, WorkflowSignalWithStartOptions<SignalArgs>>
  ): Promise<WorkflowHandleWithSignaledRunId<WorkflowFn>> {
    const { workflowId } = options;
    const interceptors = this.getOrMakeInterceptors(workflowId);
    const workflowTypeOptions = extractWorkflowTypeAndConfig(workflowTypeOrFunc, options.typeInfo);
    const runId = await this._signalWithStart(workflowTypeOrFunc, options, interceptors);
    // runId is not used in handles created with `start*` calls because these
    // handles should allow interacting with the workflow if it continues as new.
    const handle = this._createWorkflowHandle({
      workflowId,
      runId: undefined,
      firstExecutionRunId: undefined, // We don't know if this runId is first in the chain or not
      runIdForResult: runId,
      interceptors,
      followRuns: options.followRuns ?? true,
      typeInfo: workflowTypeOptions.typeInfo,
    }) as WorkflowHandleWithSignaledRunId<WorkflowFn>; // Cast is safe because we know we add the signaledRunId below
    (handle as any) /* readonly */.signaledRunId = runId;
    return handle;
  }

  /**
   * Start a new Workflow Execution and immediately send an Update to that Workflow,
   * then await and return the Update's result.
   *
   * The `updateOptions` object must contain a {@link WithStartWorkflowOperation}, which defines
   * the options for the Workflow execution to start (e.g. the Workflow's type, task queue, input
   * arguments, etc.)
   *
   * The behavior of Update-with-Start in the case where there is already a running Workflow with
   * the given Workflow ID depends on the specified {@link WorkflowIDConflictPolicy}. That is, if
   * the policy is `USE_EXISTING`, then the Update is issued against the already existing Workflow
   * Execution; however, if the policy is `FAIL`, then an error is thrown. Caller MUST specify
   * the desired WorkflowIDConflictPolicy.
   *
   * This call will block until the Update has completed. The Workflow handle can be retrieved by
   * awaiting on {@link WithStartWorkflowOperation.workflowHandle}, whether or not the Update
   * succeeds.
   *
   * @returns the Update result
   */
  public async executeUpdateWithStart<T extends Workflow, Ret, Args extends any[]>(
    updateDef: UpdateDefinition<Ret, Args> | string,
    updateOptions: WorkflowUpdateOptions & { args?: Args; startWorkflowOperation: WithStartWorkflowOperation<T> }
  ): Promise<Ret> {
    const handle = await this._startUpdateWithStart(updateDef, {
      ...updateOptions,
      waitForStage: WorkflowUpdateStage.COMPLETED,
    });
    return await handle.result();
  }

  /**
   * Start a new Workflow Execution and immediately send an Update to that Workflow,
   * then return a {@link WorkflowUpdateHandle} for that Update.
   *
   * The `updateOptions` object must contain a {@link WithStartWorkflowOperation}, which defines
   * the options for the Workflow execution to start (e.g. the Workflow's type, task queue, input
   * arguments, etc.)
   *
   * The behavior of Update-with-Start in the case where there is already a running Workflow with
   * the given Workflow ID depends on the specified {@link WorkflowIDConflictPolicy}. That is, if
   * the policy is `USE_EXISTING`, then the Update is issued against the already existing Workflow
   * Execution; however, if the policy is `FAIL`, then an error is thrown. Caller MUST specify
   * the desired WorkflowIDConflictPolicy.
   *
   * This call will block until the Update has reached the specified {@link WorkflowUpdateStage}.
   * Note that this means that the call will not return successfully until the Update has
   * been delivered to a Worker. The Workflow handle can be retrieved by awaiting on
   * {@link WithStartWorkflowOperation.workflowHandle}, whether or not the Update succeeds.
   *
   * @returns a {@link WorkflowUpdateHandle} to the started Update
   */
  public async startUpdateWithStart<T extends Workflow, Ret, Args extends any[]>(
    updateDef: UpdateDefinition<Ret, Args> | string,
    updateOptions: WorkflowUpdateOptions & {
      args?: Args;
      waitForStage: 'ACCEPTED';
      startWorkflowOperation: WithStartWorkflowOperation<T>;
    }
  ): Promise<WorkflowUpdateHandle<Ret>> {
    return this._startUpdateWithStart(updateDef, updateOptions);
  }

  protected async _startUpdateWithStart<T extends Workflow, Ret, Args extends any[]>(
    updateDef: UpdateDefinition<Ret, Args> | string,
    updateWithStartOptions: WorkflowUpdateOptions & {
      args?: Args;
      waitForStage: WorkflowUpdateStage;
      startWorkflowOperation: WithStartWorkflowOperation<T>;
    }
  ): Promise<WorkflowUpdateHandle<Ret>> {
    const {
      waitForStage,
      args,
      startWorkflowOperation,
      typeInfo: callSiteTypeInfo,
      ...updateOptions
    } = updateWithStartOptions;
    let updateName: string;
    let updateTypeInfo: PayloadTypeInfo | undefined;
    if (typeof updateDef === 'string') {
      updateName = updateDef;
      updateTypeInfo = callSiteTypeInfo;
    } else {
      if (callSiteTypeInfo !== undefined) {
        throw new TypeError(
          'Cannot provide call-site Update TypeInfo with an Update definition. ' +
            'Define TypeInfo when creating the Update definition instead.'
        );
      }
      updateName = updateDef.name;
      updateTypeInfo = updateDef.typeInfo;
    }
    const { workflowTypeOrFunc, options: workflowOptions } = startWorkflowOperation;
    const { workflowId } = workflowOptions;

    if (startWorkflowOperation[withStartWorkflowOperationUsed]) {
      throw new Error('This WithStartWorkflowOperation instance has already been executed.');
    }
    startWorkflowOperation[withStartWorkflowOperationUsed] = true;
    const { type: workflowType, typeInfo } = extractWorkflowTypeAndConfig(workflowTypeOrFunc, workflowOptions.typeInfo);
    assertRequiredWorkflowOptions(workflowOptions);

    const resolvedWorkflowOptions = {
      ...workflowOptions,
      typeInfo,
    };
    const startUpdateWithStartInput: WorkflowStartUpdateWithStartInput = {
      workflowType,
      workflowStartOptions: compileWorkflowOptions(ensureArgs(resolvedWorkflowOptions)),
      workflowStartHeaders: {},
      updateName,
      updateArgs: args ?? [],
      updateTypeInfo,
      updateOptions,
      updateHeaders: {},
    };

    const interceptors = this.getOrMakeInterceptors(workflowId);

    const onStart = (startResponse: temporal.api.workflowservice.v1.IStartWorkflowExecutionResponse) =>
      startWorkflowOperation[withStartWorkflowOperationResolve]!(
        this._createWorkflowHandle({
          workflowId,
          firstExecutionRunId: startResponse.runId ?? undefined,
          interceptors,
          followRuns: workflowOptions.followRuns ?? true,
          typeInfo,
        })
      );

    const onStartError = (err: any) => {
      startWorkflowOperation[withStartWorkflowOperationReject]!(err);
    };

    const fn = composeInterceptors(
      interceptors,
      'startUpdateWithStart',
      this._updateWithStartHandler.bind(this, waitForStage, onStart, onStartError)
    );
    const updateOutput = await fn(startUpdateWithStartInput);

    let outcome = updateOutput.updateOutcome;
    let outcomeContext = updateOutput.updateOutcomeSerializationContext;
    if (!outcome && waitForStage === WorkflowUpdateStage.COMPLETED) {
      ({ outcome, context: outcomeContext } = await this.pollForUpdateOutcomeWithContext(updateOutput.updateId, {
        workflowId,
        runId: updateOutput.workflowExecution.runId,
      }));
    }

    return this.createWorkflowUpdateHandle(
      updateOutput.updateId,
      workflowId,
      updateOutput.workflowExecution.runId,
      outcome,
      updateOutput.updateOutputTypeInfo,
      outcomeContext
    );
  }

  /**
   * Start a new Workflow execution, then await for its completion and return that Workflow's result.
   *
   * @returns the result of the Workflow execution
   */
  public async execute<T extends Workflow>(
    workflowTypeOrFunc: string | T,
    options: WorkflowStartOptions<T>
  ): Promise<WorkflowResultType<T>> {
    const { workflowId } = options;
    const interceptors = this.getOrMakeInterceptors(workflowId);
    const workflowTypeOptions = extractWorkflowTypeAndConfig(workflowTypeOrFunc, options.typeInfo);
    await this._start(workflowTypeOptions, options, interceptors);
    return await this.result(workflowId, undefined, {
      ...options,
      followRuns: options.followRuns ?? true,
      typeInfo: workflowTypeOptions.typeInfo,
    });
  }

  /**
   * Get the result of a Workflow execution.
   *
   * Follow the chain of execution in case Workflow continues as new, or has a cron schedule or retry policy.
   */
  public async result<T extends Workflow>(
    workflowId: string,
    runId?: string,
    opts?: WorkflowResultOptions
  ): Promise<WorkflowResultType<T>> {
    const dataConverter = this.dataConverter;
    const context = this.workflowSerializationContext(workflowId);
    const followRuns = opts?.followRuns ?? true;
    const execution: temporal.api.common.v1.IWorkflowExecution = { workflowId, runId };
    const req: GetWorkflowExecutionHistoryRequest = {
      namespace: this.options.namespace,
      execution,
      skipArchival: true,
      waitNewEvent: true,
      historyEventFilterType: temporal.api.enums.v1.HistoryEventFilterType.HISTORY_EVENT_FILTER_TYPE_CLOSE_EVENT,
    };
    let ev: temporal.api.history.v1.IHistoryEvent;
    // A Workflow started by a Nexus operation handler encodes its result and closing failure with the
    // handler's Nexus context. The server returns it with the first page of each run's history, and
    // may omit it from later pages.
    let closeEventContext: SerializationContext = context;

    for (;;) {
      let res: temporal.api.workflowservice.v1.GetWorkflowExecutionHistoryResponse;
      try {
        res = await this.workflowService.getWorkflowExecutionHistory(req);
        const serverContext = nexusSerializationContextFromProto(res.propagatedNexusSerializationContext);
        if (serverContext != null) {
          closeEventContext = serverContext;
        } else if (!req.nextPageToken?.length) {
          closeEventContext = context;
        }
        await decodeExternalStorageReferences(res, walkGetWorkflowExecutionHistoryResponse, this.dataConverter, {
          initialContext: closeEventContext,
        });
        await visit(
          res,
          walkGetWorkflowExecutionHistoryResponse,
          externalStorageRetrieveVisitOptions({
            externalStorage: this.dataConverter.externalStorage,
            payloadCache: this.payloadCache,
            driverOperationLimit: this.driverOperationLimit,
          })
        );
      } catch (err) {
        this.rethrowGrpcError(err, 'Failed to get Workflow execution history', { workflowId, runId });
      }
      const events = res.history?.events;

      if (events == null || events.length === 0) {
        req.nextPageToken = res.nextPageToken;
        continue;
      }
      if (events.length !== 1) {
        throw new Error(`Expected at most 1 close event(s), got: ${events.length}`);
      }
      // getWorkflowExecutionHistory should never return an array of undefined events
      ev = events[0]!;

      if (ev.workflowExecutionCompletedEventAttributes) {
        if (followRuns && ev.workflowExecutionCompletedEventAttributes.newExecutionRunId) {
          execution.runId = ev.workflowExecutionCompletedEventAttributes.newExecutionRunId;
          req.nextPageToken = undefined;
          continue;
        }
        // Note that we can only return one value from our workflow function in JS.
        // Ignore any other payloads in result
        const result = await decodeFromPayloadsAtIndex<WorkflowResultType<T>, unknown>(
          dataConverter,
          0,
          ev.workflowExecutionCompletedEventAttributes.result?.payloads,
          closeEventContext,
          opts?.typeInfo?.outputType as TypeInfo<WorkflowResultType<T>, unknown> | undefined
        );
        return result;
      } else if (ev.workflowExecutionFailedEventAttributes) {
        if (followRuns && ev.workflowExecutionFailedEventAttributes.newExecutionRunId) {
          execution.runId = ev.workflowExecutionFailedEventAttributes.newExecutionRunId;
          req.nextPageToken = undefined;
          continue;
        }
        const { failure, retryState } = ev.workflowExecutionFailedEventAttributes;
        throw new WorkflowFailedError(
          'Workflow execution failed',
          await decodeOptionalFailureToOptionalError(dataConverter, failure, closeEventContext),
          decodeRetryState(retryState)
        );
      } else if (ev.workflowExecutionCanceledEventAttributes) {
        const failure = new CancelledFailure(
          'Workflow canceled',
          await decodeArrayFromPayloads(
            dataConverter,
            ev.workflowExecutionCanceledEventAttributes.details?.payloads,
            closeEventContext
          )
        );
        failure.stack = '';
        throw new WorkflowFailedError('Workflow execution cancelled', failure, RetryState.NON_RETRYABLE_FAILURE);
      } else if (ev.workflowExecutionTerminatedEventAttributes) {
        const failure = new TerminatedFailure(
          ev.workflowExecutionTerminatedEventAttributes.reason || 'Workflow execution terminated'
        );
        failure.stack = '';
        throw new WorkflowFailedError(
          ev.workflowExecutionTerminatedEventAttributes.reason || 'Workflow execution terminated',
          failure,
          RetryState.NON_RETRYABLE_FAILURE
        );
      } else if (ev.workflowExecutionTimedOutEventAttributes) {
        if (followRuns && ev.workflowExecutionTimedOutEventAttributes.newExecutionRunId) {
          execution.runId = ev.workflowExecutionTimedOutEventAttributes.newExecutionRunId;
          req.nextPageToken = undefined;
          continue;
        }
        const failure = new TimeoutFailure('Workflow execution timed out', undefined, TimeoutType.START_TO_CLOSE);
        failure.stack = '';
        throw new WorkflowFailedError(
          'Workflow execution timed out',
          failure,
          decodeRetryState(ev.workflowExecutionTimedOutEventAttributes.retryState)
        );
      } else if (ev.workflowExecutionContinuedAsNewEventAttributes) {
        const { newExecutionRunId } = ev.workflowExecutionContinuedAsNewEventAttributes;
        if (!newExecutionRunId) {
          throw new TypeError('Expected service to return newExecutionRunId for WorkflowExecutionContinuedAsNewEvent');
        }
        if (!followRuns) {
          throw new WorkflowContinuedAsNewError('Workflow execution continued as new', newExecutionRunId);
        }
        execution.runId = newExecutionRunId;
        req.nextPageToken = undefined;
        continue;
      }
    }
  }

  protected rethrowUpdateGrpcError(
    err: unknown,
    fallbackMessage: string,
    workflowExecution?: WorkflowExecution
  ): never {
    if (isGrpcServiceError(err)) {
      if (err.code === grpcStatus.DEADLINE_EXCEEDED || err.code === grpcStatus.CANCELLED) {
        throw new WorkflowUpdateRPCTimeoutOrCancelledError(err.details ?? 'Workflow update call timeout or cancelled', {
          cause: err,
        });
      }
    }

    if (err instanceof CancelledFailure) {
      throw new WorkflowUpdateRPCTimeoutOrCancelledError(err.message ?? 'Workflow update call timeout or cancelled', {
        cause: err,
      });
    }

    this.rethrowGrpcError(err, fallbackMessage, workflowExecution);
  }

  protected rethrowGrpcError(err: unknown, fallbackMessage: string, workflowExecution?: WorkflowExecution): never {
    if (isGrpcServiceError(err)) {
      rethrowKnownErrorTypes(err);

      if (err.code === grpcStatus.NOT_FOUND) {
        throw new WorkflowNotFoundError(
          err.details ?? 'Workflow not found',
          workflowExecution?.workflowId ?? '',
          workflowExecution?.runId
        );
      }

      throw new ServiceError(fallbackMessage, { cause: err });
    }
    if (err instanceof ExternalStorageError) {
      throw new ServiceError('External storage failed', { cause: err });
    }
    throw new ServiceError('Unexpected error while making gRPC request', { cause: err as Error });
  }

  /**
   * Use given input to make a queryWorkflow call to the service
   *
   * Used as the final function of the query interceptor chain
   */
  protected async _queryWorkflowHandler(input: WorkflowQueryInput): Promise<unknown> {
    const dataConverter = this.dataConverter;
    const context = this.workflowSerializationContext(input.workflowExecution.workflowId!);
    const internalOptions = (input as InternalWorkflowQueryInput)[InternalWorkflowQueryOptionsSymbol];
    const req: temporal.api.workflowservice.v1.IQueryWorkflowRequest = {
      queryRejectCondition: input.queryRejectCondition,
      namespace: this.options.namespace,
      execution: input.workflowExecution,
      query: {
        queryType: input.queryType,
        queryArgs: {
          payloads: await encodeToPayloadsWithContext(dataConverter, context, input.args, input.typeInfo?.inputTypes),
        },
        header: { fields: input.headers },
      },
    };
    let response: temporal.api.workflowservice.v1.QueryWorkflowResponse;
    try {
      const externalStorage = this.dataConverter.externalStorage;
      if (externalStorage) {
        await visit(
          req,
          walkQueryWorkflowRequest,
          externalStorageStoreVisitOptions({
            externalStorage,
            namespace: this.options.namespace,
            driverOperationLimit: this.driverOperationLimit,
            initialTarget: {
              kind: 'workflow',
              namespace: this.options.namespace,
              id: input.workflowExecution.workflowId ?? undefined,
            },
            payloadCache: this.payloadCache,
          })
        );
        await encodeExternalStorageReferences(req, walkQueryWorkflowRequest, this.dataConverter, {
          initialContext: context,
        });
      }
      response = await this.workflowService.queryWorkflow(req);
      await decodeExternalStorageReferences(response, walkQueryWorkflowResponse, this.dataConverter, {
        initialContext: context,
      });
      await visit(
        response,
        walkQueryWorkflowResponse,
        externalStorageRetrieveVisitOptions({
          externalStorage: this.dataConverter.externalStorage,
          payloadCache: this.payloadCache,
          driverOperationLimit: this.driverOperationLimit,
        })
      );
    } catch (err) {
      if (isGrpcServiceError(err)) {
        rethrowKnownErrorTypes(err);
        if (err.code === grpcStatus.INVALID_ARGUMENT) {
          throw new QueryNotRegisteredError(err.message.replace(/^3 INVALID_ARGUMENT: /, ''), err.code);
        }
      }
      this.rethrowGrpcError(err, 'Failed to query Workflow', input.workflowExecution);
    }
    if (internalOptions != null) {
      // A Query writes nothing to history, so the server returns a link to the Workflow execution
      // that processed it rather than to an event. Captured before the rejection check below so a
      // rejected Query still records its link. Older servers leave it unset.
      internalOptions.responseLink = response.link ?? undefined;
    }
    if (response.queryRejected) {
      if (response.queryRejected.status === undefined || response.queryRejected.status === null) {
        throw new TypeError('Received queryRejected from server with no status');
      }
      throw new QueryRejectedError(response.queryRejected.status);
    }
    if (!response.queryResult) {
      throw new TypeError('Invalid response from server');
    }
    // We ignore anything but the first result
    return await decodeFromPayloadsAtIndex(
      dataConverter,
      0,
      response.queryResult?.payloads,
      context,
      input.typeInfo?.outputType
    );
  }

  protected async _createUpdateWorkflowRequest(
    lifecycleStage: temporal.api.enums.v1.UpdateWorkflowExecutionLifecycleStage,
    input: WorkflowStartUpdateInput
  ): Promise<temporal.api.workflowservice.v1.IUpdateWorkflowExecutionRequest> {
    const dataConverter = this.dataConverter;
    const context = this.workflowSerializationContext(input.workflowExecution.workflowId!);
    const updateId = input.options?.updateId ?? randomUUID();
    const internalOptions = (input.options as InternalWorkflowUpdateOptions)[InternalWorkflowUpdateOptionsSymbol];
    return {
      namespace: this.options.namespace,
      workflowExecution: input.workflowExecution,
      firstExecutionRunId: input.firstExecutionRunId,
      waitPolicy: {
        lifecycleStage,
      },
      request: {
        meta: {
          updateId,
          identity: this.options.identity,
        },
        input: {
          header: { fields: input.headers },
          name: input.updateName,
          args: {
            payloads: await encodeToPayloadsWithContext(dataConverter, context, input.args, input.typeInfo?.inputTypes),
          },
        },
        requestId: internalOptions?.requestId,
        completionCallbacks: internalOptions?.completionCallbacks,
        links: internalOptions?.links,
        propagatedNexusSerializationContext: internalOptions?.propagatedNexusSerializationContext,
      },
    };
  }

  /**
   * Start the Update.
   *
   * Used as the final function of the interceptor chain during startUpdate and executeUpdate.
   */
  protected async _startUpdateHandler(
    waitForStage: WorkflowUpdateStage,
    input: WorkflowStartUpdateInput
  ): Promise<WorkflowStartUpdateOutput> {
    let waitForStageProto: temporal.api.enums.v1.UpdateWorkflowExecutionLifecycleStage =
      encodeWorkflowUpdateStage(waitForStage) ??
      UpdateWorkflowExecutionLifecycleStage.UPDATE_WORKFLOW_EXECUTION_LIFECYCLE_STAGE_ACCEPTED;

    waitForStageProto =
      waitForStageProto >= UpdateWorkflowExecutionLifecycleStage.UPDATE_WORKFLOW_EXECUTION_LIFECYCLE_STAGE_ACCEPTED
        ? waitForStageProto
        : UpdateWorkflowExecutionLifecycleStage.UPDATE_WORKFLOW_EXECUTION_LIFECYCLE_STAGE_ACCEPTED;

    const request = await this._createUpdateWorkflowRequest(waitForStageProto, input);
    // Repeatedly send UpdateWorkflowExecution until update is durable (if the server receives a request with
    // an update ID that already exists, it responds with information for the existing update). If the
    // requested wait stage is COMPLETED, further polling is done before returning the UpdateHandle.
    let response: temporal.api.workflowservice.v1.UpdateWorkflowExecutionResponse;
    try {
      const externalStorage = this.dataConverter.externalStorage;
      if (externalStorage) {
        await visit(
          request,
          walkUpdateWorkflowExecutionRequest,
          externalStorageStoreVisitOptions({
            externalStorage,
            namespace: this.options.namespace,
            driverOperationLimit: this.driverOperationLimit,
            initialTarget: {
              kind: 'workflow',
              namespace: this.options.namespace,
              id: input.workflowExecution.workflowId ?? undefined,
            },
            payloadCache: this.payloadCache,
          })
        );
        await encodeExternalStorageReferences(request, walkUpdateWorkflowExecutionRequest, this.dataConverter, {
          initialContext: this.workflowSerializationContext(input.workflowExecution.workflowId!),
        });
      }
      do {
        response = await this.workflowService.updateWorkflowExecution(request);
      } while (
        response.stage < UpdateWorkflowExecutionLifecycleStage.UPDATE_WORKFLOW_EXECUTION_LIFECYCLE_STAGE_ACCEPTED
      );
      await decodeExternalStorageReferences(response, walkUpdateWorkflowExecutionResponse, this.dataConverter, {
        initialContext:
          outcomeSerializationContext(response) ??
          this.workflowSerializationContext(input.workflowExecution.workflowId!),
      });
      await visit(
        response,
        walkUpdateWorkflowExecutionResponse,
        externalStorageRetrieveVisitOptions({
          externalStorage: this.dataConverter.externalStorage,
          payloadCache: this.payloadCache,
          driverOperationLimit: this.driverOperationLimit,
        })
      );
    } catch (err) {
      this.rethrowUpdateGrpcError(err, 'Workflow Update failed', input.workflowExecution);
    }
    const internalOptions = (input.options as InternalWorkflowUpdateOptions)[InternalWorkflowUpdateOptionsSymbol];
    if (internalOptions != null) {
      // Capture the link the server attached to the Update response so the Nexus helper can add it
      // as a handler link. Older servers leave it unset.
      internalOptions.responseLink = response.link ?? undefined;
      // Capture the terminal outcome (if any) so the Nexus helper can distinguish an already-completed
      // Update (return a synchronous result) from one that is merely accepted (return async).
      internalOptions.outcome = response.outcome ?? undefined;
    }
    return {
      updateId: request.request!.meta!.updateId!,

      workflowRunId: response.updateRef!.workflowExecution!.runId!,
      outcome: response.outcome ?? undefined,
      outcomeSerializationContext: outcomeSerializationContext(response),
      outputTypeInfo: input.typeInfo?.outputType,
    };
  }

  /**
   * Send the Update-With-Start MultiOperation request.
   *
   * Used as the final function of the interceptor chain during
   * startUpdateWithStart and executeUpdateWithStart.
   */
  protected async _updateWithStartHandler(
    waitForStage: WorkflowUpdateStage,
    onStart: (startResponse: temporal.api.workflowservice.v1.IStartWorkflowExecutionResponse) => void,
    onStartError: (err: any) => void,
    input: WorkflowStartUpdateWithStartInput
  ): Promise<WorkflowStartUpdateWithStartOutput> {
    const startInput: WorkflowStartInput = {
      workflowType: input.workflowType,
      options: input.workflowStartOptions,
      headers: input.workflowStartHeaders,
    };
    const updateInput: WorkflowStartUpdateInput = {
      updateName: input.updateName,
      args: input.updateArgs,
      typeInfo: input.updateTypeInfo,
      workflowExecution: {
        workflowId: input.workflowStartOptions.workflowId,
      },
      options: input.updateOptions,
      headers: input.updateHeaders,
    };
    let seenStart = false;
    try {
      const startRequest = await this.createStartWorkflowRequest(startInput);
      const waitForStageProto = encodeWorkflowUpdateStage(waitForStage)!;
      const updateRequest = await this._createUpdateWorkflowRequest(waitForStageProto, updateInput);
      const multiOpReq: temporal.api.workflowservice.v1.IExecuteMultiOperationRequest = {
        namespace: this.options.namespace,
        operations: [
          {
            startWorkflow: startRequest,
          },
          {
            updateWorkflow: updateRequest,
          },
        ],
      };

      let multiOpResp: temporal.api.workflowservice.v1.IExecuteMultiOperationResponse;
      let startResp: temporal.api.workflowservice.v1.IStartWorkflowExecutionResponse;
      let updateResp: temporal.api.workflowservice.v1.IUpdateWorkflowExecutionResponse;
      let reachedStage: temporal.api.enums.v1.UpdateWorkflowExecutionLifecycleStage;
      // Repeatedly send ExecuteMultiOperation until update is durable (if the server receives a request with
      // an update ID that already exists, it responds with information for the existing update). If the
      // requested wait stage is COMPLETED, further polling is done before returning the UpdateHandle.
      const externalStorage = this.dataConverter.externalStorage;
      if (externalStorage) {
        await visit(
          multiOpReq,
          walkExecuteMultiOperationRequest,
          externalStorageStoreVisitOptions({
            externalStorage,
            namespace: this.options.namespace,
            driverOperationLimit: this.driverOperationLimit,
            initialTarget: {
              kind: 'workflow',
              namespace: this.options.namespace,
              id: input.workflowStartOptions.workflowId,
              type: input.workflowType,
            },
            payloadCache: this.payloadCache,
          })
        );
        await encodeExternalStorageReferences(multiOpReq, walkExecuteMultiOperationRequest, this.dataConverter, {
          initialContext: this.workflowSerializationContext(input.workflowStartOptions.workflowId),
        });
      }
      do {
        multiOpResp = await this.workflowService.executeMultiOperation(multiOpReq);
        const multiOpUpdateResp = multiOpResp.responses?.[1]?.updateWorkflow;
        await decodeExternalStorageReferences(multiOpResp, walkExecuteMultiOperationResponse, this.dataConverter, {
          initialContext:
            (multiOpUpdateResp != null ? outcomeSerializationContext(multiOpUpdateResp) : undefined) ??
            this.workflowSerializationContext(input.workflowStartOptions.workflowId),
        });
        await visit(
          multiOpResp,
          walkExecuteMultiOperationResponse,
          externalStorageRetrieveVisitOptions({
            externalStorage: this.dataConverter.externalStorage,
            payloadCache: this.payloadCache,
            driverOperationLimit: this.driverOperationLimit,
          })
        );
        startResp = multiOpResp.responses?.[0]
          ?.startWorkflow as temporal.api.workflowservice.v1.IStartWorkflowExecutionResponse;
        if (!seenStart) {
          onStart(startResp);
          seenStart = true;
        }
        updateResp = multiOpResp.responses?.[1]
          ?.updateWorkflow as temporal.api.workflowservice.v1.IUpdateWorkflowExecutionResponse;
        reachedStage =
          updateResp.stage ??
          UpdateWorkflowExecutionLifecycleStage.UPDATE_WORKFLOW_EXECUTION_LIFECYCLE_STAGE_UNSPECIFIED;
      } while (reachedStage < UpdateWorkflowExecutionLifecycleStage.UPDATE_WORKFLOW_EXECUTION_LIFECYCLE_STAGE_ACCEPTED);
      return {
        workflowExecution: {
          workflowId: updateResp.updateRef!.workflowExecution!.workflowId!,
          runId: updateResp.updateRef!.workflowExecution!.runId!,
        },
        updateId: updateRequest.request!.meta!.updateId!,
        updateOutcome: updateResp.outcome ?? undefined,
        updateOutcomeSerializationContext: outcomeSerializationContext(updateResp),
        updateOutputTypeInfo: input.updateTypeInfo?.outputType,
      };
    } catch (thrownError) {
      let err = thrownError;
      if (isGrpcServiceError(err) && err.code === grpcStatus.ALREADY_EXISTS) {
        err = new WorkflowExecutionAlreadyStartedError(
          'Workflow execution already started',
          input.workflowStartOptions.workflowId,
          input.workflowType,
          extractWorkflowExecutionAlreadyStartedRunId(err)
        );
      }
      if (!seenStart) {
        onStartError(err);
      }
      if (isGrpcServiceError(err)) {
        this.rethrowUpdateGrpcError(err, 'Update-With-Start failed', updateInput.workflowExecution);
      }
      throw err;
    }
  }

  protected createWorkflowUpdateHandle<Ret>(
    updateId: string,
    workflowId: string,
    workflowRunId?: string,
    outcome?: temporal.api.update.v1.IOutcome,
    outputTypeInfo?: TypeInfo,
    outcomeContext?: NexusSerializationContext
  ): WorkflowUpdateHandle<Ret> {
    const dataConverter = this.dataConverter;
    const workflowContext = this.workflowSerializationContext(workflowId);
    return {
      updateId,
      workflowId,
      workflowRunId,
      result: async () => {
        const completed =
          outcome != null
            ? { outcome, context: outcomeContext }
            : await this.pollForUpdateOutcomeWithContext(updateId, { workflowId, runId: workflowRunId });
        const completedOutcome = completed.outcome;
        // An Update sent by a Nexus operation handler encodes its outcome with the handler's context
        const context = completed.context ?? workflowContext;
        if (completedOutcome.failure) {
          throw new WorkflowUpdateFailedError(
            'Workflow Update failed',
            await decodeOptionalFailureToOptionalError(dataConverter, completedOutcome.failure, context)
          );
        } else {
          // PayloadTypeInfo stores output metadata without its application type, so TypeScript cannot know that this
          // TypeInfo produces the Ret promised by the handle. Assert that relationship once, immediately before decoding.
          return await decodeFromPayloadsAtIndex<Ret, unknown>(
            dataConverter,
            0,
            completedOutcome.success?.payloads,
            context,
            outputTypeInfo as TypeInfo<Ret, unknown> | undefined
          );
        }
      },
    };
  }

  /**
   * Poll Update until a response with an outcome is received; return that outcome.
   * This is used directly; no interceptor is available.
   */
  protected async _pollForUpdateOutcome(
    updateId: string,
    workflowExecution: temporal.api.common.v1.IWorkflowExecution
  ): Promise<temporal.api.update.v1.IOutcome> {
    return (await this.pollForUpdateOutcomeWithContext(updateId, workflowExecution)).outcome;
  }

  /**
   * Poll Update until a response with an outcome is received; return that outcome and the
   * serialization context it was encoded with, if not the Workflow's.
   */
  private async pollForUpdateOutcomeWithContext(
    updateId: string,
    workflowExecution: temporal.api.common.v1.IWorkflowExecution
  ): Promise<{ outcome: temporal.api.update.v1.IOutcome; context?: NexusSerializationContext }> {
    const req: temporal.api.workflowservice.v1.IPollWorkflowExecutionUpdateRequest = {
      namespace: this.options.namespace,
      updateRef: { workflowExecution, updateId },
      identity: this.options.identity,
      waitPolicy: {
        lifecycleStage: encodeWorkflowUpdateStage(WorkflowUpdateStage.COMPLETED),
      },
    };
    for (;;) {
      try {
        const response = await this.workflowService.pollWorkflowExecutionUpdate(req);
        await decodeExternalStorageReferences(response, walkPollWorkflowExecutionUpdateResponse, this.dataConverter, {
          initialContext:
            outcomeSerializationContext(response) ??
            (workflowExecution.workflowId
              ? this.workflowSerializationContext(workflowExecution.workflowId)
              : undefined),
        });
        await visit(
          response,
          walkPollWorkflowExecutionUpdateResponse,
          externalStorageRetrieveVisitOptions({
            externalStorage: this.dataConverter.externalStorage,
            payloadCache: this.payloadCache,
            driverOperationLimit: this.driverOperationLimit,
          })
        );
        if (response.outcome) {
          return { outcome: response.outcome, context: outcomeSerializationContext(response) };
        }
      } catch (err) {
        const wE = typeof workflowExecution.workflowId === 'string' ? workflowExecution : undefined;
        this.rethrowUpdateGrpcError(err, 'Workflow Update Poll failed', wE as WorkflowExecution);
      }
    }
  }

  /**
   * Use given input to make a signalWorkflowExecution call to the service
   *
   * Used as the final function of the signal interceptor chain
   */
  protected async _signalWorkflowHandler(input: WorkflowSignalInput): Promise<void> {
    const dataConverter = this.dataConverter;
    const context = this.workflowSerializationContext(input.workflowExecution.workflowId!);
    const internalOptions = (input as InternalWorkflowSignalInput)[InternalWorkflowSignalOptionsSymbol];
    const req: temporal.api.workflowservice.v1.ISignalWorkflowExecutionRequest = {
      identity: this.options.identity,
      namespace: this.options.namespace,
      workflowExecution: input.workflowExecution,
      requestId: internalOptions?.requestId ?? randomUUID(),
      // control is unused,
      signalName: input.signalName,
      header: { fields: input.headers },
      input: {
        payloads: await encodeToPayloadsWithContext(dataConverter, context, input.args, input.typeInfo?.inputTypes),
      },
      links: internalOptions?.links,
    };
    try {
      const externalStorage = this.dataConverter.externalStorage;
      if (externalStorage) {
        await visit(
          req,
          walkSignalWorkflowExecutionRequest,
          externalStorageStoreVisitOptions({
            externalStorage,
            namespace: this.options.namespace,
            driverOperationLimit: this.driverOperationLimit,
            initialTarget: {
              kind: 'workflow',
              namespace: this.options.namespace,
              id: input.workflowExecution.workflowId,
            },
            payloadCache: this.payloadCache,
          })
        );
        await encodeExternalStorageReferences(req, walkSignalWorkflowExecutionRequest, this.dataConverter, {
          initialContext: context,
        });
      }
      const response = await this.workflowService.signalWorkflowExecution(req);
      if (internalOptions != null) {
        // Servers that support CHASM signal response links (1.31 and up) return a response link
        // pointing at the WorkflowExecutionSignaled event; older servers leave it unset.
        internalOptions.responseLink = response.link ?? undefined;
      }
    } catch (err) {
      this.rethrowGrpcError(err, 'Failed to signal Workflow', input.workflowExecution);
    }
  }

  /**
   * Use given input to make a signalWithStartWorkflowExecution call to the service
   *
   * Used as the final function of the signalWithStart interceptor chain
   */
  protected async _signalWithStartWorkflowHandler(input: WorkflowSignalWithStartInput): Promise<string> {
    const { identity } = this.options;
    const { options, workflowType, signalName, signalArgs, signalTypeInfo, headers } = input;
    const dataConverter = this.dataConverter;
    const context = this.workflowSerializationContext(options.workflowId);
    const internalOptions = (options as InternalWorkflowStartOptions)[InternalWorkflowStartOptionsSymbol];
    const req: temporal.api.workflowservice.v1.ISignalWithStartWorkflowExecutionRequest = {
      namespace: this.options.namespace,
      identity,
      requestId: internalOptions?.requestId ?? randomUUID(),
      workflowId: options.workflowId,
      workflowIdReusePolicy: encodeWorkflowIdReusePolicy(options.workflowIdReusePolicy),
      workflowIdConflictPolicy: encodeWorkflowIdConflictPolicy(options.workflowIdConflictPolicy),
      workflowType: { name: workflowType },
      input: {
        payloads: await encodeToPayloadsWithContext(dataConverter, context, options.args, options.typeInfo?.inputTypes),
      },
      signalName,
      signalInput: {
        payloads: await encodeToPayloadsWithContext(dataConverter, context, signalArgs, signalTypeInfo?.inputTypes),
      },
      taskQueue: {
        kind: temporal.api.enums.v1.TaskQueueKind.TASK_QUEUE_KIND_NORMAL,
        name: options.taskQueue,
      },
      workflowExecutionTimeout: options.workflowExecutionTimeout,
      workflowRunTimeout: options.workflowRunTimeout,
      workflowTaskTimeout: options.workflowTaskTimeout,
      workflowStartDelay: options.startDelay,
      retryPolicy: options.retry ? compileRetryPolicy(options.retry) : undefined,
      memo: options.memo ? { fields: await encodeMapToPayloads(dataConverter, options.memo, context) } : undefined,
      searchAttributes:
        options.searchAttributes || options.typedSearchAttributes
          ? {
              indexedFields: encodeUnifiedSearchAttributes(options.searchAttributes, options.typedSearchAttributes),
            }
          : undefined,
      cronSchedule: options.cronSchedule,
      header: { fields: headers },
      userMetadata: await encodeUserMetadata(dataConverter, options.staticSummary, options.staticDetails, context),
      priority: options.priority ? compilePriority(options.priority) : undefined,
      versioningOverride: options.versioningOverride ?? undefined,
      links: internalOptions?.links,
    };
    try {
      const externalStorage = this.dataConverter.externalStorage;
      if (externalStorage) {
        await visit(
          req,
          walkSignalWithStartWorkflowExecutionRequest,
          externalStorageStoreVisitOptions({
            externalStorage,
            namespace: this.options.namespace,
            driverOperationLimit: this.driverOperationLimit,
            initialTarget: {
              kind: 'workflow',
              namespace: this.options.namespace,
              id: req.workflowId ?? undefined,
              type: workflowType,
            },
            payloadCache: this.payloadCache,
          })
        );
        await encodeExternalStorageReferences(req, walkSignalWithStartWorkflowExecutionRequest, this.dataConverter, {
          initialContext: context,
        });
      }
      const response = await this.workflowService.signalWithStartWorkflowExecution(req);
      if (internalOptions != null) {
        // Servers that support CHASM signal response links (1.31 and up) return a response link
        // pointing at the WorkflowExecutionSignaled event; older servers leave it unset.
        internalOptions.responseLink = response.signalLink ?? undefined;
      }
      return response.runId;
    } catch (err: any) {
      if (err.code === grpcStatus.ALREADY_EXISTS) {
        throw new WorkflowExecutionAlreadyStartedError(
          'Workflow execution already started',
          options.workflowId,
          workflowType,
          extractWorkflowExecutionAlreadyStartedRunId(err)
        );
      }
      this.rethrowGrpcError(err, 'Failed to signalWithStart Workflow', { workflowId: options.workflowId });
    }
  }

  /**
   * Use given input to make startWorkflowExecution call to the service
   *
   * Used as the final function of the start interceptor chain
   */
  protected async _startWorkflowHandler(input: WorkflowStartInput): Promise<WorkflowStartOutput> {
    const req = await this.createStartWorkflowRequest(input);
    const { options: opts, workflowType } = input;
    const internalOptions = (opts as InternalWorkflowStartOptions)[InternalWorkflowStartOptionsSymbol];
    try {
      const externalStorage = this.dataConverter.externalStorage;
      if (externalStorage) {
        await visit(
          req,
          walkStartWorkflowExecutionRequest,
          externalStorageStoreVisitOptions({
            externalStorage,
            namespace: this.options.namespace,
            driverOperationLimit: this.driverOperationLimit,
            initialTarget: {
              kind: 'workflow',
              namespace: req.namespace ?? this.options.namespace,
              id: req.workflowId ?? undefined,
              type: workflowType,
            },
            payloadCache: this.payloadCache,
          })
        );
        await encodeExternalStorageReferences(req, walkStartWorkflowExecutionRequest, this.dataConverter, {
          initialContext: this.workflowSerializationContext(opts.workflowId),
        });
      }
      const response = await this.workflowService.startWorkflowExecution(req);
      if (internalOptions != null) {
        internalOptions.responseLink = response.link ?? undefined;
      }
      return {
        runId: response.runId,
        eagerlyStarted: response.eagerWorkflowTask != null,
      };
    } catch (err: any) {
      if (err.code === grpcStatus.ALREADY_EXISTS) {
        throw new WorkflowExecutionAlreadyStartedError(
          'Workflow execution already started',
          opts.workflowId,
          workflowType,
          extractWorkflowExecutionAlreadyStartedRunId(err)
        );
      }
      this.rethrowGrpcError(err, 'Failed to start Workflow', { workflowId: opts.workflowId });
    }
  }

  protected async createStartWorkflowRequest(input: WorkflowStartInput): Promise<StartWorkflowExecutionRequest> {
    const { options: opts, workflowType, headers } = input;
    const { identity, namespace } = this.options;
    const dataConverter = this.dataConverter;
    const context = this.workflowSerializationContext(opts.workflowId);
    const internalOptions = (opts as InternalWorkflowStartOptions)[InternalWorkflowStartOptionsSymbol];
    const supportsEagerStart = (this.connection as InternalConnectionLike)?.[InternalConnectionLikeSymbol]
      ?.supportsEagerStart;

    if (opts.requestEagerStart && !supportsEagerStart) {
      throw new Error(
        'Eager workflow start requires a NativeConnection shared between client and worker. ' +
          'Pass a NativeConnection via ClientOptions.connection, or disable requestEagerStart.'
      );
    }

    return {
      namespace,
      identity,
      requestId: internalOptions?.requestId ?? randomUUID(),
      workflowId: opts.workflowId,
      workflowIdReusePolicy: encodeWorkflowIdReusePolicy(opts.workflowIdReusePolicy),
      workflowIdConflictPolicy: encodeWorkflowIdConflictPolicy(opts.workflowIdConflictPolicy),
      workflowType: { name: workflowType },
      input: {
        payloads: await encodeToPayloadsWithContext(dataConverter, context, opts.args, opts.typeInfo?.inputTypes),
      },
      taskQueue: {
        kind: temporal.api.enums.v1.TaskQueueKind.TASK_QUEUE_KIND_NORMAL,
        name: opts.taskQueue,
      },
      workflowExecutionTimeout: opts.workflowExecutionTimeout,
      workflowRunTimeout: opts.workflowRunTimeout,
      workflowTaskTimeout: opts.workflowTaskTimeout,
      workflowStartDelay: opts.startDelay,
      retryPolicy: opts.retry ? compileRetryPolicy(opts.retry) : undefined,
      memo: opts.memo ? { fields: await encodeMapToPayloads(dataConverter, opts.memo, context) } : undefined,
      searchAttributes:
        opts.searchAttributes || opts.typedSearchAttributes
          ? {
              indexedFields: encodeUnifiedSearchAttributes(opts.searchAttributes, opts.typedSearchAttributes),
            }
          : undefined,
      cronSchedule: opts.cronSchedule,
      header: { fields: headers },
      userMetadata: await encodeUserMetadata(dataConverter, opts.staticSummary, opts.staticDetails, context),
      priority: opts.priority ? compilePriority(opts.priority) : undefined,
      versioningOverride: opts.versioningOverride ?? undefined,
      requestEagerExecution: opts.requestEagerStart,
      ...filterNullAndUndefined(internalOptions ?? {}),
    };
  }

  /**
   * Use given input to make terminateWorkflowExecution call to the service
   *
   * Used as the final function of the terminate interceptor chain
   */
  protected async _terminateWorkflowHandler(
    input: WorkflowTerminateInput
  ): Promise<TerminateWorkflowExecutionResponse> {
    const dataConverter = this.dataConverter;
    const context = this.workflowSerializationContext(input.workflowExecution.workflowId!);
    const req: temporal.api.workflowservice.v1.ITerminateWorkflowExecutionRequest = {
      namespace: this.options.namespace,
      identity: this.options.identity,
      ...input,
      details: {
        payloads: input.details ? await encodeToPayloadsWithContext(dataConverter, context, input.details) : undefined,
      },
      firstExecutionRunId: input.firstExecutionRunId,
    };
    try {
      const externalStorage = this.dataConverter.externalStorage;
      if (externalStorage) {
        await visit(
          req,
          walkTerminateWorkflowExecutionRequest,
          externalStorageStoreVisitOptions({
            externalStorage,
            namespace: this.options.namespace,
            driverOperationLimit: this.driverOperationLimit,
            initialTarget: {
              kind: 'workflow',
              namespace: this.options.namespace,
              id: input.workflowExecution.workflowId ?? undefined,
            },
            payloadCache: this.payloadCache,
          })
        );
        await encodeExternalStorageReferences(req, walkTerminateWorkflowExecutionRequest, this.dataConverter, {
          initialContext: context,
        });
      }
      return await this.workflowService.terminateWorkflowExecution(req);
    } catch (err) {
      this.rethrowGrpcError(err, 'Failed to terminate Workflow', input.workflowExecution);
    }
  }

  /**
   * Uses given input to make requestCancelWorkflowExecution call to the service
   *
   * Used as the final function of the cancel interceptor chain
   */
  protected async _cancelWorkflowHandler(input: WorkflowCancelInput): Promise<RequestCancelWorkflowExecutionResponse> {
    try {
      return await this.workflowService.requestCancelWorkflowExecution({
        namespace: this.options.namespace,
        identity: this.options.identity,
        requestId: randomUUID(),
        workflowExecution: input.workflowExecution,
        firstExecutionRunId: input.firstExecutionRunId,
      });
    } catch (err) {
      this.rethrowGrpcError(err, 'Failed to cancel workflow', input.workflowExecution);
    }
  }

  /**
   * Uses given input to make describeWorkflowExecution call to the service
   *
   * Used as the final function of the describe interceptor chain
   */
  protected async _describeWorkflowHandler(input: WorkflowDescribeInput): Promise<DescribeWorkflowExecutionResponse> {
    try {
      const response = await this.workflowService.describeWorkflowExecution({
        namespace: this.options.namespace,
        execution: input.workflowExecution,
      });
      await decodeExternalStorageReferences(response, walkDescribeWorkflowExecutionResponse, this.dataConverter, {
        initialContext: this.workflowSerializationContext(input.workflowExecution.workflowId!),
      });
      await visit(
        response,
        walkDescribeWorkflowExecutionResponse,
        externalStorageRetrieveVisitOptions({
          externalStorage: this.dataConverter.externalStorage,
          payloadCache: this.payloadCache,
          driverOperationLimit: this.driverOperationLimit,
        })
      );
      return response;
    } catch (err) {
      this.rethrowGrpcError(err, 'Failed to describe workflow', input.workflowExecution);
    }
  }

  /**
   * Uses given input to make getWorkflowExecutionHistory call(s) to the service
   *
   * Used as the final function of the fetchHistory interceptor chain
   */
  protected async _fetchHistoryHandler(input: WorkflowFetchHistoryInput): Promise<History> {
    let nextPageToken: Uint8Array | undefined = undefined;
    const events = Array<temporal.api.history.v1.IHistoryEvent>();
    for (;;) {
      const response: temporal.api.workflowservice.v1.GetWorkflowExecutionHistoryResponse =
        await this.workflowService.getWorkflowExecutionHistory({
          nextPageToken,
          namespace: this.options.namespace,
          execution: input.workflowExecution,
        });
      events.push(...(response.history?.events ?? []));
      nextPageToken = response.nextPageToken;
      if (nextPageToken == null || nextPageToken.length === 0) break;
    }
    return temporal.api.history.v1.History.create({ events });
  }

  /**
   * Create a new workflow handle for new or existing Workflow execution
   */
  protected _createWorkflowHandle<T extends Workflow>({
    workflowId,
    runId,
    firstExecutionRunId,
    interceptors,
    runIdForResult,
    ...resultOptions
  }: WorkflowHandleOptions): WorkflowHandle<T> {
    const _startUpdate = async <Ret, Args extends unknown[]>(
      def: UpdateDefinition<Ret, Args> | string,
      waitForStage: WorkflowUpdateStage,
      options?: WorkflowUpdateOptions & { args?: Args }
    ): Promise<WorkflowUpdateHandle<Ret>> => {
      const next = this._startUpdateHandler.bind(this, waitForStage);
      const fn = composeInterceptors(interceptors, 'startUpdate', next);
      const { args, typeInfo: callSiteTypeInfo, ...opts } = options ?? {};
      let updateName: string;
      let updateTypeInfo: PayloadTypeInfo | undefined;
      if (typeof def === 'string') {
        updateName = def;
        updateTypeInfo = callSiteTypeInfo;
      } else {
        if (callSiteTypeInfo !== undefined) {
          throw new TypeError(
            'Cannot provide call-site Update TypeInfo with an Update definition. ' +
              'Define TypeInfo when creating the Update definition instead.'
          );
        }
        updateName = def.name;
        updateTypeInfo = def.typeInfo;
      }
      const input = {
        workflowExecution: { workflowId, runId },
        firstExecutionRunId,
        updateName,
        args: args ?? [],
        typeInfo: updateTypeInfo,
        waitForStage,
        headers: {},
        options: opts,
      };
      const output = await fn(input);
      let outcome = output.outcome;
      let outcomeContext = output.outcomeSerializationContext;
      if (!outcome && waitForStage === WorkflowUpdateStage.COMPLETED) {
        ({ outcome, context: outcomeContext } = await this.pollForUpdateOutcomeWithContext(output.updateId, {
          workflowId,
          runId: output.workflowRunId,
        }));
      }
      return this.createWorkflowUpdateHandle(
        output.updateId,
        input.workflowExecution.workflowId,
        output.workflowRunId,
        outcome,
        output.outputTypeInfo,
        outcomeContext
      );
    };

    const _signal = async (
      sourceHandle: InternalWorkflowHandle,
      signalName: string,
      args: unknown[],
      typeInfo?: SignalTypeInfo
    ): Promise<void> => {
      const next = this._signalWorkflowHandler.bind(this);
      const fn = composeInterceptors(interceptors, 'signal', next);
      const input: InternalWorkflowSignalInput = {
        workflowExecution: { workflowId, runId },
        signalName,
        args,
        typeInfo,
        headers: {},
        // Forward any SDK-internal signal options (e.g. Nexus request links) that were attached to
        // this handle, and let the signal handler write the response link back onto the same payload.
        [InternalWorkflowSignalOptionsSymbol]: sourceHandle[InternalWorkflowSignalOptionsSymbol],
      };
      await fn(input);
    };

    const _query = async <Ret>(
      sourceHandle: InternalWorkflowHandle,
      queryType: string,
      args: unknown[],
      typeInfo?: PayloadTypeInfo
    ): Promise<Ret> => {
      const next = this._queryWorkflowHandler.bind(this);
      const fn = composeInterceptors(interceptors, 'query', next);
      const input: InternalWorkflowQueryInput = {
        workflowExecution: { workflowId, runId },
        queryRejectCondition: encodeQueryRejectCondition(this.options.queryRejectCondition),
        queryType,
        args,
        typeInfo,
        headers: {},
        // Forward any SDK-internal query options (e.g. the Nexus response-link slot) that were
        // attached to this handle, and let the query handler write the response link back onto the
        // same payload.
        [InternalWorkflowQueryOptionsSymbol]: sourceHandle[InternalWorkflowQueryOptionsSymbol],
      };
      return (await fn(input)) as Ret;
    };

    return {
      client: this,
      workflowId,
      async result(): Promise<WorkflowResultType<T>> {
        return this.client.result(workflowId, runIdForResult, resultOptions);
      },
      async terminate(reason?: string) {
        const next = this.client._terminateWorkflowHandler.bind(this.client);
        const fn = composeInterceptors(interceptors, 'terminate', next);
        return await fn({
          workflowExecution: { workflowId, runId },
          reason,
          firstExecutionRunId,
        });
      },
      async cancel() {
        const next = this.client._cancelWorkflowHandler.bind(this.client);
        const fn = composeInterceptors(interceptors, 'cancel', next);
        return await fn({
          workflowExecution: { workflowId, runId },
          firstExecutionRunId,
        });
      },
      async describe() {
        const next = this.client._describeWorkflowHandler.bind(this.client);
        const fn = composeInterceptors(interceptors, 'describe', next);
        const raw = await fn({
          workflowExecution: { workflowId, runId },
        });
        const info = await executionInfoFromRaw(
          raw.workflowExecutionInfo ?? {},
          this.client.dataConverter,
          raw,
          this.client.options.namespace
        );
        const userMetadata = raw.executionConfig?.userMetadata;
        const context = this.client.workflowSerializationContext(workflowId);
        return {
          ...info,
          staticDetails: async () =>
            (await decodeOptionalSinglePayload(this.client.dataConverter, userMetadata?.details, context)) ?? undefined,
          staticSummary: async () =>
            (await decodeOptionalSinglePayload(this.client.dataConverter, userMetadata?.summary, context)) ?? undefined,
          raw,
        };
      },
      async fetchHistory() {
        const next = this.client._fetchHistoryHandler.bind(this.client);
        const fn = composeInterceptors(interceptors, 'fetchHistory', next);
        return await fn({
          workflowExecution: { workflowId, runId },
        });
      },
      async startUpdate<Ret, Args extends any[]>(
        def: UpdateDefinition<Ret, Args> | string,
        options: WorkflowUpdateOptions & {
          args?: Args;
          waitForStage: typeof WorkflowUpdateStage.ACCEPTED;
        }
      ): Promise<WorkflowUpdateHandle<Ret>> {
        return await _startUpdate(def, options.waitForStage, options);
      },
      async executeUpdate<Ret, Args extends any[]>(
        def: UpdateDefinition<Ret, Args> | string,
        options?: WorkflowUpdateOptions & { args?: Args }
      ): Promise<Ret> {
        const handle = await _startUpdate(def, WorkflowUpdateStage.COMPLETED, options);
        return await handle.result();
      },
      getUpdateHandle<Ret>(updateId: string, options?: GetWorkflowUpdateHandleOptions): WorkflowUpdateHandle<Ret> {
        return this.client.createWorkflowUpdateHandle(
          updateId,
          workflowId,
          options?.workflowRunId ?? runId,
          undefined,
          options?.typeInfo?.outputType
        );
      },
      async signal<Args extends any[]>(def: SignalDefinition<Args> | string, ...args: Args): Promise<void> {
        if (typeof def === 'string') {
          await _signal(this, def, args);
        } else {
          await _signal(this, def.name, args, def.typeInfo);
        }
      },
      async signalWithOptions<Args extends any[]>(
        signalName: string,
        options: WorkflowSignalOptions<Args>
      ): Promise<void> {
        await _signal(this, signalName, options.args ?? [], options.typeInfo);
      },
      async query<Ret, Args extends any[]>(def: QueryDefinition<Ret, Args> | string, ...args: Args): Promise<Ret> {
        if (typeof def === 'string') {
          return await _query(this, def, args);
        } else {
          return await _query(this, def.name, args, def.typeInfo);
        }
      },
      async queryWithOptions<Ret, Args extends any[]>(
        queryName: string,
        options: WorkflowQueryOptions<Args>
      ): Promise<Ret> {
        return await _query(this, queryName, options.args ?? [], options.typeInfo);
      },
    };
  }

  /**
   * Create a handle to an existing Workflow.
   *
   * - If only `workflowId` is passed, and there are multiple Workflow Executions with that ID, the handle will refer to
   *   the most recent one.
   * - If `workflowId` and `runId` are passed, the handle will refer to the specific Workflow Execution with that Run
   *   ID.
   * - If `workflowId` and {@link GetWorkflowHandleOptions.firstExecutionRunId} are passed, the handle will refer to the
   *   most recent Workflow Execution in the *Chain* that started with `firstExecutionRunId`.
   *
   * A *Chain* is a series of Workflow Executions that share the same Workflow ID and are connected by:
   * - Being part of the same {@link https://docs.temporal.io/typescript/clients#scheduling-cron-workflows | Cron}
   * - {@link https://docs.temporal.io/typescript/workflows#continueasnew | Continue As New}
   * - {@link https://typescript.temporal.io/api/interfaces/client.workflowoptions/#retry | Retries}
   *
   * This method does not validate `workflowId`. If there is no Workflow Execution with the given `workflowId`, handle
   * methods like `handle.describe()` will throw a {@link WorkflowNotFoundError} error.
   */
  public getHandle<T extends Workflow>(
    workflowId: string,
    runId: string | undefined,
    options: WorkflowHandleDefinitionOptions<T>
  ): WorkflowHandle<T>;
  public getHandle<T extends Workflow>(
    workflowId: string,
    runId?: string,
    options?: GetWorkflowHandleOptions<WorkflowResultType<T>>
  ): WorkflowHandle<T>;
  public getHandle<T extends Workflow>(
    workflowId: string,
    runId?: string,
    options?: Replace<GetWorkflowHandleOptions, { workflow?: Workflow }>
  ): WorkflowHandle<T> {
    const typeInfo =
      options?.typeInfo ?? (options?.workflow ? extractWorkflowTypeAndConfig(options.workflow).typeInfo : undefined);
    const interceptors = this.getOrMakeInterceptors(workflowId, runId);

    return this._createWorkflowHandle({
      workflowId,
      runId,
      firstExecutionRunId: options?.firstExecutionRunId,
      runIdForResult: runId ?? options?.firstExecutionRunId,
      interceptors,
      followRuns: options?.followRuns ?? true,
      typeInfo,
    });
  }

  protected async *_list(input: WorkflowListInput): AsyncIterable<WorkflowExecutionInfo> {
    let nextPageToken: Uint8Array = Buffer.alloc(0);
    for (;;) {
      let response: temporal.api.workflowservice.v1.ListWorkflowExecutionsResponse;
      try {
        response = await this.workflowService.listWorkflowExecutions({
          namespace: this.options.namespace,
          query: input.query,
          nextPageToken,
          pageSize: input.pageSize,
        });
        await decodeExternalStorageReferences(response, walkListWorkflowExecutionsResponse, this.dataConverter, {
          deriveContext: workflowContextDeriver(this.options.namespace),
        });
        await visit(
          response,
          walkListWorkflowExecutionsResponse,
          externalStorageRetrieveVisitOptions({
            externalStorage: this.dataConverter.externalStorage,
            payloadCache: this.payloadCache,
            driverOperationLimit: this.driverOperationLimit,
          })
        );
      } catch (e) {
        this.rethrowGrpcError(e, 'Failed to list workflows', undefined);
      }
      // Not decoding memo payloads concurrently even though we could have to keep the lazy nature of this iterator.
      // Decoding is done for `memo` fields which tend to be small.
      // We might decide to change that based on user feedback.
      for (const raw of response.executions) {
        yield await executionInfoFromRaw(raw, this.dataConverter, raw, this.options.namespace);
      }
      nextPageToken = response.nextPageToken;
      if (nextPageToken == null || nextPageToken.length === 0) break;
    }
  }

  /**
   * Return a list of Workflow Executions matching the given `query`.
   *
   * Note that the list of Workflow Executions returned is approximate and eventually consistent.
   *
   * More info on the concept of "visibility" and the query syntax on the Temporal documentation site:
   * https://docs.temporal.io/visibility
   */
  public list(options?: ListOptions): AsyncWorkflowListIterable {
    const input: WorkflowListInput = {
      query: options?.query,
      pageSize: options?.pageSize,
    };
    // Deprecated interceptor factories require a workflowId and are skipped for client-level list.
    const interceptors = Array.isArray(this.options.interceptors) ? this.options.interceptors : [];
    const list = composeInterceptors(interceptors, 'list', this._list.bind(this));
    const interceptedList: AsyncIterable<WorkflowExecutionInfo> = {
      [Symbol.asyncIterator]: () => list(input)[Symbol.asyncIterator](),
    };
    return {
      [Symbol.asyncIterator]: () => interceptedList[Symbol.asyncIterator](),
      intoHistories: (intoHistoriesOptions?: IntoHistoriesOptions) => {
        return mapAsyncIterable(
          interceptedList,
          async ({ workflowId, runId }) => ({
            workflowId,
            history: await this.getHandle(workflowId, runId).fetchHistory(),
          }),
          {
            concurrency: intoHistoriesOptions?.concurrency ?? 5,
            bufferLimit: intoHistoriesOptions?.bufferLimit,
          }
        );
      },
    };
  }

  /**
   * Return the number of Workflow Executions matching the given `query`. If no `query` is provided, then return the
   * total number of Workflow Executions for this namespace.
   *
   * Note that the number of Workflow Executions returned is approximate and eventually consistent.
   *
   * More info on the concept of "visibility" and the query syntax on the Temporal documentation site:
   * https://docs.temporal.io/visibility
   */
  public async count(query?: string): Promise<CountWorkflowExecution> {
    let response: temporal.api.workflowservice.v1.CountWorkflowExecutionsResponse;
    try {
      response = await this.workflowService.countWorkflowExecutions({
        namespace: this.options.namespace,
        query,
      });
    } catch (e) {
      this.rethrowGrpcError(e, 'Failed to count workflows');
    }

    return decodeCountWorkflowExecutionsResponse(response);
  }

  protected getOrMakeInterceptors(workflowId: string, runId?: string): WorkflowClientInterceptor[] {
    if (typeof this.options.interceptors === 'object' && 'calls' in this.options.interceptors) {
      // oxlint-disable-next-line typescript/no-deprecated
      const factories = (this.options.interceptors as WorkflowClientInterceptors).calls ?? [];
      return factories.map((ctor) => ctor({ workflowId, runId }));
    }
    return Array.isArray(this.options.interceptors) ? (this.options.interceptors as WorkflowClientInterceptor[]) : [];
  }
}

@SymbolBasedInstanceOfError('QueryRejectedError')
export class QueryRejectedError extends Error {
  constructor(public readonly status: temporal.api.enums.v1.WorkflowExecutionStatus) {
    super('Query rejected');
  }
}

@SymbolBasedInstanceOfError('QueryNotRegisteredError')
export class QueryNotRegisteredError extends Error {
  constructor(
    message: string,
    public readonly code: grpcStatus
  ) {
    super(message);
  }
}
