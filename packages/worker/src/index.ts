/**
 * The temporal worker connects to the service and runs workflows and activities.
 *
 * ### Usage
 *
 * ```ts
 * import { NativeConnection, Worker } from '@temporalio/worker';
 * import * as activities from './activities';
 *
 * async function run() {
 *   const connection = await NativeConnection.connect({
 *     address: 'localhost:7233',
 *   });
 *   try {
 *     const worker = await Worker.create({
 *       connection,
 *       namespace: 'default',
 *       taskQueue: 'sleep-for-days',
 *       workflowsPath: require.resolve('./workflows'),
 *       activities,
 *     });
 *     await worker.run();
 *   } finally {
 *     // Close the connection once the worker has stopped
 *     await connection.close();
 *   }
 * }
 *
 * run().catch((err) => {
 *   console.error(err);
 *   process.exit(1);
 * });
 * ```
 * @module
 */

export { NativeConnection, NativeConnectionPlugin } from './connection';
export {
  DNSLoadBalancingConfig,
  GzipGrpcCompressionConfig,
  GrpcCompressionConfig,
  KeepAliveConfig,
  NativeConnectionOptions,
  NoneGrpcCompressionConfig,
  PayloadLimitsConfig,
  ProxyConfig,
  TLSConfig,
} from './connection-options';
export { startDebugReplayer } from './debug-replayer';
export { IllegalStateError } from '@temporalio/common';
export { InMemoryPayloadCache } from '@temporalio/common/internal/internal-non-workflow';
export type { InMemoryPayloadCacheOptions } from '@temporalio/common/internal/internal-non-workflow';
export type { PayloadCache } from '@temporalio/common';
export {
  CombinedWorkerRunError,
  CombinedWorkerRunErrorCause,
  GracefulShutdownPeriodExpiredError,
  PromiseCompletionTimeoutError,
  UnhandledRejectionError,
} from './errors';
export * from './interceptors';
export { DefaultLogger, LogEntry, LogLevel, LogMetadata, LogTimestamp, Logger } from './logger';
export type { FlushableLogger } from './logger';
export { History, Runtime } from './runtime';
export { MetricsBuffer, MetricsBufferOptions, BufferedMetricUpdate } from './runtime-metrics';
export {
  RuntimeOptions,
  makeTelemetryFilterString,
  ConsoleLogger,
  ExplicitBucketsHistogramAggregation,
  ExponentialHistogramAggregation,
  ForwardLogger,
  HistogramAggregation,
  LogExporterConfig,
  MetricsExporterConfig,
  OtelCollectorExporter,
  PrometheusMetricsExporter,
  TelemetryOptions,
} from './runtime-options';
export * from './sinks';
export { DataConverter, defaultPayloadConverter, State, Worker, WorkerStatus } from './worker';
export {
  CompiledWorkerOptions,
  PatchActivationCallback,
  PatchActivationInput,
  ReplayWorkerOptions,
  WorkerDeploymentOptions,
  WorkerOptions,
  WorkerPlugin,
  WorkflowBundle,
  WorkflowBundleOption,
  WorkflowBundlePath,
} from './worker-options';
export { ReplayError, ReplayHistoriesIterable, ReplayResult } from './replay';
export type { BundleOptions, WorkflowBundleWithSourceMap, BundlerPlugin } from './workflow/bundler';
export { bundleWorkflowCode } from './workflow/bundle-workflow-code';
export {
  WorkerTuner,
  TunerHolder,
  SlotSupplier,
  ResourceBasedController,
  ResourceBasedTuner,
  ResourceBasedTunerWithController,
  ResourceBasedTunerOptions,
  ResourceBasedSlotOptions,
  ResourceBasedSlotsForType,
  FixedSizeSlotSupplier,
  CustomSlotSupplier,
  SlotInfo,
  WorkflowSlotInfo,
  ActivitySlotInfo,
  LocalActivitySlotInfo,
  SlotPermit,
  SlotReserveContext,
  SlotMarkUsedContext,
  SlotReleaseContext,
} from './worker-tuner';

// Anything below this line is deprecated

export {
  /**
   * @deprecated `ActivityInboundLogInterceptor` is deprecated. Activity lifecycle events are now automatically logged
   *             by the SDK. To customize activity log attributes, register a custom {@link ActivityOutboundCallsInterceptor}
   *             that intercepts the `getLogAttributes()` method. To customize where log messages are sent,
   *             set the {@link Runtime.logger} property.
   */
  ActivityInboundLogInterceptor,
} from './activity-log-interceptor';

export {
  /**
   * @deprecated This function is meant for internal usage. Don't use it.
   */
  activityLogAttributes,
} from './activity';

export {
  /**
   * @deprecated Including `appendDefaultInterceptors()` in the worker options is no longer required. To configure a
   *             custom logger, set the {@link Runtime.logger} property instead.
   */
  appendDefaultInterceptors,
  /**
   * @deprecated Including `defaultSinks()` in the worker options is no longer required. To configure
   *             a custom logger, set the {@link Runtime.logger} property instead.
   */
  defaultSinks,
  /**
   * @deprecated This no longer contains a source map. Use {@link WorkflowBundlePath} instead.
   */
  WorkflowBundlePathWithSourceMap,
} from './worker-options';

export {
  /**
   * @deprecated Do not use `LoggerSinks` directly. To log from Workflow code, use the `log` object exported by the `@temporalio/workflow`
   *             package. To capture log messages emitted by Workflow code, set the {@link Runtime.logger} property.
   */
  LoggerSinks,
} from '@temporalio/workflow';

export {
  /**
   * @deprecated `WorkflowInboundLogInterceptor` is deprecated. Workflow lifecycle events are now automatically logged
   *             by the SDK. To customize workflow log attributes, simply register a custom `WorkflowInterceptors` that
   *             intercepts the `outbound.getLogAttributes()` method.
   */
  WorkflowInboundLogInterceptor,
  /**
   * @deprecated `WorkflowLogInterceptor` is deprecated. Workflow lifecycle events are now automatically logged
   *             by the SDK. To customize workflow log attributes, simply register a custom `WorkflowInterceptors` that
   *             intercepts the `outbound.getLogAttributes()` method.
   */
  WorkflowLogInterceptor,
} from './workflow-log-interceptor';

export {
  /**
   * @deprecated This function is meant for internal usage. Don't use it.
   */
  workflowLogAttributes,
} from '@temporalio/workflow/internal/logs';

export {
  /**
   * @deprecated Import error classes directly
   */
  errors,
  /**
   * @deprecated - meant for internal use only
   * @hidden
   */
  ShutdownError,
  /**
   * @deprecated - meant for internal use only
   * @hidden
   */
  TransportError,
  /**
   * @deprecated - meant for internal use only
   * @hidden
   */
  UnexpectedError,
} from './errors';

/**
 * @deprecated Including `defaultWorkflowInterceptorModules` in BundlerOptions.workflowInterceptorModules is no longer required.
 */
export const defaultWorkflowInterceptorModules = [];

export {
  /**
   * @deprecated Use {@link MetricsExporterConfig} instead.
   */
  MetricsExporterConfig as MetricsExporter,
} from './runtime-options';
