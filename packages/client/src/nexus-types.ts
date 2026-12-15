import type * as nexus from 'nexus-rpc';
import type {
  Duration,
  OutputTypeInfo,
  RawValue,
  SearchAttributePair,
  SearchAttributeType,
  TypeInfo,
  TypedSearchAttributes,
} from '@temporalio/common';
import { makeProtoEnumConverters, type Replace } from '@temporalio/common/internal/internal-workflow';
import type { OnCompleteRequest, OnCompleteResponse } from '@temporalio/common/nexus';
import type { temporal } from '@temporalio/proto';

/**
 * Defines whether to allow re-using an operation ID from a previously *completed* Nexus operation.
 *
 * See {@link NexusOperationIdConflictPolicy} for handling ID duplication with a *running* operation.
 */
export const NexusOperationIdReusePolicy = {
  ALLOW_DUPLICATE: 'ALLOW_DUPLICATE',
  ALLOW_DUPLICATE_FAILED_ONLY: 'ALLOW_DUPLICATE_FAILED_ONLY',
  REJECT_DUPLICATE: 'REJECT_DUPLICATE',
} as const;
export type NexusOperationIdReusePolicy =
  (typeof NexusOperationIdReusePolicy)[keyof typeof NexusOperationIdReusePolicy];

export const [encodeNexusOperationIdReusePolicy, decodeNexusOperationIdReusePolicy] = makeProtoEnumConverters<
  temporal.api.enums.v1.NexusOperationIdReusePolicy,
  typeof temporal.api.enums.v1.NexusOperationIdReusePolicy,
  keyof typeof temporal.api.enums.v1.NexusOperationIdReusePolicy,
  typeof NexusOperationIdReusePolicy,
  'NEXUS_OPERATION_ID_REUSE_POLICY_'
>(
  {
    [NexusOperationIdReusePolicy.ALLOW_DUPLICATE]: 1,
    [NexusOperationIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY]: 2,
    [NexusOperationIdReusePolicy.REJECT_DUPLICATE]: 3,
    UNSPECIFIED: 0,
  } as const,
  'NEXUS_OPERATION_ID_REUSE_POLICY_'
);

/**
 * Defines how to resolve an operation ID conflict with a *running* Nexus operation.
 *
 * See {@link NexusOperationIdReusePolicy} for handling operation ID duplication with a *closed* operation.
 */
export const NexusOperationIdConflictPolicy = {
  FAIL: 'FAIL',
  USE_EXISTING: 'USE_EXISTING',
} as const;
export type NexusOperationIdConflictPolicy =
  (typeof NexusOperationIdConflictPolicy)[keyof typeof NexusOperationIdConflictPolicy];

export const [encodeNexusOperationIdConflictPolicy, decodeNexusOperationIdConflictPolicy] = makeProtoEnumConverters<
  temporal.api.enums.v1.NexusOperationIdConflictPolicy,
  typeof temporal.api.enums.v1.NexusOperationIdConflictPolicy,
  keyof typeof temporal.api.enums.v1.NexusOperationIdConflictPolicy,
  typeof NexusOperationIdConflictPolicy,
  'NEXUS_OPERATION_ID_CONFLICT_POLICY_'
>(
  {
    [NexusOperationIdConflictPolicy.FAIL]: 1,
    [NexusOperationIdConflictPolicy.USE_EXISTING]: 2,
    UNSPECIFIED: 0,
  } as const,
  'NEXUS_OPERATION_ID_CONFLICT_POLICY_'
);

/**
 * A general status for a Nexus operation, indicating whether it is currently running or in a terminal state.
 */
export const NexusOperationExecutionStatus = {
  RUNNING: 'RUNNING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELED: 'CANCELED',
  TERMINATED: 'TERMINATED',
  TIMED_OUT: 'TIMED_OUT',
} as const;
export type NexusOperationExecutionStatus =
  (typeof NexusOperationExecutionStatus)[keyof typeof NexusOperationExecutionStatus];

export const [encodeNexusOperationExecutionStatus, decodeNexusOperationExecutionStatus] = makeProtoEnumConverters<
  temporal.api.enums.v1.NexusOperationExecutionStatus,
  typeof temporal.api.enums.v1.NexusOperationExecutionStatus,
  keyof typeof temporal.api.enums.v1.NexusOperationExecutionStatus,
  typeof NexusOperationExecutionStatus,
  'NEXUS_OPERATION_EXECUTION_STATUS_'
>(
  {
    [NexusOperationExecutionStatus.RUNNING]: 1,
    [NexusOperationExecutionStatus.COMPLETED]: 2,
    [NexusOperationExecutionStatus.FAILED]: 3,
    [NexusOperationExecutionStatus.CANCELED]: 4,
    [NexusOperationExecutionStatus.TERMINATED]: 5,
    [NexusOperationExecutionStatus.TIMED_OUT]: 6,
    UNSPECIFIED: 0,
  } as const,
  'NEXUS_OPERATION_EXECUTION_STATUS_'
);

/**
 * A more detailed breakdown of {@link NexusOperationExecutionStatus.RUNNING}.
 */
export const PendingNexusOperationState = {
  SCHEDULED: 'SCHEDULED',
  BACKING_OFF: 'BACKING_OFF',
  STARTED: 'STARTED',
  BLOCKED: 'BLOCKED',
} as const;
export type PendingNexusOperationState = (typeof PendingNexusOperationState)[keyof typeof PendingNexusOperationState];

export const [encodePendingNexusOperationState, decodePendingNexusOperationState] = makeProtoEnumConverters<
  temporal.api.enums.v1.PendingNexusOperationState,
  typeof temporal.api.enums.v1.PendingNexusOperationState,
  keyof typeof temporal.api.enums.v1.PendingNexusOperationState,
  typeof PendingNexusOperationState,
  'PENDING_NEXUS_OPERATION_STATE_'
>(
  {
    [PendingNexusOperationState.SCHEDULED]: 1,
    [PendingNexusOperationState.BACKING_OFF]: 2,
    [PendingNexusOperationState.STARTED]: 3,
    [PendingNexusOperationState.BLOCKED]: 4,
    UNSPECIFIED: 0,
  } as const,
  'PENDING_NEXUS_OPERATION_STATE_'
);

/**
 * State of a Nexus operation cancellation.
 */
export const NexusOperationCancellationState = {
  SCHEDULED: 'SCHEDULED',
  BACKING_OFF: 'BACKING_OFF',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
  TIMED_OUT: 'TIMED_OUT',
  BLOCKED: 'BLOCKED',
} as const;
export type NexusOperationCancellationState =
  (typeof NexusOperationCancellationState)[keyof typeof NexusOperationCancellationState];

export const [encodeNexusOperationCancellationState, decodeNexusOperationCancellationState] = makeProtoEnumConverters<
  temporal.api.enums.v1.NexusOperationCancellationState,
  typeof temporal.api.enums.v1.NexusOperationCancellationState,
  keyof typeof temporal.api.enums.v1.NexusOperationCancellationState,
  typeof NexusOperationCancellationState,
  'NEXUS_OPERATION_CANCELLATION_STATE_'
>(
  {
    [NexusOperationCancellationState.SCHEDULED]: 1,
    [NexusOperationCancellationState.BACKING_OFF]: 2,
    [NexusOperationCancellationState.SUCCEEDED]: 3,
    [NexusOperationCancellationState.FAILED]: 4,
    [NexusOperationCancellationState.TIMED_OUT]: 5,
    [NexusOperationCancellationState.BLOCKED]: 6,
    UNSPECIFIED: 0,
  } as const,
  'NEXUS_OPERATION_CANCELLATION_STATE_'
);

export type RawNexusOperationExecutionInfo = temporal.api.nexus.v1.INexusOperationExecutionInfo;
export type RawNexusOperationExecutionListInfo = temporal.api.nexus.v1.INexusOperationExecutionListInfo;
export type RawNexusOperationExecutionCancellationInfo = temporal.api.nexus.v1.INexusOperationExecutionCancellationInfo;

/**
 * Cancellation state for a standalone Nexus operation.
 */
export interface NexusOperationExecutionCancellationInfo {
  /**
   * The time when cancellation was requested.
   */
  readonly requestedTime: Date | undefined;

  /**
   * The current state of the cancellation request.
   */
  readonly state: NexusOperationCancellationState | undefined;

  /**
   * The number of attempts made to deliver the cancel operation request.
   */
  readonly attempt: number;

  /**
   * The time when the last attempt completed.
   */
  readonly lastAttemptCompleteTime: Date | undefined;

  /**
   * The time when the next attempt is scheduled.
   */
  readonly nextAttemptScheduleTime: Date | undefined;

  /**
   * The last attempt's failure, if any.
   */
  readonly lastAttemptFailure: Error | undefined;

  /**
   * Blocked reason provides additional information if the cancellation state is {@link NexusOperationCancellationState.BLOCKED}.
   */
  readonly blockedReason: string | undefined;

  /**
   * The reason specified in the cancellation request.
   */
  readonly reason: string;

  /**
   * Underlying protobuf cancellation info.
   */
  readonly raw: RawNexusOperationExecutionCancellationInfo;
}

/**
 * Info for a standalone Nexus operation execution, from list response.
 */
export interface NexusOperationExecution {
  /**
   * Unique identifier of this operation.
   */
  readonly operationId: string;

  /**
   * The run ID of the standalone Nexus operation.
   */
  readonly runId: string;

  /**
   * Endpoint name.
   */
  readonly endpoint: string;

  /**
   * Service name.
   */
  readonly service: string;

  /**
   * Operation name.
   */
  readonly operation: string;

  /**
   * The time the operation was originally scheduled.
   */
  readonly scheduleTime: Date | undefined;

  /**
   * Time the operation reached a terminal status, if closed.
   */
  readonly closeTime: Date | undefined;

  /**
   * Current status of the operation.
   */
  readonly status: NexusOperationExecutionStatus | undefined;

  /**
   * Current set of search attributes if any.
   */
  readonly searchAttributes: TypedSearchAttributes;

  /**
   * Number of state transitions.
   */
  readonly stateTransitionCount: number;

  /**
   * Duration from scheduled to close time, only populated if closed.
   */
  readonly executionDuration: number | undefined;

  /**
   * Underlying protobuf info.
   */
  readonly raw: RawNexusOperationExecutionListInfo;
}

/**
 * Detailed information about a standalone Nexus operation execution.
 */
export type NexusOperationExecutionDescription = Replace<
  NexusOperationExecution,
  {
    raw: temporal.api.nexus.v1.INexusOperationExecutionInfo;
  }
> & {
  /**
   * More detailed breakdown if status is {@link NexusOperationExecutionStatus.RUNNING}.
   */
  readonly state: PendingNexusOperationState | undefined;

  /**
   * Schedule-to-close timeout for this operation in milliseconds.
   */
  readonly scheduleToCloseTimeout: number | undefined;

  /**
   * Schedule-to-start timeout for this operation in milliseconds.
   */
  readonly scheduleToStartTimeout: number | undefined;

  /**
   * Start-to-close timeout for this operation in milliseconds.
   */
  readonly startToCloseTimeout: number | undefined;

  /**
   * Current attempt number.
   */
  readonly attempt: number;

  /**
   * Scheduled time plus schedule_to_close_timeout.
   */
  readonly expirationTime: Date | undefined;

  /**
   * Time when the last attempt completed.
   */
  readonly lastAttemptCompleteTime: Date | undefined;

  /**
   * Time when the next attempt will be scheduled.
   */
  readonly nextAttemptScheduleTime: Date | undefined;

  /**
   * Failure from the last failed attempt, if any.
   */
  readonly lastAttemptFailure: Error | undefined;

  /**
   * Reason the operation is blocked, if any.
   */
  readonly blockedReason: string | undefined;

  /**
   * Server-generated request ID used as an idempotency token.
   */
  readonly requestId: string;

  /**
   * operationToken is only set for asynchronous operations after a successful start_operation call.
   */
  readonly operationToken: string | undefined;

  /**
   * Identity of the client that started this operation.
   */
  readonly identity: string;

  /**
   * Cancellation info if cancellation was requested.
   */
  readonly cancellationInfo: NexusOperationExecutionCancellationInfo | undefined;

  staticSummary: () => Promise<string | undefined>;
  staticDetails: () => Promise<string | undefined>;
};

/**
 * Count of standalone Nexus operation executions, optionally grouped by a search attribute.
 */
export interface NexusOperationExecutionCount {
  readonly count: number;
  readonly groups: readonly NexusOperationExecutionCountGroup[];
}

/**
 * A typed search attribute value within a Nexus operation count group.
 */
export interface NexusOperationExecutionCountGroupValue {
  readonly type: SearchAttributeType;
  readonly value: string | number | boolean | Date | string[];
}

/**
 * A group within a count aggregation.
 */
export interface NexusOperationExecutionCountGroup {
  readonly count: number;
  readonly groupValues: readonly NexusOperationExecutionCountGroupValue[];
}

/**
 * Options for starting a standalone Nexus operation via
 * {@link NexusServiceClient.startOperation} or {@link NexusServiceClient.executeOperation}.
 */
export interface StartNexusOperationOptions<O = unknown> {
  /**
   * Caller-side identifier for this operation. Must be unique among operations in the
   * same namespace, subject to {@link idReusePolicy} and {@link idConflictPolicy}.
   */
  id: string;

  /**
   * Schedule-to-close timeout for this operation.
   */
  scheduleToCloseTimeout?: Duration;

  /**
   * Schedule-to-start timeout for this operation.
   */
  scheduleToStartTimeout?: Duration;

  /**
   * Start-to-close timeout for this operation.
   */
  startToCloseTimeout?: Duration;

  /**
   * Single-line Temporal-markdown summary used by user interfaces to display operation metadata.
   */
  summary?: string;

  /**
   * How to handle an operation ID that was used by a previously closed operation.
   * @default {@link NexusOperationIdReusePolicy.ALLOW_DUPLICATE}
   */
  idReusePolicy?: NexusOperationIdReusePolicy;

  /**
   * How to handle an operation ID that is in use by a currently running operation.
   * @default {@link NexusOperationIdConflictPolicy.FAIL}
   */
  idConflictPolicy?: NexusOperationIdConflictPolicy;

  /**
   * Search attributes for indexing.
   */
  searchAttributes?: SearchAttributePair[] | TypedSearchAttributes;

  /**
   * Headers to attach to the Nexus request. Transmitted to the handler as-is.
   * Useful for propagating tracing information.
   */
  headers?: Record<string, string>;

  /**
   * Callbacks that report the outcome of the operation. Create them with {@link createCompletionCallback}.
   * Each callback must accept the output type of the operation.
   *
   * @experimental Nexus Handler Callbacks are experimental.
   */
  completionCallbacks?: readonly CompletionCallback<O>[];
}

declare const completionCallbackOutput: unique symbol;

/**
 * Callback that reports the outcome of a standalone Nexus operation to an on-complete operation.
 * Create callbacks with {@link createCompletionCallback}.
 *
 * `O` is the source operation output type that the callback accepts.
 *
 * @experimental Nexus Handler Callbacks are experimental.
 */
export interface CompletionCallback<in O = unknown> {
  /** Name of the on-complete service. */
  readonly service: string;
  /** Name of the on-complete operation. */
  readonly operation: string;
  /** Task queue of the Worker that runs the on-complete operation. */
  readonly taskQueue: string;
  /**
   * Value that the on-complete operation receives with the outcome.
   * By default the client encodes it with the context of the source operation.
   */
  readonly sourceContext: unknown;
  /** Select the receiver context for a worker that opts in to completion-source decoding. */
  readonly sourceContextSerialization?: 'receiving-callback';
  /** Type information for converting {@link sourceContext}. */
  readonly sourceContextType?: TypeInfo<unknown, unknown>;
  // Type-only member so callbacks for different output types are not interchangeable.
  readonly [completionCallbackOutput]?: (output: O) => void;
}

type OnCompleteOperationKey<S extends nexus.ServiceDefinition> = {
  [K in nexus.OperationKey<S['operations']>]: S['operations'][K] extends nexus.OperationDefinition<
    OnCompleteRequest<any, any>,
    OnCompleteResponse
  >
    ? K
    : never;
}[nexus.OperationKey<S['operations']>];

type OnCompleteOperationReference<S extends nexus.ServiceDefinition> =
  | OnCompleteOperationKey<S>
  | S['operations'][OnCompleteOperationKey<S>];

type ResolveOperation<S extends nexus.ServiceDefinition, R> =
  R extends nexus.OperationKey<S['operations']> ? S['operations'][R] : R;

// A union of operations yields a union of callbacks, each attachable only where its operation accepts the output.
type OnCompleteCallback<Op> =
  Op extends nexus.OperationDefinition<OnCompleteRequest<infer O, any>, any>
    ? CompletionCallback<[O] extends [RawValue] ? unknown : O>
    : never;

// A union of operations needs a source context that every one of them accepts, so intersect their contexts.
type OnCompleteSourceContext<Op> = (
  Op extends nexus.OperationDefinition<OnCompleteRequest<any, infer C>, any> ? (context: C) => void : never
) extends (context: infer C) => void
  ? C
  : never;

/**
 * Create a callback that reports the outcome of a standalone Nexus operation.
 *
 * When the source operation finishes, the server calls the on-complete operation on a Worker for `taskQueue` with
 * the result or failure and `sourceContext`. Delivery can repeat, so make the on-complete operation idempotent.
 *
 * The on-complete operation must take {@link OnCompleteRequest} and return {@link OnCompleteResponse}, with
 * `inputType` set to `createOnCompleteRequestTransferTypeConverter()` and `outputType` to
 * `onCompleteResponseTransferTypeConverter` from `@temporalio/nexus/notifications`. Pass the input converter's
 * `sourceContextT`, if any, as `sourceContextType`.
 *
 * Pass the service definition with an operation key or definition to check the source operation's output type, or
 * names to skip the check. An on-complete operation that receives `RawValue` accepts any output; its converter needs
 * `outputT: rawValueTypeInfo`.
 *
 * @experimental Nexus Handler Callbacks are experimental.
 */
export function createCompletionCallback<
  S extends nexus.ServiceDefinition,
  R extends OnCompleteOperationReference<S>,
>(options: {
  service: S;
  operation: R;
  taskQueue: string;
  sourceContextSerialization?: 'receiving-callback';
  sourceContext: OnCompleteSourceContext<ResolveOperation<S, R>>;
  sourceContextType?: TypeInfo<OnCompleteSourceContext<ResolveOperation<S, R>>, any>;
}): OnCompleteCallback<ResolveOperation<S, R>>;
export function createCompletionCallback<C>(options: {
  service: string;
  operation: string;
  taskQueue: string;
  sourceContextSerialization?: 'receiving-callback';
  sourceContext: C;
  sourceContextType?: TypeInfo<NoInfer<C>, unknown>;
}): CompletionCallback;
export function createCompletionCallback(options: {
  service: string | nexus.ServiceDefinition;
  operation: string | nexus.OperationDefinition<unknown, unknown>;
  taskQueue: string;
  sourceContextSerialization?: 'receiving-callback';
  sourceContext: unknown;
  sourceContextType?: TypeInfo<unknown, unknown>;
}): CompletionCallback {
  const { service, operation, taskQueue, sourceContext, sourceContextType, sourceContextSerialization } = options;
  let serviceName: string;
  let operationName: string;
  if (typeof service === 'string') {
    serviceName = service;
    operationName = typeof operation === 'string' ? operation : operation.name;
  } else {
    // A key or definition must resolve to one of the service's own operations, which also rejects inherited keys
    // such as `constructor`
    const definition = typeof operation === 'string' ? service.operations[operation] : operation;
    if (definition == null || !Object.values(service.operations).includes(definition)) {
      const name = typeof operation === 'string' ? operation : operation.name;
      throw new TypeError(`Operation ${name} is not an operation of service ${service.name}`);
    }
    serviceName = service.name;
    operationName = definition.name;
  }
  if (!serviceName || !operationName || !taskQueue) {
    throw new TypeError('Service, operation, and task queue must not be empty');
  }
  return {
    service: serviceName,
    operation: operationName,
    taskQueue,
    sourceContext,
    sourceContextType,
    sourceContextSerialization,
  };
}

/**
 * Options for {@link NexusClient.list}.
 */
export interface ListNexusOperationsOptions {
  /**
   * Visibility list filter query. See https://docs.temporal.io/list-filter for syntax.
   */
  query?: string;

  /**
   * Maximum number of operations to return per page.
   */
  pageSize?: number;
}

/**
 * Options for {@link NexusClient.getHandle}.
 */
export interface GetNexusOperationHandleOptions<R = any> {
  /**
   * Operation definitions are accepted through {@link NexusOperationHandleDefinitionOptions}.
   */
  operation?: never;

  /**
   * If provided, targets this specific run of the operation. If absent, targets the latest run.
   */
  runId?: string;

  /**
   * Type information for decoding the operation result.
   */
  typeInfo?: OutputTypeInfo<R>;
}

/**
 * Options for getting a Nexus Operation handle using an Operation definition.
 */
export type NexusOperationHandleDefinitionOptions<Op extends nexus.OperationDefinition<any, any>> = Replace<
  GetNexusOperationHandleOptions,
  { operation: Op; typeInfo?: never }
>;

/**
 * Options for {@link NexusOperationHandle.describe}
 */
// oxlint-disable-next-line typescript/no-empty-object-type
export interface DescribeNexusOperationOptions {}
