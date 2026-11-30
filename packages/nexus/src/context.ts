import { AsyncLocalStorage } from 'node:async_hooks';
import type * as nexus from 'nexus-rpc';
import type { Logger, LogLevel, LogMetadata, MetricMeter } from '@temporalio/common';
import type { Client } from '@temporalio/client';
import type { temporal } from '@temporalio/proto';

// Context Storage /////////////////////////////////////////////////////////////////////////////////

// Make it safe to use @temporalio/nexus with multiple versions installed.
const asyncLocalStorageSymbol = Symbol.for('__temporal_nexus_context_storage__');
if (!(globalThis as any)[asyncLocalStorageSymbol]) {
  (globalThis as any)[asyncLocalStorageSymbol] = new AsyncLocalStorage<HandlerContext>();
}
export const asyncLocalStorage: AsyncLocalStorage<HandlerContext> = (globalThis as any)[asyncLocalStorageSymbol];

export function getHandlerContext(): HandlerContext {
  const ctx = asyncLocalStorage.getStore();
  if (ctx == null) {
    throw new ReferenceError('Not in a Nexus handler context');
  }
  return ctx;
}

/**
 * The Nexus RPC start context for the current task, if any.
 * Read by {@link nexusActivityStartInterceptor}.
 *
 * @internal
 * @hidden
 */
export function getNexusStartOperationContext(): nexus.StartOperationContext | undefined {
  return asyncLocalStorage.getStore()?.nexusStartOperationContext;
}

/**
 * The serialization context of the Nexus operation being started on this task, in the form sent
 * with start and Update requests, or `undefined` outside a Nexus start operation handler.
 *
 * Workflows and standalone Activities started by the handler return their result and failure to
 * the Nexus caller, so the server propagates this context to the Worker and to Clients reading them.
 *
 * @internal
 * @hidden
 */
export function currentPropagatedNexusSerializationContext():
  | temporal.api.nexus.v1.IPropagatedSerializationContext
  | undefined {
  const store = asyncLocalStorage.getStore();
  const ctx = store?.nexusStartOperationContext;
  if (store == null || ctx == null) return undefined;
  return { endpoint: store.endpoint, service: ctx.service, operation: ctx.operation };
}

/**
 * Runs `fn` with {@link getNexusStartOperationContext} set to `ctx` for its duration.
 *
 * @internal
 * @hidden
 */
export function runWithNexusStartOperationContext<T>(ctx: nexus.StartOperationContext, fn: () => T): T {
  return asyncLocalStorage.run({ ...getHandlerContext(), nexusStartOperationContext: ctx }, fn);
}

/**
 * Context used internally in the SDK to propagate information from the worker to the Temporal Nexus helpers.
 *
 * @internal
 * @hidden
 */
export interface HandlerContext extends Omit<OperationInfo, 'cancellationSignal'> {
  readonly cancellationSignal: AbortSignal;
  log: Logger;
  metrics: MetricMeter;
  client: Client;
  nexusStartOperationContext?: nexus.StartOperationContext;
}

/**
 * Holds information about the current Nexus Operation Execution.
 *
 */
export class OperationInfo {
  /**
   * Namespace this Nexus Operation is executing in
   */
  readonly namespace: string;

  /**
   * Task Queue this Nexus Operation is executing on
   */
  readonly taskQueue: string;

  /**
   * Nexus Endpoint this Operation was routed through.
   * Only available with server version 1.30.0 or later.
   */
  readonly endpoint: string;

  /** Service name for the current Nexus request. */
  readonly service: string;

  /** Operation name for the current Nexus request. */
  readonly operation: string;

  /**
   * Opaque ID of the current start request. Retries of the same request carry the same ID.
   * It is undefined in a cancel handler.
   */
  readonly requestId: string | undefined;

  readonly #cancellationSignal: AbortSignal;

  constructor(ctx: HandlerContext) {
    this.namespace = ctx.namespace;
    this.taskQueue = ctx.taskQueue;
    this.endpoint = ctx.endpoint;
    this.service = ctx.service;
    this.operation = ctx.operation;
    this.requestId = ctx.requestId;
    this.#cancellationSignal = ctx.cancellationSignal;
  }

  /**
   * Observes Worker cancellation of the current handler invocation. A request to cancel the Nexus
   * Operation itself invokes the cancel handler separately. A signal forwarded by an inbound
   * interceptor does not replace this signal.
   * This live signal is not copied by object spread or included in JSON serialization.
   *
   * Cancellation listeners run inline and must return promptly. Check `aborted` and `reason`
   * or use `throwIfAborted()` if the invocation may already have been canceled.
   */
  get cancellationSignal(): AbortSignal {
    return this.#cancellationSignal;
  }
}

// Basic APIs //////////////////////////////////////////////////////////////////////////////////////

/**
 * A logger for use in Nexus Handler scope.
 *
 * This defaults to the `Runtime`'s Logger (see {@link Runtime.logger}). Attributes from the
 * current Nexus handler context are automatically included as metadata on every log entries. An
 * extra `sdkComponent` metadata attribute is also added, with value `nexus`; this can be used
 * for fine-grained filtering of log entries further downstream.
 *
 * To customize log attributes, register a {@link nexus.NexusOutboundCallsInterceptor} that
 * intercepts the `getLogAttributes()` method.
 *
 */
export const log: Logger = {
  log(level: LogLevel, message: string, meta?: LogMetadata): any {
    return getHandlerContext().log.log(level, message, meta);
  },
  trace(message: string, meta?: LogMetadata): any {
    return getHandlerContext().log.trace(message, meta);
  },
  debug(message: string, meta?: LogMetadata): any {
    return getHandlerContext().log.debug(message, meta);
  },
  info(message: string, meta?: LogMetadata): any {
    return getHandlerContext().log.info(message, meta);
  },
  warn(message: string, meta?: LogMetadata): any {
    return getHandlerContext().log.warn(message, meta);
  },
  error(message: string, meta?: LogMetadata): any {
    return getHandlerContext().log.error(message, meta);
  },
};

/**
 * A metric meter for use in Nexus handler scope, with Nexus handler-specific tags.
 *
 * To add custom tags, register a {@link nexus.NexusOutboundCallsInterceptor} that
 * intercepts the `getMetricTags()` method.
 *
 */
export const metricMeter: MetricMeter = {
  createCounter(name, unit, description) {
    return getHandlerContext().metrics.createCounter(name, unit, description);
  },
  createHistogram(name, valueType = 'int', unit, description) {
    return getHandlerContext().metrics.createHistogram(name, valueType, unit, description);
  },
  createGauge(name, valueType = 'int', unit, description) {
    return getHandlerContext().metrics.createGauge(name, valueType, unit, description);
  },
  withTags(tags) {
    return getHandlerContext().metrics.withTags(tags);
  },
};

/**
 * Returns a client to be used in a Nexus Operation's context, this Client is powered by the same
 * NativeConnection that the worker was created with.
 *
 */
export function getClient(): Client {
  return getHandlerContext().client;
}

/**
 * Get information about the current Nexus Operation.
 *
 * @return OperationInfo for the current Nexus Operation being executed
 *
 */
export function operationInfo(): OperationInfo {
  const ctx = getHandlerContext();
  return new OperationInfo(ctx);
}
