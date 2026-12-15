import { status as grpcStatus } from '@grpc/grpc-js';
import type {
  ActivitySerializationContext,
  NexusSerializationContext,
  PayloadTypeInfo,
  StorageDriverTargetInfo,
} from '@temporalio/common';
import { ensureTemporalFailure, ExternalStorageError } from '@temporalio/common';
import {
  encodeErrorToFailure,
  encodeExternalStorageReferences,
  encodeToPayloadsWithContext,
  externalStorageStoreVisitOptions,
  visit,
  walkRecordActivityTaskHeartbeatByIdRequest,
  walkRecordActivityTaskHeartbeatRequest,
  walkRespondActivityTaskCanceledByIdRequest,
  walkRespondActivityTaskCanceledRequest,
  walkRespondActivityTaskCompletedByIdRequest,
  walkRespondActivityTaskCompletedRequest,
  walkRespondActivityTaskFailedByIdRequest,
  walkRespondActivityTaskFailedRequest,
} from '@temporalio/common/internal/internal-non-workflow';
import { filterNullAndUndefined } from '@temporalio/common/internal/internal-workflow';
import type { temporal } from '@temporalio/proto';
import type { BaseClientOptions, LoadedWithDefaults, WithDefaults } from './base-client';
import { BaseClient, defaultBaseClientOptions } from './base-client';
import {
  isGrpcServiceError,
  ActivityNotFoundError,
  ActivityCompletionError,
  ActivityCancelledError,
  ActivityResetError,
  ActivityPausedError,
} from './errors';
import type { WorkflowService } from './types';
import { rethrowKnownErrorTypes } from './helpers';

/**
 * Options used to configure {@link AsyncCompletionClient}
 */
export type AsyncCompletionClientOptions = BaseClientOptions;

export type LoadedAsyncCompletionClientOptions = LoadedWithDefaults<AsyncCompletionClientOptions>;

function defaultAsyncCompletionClientOptions(): WithDefaults<AsyncCompletionClientOptions> {
  return defaultBaseClientOptions();
}

/**
 * Options for async Activity completion, failure, cancellation, and heartbeat operations.
 */
export interface AsyncCompletionOperationOptions {
  /**
   * Serialization context used to convert payloads and failures.
   *
   * By-ID operations infer their Activity serialization context when no Nexus context is supplied.
   *
   * A standalone Activity started by a Nexus operation handler encodes its result, failure and
   * heartbeat details with the handler's {@link NexusSerializationContext}. To complete or heartbeat
   * such an Activity, pass `ActivityInfo.nexusSerializationContext`.
   *
   * @experimental Serialization context is an experimental feature and may change.
   */
  serializationContext?: ActivitySerializationContext | NexusSerializationContext;
}

/**
 * Options for successfully completing an Activity asynchronously.
 *
 * @experimental
 */
export interface AsyncCompletionCompleteOptions {
  /**
   * Type information used to encode the Activity result.
   *
   * @experimental
   */
  typeInfo?: Pick<PayloadTypeInfo, 'outputType'>;
}

/**
 * A mostly unique Activity identifier. If {@link workflowId} is set, it refers to a Workflow Activity.
 * If {@link workflowId} is unset, it refers to a Standalone Activity. In both cases, it can optionally contain
 * {@link runId}.
 *
 * Activity IDs may be reused in a single Workflow run as long as a previous Activity with the same ID has completed
 * already. Standalone Activity IDs may be reused if `idReusePolicy` is set in Activity options when starting a new
 * Activity, but a combination of Activity ID and Activity run ID is unique.
 */
export interface FullActivityId {
  /**
   * ID of the Workflow that started the Activity. Unset for Standalone Activities.
   */
  workflowId?: string;
  /**
   * If {@link workflowId} is set, this optionally specifies the Workflow run ID in order to differentiate between
   * Workflow runs with the same Workflow ID. If {@link workflowId} is unset, this optionally specifies the
   * Activity run ID in order to differentiate between Standalone Activity runs with the same Activity ID.
   *
   * If {@link runId} is unset, then the {@link FullActivityId} object refers to the latest run of the Workflow or
   * the Standalone Activity with the specified ID.
   */
  runId?: string;
  /**
   * ID of the Activity.
   */
  activityId: string;
}

function activityContextFromFullActivityId(
  namespace: string,
  fullActivityId: FullActivityId
): ActivitySerializationContext {
  return {
    type: 'activity',
    namespace,
    workflowId: fullActivityId.workflowId,
    activityId: fullActivityId.activityId,
    isLocal: false,
  };
}

/**
 * A client for asynchronous completion and heartbeating of Activities.
 *
 * Typically this client should not be instantiated directly, instead create the high level {@link Client} and use
 * {@link Client.activity} to complete async activities.
 */
export class AsyncCompletionClient extends BaseClient {
  public readonly options: LoadedAsyncCompletionClientOptions;

  constructor(options?: AsyncCompletionClientOptions) {
    super(options);
    this.options = {
      ...defaultAsyncCompletionClientOptions(),
      ...filterNullAndUndefined(options ?? {}),
      loadedDataConverter: this.dataConverter,
      payloadCache: this.payloadCache,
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

  protected serializationContextFor(
    taskTokenOrFullActivityId: Uint8Array | FullActivityId,
    options?: AsyncCompletionOperationOptions
  ): ActivitySerializationContext | NexusSerializationContext | undefined {
    if (options?.serializationContext?.type === 'nexus') return options.serializationContext;
    return taskTokenOrFullActivityId instanceof Uint8Array
      ? options?.serializationContext
      : activityContextFromFullActivityId(this.options.namespace, taskTokenOrFullActivityId);
  }

  /**
   * Storage target for offloaded payloads. By-ID operations carry the Activity ID; by-token operations
   * only know the namespace (the token is opaque), so the target is namespace-scoped and the driver falls
   * back to content-addressed naming.
   */
  protected storageTargetFor(taskTokenOrFullActivityId: Uint8Array | FullActivityId): StorageDriverTargetInfo {
    const namespace = this.options.namespace;
    if (taskTokenOrFullActivityId instanceof Uint8Array) {
      return { kind: 'workflow', namespace };
    }
    const { workflowId, runId, activityId } = taskTokenOrFullActivityId;
    if (workflowId != null) {
      return { kind: 'workflow', namespace, id: workflowId, ...(runId != null ? { runId } : {}) };
    }
    return { kind: 'activity', namespace, id: activityId, ...(runId != null ? { runId } : {}) };
  }

  /**
   * Transforms grpc errors into well defined TS errors.
   */
  protected handleError(err: unknown): never {
    if (isGrpcServiceError(err)) {
      rethrowKnownErrorTypes(err);

      if (err.code === grpcStatus.NOT_FOUND) {
        throw new ActivityNotFoundError('Not found');
      }

      throw new ActivityCompletionError(err.details || err.message);
    } else if (err instanceof ExternalStorageError) {
      throw new ActivityCompletionError('External storage failed', { cause: err });
    }
    throw new ActivityCompletionError('Unexpected failure', { cause: err });
  }

  /**
   * Complete an Activity by task token
   */
  async complete(
    taskToken: Uint8Array,
    result: unknown,
    options?: AsyncCompletionCompleteOptions & AsyncCompletionOperationOptions
  ): Promise<void>;
  /**
   * Complete an Activity by full ID
   */
  async complete(
    fullActivityId: FullActivityId,
    result: unknown,
    options?: AsyncCompletionCompleteOptions
  ): Promise<void>;

  async complete(
    taskTokenOrFullActivityId: Uint8Array | FullActivityId,
    result: unknown,
    options?: AsyncCompletionCompleteOptions & AsyncCompletionOperationOptions
  ): Promise<void> {
    const outputType = options?.typeInfo?.outputType;
    const context = this.serializationContextFor(taskTokenOrFullActivityId, options);
    const payloads = await encodeToPayloadsWithContext(
      this.dataConverter,
      context,
      [result],
      outputType === undefined ? undefined : [outputType]
    );
    try {
      const externalStorage = this.dataConverter.externalStorage;
      if (taskTokenOrFullActivityId instanceof Uint8Array) {
        const req: temporal.api.workflowservice.v1.IRespondActivityTaskCompletedRequest = {
          propagatedNexusSerializationContext: context?.type === 'nexus' ? context : undefined,
          identity: this.options.identity,
          namespace: this.options.namespace,
          taskToken: taskTokenOrFullActivityId,
          result: { payloads },
        };
        if (externalStorage) {
          await visit(
            req,
            walkRespondActivityTaskCompletedRequest,
            externalStorageStoreVisitOptions({
              externalStorage,
              namespace: this.options.namespace,
              initialTarget: this.storageTargetFor(taskTokenOrFullActivityId),
              payloadCache: this.payloadCache,
              driverOperationLimit: this.driverOperationLimit,
            })
          );
          await encodeExternalStorageReferences(req, walkRespondActivityTaskCompletedRequest, this.dataConverter, {
            initialContext: context,
          });
        }
        await this.workflowService.respondActivityTaskCompleted(req);
      } else {
        const req: temporal.api.workflowservice.v1.IRespondActivityTaskCompletedByIdRequest = {
          propagatedNexusSerializationContext: context?.type === 'nexus' ? context : undefined,
          identity: this.options.identity,
          namespace: this.options.namespace,
          ...taskTokenOrFullActivityId,
          result: { payloads },
        };
        if (externalStorage) {
          await visit(
            req,
            walkRespondActivityTaskCompletedByIdRequest,
            externalStorageStoreVisitOptions({
              externalStorage,
              namespace: this.options.namespace,
              initialTarget: this.storageTargetFor(taskTokenOrFullActivityId),
              payloadCache: this.payloadCache,
              driverOperationLimit: this.driverOperationLimit,
            })
          );
          await encodeExternalStorageReferences(req, walkRespondActivityTaskCompletedByIdRequest, this.dataConverter, {
            initialContext: context,
          });
        }
        await this.workflowService.respondActivityTaskCompletedById(req);
      }
    } catch (err) {
      this.handleError(err);
    }
  }

  /**
   * Fail an Activity by task token
   */
  async fail(taskToken: Uint8Array, err: unknown, options?: AsyncCompletionOperationOptions): Promise<void>;
  /**
   * Fail an Activity by full ID
   */
  async fail(fullActivityId: FullActivityId, err: unknown): Promise<void>;

  async fail(
    taskTokenOrFullActivityId: Uint8Array | FullActivityId,
    err: unknown,
    options?: AsyncCompletionOperationOptions
  ): Promise<void> {
    const context = this.serializationContextFor(taskTokenOrFullActivityId, options);
    const failure = await encodeErrorToFailure(this.dataConverter, ensureTemporalFailure(err), context);
    try {
      const externalStorage = this.dataConverter.externalStorage;
      if (taskTokenOrFullActivityId instanceof Uint8Array) {
        const req: temporal.api.workflowservice.v1.IRespondActivityTaskFailedRequest = {
          propagatedNexusSerializationContext: context?.type === 'nexus' ? context : undefined,
          identity: this.options.identity,
          namespace: this.options.namespace,
          taskToken: taskTokenOrFullActivityId,
          failure,
        };
        if (externalStorage) {
          await visit(
            req,
            walkRespondActivityTaskFailedRequest,
            externalStorageStoreVisitOptions({
              externalStorage,
              namespace: this.options.namespace,
              initialTarget: this.storageTargetFor(taskTokenOrFullActivityId),
              payloadCache: this.payloadCache,
              driverOperationLimit: this.driverOperationLimit,
            })
          );
          await encodeExternalStorageReferences(req, walkRespondActivityTaskFailedRequest, this.dataConverter, {
            initialContext: context,
          });
        }
        await this.workflowService.respondActivityTaskFailed(req);
      } else {
        const req: temporal.api.workflowservice.v1.IRespondActivityTaskFailedByIdRequest = {
          propagatedNexusSerializationContext: context?.type === 'nexus' ? context : undefined,
          identity: this.options.identity,
          namespace: this.options.namespace,
          ...taskTokenOrFullActivityId,
          failure,
        };
        if (externalStorage) {
          await visit(
            req,
            walkRespondActivityTaskFailedByIdRequest,
            externalStorageStoreVisitOptions({
              externalStorage,
              namespace: this.options.namespace,
              initialTarget: this.storageTargetFor(taskTokenOrFullActivityId),
              payloadCache: this.payloadCache,
              driverOperationLimit: this.driverOperationLimit,
            })
          );
          await encodeExternalStorageReferences(req, walkRespondActivityTaskFailedByIdRequest, this.dataConverter, {
            initialContext: context,
          });
        }
        await this.workflowService.respondActivityTaskFailedById(req);
      }
    } catch (err) {
      this.handleError(err);
    }
  }

  /**
   * Report Activity cancellation by task token
   */
  reportCancellation(
    taskToken: Uint8Array,
    details?: unknown,
    options?: AsyncCompletionOperationOptions
  ): Promise<void>;
  /**
   * Report Activity cancellation by full ID
   */
  reportCancellation(fullActivityId: FullActivityId, details?: unknown): Promise<void>;

  async reportCancellation(
    taskTokenOrFullActivityId: Uint8Array | FullActivityId,
    details?: unknown,
    options?: AsyncCompletionOperationOptions
  ): Promise<void> {
    const context = this.serializationContextFor(taskTokenOrFullActivityId, options);
    const payloads = await encodeToPayloadsWithContext(this.dataConverter, context, [details]);
    try {
      const externalStorage = this.dataConverter.externalStorage;
      if (taskTokenOrFullActivityId instanceof Uint8Array) {
        const req: temporal.api.workflowservice.v1.IRespondActivityTaskCanceledRequest = {
          propagatedNexusSerializationContext: context?.type === 'nexus' ? context : undefined,
          identity: this.options.identity,
          namespace: this.options.namespace,
          taskToken: taskTokenOrFullActivityId,
          details: { payloads },
        };
        if (externalStorage) {
          await visit(
            req,
            walkRespondActivityTaskCanceledRequest,
            externalStorageStoreVisitOptions({
              externalStorage,
              namespace: this.options.namespace,
              initialTarget: this.storageTargetFor(taskTokenOrFullActivityId),
              payloadCache: this.payloadCache,
              driverOperationLimit: this.driverOperationLimit,
            })
          );
          await encodeExternalStorageReferences(req, walkRespondActivityTaskCanceledRequest, this.dataConverter, {
            initialContext: context,
          });
        }
        await this.workflowService.respondActivityTaskCanceled(req);
      } else {
        const req: temporal.api.workflowservice.v1.IRespondActivityTaskCanceledByIdRequest = {
          propagatedNexusSerializationContext: context?.type === 'nexus' ? context : undefined,
          identity: this.options.identity,
          namespace: this.options.namespace,
          ...taskTokenOrFullActivityId,
          details: { payloads },
        };
        if (externalStorage) {
          await visit(
            req,
            walkRespondActivityTaskCanceledByIdRequest,
            externalStorageStoreVisitOptions({
              externalStorage,
              namespace: this.options.namespace,
              initialTarget: this.storageTargetFor(taskTokenOrFullActivityId),
              payloadCache: this.payloadCache,
              driverOperationLimit: this.driverOperationLimit,
            })
          );
          await encodeExternalStorageReferences(req, walkRespondActivityTaskCanceledByIdRequest, this.dataConverter, {
            initialContext: context,
          });
        }
        await this.workflowService.respondActivityTaskCanceledById(req);
      }
    } catch (err) {
      this.handleError(err);
    }
  }

  /**
   * Send Activity heartbeat by task token
   */
  heartbeat(taskToken: Uint8Array, details?: unknown, options?: AsyncCompletionOperationOptions): Promise<void>;
  /**
   * Send Activity heartbeat by full ID
   */
  heartbeat(fullActivityId: FullActivityId, details?: unknown): Promise<void>;

  async heartbeat(
    taskTokenOrFullActivityId: Uint8Array | FullActivityId,
    details?: unknown,
    options?: AsyncCompletionOperationOptions
  ): Promise<void> {
    const context = this.serializationContextFor(taskTokenOrFullActivityId, options);
    const payloads = await encodeToPayloadsWithContext(this.dataConverter, context, [details]);
    let cancelRequested = false;
    let paused = false;
    let reset = false;
    try {
      const externalStorage = this.dataConverter.externalStorage;
      if (taskTokenOrFullActivityId instanceof Uint8Array) {
        const req: temporal.api.workflowservice.v1.IRecordActivityTaskHeartbeatRequest = {
          propagatedNexusSerializationContext: context?.type === 'nexus' ? context : undefined,
          identity: this.options.identity,
          namespace: this.options.namespace,
          taskToken: taskTokenOrFullActivityId,
          details: { payloads },
        };
        if (externalStorage) {
          await visit(
            req,
            walkRecordActivityTaskHeartbeatRequest,
            externalStorageStoreVisitOptions({
              externalStorage,
              namespace: this.options.namespace,
              initialTarget: this.storageTargetFor(taskTokenOrFullActivityId),
              payloadCache: this.payloadCache,
              driverOperationLimit: this.driverOperationLimit,
            })
          );
          await encodeExternalStorageReferences(req, walkRecordActivityTaskHeartbeatRequest, this.dataConverter, {
            initialContext: context,
          });
        }
        const response = await this.workflowService.recordActivityTaskHeartbeat(req);
        cancelRequested = !!response.cancelRequested;
        paused = !!response.activityPaused;
        reset = !!response.activityReset;
      } else {
        const req: temporal.api.workflowservice.v1.IRecordActivityTaskHeartbeatByIdRequest = {
          propagatedNexusSerializationContext: context?.type === 'nexus' ? context : undefined,
          identity: this.options.identity,
          namespace: this.options.namespace,
          ...taskTokenOrFullActivityId,
          details: { payloads },
        };
        if (externalStorage) {
          await visit(
            req,
            walkRecordActivityTaskHeartbeatByIdRequest,
            externalStorageStoreVisitOptions({
              externalStorage,
              namespace: this.options.namespace,
              initialTarget: this.storageTargetFor(taskTokenOrFullActivityId),
              payloadCache: this.payloadCache,
              driverOperationLimit: this.driverOperationLimit,
            })
          );
          await encodeExternalStorageReferences(req, walkRecordActivityTaskHeartbeatByIdRequest, this.dataConverter, {
            initialContext: context,
          });
        }
        const response = await this.workflowService.recordActivityTaskHeartbeatById(req);
        cancelRequested = !!response.cancelRequested;
        paused = !!response.activityPaused;
        reset = !!response.activityReset;
      }
    } catch (err) {
      this.handleError(err);
    }
    // Note that it is possible for a heartbeat response to have multiple fields
    // set as true (i.e. cancelled and pause).
    if (cancelRequested) {
      throw new ActivityCancelledError('cancelled');
    } else if (reset) {
      throw new ActivityResetError('reset');
    } else if (paused) {
      throw new ActivityPausedError('paused');
    }
  }
}
