import * as nexus from 'nexus-rpc';

import type {
  LoadedDataConverter,
  NexusSerializationContext,
  Payload,
  MetricMeter,
  MetricTags,
} from '@temporalio/common';
import {
  CancelledFailure,
  IllegalStateError,
  SdkComponent,
  LoggerWithComposedMetadata,
  MetricMeterWithComposedTags,
} from '@temporalio/common';
import type { temporal, coresdk } from '@temporalio/proto';
import { asyncLocalStorage, getHandlerContext, runWithNexusStartOperationContext } from '@temporalio/nexus/internal';
import { encodeToPayload } from '@temporalio/common/internal/internal-non-workflow';
import { composeInterceptors, isAbortError } from '@temporalio/common/internal/internal-workflow';
import type { Client } from '@temporalio/client';
import type { Logger } from '../logger';
import type {
  NexusCancelOperationInput,
  NexusStartOperationInput,
  NexusInboundCallsInterceptor,
  NexusInterceptorsFactory,
  NexusOutboundCallsInterceptor,
} from '../interceptors';
import { coerceToHandlerError, decodePayload, handlerErrorToProto, operationErrorToProto } from './conversions';

const UNINITIALIZED = Symbol();

/** nexus-rpc compiles operation definition metadata and handler methods into one object. */
type CompiledNexusOperationHandler = nexus.OperationDefinition<unknown, unknown> &
  nexus.OperationHandler<unknown, unknown>;

export class NexusHandler {
  /**
   * Logger bound to `sdkComponent: worker`, with metadata from this Nexus task.
   * This is the logger to use for all log messages emitted by the Nexus
   * worker. Note this is not exactly the same thing as the Nexus context
   * logger, which is bound to `sdkComponent: nexus`.
   */
  private readonly logger: Logger;

  /**
   * Metric Meter with tags from this Nexus task, including tags from interceptors.
   */
  private readonly metricMeter: MetricMeter;

  /**
   * List of interceptors for this Nexus task.
   */
  private readonly interceptors: { inbound: NexusInboundCallsInterceptor[]; outbound: NexusOutboundCallsInterceptor[] };

  constructor(
    public readonly taskToken: Uint8Array,
    public readonly namespace: string,
    public readonly taskQueue: string,
    public readonly context: nexus.OperationContext,
    public readonly client: Client,
    public readonly abortController: AbortController,
    private readonly services: Map<string, nexus.ServiceHandler>,
    public readonly dataConverter: LoadedDataConverter,
    workerLogger: Logger,
    workerMetricMeter: MetricMeter,
    interceptors: NexusInterceptorsFactory[],
    private readonly codecHeaders = false
  ) {
    this.logger = LoggerWithComposedMetadata.compose(workerLogger, this.getLogAttributes.bind(this));
    this.metricMeter = MetricMeterWithComposedTags.compose(workerMetricMeter, this.getMetricTags.bind(this));

    this.interceptors = { inbound: [], outbound: [] };
    interceptors
      .map((factory) => factory(this.context))
      .forEach(({ inbound, outbound }) => {
        if (inbound) this.interceptors.inbound.push(inbound);
        if (outbound) this.interceptors.outbound.push(outbound);
      });
  }

  public getLogAttributes(): Record<string, unknown> {
    const logAttributes = {
      namespace: this.namespace,
      taskQueue: this.taskQueue,
      service: this.context.service,
      operation: this.context.operation,
    };
    // In case some interceptor uses the logger while initializing...
    if (this.interceptors == null) return logAttributes;
    return composeInterceptors(this.interceptors.outbound, 'getLogAttributes', (a) => a)(logAttributes);
  }

  protected getMetricTags(): MetricTags {
    const baseTags = {
      namespace: this.namespace,
      taskQueue: this.taskQueue,
      service: this.context.service,
      operation: this.context.operation,
    };
    // In case some interceptors use the metric meter while initializing...
    if (this.interceptors == null) return baseTags;
    return composeInterceptors(this.interceptors.outbound, 'getMetricTags', (a) => a)(baseTags);
  }

  private getOperationHandler(ctx: nexus.OperationContext): CompiledNexusOperationHandler {
    const serviceHandler = this.services.get(ctx.service);
    if (serviceHandler == null) {
      throw new nexus.HandlerError('NOT_FOUND', `No service handler registered for service name '${ctx.service}'`);
    }
    return serviceHandler.getOperationHandler(ctx.operation);
  }

  protected async startOperation(
    ctx: nexus.StartOperationContext,
    payload: Payload | undefined,
    context: NexusSerializationContext
  ): Promise<coresdk.nexus.INexusTaskCompletion> {
    try {
      const handler = this.getOperationHandler(ctx);
      const input = await decodePayload(this.dataConverter, payload, handler.inputType, context, this.codecHeaders);

      const executeNextHandler = async (interceptorInput: NexusStartOperationInput) => {
        const result = await this.invokeUserCode(
          'startOperation',
          interceptorInput.ctx.abortSignal,
          handler.start.bind(handler, interceptorInput.ctx, interceptorInput.input)
        );
        return { result };
      };
      const executeWithInterceptors = composeInterceptors(
        this.interceptors.inbound,
        'startOperation',
        executeNextHandler
      );
      // Lets any Activity started via getClient() during this task, including from an inbound
      // interceptor, link back to this operation.
      const { result } = await runWithNexusStartOperationContext(ctx, () => executeWithInterceptors({ ctx, input }));

      if (result.isAsync) {
        return {
          taskToken: this.taskToken,
          completed: {
            startOperation: {
              asyncSuccess: {
                operationToken: result.token,
                links: ctx.outboundLinks.map(nexusLinkToProtoLink),
              },
            },
          },
        };
      } else {
        return {
          taskToken: this.taskToken,
          completed: {
            startOperation: {
              syncSuccess: {
                payload: await encodeToPayload(this.dataConverter, result.value, context, handler.outputType),
                links: ctx.outboundLinks.map(nexusLinkToProtoLink),
              },
            },
          },
        };
      }
    } catch (err) {
      if (err instanceof nexus.OperationError) {
        return {
          taskToken: this.taskToken,
          completed: {
            startOperation: {
              failure: await operationErrorToProto(this.dataConverter, err, context),
            },
          },
        };
      }
      return {
        taskToken: this.taskToken,
        failure: await handlerErrorToProto(this.dataConverter, coerceToHandlerError(err), context),
      };
    }
  }

  protected async cancelOperation(
    ctx: nexus.CancelOperationContext,
    token: string,
    context: NexusSerializationContext
  ): Promise<coresdk.nexus.INexusTaskCompletion> {
    try {
      const handler = this.getOperationHandler(ctx);
      const cancelNextHandler = async (interceptorInput: NexusCancelOperationInput) => {
        await this.invokeUserCode(
          'cancelOperation',
          interceptorInput.ctx.abortSignal,
          handler.cancel.bind(handler, interceptorInput.ctx, interceptorInput.token)
        );
      };
      const cancelWithInterceptors = composeInterceptors(
        this.interceptors.inbound,
        'cancelOperation',
        cancelNextHandler
      );
      await cancelWithInterceptors({ ctx, token });
      return {
        taskToken: this.taskToken,
        completed: {
          cancelOperation: {},
        },
      };
    } catch (err) {
      return {
        taskToken: this.taskToken,
        failure: await handlerErrorToProto(this.dataConverter, coerceToHandlerError(err), context),
      };
    }
  }

  protected async invokeUserCode<R>(method: string, cancellationSignal: AbortSignal, fn: () => Promise<R>): Promise<R> {
    let error: any = UNINITIALIZED; // In case someone decides to throw undefined...
    const startTime = process.hrtime.bigint();
    this.logger.debug('Nexus handler started', { method });
    try {
      // Inbound interceptors can forward a signal that also observes application cancellation.
      return await asyncLocalStorage.run({ ...getHandlerContext(), cancellationSignal }, fn);
    } catch (err: any) {
      error = err;
      throw err;
    } finally {
      const durationNanos = process.hrtime.bigint() - startTime;
      const durationMs = Number(durationNanos / 1_000_000n);

      if (error === UNINITIALIZED) {
        this.logger.debug('Nexus handler invocation completed', { method, durationMs });
      } else if ((error instanceof CancelledFailure || isAbortError(error)) && this.abortController.signal.aborted) {
        this.logger.debug('Nexus handler invocation completed as cancelled', { method, durationMs });
      } else {
        this.logger.warn('Nexus handler invocation failed', { method, error, durationMs });
      }
    }
  }

  /**
   * Builds the completion for a failure the worker itself raised, rather than one the handler
   * returned. The context is the Operation's, so these read back the same way handler failures do.
   */
  private async failedTask(
    err: unknown,
    context: NexusSerializationContext
  ): Promise<coresdk.nexus.INexusTaskCompletion> {
    return {
      taskToken: this.taskToken,
      failure: await handlerErrorToProto(this.dataConverter, coerceToHandlerError(err), context),
    };
  }

  /**
   * The serialization context that the payloads of this handler's task completion are encoded with.
   *
   * @experimental
   */
  public serializationContext(
    task: temporal.api.workflowservice.v1.IPollNexusTaskQueueResponse
  ): NexusSerializationContext {
    return {
      type: 'nexus',
      endpoint: task.request?.endpoint ?? '',
      service: this.context.service,
      operation: this.context.operation,
    };
  }

  /**
   * Actually executes the Operation.
   *
   * Any call up to this function and including this one will be trimmed out of stack traces.
   */
  protected async execute(
    task: temporal.api.workflowservice.v1.IPollNexusTaskQueueResponse
  ): Promise<coresdk.nexus.INexusTaskCompletion> {
    // The request's own shape is validated here, after the context is known, so a malformed
    // request's failure is encoded with the same context as one raised by the handler itself.
    // Errors raised before this method — while determining the service and operation — have no
    // context to use and are encoded without one by the worker.
    const serializationContext = this.serializationContext(task);

    try {
      if (task.request?.startOperation != null) {
        const variant = task.request?.startOperation;
        if (!variant.requestId) {
          return await this.failedTask(
            new IllegalStateError('Missing requestId in Nexus start operation request'),
            serializationContext
          );
        }
        return await this.startOperation(
          {
            ...this.context,
            requestId: variant.requestId,
            inboundLinks: (variant.links ?? []).map(protoLinkToNexusLink),
            callbackUrl: variant.callback ?? undefined,
            callbackHeaders: variant.callbackHeader ?? undefined,
            outboundLinks: [],
          },
          variant.payload ?? undefined,
          serializationContext
        );
      } else if (task.request?.cancelOperation != null) {
        const variant = task.request?.cancelOperation;
        if (variant.operationToken == null) {
          return await this.failedTask(
            new nexus.HandlerError('BAD_REQUEST', 'Request missing Operation token'),
            serializationContext
          );
        }
        return await this.cancelOperation({ ...this.context }, variant.operationToken, serializationContext);
      } else {
        return await this.failedTask(
          new nexus.HandlerError('NOT_IMPLEMENTED', 'Request method not implemented'),
          serializationContext
        );
      }
    } catch (err) {
      return await this.failedTask(err, serializationContext);
    }
  }

  public async run(
    task: temporal.api.workflowservice.v1.IPollNexusTaskQueueResponse
  ): Promise<coresdk.nexus.INexusTaskCompletion> {
    // Ensure that client calls made with the worker's client in this handler's context are tied to the abort signal.
    // TODO: Actually support canceling requests backed by NativeConnection. Once it does, this functionality should be tested.
    return await this.client.withAbortSignal(this.abortController.signal, async () => {
      return await asyncLocalStorage.run(
        {
          client: this.client,
          namespace: this.namespace,
          taskQueue: this.taskQueue,
          endpoint: task.request?.endpoint ?? '',
          service: this.context.service,
          operation: this.context.operation,
          requestId: task.request?.startOperation?.requestId || undefined,
          cancellationSignal: this.context.abortSignal,
          log: LoggerWithComposedMetadata.compose(this.logger, { sdkComponent: SdkComponent.nexus }),
          metrics: this.metricMeter,
        },
        this.execute.bind(this, task)
      );
    });
  }
}

export function constructNexusOperationContext(
  request: temporal.api.nexus.v1.IRequest | null | undefined,
  abortSignal: AbortSignal,
  requestDeadline?: Date
): nexus.OperationContext {
  const base = {
    abortSignal,
    headers: headersProxy(request?.header),
    requestDeadline,
  };

  if (request?.startOperation != null) {
    const op = request.startOperation;
    if (op?.service == null) {
      throw new IllegalStateError('expected request service to not be empty');
    }
    if (op?.operation == null) {
      throw new IllegalStateError('expected request service to not be empty');
    }
    return { ...base, service: op.service, operation: op.operation };
  }
  if (request?.cancelOperation != null) {
    const op = request.cancelOperation;
    if (op?.service == null) {
      throw new IllegalStateError('expected request service to not be empty');
    }
    if (op?.operation == null) {
      throw new IllegalStateError('expected request service to not be empty');
    }
    return { ...base, service: op.service, operation: op.operation };
  }
  throw new nexus.HandlerError('NOT_IMPLEMENTED', 'Request method not implemented');
}

// TODO: That utility should be moved to the nexus-rpc package.
function headersProxy(initializer?: Record<string, string> | null): Record<string, string> {
  const headers: Record<string, string> = initializer
    ? Object.fromEntries(Object.entries(initializer).map(([k, v]) => [k.toLowerCase(), v]))
    : {};
  return new Proxy(headers, {
    get(target, p) {
      if (typeof p !== 'string') {
        throw new TypeError('header keys must be strings');
      }
      return target[p.toLowerCase()];
    },
    set(target, p, newValue) {
      if (typeof p !== 'string') {
        throw new TypeError('header keys must be strings');
      }
      if (typeof newValue !== 'string') {
        throw new TypeError('header values must be strings');
      }
      target[p.toLowerCase()] = newValue;
      return true;
    },
  });
}

function protoLinkToNexusLink(plink: temporal.api.nexus.v1.ILink): nexus.Link {
  if (!plink.url) {
    throw new nexus.HandlerError('BAD_REQUEST', 'empty link URL');
  }
  if (!plink.type) {
    throw new nexus.HandlerError('BAD_REQUEST', 'empty link type');
  }
  return {
    url: new URL(plink.url),
    type: plink.type,
  };
}

function nexusLinkToProtoLink(nlink: nexus.Link): temporal.api.nexus.v1.ILink {
  return {
    url: nlink.url.toString(),
    type: nlink.type,
  };
}
