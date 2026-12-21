import { randomUUID } from 'node:crypto';
import { status as grpcStatus } from '@grpc/grpc-js';
import type {
  ActivityFunction,
  ActivitySerializationContext,
  LoadedDataConverter,
  Next,
  OutputTypeInfo,
  PayloadTypeInfo,
  Priority,
  RetryPolicy,
  SearchAttributePair,
  TypedSearchAttributes,
  TypeInfo,
} from '@temporalio/common';
import {
  compilePriority,
  compileRetryPolicy,
  convertDeploymentVersion,
  decodePriority,
  decompileRetryPolicy,
  ExternalStorageError,
  isActivityFunctionWithOptions,
} from '@temporalio/common';
import type { Duration } from '@temporalio/common/lib/time';
import { msOptionalToTs, msToNumber, optionalTsToDate, optionalTsToMs } from '@temporalio/common/lib/time';
import {
  composeInterceptors,
  decodeTypedSearchAttributes,
  encodeUnifiedSearchAttributes,
  nexusSerializationContextFromProto,
  searchAttributePayloadConverter,
  type Replace,
} from '@temporalio/common/internal/internal-workflow';
import {
  decodeArrayFromPayloads,
  decodeFromPayloadsAtIndex,
  decodeExternalStorageReferences,
  decodeOptionalFailureToOptionalError,
  encodeExternalStorageReferences,
  encodeToPayloadsWithContext,
  encodeUserMetadata,
  externalStorageRetrieveVisitOptions,
  externalStorageStoreVisitOptions,
  visit,
  walkDescribeActivityExecutionResponse,
  walkListActivityExecutionsResponse,
  walkPollActivityExecutionResponse,
  walkStartActivityExecutionRequest,
} from '@temporalio/common/internal/internal-non-workflow';
import { temporal } from '@temporalio/proto';
import type {
  ActivityCancelInput,
  ActivityClientInterceptor,
  ActivityCountInput,
  ActivityDescribeInput,
  ActivityGetResultInput,
  ActivityListInput,
  ActivityPauseInput,
  ActivityRestoreOriginalOptionsInput,
  ActivityStartInput,
  ActivityTerminateInput,
  ActivityUnpauseInput,
  ActivityUpdateOptionsInput,
} from './interceptors';
import type { AsyncCompletionClientOptions } from './async-completion-client';
import { AsyncCompletionClient } from './async-completion-client';
import type {
  ActivityExecutionDescription,
  ActivityExecutionInfo,
  ActivityIdConflictPolicy,
  ActivityIdReusePolicy,
  CountActivityExecutions,
} from './types';
import {
  decodeActivityExecutionStatus,
  decodePendingActivityState,
  encodeActivityIdConflictPolicy,
  encodeActivityIdReusePolicy,
} from './types';
import type { ErrorDetailsName } from './helpers';
import { rethrowKnownErrorTypes, trimGrpcTypeUrl, getGrpcStatusDetails } from './helpers';
import {
  isGrpcServiceError,
  ServiceError,
  ActivityNotFoundError,
  ActivityExecutionFailedError,
  ActivityExecutionAlreadyStartedError,
} from './errors';
import { type InternalActivityStartOptions, InternalActivityStartOptionsSymbol } from './internal';

/**
 * Options used to configure {@link ActivityClient}
 */
export interface ActivityClientOptions extends AsyncCompletionClientOptions {
  interceptors?: ActivityClientInterceptor[];
}

/**
 * Client for starting and managing Activities, and for asynchronous completion and heartbeating of Activities.
 * Includes all functionality of {@link AsyncCompletionClient}.
 *
 * Typically this client should not be instantiated directly, instead create the high level {@link Client} and use
 * {@link Client.activity} to interact with Activities.
 */
export class ActivityClient extends AsyncCompletionClient implements TypedActivityClient<any> {
  private readonly interceptedHandlers: {
    [K in keyof Required<ActivityClientInterceptor>]: Next<ActivityClientInterceptor, K>;
  };

  constructor(options?: ActivityClientOptions) {
    super(options);

    const interceptors = options?.interceptors ?? [];
    this.interceptedHandlers = {
      start: composeInterceptors(interceptors, 'start', this.startHandler.bind(this)),
      getResult: composeInterceptors(interceptors, 'getResult', this.getResultHandler.bind(this)),
      describe: composeInterceptors(interceptors, 'describe', this.describeHandler.bind(this)),
      cancel: composeInterceptors(interceptors, 'cancel', this.cancelHandler.bind(this)),
      terminate: composeInterceptors(interceptors, 'terminate', this.terminateHandler.bind(this)),
      list: composeInterceptors(interceptors, 'list', this.listHandler.bind(this)),
      count: composeInterceptors(interceptors, 'count', this.countHandler.bind(this)),
      pause: composeInterceptors(interceptors, 'pause', this.pauseHandler.bind(this)),
      unpause: composeInterceptors(interceptors, 'unpause', this.unpauseHandler.bind(this)),
      updateOptions: composeInterceptors(interceptors, 'updateOptions', this.updateOptionsHandler.bind(this)),
      restoreOriginalOptions: composeInterceptors(
        interceptors,
        'restoreOriginalOptions',
        this.restoreOriginalOptionsHandler.bind(this)
      ),
    };
  }

  /**
   * Returns this client as a {@link TypedActivityClient}. It enables strong type checking of Activity name, arguments
   * and result based on the provided Activity interface. Note that no new client object is created - this method only
   * affects type annotations.
   * @template T Activity interface to use for type checking. The returned client can only start activities present in
   * this interface.
   */
  typed<T>(): TypedActivityClient<T> {
    return this;
  }

  /**
   * Starts new Standalone Activity execution.
   *
   * @param activity Name of the activity to start.
   * @param options Options controlling the start and execution of the activity.
   * @returns Handle to the started activity. The handle's `runId` property will be set to the started run.
   */
  async start<R = any>(activity: string, options: ActivityOptions): Promise<ActivityHandle<R>> {
    return this.interceptedHandlers.start({
      activityType: activity,
      options,
      headers: {},
    });
  }

  /**
   * Executes a Standalone Activity until completion and returns the result.
   * @param activity Name of the activity to start.
   * @param options Options controlling the activity execution.
   * @returns Result of the activity.
   */
  async execute<R = any>(activity: string, options: ActivityOptions): Promise<R> {
    const handle = await this.start(activity, options);
    return handle.result();
  }

  /**
   * Creates an Activity handle from ID and optionally from run ID. If `runId` is not set, the handle will refer to the
   * newest Activity run with the given Activity ID.
   *
   * Note 1: this function always succeeds. If the provided ID is invalid, an error will only be thrown when calling
   * the handle's methods.
   *
   * Note 2: if `runID` is not set when calling `getHandle`, then `runId` property of the returned handle will always
   * remain unset, even after method calls are performed. To get the run ID of the targeted activity execution, call
   * {@link ActivityHandle.describe} and read the `activityRunId` field of the returned {@link ActivityExecutionDescription}.
   *
   * @param activityId ID of the Activity.
   * @param runId Optional run ID of the specific Activity execution.
   * @returns Handle to the specified activity execution.
   */
  getHandle<R = any>(activityId: string, runId?: string): ActivityHandle<R> {
    return this.createHandle(activityId, runId);
  }

  /**
   * Creates an Activity handle using options that may include an Activity definition or result TypeInfo.
   *
   * @param activityId ID of the Activity.
   * @param options Options identifying the Activity run and describing its result type.
   * @returns Handle to the specified Activity execution.
   */
  getHandleWithOptions<A extends ActivityFunction>(
    activityId: string,
    options: ActivityHandleDefinitionOptions<A>
  ): ActivityHandle<Awaited<ReturnType<A>>>;
  getHandleWithOptions<R = any>(activityId: string, options: GetActivityHandleOptions<R>): ActivityHandle<R>;
  getHandleWithOptions(
    activityId: string,
    options: Replace<GetActivityHandleOptions, { activity?: ActivityFunction }>
  ): ActivityHandle {
    const outputType =
      options.typeInfo?.outputType ??
      (isActivityFunctionWithOptions(options.activity)
        ? options.activity.activityDefinitionOptions.typeInfo?.outputType
        : undefined);
    return this.createHandle(activityId, options.runId, outputType);
  }

  /**
   * Return a list of Activity executions matching the given `query`.
   *
   * Note that the list of Activity executions returned is approximate and eventually consistent.
   *
   * More info on the concept of "visibility" and the query syntax on the Temporal documentation site:
   * https://docs.temporal.io/visibility
   */
  list(query: string): AsyncIterable<ActivityExecutionInfo> {
    return this.interceptedHandlers.list({
      query,
      headers: {},
    });
  }

  /**
   * Return the number of Activity executions matching the given `query`.
   *
   * Note that the number of Activity executions returned is approximate and eventually consistent.
   *
   * More info on the concept of "visibility" and the query syntax on the Temporal documentation site:
   * https://docs.temporal.io/visibility
   */
  async count(query: string): Promise<CountActivityExecutions> {
    return await this.interceptedHandlers.count({
      query,
      headers: {},
    });
  }

  protected createHandle<R>(activityId: string, runId?: string, outputType?: TypeInfo): ActivityHandle<R> {
    if (!activityId) {
      throw new TypeError('activityId is required');
    }

    const handle = {
      client: this,
      activityId,
      runId,

      async result(): Promise<R> {
        return await this.client.interceptedHandlers.getResult({
          activityId: this.activityId,
          activityRunId: this.runId ?? '',
          outputType,
          headers: {},
        });
      },

      async describe(options?: ActivityDescribeOptions): Promise<ActivityExecutionDescription> {
        return await this.client.interceptedHandlers.describe({
          activityId: this.activityId,
          activityRunId: this.runId ?? '',
          headers: {},
          options: {
            includeInput: options?.includeInput || false,
            includeOutcome: options?.includeOutcome || false,
            includeHeartbeatDetails: options?.includeHeartbeatDetails || false,
            includeLastFailure: options?.includeLastFailure || false,
          },
        });
      },

      async cancel(reason: string): Promise<void> {
        return await this.client.interceptedHandlers.cancel({
          activityId: this.activityId,
          activityRunId: this.runId ?? '',
          reason,
          headers: {},
        });
      },

      async terminate(reason: string): Promise<void> {
        return await this.client.interceptedHandlers.terminate({
          activityId: this.activityId,
          activityRunId: this.runId ?? '',
          reason,
          headers: {},
        });
      },

      async pause(options?: ActivityPauseOptions): Promise<void> {
        return await this.client.interceptedHandlers.pause({
          activityId: this.activityId,
          activityRunId: this.runId ?? '',
          options: options || {},
          headers: {},
        });
      },

      async unpause(options?: ActivityUnpauseOptions): Promise<void> {
        return await this.client.interceptedHandlers.unpause({
          activityId: this.activityId,
          activityRunId: this.runId ?? '',
          options: options || {},
          headers: {},
        });
      },

      async updateOptions(options: ActivityOptionsUpdate): Promise<ActivityOptionsUpdateResult> {
        return await this.client.interceptedHandlers.updateOptions({
          activityId: this.activityId,
          activityRunId: this.runId ?? '',
          options,
          headers: {},
        });
      },

      async restoreOriginalOptions(): Promise<ActivityOptionsUpdate> {
        return await this.client.interceptedHandlers.restoreOriginalOptions({
          activityId: this.activityId,
          activityRunId: this.runId ?? '',
          headers: {},
        });
      },
    };

    return handle;
  }

  protected async startHandler(input: ActivityStartInput): Promise<ActivityHandle> {
    if (!input.activityType) {
      throw new TypeError('activityType is required');
    }
    validateActivityOptions(input.options);

    const internalOptions = (input.options as InternalActivityStartOptions)[InternalActivityStartOptionsSymbol];
    const inputTypes = input.options.typeInfo?.inputTypes;
    const invocationInputTypes = inputTypes === undefined ? undefined : [...inputTypes];
    const outputType = input.options.typeInfo?.outputType;

    try {
      const req = await this.buildStartActivityExecutionRequest(input, invocationInputTypes);
      const externalStorage = this.dataConverter.externalStorage;
      if (externalStorage) {
        await visit(
          req,
          walkStartActivityExecutionRequest,
          externalStorageStoreVisitOptions({
            externalStorage,
            namespace: this.options.namespace,
            driverOperationLimit: this.driverOperationLimit,
            initialTarget: {
              kind: 'activity',
              namespace: this.options.namespace,
              id: input.options.id,
              type: input.activityType,
            },
            payloadCache: this.payloadCache,
          })
        );
        await encodeExternalStorageReferences(req, walkStartActivityExecutionRequest, this.dataConverter, {
          initialContext: {
            type: 'activity',
            namespace: this.options.namespace,
            activityId: input.options.id,
            isLocal: false,
          },
        });
      }
      const resp = await this.workflowService.startActivityExecution(req);

      if (internalOptions != null) {
        internalOptions.responseLink = resp.link ?? undefined;
      }
      return this.createHandle(input.options.id, resp.runId, outputType);
    } catch (err) {
      if (isGrpcServiceError(err) && err.code === grpcStatus.ALREADY_EXISTS) {
        for (const entry of getGrpcStatusDetails(err) ?? []) {
          if (!entry.type_url || !entry.value) continue;
          if (
            (trimGrpcTypeUrl(entry.type_url) as ErrorDetailsName) ===
            'temporal.api.errordetails.v1.ActivityExecutionAlreadyStartedFailure'
          ) {
            const details = temporal.api.errordetails.v1.ActivityExecutionAlreadyStartedFailure.decode(entry.value);
            throw new ActivityExecutionAlreadyStartedError(
              'Activity execution already started',
              input.options.id,
              details.runId
            );
          }
        }
      }

      this.rethrowGrpcError(err, 'Failed to start activity');
    }
  }

  protected async buildStartActivityExecutionRequest(
    input: ActivityStartInput,
    inputTypes: readonly TypeInfo[] | undefined
  ): Promise<temporal.api.workflowservice.v1.IStartActivityExecutionRequest> {
    const searchAttributes = input.options.typedSearchAttributes
      ? { indexedFields: encodeUnifiedSearchAttributes(undefined, input.options.typedSearchAttributes) }
      : undefined;

    const internalOptions = (input.options as InternalActivityStartOptions)[InternalActivityStartOptionsSymbol];

    const context: ActivitySerializationContext = {
      type: 'activity',
      namespace: this.options.namespace,
      activityId: input.options.id,
      isLocal: false,
    };

    return {
      namespace: this.options.namespace,
      identity: this.options.identity,
      requestId: internalOptions?.requestId ?? randomUUID(),
      activityId: input.options.id,
      activityType: { name: input.activityType },
      taskQueue: { name: input.options.taskQueue },
      scheduleToCloseTimeout: msOptionalToTs(input.options.scheduleToCloseTimeout),
      scheduleToStartTimeout: msOptionalToTs(input.options.scheduleToStartTimeout),
      startToCloseTimeout: msOptionalToTs(input.options.startToCloseTimeout),
      heartbeatTimeout: msOptionalToTs(input.options.heartbeatTimeout),
      retryPolicy: input.options.retry ? compileRetryPolicy(input.options.retry) : undefined,
      input: {
        payloads: await encodeToPayloadsWithContext(
          this.dataConverter,
          context,
          [...(input.options.args ?? [])],
          inputTypes
        ),
      },
      idReusePolicy: encodeActivityIdReusePolicy(input.options.idReusePolicy),
      idConflictPolicy: encodeActivityIdConflictPolicy(input.options.idConflictPolicy),
      searchAttributes,
      header: { fields: input.headers },
      userMetadata: await encodeUserMetadata(this.dataConverter, input.options.summary, undefined, context),
      priority: input.options.priority ? compilePriority(input.options.priority) : undefined,
      startDelay: msOptionalToTs(input.options.startDelay),
      completionCallbacks: internalOptions?.completionCallbacks,
      links: internalOptions?.links,
      onConflictOptions: internalOptions?.onConflictOptions,
      propagatedNexusSerializationContext: internalOptions?.propagatedNexusSerializationContext,
    };
  }

  protected async getResultHandler(input: ActivityGetResultInput): Promise<any> {
    if (!input.activityId) {
      throw new TypeError('activityId is required');
    }

    const context: ActivitySerializationContext = {
      type: 'activity',
      namespace: this.options.namespace,
      activityId: input.activityId,
      isLocal: false,
    };

    const req: temporal.api.workflowservice.v1.IPollActivityExecutionRequest = {
      namespace: this.options.namespace,
      activityId: input.activityId,
      runId: input.activityRunId || undefined,
    };
    for (;;) {
      let failedErr;

      try {
        const resp = await this.workflowService.pollActivityExecution(req);
        await decodeExternalStorageReferences(resp, walkPollActivityExecutionResponse, this.dataConverter, {
          initialContext: nexusSerializationContextFromProto(resp.propagatedNexusSerializationContext) ?? context,
        });
        await visit(
          resp,
          walkPollActivityExecutionResponse,
          externalStorageRetrieveVisitOptions({
            externalStorage: this.dataConverter.externalStorage,
            payloadCache: this.payloadCache,
            driverOperationLimit: this.driverOperationLimit,
          })
        );
        // An Activity started by a Nexus operation handler encodes its outcome with the handler's
        // Nexus context, which the server returns with the outcome
        const outcomeContext = nexusSerializationContextFromProto(resp.propagatedNexusSerializationContext) ?? context;
        if (resp.outcome?.result) {
          return await decodeFromPayloadsAtIndex(
            this.dataConverter,
            0,
            resp.outcome.result.payloads,
            outcomeContext,
            input.outputType
          );
        } else if (resp.outcome?.failure) {
          // If error conversion throws an exception, we want it to be caught and handled by rethrowGrpcError().
          // If it succeeds, we want to throw the ActivityExecutionFailedError directly, so outside of try/catch.
          failedErr = new ActivityExecutionFailedError(
            'Activity execution failed',
            await decodeOptionalFailureToOptionalError(this.dataConverter, resp.outcome.failure, outcomeContext),
            input.activityId,
            resp.runId || input.activityRunId || undefined
          );
        }
      } catch (err) {
        this.rethrowGrpcError(err, 'Failed to get activity result');
      }

      if (failedErr) {
        throw failedErr;
      }
    }
  }

  protected async describeHandler(input: ActivityDescribeInput): Promise<ActivityExecutionDescription> {
    if (!input.activityId) {
      throw new TypeError('activityId is required');
    }

    function hasInfo(resp: any): resp is { info: object } {
      return !!resp.info;
    }

    try {
      const namespace = this.options.namespace;
      const resp = await this.workflowService.describeActivityExecution({
        namespace,
        activityId: input.activityId,
        runId: input.activityRunId || undefined,
        includeInput: input.options.includeInput,
        includeOutcome: input.options.includeOutcome,
        includeHeartbeatDetails: input.options.includeHeartbeatDetails,
        includeLastFailure: input.options.includeLastFailure,
      });
      if (!hasInfo(resp)) {
        throw new ServiceError('Missing info in describeActivityExecution response');
      }
      const context: ActivitySerializationContext = {
        type: 'activity',
        namespace,
        activityId: input.activityId,
        isLocal: false,
      };
      // Input keeps the Activity context; the info and outcome use the caller-facing context.
      const callerFacingContext =
        nexusSerializationContextFromProto(resp.info.propagatedNexusSerializationContext) ?? context;
      await decodeExternalStorageReferences(resp, walkDescribeActivityExecutionResponse, this.dataConverter, {
        initialContext: context,
        deriveContext: (_message, typeName, current) =>
          typeName === 'temporal.api.activity.v1.ActivityExecutionInfo' ||
          typeName === 'temporal.api.activity.v1.ActivityExecutionOutcome'
            ? callerFacingContext
            : current,
      });
      await visit(
        resp,
        walkDescribeActivityExecutionResponse,
        externalStorageRetrieveVisitOptions({
          externalStorage: this.dataConverter.externalStorage,
          payloadCache: this.payloadCache,
          driverOperationLimit: this.driverOperationLimit,
        })
      );
      return buildActivityDescription(resp, this.dataConverter, context);
    } catch (err) {
      this.rethrowGrpcError(err, 'Failed to describe activity');
    }
  }

  protected async cancelHandler(input: ActivityCancelInput): Promise<void> {
    if (!input.activityId) {
      throw new TypeError('activityId is required');
    }

    try {
      await this.workflowService.requestCancelActivityExecution({
        namespace: this.options.namespace,
        activityId: input.activityId,
        runId: input.activityRunId || undefined,
        identity: this.options.identity,
        requestId: randomUUID(),
        reason: input.reason || undefined,
      });
    } catch (err) {
      this.rethrowGrpcError(err, 'Failed to request activity cancellation');
    }
  }

  protected async terminateHandler(input: ActivityTerminateInput): Promise<void> {
    if (!input.activityId) {
      throw new TypeError('activityId is required');
    }

    try {
      await this.workflowService.terminateActivityExecution({
        namespace: this.options.namespace,
        activityId: input.activityId,
        runId: input.activityRunId || undefined,
        identity: this.options.identity,
        requestId: randomUUID(),
        reason: input.reason || undefined,
      });
    } catch (err) {
      this.rethrowGrpcError(err, 'Failed to terminate activity');
    }
  }

  protected async *listHandler(input: ActivityListInput): AsyncIterable<ActivityExecutionInfo> {
    let nextPageToken: Uint8Array | null | undefined = undefined;
    do {
      try {
        const resp: temporal.api.workflowservice.v1.IListActivityExecutionsResponse =
          await this.workflowService.listActivityExecutions({
            namespace: this.options.namespace,
            query: input.query,
            nextPageToken,
          });

        await decodeExternalStorageReferences(resp, walkListActivityExecutionsResponse, this.dataConverter);
        await visit(
          resp,
          walkListActivityExecutionsResponse,
          externalStorageRetrieveVisitOptions({
            externalStorage: this.dataConverter.externalStorage,
            payloadCache: this.payloadCache,
            driverOperationLimit: this.driverOperationLimit,
          })
        );

        for (const info of resp.executions ?? []) {
          yield buildActivityExecutionInfo(info);
        }
        nextPageToken = resp.nextPageToken;
      } catch (e) {
        this.rethrowGrpcError(e, 'Failed to list activities');
      }
    } while (nextPageToken && nextPageToken.length > 0);
  }

  protected async countHandler(input: ActivityCountInput): Promise<CountActivityExecutions> {
    try {
      const resp = await this.workflowService.countActivityExecutions({
        namespace: this.options.namespace,
        query: input.query,
      });

      return {
        count: resp.count?.toNumber() ?? 0,
        groups: resp.groups?.map((g) => ({
          count: g.count?.toNumber() ?? 0,
          groupValues: g.groupValues?.map((v) => searchAttributePayloadConverter.fromPayload(v)),
        })),
      };
    } catch (err) {
      this.rethrowGrpcError(err, 'Failed to count activities');
    }
  }

  protected async pauseHandler(input: ActivityPauseInput): Promise<void> {
    if (!input.activityId) {
      throw new TypeError('activityId is required');
    }

    try {
      await this.workflowService.pauseActivityExecution({
        namespace: this.options.namespace,
        activityId: input.activityId,
        runId: input.activityRunId || undefined,
        identity: this.options.identity,
        requestId: randomUUID(),
        reason: input.options.reason || undefined,
      });
    } catch (err) {
      this.rethrowGrpcError(err, 'Failed to request activity pause');
    }
  }

  protected async unpauseHandler(input: ActivityUnpauseInput): Promise<void> {
    if (!input.activityId) {
      throw new TypeError('activityId is required');
    }

    try {
      await this.workflowService.unpauseActivityExecution({
        namespace: this.options.namespace,
        activityId: input.activityId,
        runId: input.activityRunId || undefined,
        identity: this.options.identity,
        requestId: randomUUID(),
        reason: input.options.reason || undefined,
        jitter: msOptionalToTs(input.options.jitter),
      });
    } catch (err) {
      this.rethrowGrpcError(err, 'Failed to request activity unpause');
    }
  }

  protected async updateOptionsHandler(input: ActivityUpdateOptionsInput): Promise<ActivityOptionsUpdateResult> {
    if (!input.activityId) {
      throw new TypeError('activityId is required');
    }

    const activityOptions: temporal.api.activity.v1.IActivityOptions = {};
    const paths: string[] = [];
    // != null because taskQueue can't be unset
    if (input.options.taskQueue != null) {
      paths.push('task_queue.name');
      activityOptions.taskQueue = { name: input.options.taskQueue };
    }
    if (input.options.scheduleToCloseTimeout !== undefined) {
      paths.push('schedule_to_close_timeout');
      activityOptions.scheduleToCloseTimeout = msOptionalToTs(input.options.scheduleToCloseTimeout);
    }
    if (input.options.scheduleToStartTimeout !== undefined) {
      paths.push('schedule_to_start_timeout');
      activityOptions.scheduleToStartTimeout = msOptionalToTs(input.options.scheduleToStartTimeout);
    }
    if (input.options.startToCloseTimeout !== undefined) {
      paths.push('start_to_close_timeout');
      activityOptions.startToCloseTimeout = msOptionalToTs(input.options.startToCloseTimeout);
    }
    if (input.options.heartbeatTimeout !== undefined) {
      paths.push('heartbeat_timeout');
      activityOptions.heartbeatTimeout = msOptionalToTs(input.options.heartbeatTimeout);
    }
    if (input.options.retry !== undefined) {
      paths.push('retry_policy');
      if (input.options.retry != null) {
        activityOptions.retryPolicy = compileRetryPolicy(input.options.retry);
      }
    }
    if (input.options.priority !== undefined) {
      paths.push('priority');
      if (input.options.priority != null) {
        activityOptions.priority = compilePriority(input.options.priority);
      }
    }
    if (input.options.startDelay !== undefined) {
      paths.push('start_delay');
      activityOptions.startDelay = msOptionalToTs(input.options.startDelay);
    }

    try {
      const resp = await this.workflowService.updateActivityExecutionOptions({
        namespace: this.options.namespace,
        activityId: input.activityId,
        runId: input.activityRunId || undefined,
        identity: this.options.identity,
        requestId: randomUUID(),
        activityOptions,
        updateMask: { paths },
      });
      return buildActivityOptionsUpdateResult(resp.activityOptions);
    } catch (err) {
      this.rethrowGrpcError(err, 'Failed to update activity options');
    }
  }

  protected async restoreOriginalOptionsHandler(
    input: ActivityRestoreOriginalOptionsInput
  ): Promise<ActivityOptionsUpdate> {
    if (!input.activityId) {
      throw new TypeError('activityId is required');
    }

    try {
      const resp = await this.workflowService.updateActivityExecutionOptions({
        namespace: this.options.namespace,
        activityId: input.activityId,
        runId: input.activityRunId || undefined,
        identity: this.options.identity,
        requestId: randomUUID(),
        restoreOriginal: true,
      });
      return buildActivityOptionsUpdateResult(resp.activityOptions);
    } catch (err) {
      this.rethrowGrpcError(err, 'Failed to restore original activity options');
    }
  }

  protected rethrowGrpcError(err: unknown, fallbackMessage: string): never {
    if (isGrpcServiceError(err)) {
      rethrowKnownErrorTypes(err);
      if (err.code === grpcStatus.NOT_FOUND) {
        throw new ActivityNotFoundError(err.details ?? 'Activity not found');
      }
      throw new ServiceError(fallbackMessage, { cause: err });
    }
    if (err instanceof ServiceError) {
      throw err;
    }
    if (err instanceof ExternalStorageError) {
      throw new ServiceError('External storage failed', { cause: err });
    }
    throw new ServiceError('Unexpected error while making gRPC request', { cause: err as Error });
  }
}

/**
 * Handle that can be used to perform operations on the associated Activity.
 * Can be obtained by calling {@link ActivityClient.start} or {@link ActivityClient.getHandle}.
 * @template R Result type of the activity. Use {@link ActivityClient.typed} to start activities in a type-safe way.
 */
export interface ActivityHandle<R = any> {
  /**
   * ID of the Activity this handle refers to.
   */
  readonly activityId: string;
  /**
   * Run ID of the specific Activity execution this handle refers to. If empty, this handle refers to the latest
   * execution of the Activity with given ID.
   */
  readonly runId?: string;
  /**
   * Waits until the activity completes. If the activity is successful, returns the result of the activity.
   * If the activity was not successful, throws {@link ActivityExecutionFailedError}. The activity failure is stored in
   * the `cause` field.
   */
  result(): Promise<R>;
  /**
   * Returns information about the Activity execution.
   */
  describe(options?: ActivityDescribeOptions): Promise<ActivityExecutionDescription>;
  /**
   * Requests cancellation of the Activity execution. Note that cancellations are cooperative and not guaranteed to happen.
   */
  cancel(reason: string): Promise<void>;
  /**
   * Terminates the Activity execution. Note that the worker is not immediately notified of termination and may continue running the activity.
   */
  terminate(reason: string): Promise<void>;
  /**
   * Requests Activity execution pause. Note that pausing is cooperative and not guaranteed to happen.
   *
   * @experimental Activity Operator Commands are experimental. APIs may be subject to change.
   */
  pause(options?: ActivityPauseOptions): Promise<void>;
  /**
   * Unpauses the Activity execution if it was previously paused.
   *
   * @experimental Activity Operator Commands are experimental. APIs may be subject to change.
   */
  unpause(options?: ActivityUnpauseOptions): Promise<void>;
  /**
   * Updates activity options of a running activity execution. See documentation for {@link ActivityOptionsUpdate}.
   *
   * Returns current options after applying the update.
   *
   * @experimental Activity Operator Commands are experimental. APIs may be subject to change.
   */
  updateOptions(options: ActivityOptionsUpdate): Promise<ActivityOptionsUpdateResult>;
  /**
   * Restores activity options of a running activity execution that it was originally started with.
   *
   * Returns current options after restoring.
   *
   * @experimental Activity Operator Commands are experimental. APIs may be subject to change.
   */
  restoreOriginalOptions(): Promise<ActivityOptionsUpdate>;
}

/**
 * Options used by {@link ActivityClient.start}.
 */
export interface ActivityOptions {
  /**
   * Activity ID of the started activity. It's recommended to use a meaningful business ID.
   */
  id: string;
  /**
   * Task queue to run this activity on.
   */
  taskQueue: string;
  /**
   * Input arguments to pass to the activity.
   */
  args?: any[] | Readonly<any[]>;
  /**
   * Type information used to encode Activity arguments and decode its result.
   *
   * @experimental
   */
  typeInfo?: PayloadTypeInfo;
  /**
   * If set, specifies maximum time between successful heartbeats.
   */
  heartbeatTimeout?: Duration;
  /**
   * Controls how Activity is retried. If not set, the server will assign default retry policy.
   */
  retry?: RetryPolicy;
  /**
   * Is set, specifies total time the activity is allowed to run, including retries.
   *
   * Note: it is required to set at least one of {@link startToCloseTimeout} and {@link scheduleToCloseTimeout}.
   */
  startToCloseTimeout?: Duration;
  /**
   * If set, specifies maximum time the activity can wait in the task queue before being picked up by a worker.
   * This timeout is non-retryable.
   */
  scheduleToStartTimeout?: Duration;
  /**
   * If set, specifies maximum time for a single execution attempt. This timeout is retryable.
   *
   * Note: it is required to set at least one of {@link startToCloseTimeout} and {@link scheduleToCloseTimeout}.
   */
  scheduleToCloseTimeout?: Duration;
  /**
   * A single-line fixed summary for this activity execution that may appear in UI/CLI.
   * This can be in single-line Temporal markdown format.
   */
  summary?: string;
  /**
   * Priority to use when starting this activity.
   */
  priority?: Priority;
  /**
   * Time to wait before dispatching the first activity task. This delay is not applied to retry attempts.
   */
  startDelay?: Duration;
  /**
   * Specifies behavior if there's a *closed* activity with the same ID.
   */
  idReusePolicy?: ActivityIdReusePolicy;
  /**
   * Specifies behavior if there's a *running* activity with the same ID. Note that there can only be one running
   * Activity for each Activity ID.
   */
  idConflictPolicy?: ActivityIdConflictPolicy;
  /**
   * Search attributes for the activity.
   */
  typedSearchAttributes?: SearchAttributePair[] | TypedSearchAttributes;
}

/**
 * Options for {@link ActivityClient.getHandleWithOptions}.
 */
export interface GetActivityHandleOptions<R = any> {
  /**
   * Activity definitions are accepted through {@link ActivityHandleDefinitionOptions}.
   */
  activity?: never;

  /**
   * If provided, targets this specific Activity run. If absent, the handle targets the latest run.
   */
  runId?: string;

  /**
   * Type information used to decode the Activity result.
   *
   * @experimental
   */
  typeInfo?: OutputTypeInfo<R>;
}

/**
 * Options for getting an Activity handle using an Activity definition.
 *
 * @experimental Standalone Activities are experimental. APIs may be subject to change.
 */
export type ActivityHandleDefinitionOptions<A extends ActivityFunction> = Replace<
  GetActivityHandleOptions,
  { activity: A; typeInfo?: never }
>;

/**
 * Options for {@link ActivityHandle.describe}.
 */
export interface ActivityDescribeOptions {
  /**
   * Include activity input in the response if available.
   */
  includeInput?: boolean;
  /**
   * Include activity outcome failure in the response if available. If the activity is closed, this will populate
   * either {@link ActivityExecutionDescription.getResult} or {@link ActivityExecutionDescription.getOutcomeFailure}
   * depending on whether the activity succeeded or failed.
   */
  includeOutcome?: boolean;
  /**
   * Include heartbeat details in the response if available.
   */
  includeHeartbeatDetails?: boolean;
  /**
   * Include last failure in the response if available.
   */
  includeLastFailure?: boolean;
}

/**
 * Options for {@link ActivityHandle.pause}.
 *
 * @experimental Activity Operator Commands are experimental. APIs may be subject to change.
 */
export interface ActivityPauseOptions {
  /**
   * Reason for pausing.
   */
  reason?: string;
}

/**
 * Options for {@link ActivityHandle.unpause}.
 *
 * @experimental Activity Operator Commands are experimental. APIs may be subject to change.
 */
export interface ActivityUnpauseOptions {
  /**
   * Reason for unpausing.
   */
  reason?: string;

  /**
   * If set, the activity will be available for execution after a random delay between zero and specified duration.
   */
  jitter?: Duration;
}

/**
 * Specifies activity options to change in {@link ActivityHandle.updateOptions} operation.
 *
 * If a field is assigned non-null value, the option will be set to that value.
 * If a field is explicitly assigned null, the option will be cleared.
 * If a field is undefined, the option will be left unchanged.
 *
 * @experimental Activity Operator Commands are experimental. APIs may be subject to change.
 */
export interface ActivityOptionsUpdate {
  /** {@inheritDoc ActivityOptions.taskQueue} */
  taskQueue?: string;
  /** {@inheritDoc ActivityOptions.scheduleToCloseTimeout} */
  scheduleToCloseTimeout?: Duration | null;
  /** {@inheritDoc ActivityOptions.scheduleToStartTimeout} */
  scheduleToStartTimeout?: Duration | null;
  /** {@inheritDoc ActivityOptions.startToCloseTimeout} */
  startToCloseTimeout?: Duration | null;
  /** {@inheritDoc ActivityOptions.heartbeatTimeout} */
  heartbeatTimeout?: Duration | null;
  /** {@inheritDoc ActivityOptions.retry} */
  retry?: RetryPolicy | null;
  /** {@inheritDoc ActivityOptions.priority} */
  priority?: Priority | null;
  /** {@inheritDoc ActivityOptions.startDelay} */
  startDelay?: Duration | null;
}

/**
 * Contains current activity options after applying an update. Returned by {@link ActivityHandle.updateOptions}.
 *
 * @experimental Activity Operator Commands are experimental. APIs may be subject to change.
 */
export type ActivityOptionsUpdateResult = {
  [K in keyof ActivityOptionsUpdate]: Exclude<ActivityOptionsUpdate[K], null>;
};

function validateActivityOptions(options: ActivityOptions): void {
  if (!options.id) {
    throw new TypeError('id is required');
  }
  if (!options.taskQueue) {
    throw new TypeError('taskQueue is required');
  }
  if (!options.scheduleToCloseTimeout && !options.startToCloseTimeout) {
    throw new TypeError('Either scheduleToCloseTimeout or startToCloseTimeout is required');
  }
  if (options.startDelay !== undefined && msToNumber(options.startDelay) < 0) {
    throw new TypeError('startDelay must be non-negative');
  }
}

function buildActivityExecutionInfoCommonPart(
  info: temporal.api.activity.v1.IActivityExecutionListInfo | temporal.api.activity.v1.IActivityExecutionInfo
): ActivityExecutionInfo {
  return {
    activityId: info.activityId!,
    activityRunId: info.runId!,
    activityType: info.activityType!.name!,
    scheduleTime: optionalTsToDate(info.scheduleTime),
    closeTime: optionalTsToDate(info.closeTime),
    status: decodeActivityExecutionStatus(info.status)!,
    typedSearchAttributes: decodeTypedSearchAttributes(info.searchAttributes?.indexedFields),
    taskQueue: info.taskQueue!,
    executionDurationMs: optionalTsToMs(info.executionDuration),
    executionTime: optionalTsToDate(info.executionTime),
  };
}

function buildActivityExecutionInfo(info: temporal.api.activity.v1.IActivityExecutionListInfo): ActivityExecutionInfo {
  return {
    ...buildActivityExecutionInfoCommonPart(info),
    rawListInfo: info,
  };
}

function buildActivityDescription(
  resp: temporal.api.workflowservice.v1.DescribeActivityExecutionResponse & { info: object },
  dataConverter: LoadedDataConverter,
  serializationContext: ActivitySerializationContext
): ActivityExecutionDescription {
  // An Activity started by a Nexus operation handler encodes its result, failures and heartbeat
  // details with the handler's Nexus context, which the server returns with the Activity info. Its
  // input keeps the Activity context.
  const callerFacingContext =
    nexusSerializationContextFromProto(resp.info.propagatedNexusSerializationContext) ?? serializationContext;
  return {
    ...buildActivityExecutionInfoCommonPart(resp.info),
    rawInfo: resp.info,
    rawCallbacks: resp.callbacks,
    runState: decodePendingActivityState(resp.info.runState),
    scheduleToCloseTimeoutMs: optionalTsToMs(resp.info.scheduleToCloseTimeout),
    scheduleToStartTimeoutMs: optionalTsToMs(resp.info.scheduleToStartTimeout),
    startToCloseTimeoutMs: optionalTsToMs(resp.info.startToCloseTimeout),
    heartbeatTimeoutMs: optionalTsToMs(resp.info.heartbeatTimeout),
    retryPolicy: decompileRetryPolicy(resp.info.retryPolicy)!,
    lastHeartbeatTime: optionalTsToDate(resp.info.lastHeartbeatTime),
    lastStartedTime: optionalTsToDate(resp.info.lastStartedTime),
    attempt: resp.info.attempt!,
    expirationTime: optionalTsToDate(resp.info.expirationTime),
    lastWorkerIdentity: resp.info.lastWorkerIdentity || undefined,
    currentRetryIntervalMs: optionalTsToMs(resp.info.currentRetryInterval),
    lastAttemptCompleteTime: optionalTsToDate(resp.info.lastAttemptCompleteTime),
    nextAttemptScheduleTime: optionalTsToDate(resp.info.nextAttemptScheduleTime),
    lastDeploymentVersion: convertDeploymentVersion(resp.info.lastDeploymentVersion),
    priority: decodePriority(resp.info.priority),
    canceledReason: resp.info.canceledReason || undefined,
    startDelayMs: optionalTsToMs(resp.info.startDelay),
    totalHeartbeatCount: resp.info.totalHeartbeatCount?.toNumber() || undefined,

    hasHeartbeatDetails: (resp.info.heartbeatDetails?.payloads?.length || 0) > 0,
    hasLastFailure: !!resp.info.lastFailure,
    hasInput: (resp.input?.payloads?.length || 0) > 0,
    hasResult: (resp.outcome?.result?.payloads?.length || 0) > 0,
    hasOutcomeFailure: !!resp.outcome?.failure,

    getHeartbeatDetails: async <T>() =>
      await decodeFromPayloadsAtIndex<T>(dataConverter, 0, resp.info.heartbeatDetails?.payloads, callerFacingContext),
    getLastFailure: async () =>
      await decodeOptionalFailureToOptionalError(dataConverter, resp.info.lastFailure, callerFacingContext),
    getInput: async <T>() =>
      (await decodeArrayFromPayloads(dataConverter, resp.input?.payloads, serializationContext)) as T,
    getResult: async <T>() =>
      await decodeFromPayloadsAtIndex<T>(dataConverter, 0, resp.outcome?.result?.payloads, callerFacingContext),
    getOutcomeFailure: async () =>
      await decodeOptionalFailureToOptionalError(dataConverter, resp.outcome?.failure, callerFacingContext),
  };
}

function buildActivityOptionsUpdateResult(
  proto?: temporal.api.activity.v1.IActivityOptions | null
): ActivityOptionsUpdateResult {
  return {
    taskQueue: proto?.taskQueue?.name || undefined,
    scheduleToCloseTimeout: optionalTsToMs(proto?.scheduleToCloseTimeout),
    scheduleToStartTimeout: optionalTsToMs(proto?.scheduleToStartTimeout),
    startToCloseTimeout: optionalTsToMs(proto?.startToCloseTimeout),
    heartbeatTimeout: optionalTsToMs(proto?.heartbeatTimeout),
    retry: decompileRetryPolicy(proto?.retryPolicy),
    priority: proto?.priority ? decodePriority(proto.priority) : undefined,
    startDelay: optionalTsToMs(proto?.startDelay),
  };
}

/**
 * Sub-interface of {@link ActivityClient} that provides a strongly-typed interface for executing Activities.
 * Argument types in the provided options must match the argument types of the specified Activity as defined in provided
 * interface
 * @template T Activity interface
 */
export interface TypedActivityClient<T> {
  start<N extends ActivityName<T>>(
    activity: N,
    options: ActivityOptionsFor<T, N>
  ): Promise<ActivityHandle<ActivityResult<T, N>>>;

  execute<N extends ActivityName<T>>(activity: N, options: ActivityOptionsFor<T, N>): Promise<ActivityResult<T, N>>;
}

/**
 * Utility type to support strong typing in {@link TypedActivityClient}.
 * Contains names of activities extracted from the specified activity interface.
 * @template T Activity interface
 */
export type ActivityName<T> = {
  [N in keyof T & string]: T[N] extends ActivityFunction<any, any> ? N : never;
}[keyof T & string];

/**
 * Utility type to support strong typing in {@link TypedActivityClient}.
 * Extracts argument types of an activity.
 * @template T Activity interface
 * @template N Activity name
 */
export type ActivityArgs<T, N extends ActivityName<T>> = T[N] extends ActivityFunction<infer P, any> ? P : never;

/**
 * Utility type to support strong typing in {@link TypedActivityClient}.
 * Extracts result type of an activity.
 * @template T Activity interface
 * @template N Activity name
 */
export type ActivityResult<T, N extends ActivityName<T>> = T[N] extends ActivityFunction<any, infer R> ? R : never;

/**
 * Utility type to support strong typing in {@link TypedActivityClient}.
 * Represents {@link ActivityOptions} with strongly typed arguments.
 * @template Args Types of activity arguments as an array type.
 */
export type ActivityOptionsWithArgs<Args extends any[]> = Args extends [any, ...any]
  ? Replace<
      ActivityOptions,
      {
        /**
         * Arguments to pass to the Activity
         */
        args: Args | Readonly<Args>;
      }
    >
  : Replace<
      ActivityOptions,
      {
        /**
         * Arguments to pass to the Activity
         */
        args?: Args | Readonly<Args>;
      }
    >;

/**
 * Utility type to support strong typing in {@link TypedActivityClient}.
 * Represents {@link ActivityOptions} with strongly typed arguments matching specified Activity in specified interface.
 * @template T Activity interface
 * @template N Activity name
 */
export type ActivityOptionsFor<T, N extends ActivityName<T>> = ActivityOptionsWithArgs<ActivityArgs<T, N>>;
