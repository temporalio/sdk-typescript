import type { native } from '@temporalio/core-bridge';
import type { LogLevel } from '@temporalio/common';
import type { Duration } from '@temporalio/common/lib/time';
import { msToNumber } from '@temporalio/common/lib/time';
import type { FlushableLogger } from './logger';
import { DefaultLogger, NonThrowingLogger } from './logger';
import { NativeLogCollector } from './runtime-logger';
import type { MetricsBuffer } from './runtime-metrics';

/**
 * Options used to create a Temporal Runtime.
 * These are mostly about logging and telemetry configuration.
 */
export interface RuntimeOptions {
  /**
   * A logger that will receive log messages emitted by the SDK, as well as through the
   * [Workflow](https://typescript.temporal.io/api/namespaces/workflow#log) and
   * [Activity](https://typescript.temporal.io/api/namespaces/activity#log) context loggers.
   *
   * By default, the Runtime's logger outputs everything to stderr, filtering out
   * messages below the `INFO` level. To customize this behavior, instantiate a
   * {@link DefaultLogger} with a different log level and a custom output function. Refer to
   * [this sample](https://github.com/temporalio/samples-typescript/tree/main/hello-world/src/sample.ts)
   * for an example.
   *
   * Note that by default, log messages emitted from the native side of the SDK are printed directly
   * to the console, _independently of `RuntimeOptions.logger`_ – that is, this option only applies
   * to log messages emitted from the TS side of the SDK. See {@link TelemetryOptions.logging} on
   * how to turn on forwarding of native logs to the TS logger.
   */
  logger?: FlushableLogger;

  /**
   * Options for Core-side telemetry, including logs and metrics.
   */
  telemetryOptions?: TelemetryOptions;

  /**
   * Interval for worker heartbeats. Accepted range is between 1s and 60s. `0` disables heartbeating.
   *
   * @format number of milliseconds or {@link https://www.npmjs.com/package/ms | ms-formatted string}
   * @default 60000 (60 seconds)
   */
  workerHeartbeatInterval?: Duration;

  /**
   * Automatically shutdown workers on any of these signals.
   *
   * @default
   * ```ts
   * ['SIGINT', 'SIGTERM', 'SIGQUIT', 'SIGUSR2']
   * ```
   */
  shutdownSignals?: NodeJS.Signals[];
}

// Telemetry Options ///////////////////////////////////////////////////////////////////////////////

export interface TelemetryOptions {
  /**
   * A string in the env filter format specified here:
   * https://docs.rs/tracing-subscriber/0.2.20/tracing_subscriber/struct.EnvFilter.html
   *
   * Which determines what tracing data is collected in the Core SDK.
   *
   * @deprecated Use `logging.filter` instead
   */
  tracingFilter?: string;

  /**
   * If set to `true`, do not prefix metrics with `temporal_`.
   *
   * @deprecated Use `metrics.metricPrefix` instead
   */
  noTemporalPrefixForMetrics?: boolean;

  /**
   * Control where to send log messages emitted by native code.
   *
   * ### Log Forwarding
   *
   * By default, logs emitted by the native side of the SDK are printed directly to the console,
   * _independently of `RuntimeOptions.logger`_. To enable forwarding of those log messages to the
   * TS side logger, add the `forward` property to the `logging` object.
   *
   * For example:
   *
   * ```ts
   * Runtime.install({
   *   logger: new DefaultLogger('INFO'),
   *   telemetryOptions: {
   *     logging: {
   *       filter: { core: 'INFO', other: 'WARN' },
   *       forward: {},
   *     },
   *   },
   * });
   * ```
   *
   * Note that when log forwarding is enabled, all log messages sent to the runtime logger are
   * internally buffered for 100 ms, to allow global sorting of messages from different sources
   * based on their absolute timestamps. This helps reduce incoherencies in the order of messages,
   * notably those emitted through the Workflow Logging API vs those emitted through Core.
   *
   * However, in some situations, log messages may still appear out of order, e.g. when a Workflow
   * Activation takes longer than 100ms to complete or when log flow exceeds the buffer's capacity
   * (2000 messages).
   */
  logging?: LogExporterConfig;

  /**
   * Control exporting {@link NativeConnection} and {@link Worker} metrics.
   *
   * Turned off by default.
   */
  metrics?: MetricsExporterConfig;

  /**
   * @deprecated Core SDK tracing is no longer supported. This option is ignored.
   */
  tracing?: unknown;
}

// Log Exporter ////////////////////////////////////////////////////////////////////////////////////

/**
 * Configuration for logs emitted by the native side of the SDK.
 *
 * @see {@link TelemetryOptions.logging}
 */
export type LogExporterConfig = {
  /**
   * Determines the verboseness of log output emitted by the native side of the SDK.
   *
   * This can be specified either as an (env filter format)[https://docs.rs/tracing-subscriber/0.2.20/tracing_subscriber/struct.EnvFilter.html]
   * string, or as a {@link CoreLogFilterOptions} object.
   *
   * Note that if log forwarding is enabled, then the configured {@link Runtime.logger}
   * may apply further filtering on top of this.
   *
   * **BACKWARD COMPATIBILITY**
   *
   * If `logging.filter` is missing, the following legacy values (if present) will be used instead (in the given order):
   * - {@link ForwardLogger.forward.level} => `makeTelemetryFilterString({ core: level, other: level })`
   * - {@link TelemetryOptions.tracingFilter}
   * - Default value of `makeTelemetryFilterString({ core: 'WARN', other: 'ERROR'})`
   *
   * @default
   * `{ core: 'WARN', other: 'ERROR'}` (with some exceptions, as described in backward compatibility note above).
   */
  filter?: string | CoreLogFilterOptions;
} & Partial<ConsoleLogger | ForwardLogger>;

/**
 * Log directly to console
 */
export interface ConsoleLogger {
  console: {
    /**
     * Format for logs written directly to the console. Defaults to `'compact'` when omitted.
     */
    format?: 'compact' | 'pretty' | 'json';
  };
}

/**
 * Forward logs to {@link Runtime} logger
 */
export interface ForwardLogger {
  forward: {
    /**
     * What level, if any, logs should be forwarded from core at
     *
     * @deprecated Use {@link TelemetryOptions.logging.filter} instead
     */
    level?: LogLevel;
  };
}

/**
 * Options for configuring the verboseness of log output emitted by the native side of the SDK.
 */
export interface CoreLogFilterOptions {
  /**
   * Determines which level of verbosity to keep for _SDK Core_'s related events.
   * Any event with a verbosity level less than that value will be discarded.
   * Possible values are, in order: 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR'.
   */
  core: LogLevel;

  /**
   * Determines which level of verbosity to keep for events related to third
   * party native packages imported by SDK Core. Any event with a verbosity level
   * less than that value will be discarded. Possible values are, in order:
   * 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR'.
   *
   * @defaults `'ERROR'`.
   */
  other?: LogLevel;
}

// Metrics Exporter ////////////////////////////////////////////////////////////////////////////////

/**
 * Configuration for exporting metrics emitted by Core.
 */
export type MetricsExporterConfig = {
  /**
   * Determines if the metrics exporter should use cumulative or delta temporality.
   * Only applies to OpenTelemetry exporter.
   *
   * @deprecated Use 'otel.temporality' instead
   */
  temporality?: 'cumulative' | 'delta';

  /**
   * A prefix to add to all metrics.
   *
   * @default 'temporal_'
   */
  metricPrefix?: string;

  /**
   * Tags to add to all metrics emitted by the worker.
   *
   * Note that this is not supported when the metrics are buffered.
   */
  globalTags?: Record<string, string>;

  /**
   * Whether to put the service_name on every metric.
   *
   * @default true
   */
  attachServiceName?: boolean;
} & (PrometheusMetricsExporter | OtelCollectorExporter | BufferedMetricsExporter);

/**
 * OpenTelemetry Collector options for exporting metrics or traces
 */
export interface OtelCollectorExporter {
  otel: {
    /**
     * URL of a gRPC OpenTelemetry collector.
     *
     * Syntax generally looks like `http://server:4317` or `grpc://server:4317` for OTLP/gRPC exporters,
     * or `http://server:4318/v1/metrics` for OTLP/HTTP exporters. Make sure to set the `http` option
     * to `true` for OTLP/HTTP endpoints.
     *
     * @format Starts with "grpc://" or "http://" for an unsecured connection (typical),
     *         or "grpcs://" or "https://" for a TLS connection.
     */
    url: string;

    /**
     * If set to true, the exporter will use OTLP/HTTP instead of OTLP/gRPC.
     *
     * @default false meaning that the exporter will use OTLP/gRPC.
     */
    http?: boolean;

    /**
     * Optional set of HTTP request headers to send to Collector (e.g. for authentication)
     */
    headers?: Record<string, string>;

    /**
     * Specify how frequently in metrics should be exported.
     *
     * @format number of milliseconds or {@link https://www.npmjs.com/package/ms | ms-formatted string}
     * @default 1 second
     */
    metricsExportInterval?: Duration;

    /**
     * If set to true, the exporter will use seconds for durations instead of milliseconds.
     *
     * @default false
     */
    useSecondsForDurations?: boolean;

    /**
     * Determines if the metrics exporter should use cumulative or delta temporality.

     * See the [OpenTelemetry specification](https://github.com/open-telemetry/opentelemetry-specification/blob/ce50e4634efcba8da445cc23523243cb893905cb/specification/metrics/datamodel.md#temporality)
     * for more information.
     *
     * @default 'cumulative'
     */
    temporality?: 'cumulative' | 'delta';

    /**
     * Overrides boundary values for histogram metrics.
     *
     * The key is the metric name and the value is the list of bucket boundaries.
     *
     * For example:
     *
     * ```
     * {
     *   "request_latency": [1, 5, 10, 25, 50, 100, 250, 500, 1000],
     * }
     * ```
     *
     * The metric name will apply regardless of name prefixing.
     *
     * See [this doc](https://docs.rs/opentelemetry_sdk/latest/opentelemetry_sdk/metrics/enum.Aggregation.html#variant.ExplicitBucketHistogram.field.boundaries)
     * for the exact meaning of boundaries.
     */
    histogramBucketOverrides?: Record<string, number[]>;

    /**
     * Selects how histogram metrics are aggregated.
     *
     * See {@link ExplicitBucketsHistogramAggregation} and {@link ExponentialHistogramAggregation}.
     *
     * @default { type: 'explicit-buckets' }
     * @experimental
     */
    histogramAggregation?: HistogramAggregation;
  };
}

/**
 * How the OpenTelemetry metrics exporter aggregates histogram metrics.
 *
 * @experimental
 */
export type HistogramAggregation = ExplicitBucketsHistogramAggregation | ExponentialHistogramAggregation;

/**
 * Aggregates histograms into fixed buckets, using either Core's default boundaries for each metric
 * or {@link OtelCollectorExporter.otel.histogramBucketOverrides | histogramBucketOverrides}.
 *
 * @experimental
 */
export interface ExplicitBucketsHistogramAggregation {
  type: 'explicit-buckets';
}

/**
 * Exports every histogram, including custom ones created through the metric meter, as an
 * OpenTelemetry base-2 exponential histogram, which Prometheus-compatible backends store as a
 * native histogram. Exponential histograms are exported under the metric name plus a suffix, so
 * they never share a name with the fixed-bucket series they replace. Cannot be combined with
 * `histogramBucketOverrides`.
 *
 * @experimental
 */
export interface ExponentialHistogramAggregation {
  type: 'exponential';

  /**
   * Maximum number of buckets in each of the positive and negative ranges. Must be greater than 0.
   *
   * @default 160
   */
  maxSize?: number;

  /**
   * Maximum resolution scale, from -10 to 20. Prometheus reduces any scale above 8 on ingest.
   *
   * @default 20
   */
  maxScale?: number;

  /**
   * Appended to the name of every histogram. Must not be empty.
   *
   * @default '_native'
   */
  nameSuffix?: string;
}

/**
 * Prometheus metrics exporter options
 */
export interface PrometheusMetricsExporter {
  prometheus: {
    /**
     * Address to bind the Prometheus HTTP metrics exporter server
     * (for example, `0.0.0.0:1234`).
     *
     * Metrics will be available for scraping under the standard `/metrics` route.
     */
    bindAddress: string;

    /**
     * If set to true, all counter names will include a "_total" suffix.
     *
     * @default false
     */
    countersTotalSuffix?: boolean;

    /**
     * If set to true, all histograms will include the unit in their name as a suffix.
     * EX: "_milliseconds"
     *
     * @default false
     */
    unitSuffix?: boolean;

    /**
     * If set to true, the exporter will use seconds for durations instead of milliseconds.
     *
     * @default false
     */
    useSecondsForDurations?: boolean;

    /**
     * Overrides boundary values for histogram metrics.
     *
     * The key is the metric name and the value is the list of bucket boundaries.
     *
     * For example:
     *
     * ```
     * {
     *   "request_latency": [1, 5, 10, 25, 50, 100, 250, 500, 1000],
     * }
     * ```
     *
     * The metric name will apply regardless of name prefixing.
     *
     * See [this doc](https://docs.rs/opentelemetry_sdk/latest/opentelemetry_sdk/metrics/enum.Aggregation.html#variant.ExplicitBucketHistogram.field.boundaries)
     * for the exact meaning of boundaries.
     */
    histogramBucketOverrides?: Record<string, number[]>;
  };
}

/**
 * Buffered metrics exporter options
 *
 * @experimental Buffered metrics is an experimental feature. APIs may be subject to change.
 */
export interface BufferedMetricsExporter {
  buffer: MetricsBuffer;
}

// Compile Options ////////////////////////////////////////////////////////////////////////////////

/**
 * @hidden
 * @internal
 */
export interface CompiledRuntimeOptions {
  shutdownSignals: NodeJS.Signals[];
  runtimeOptions: native.RuntimeOptions;
  logger: FlushableLogger;
  /** The logger provided in {@link RuntimeOptions.logger}, before it got wrapped by the SDK. */
  userLogger?: FlushableLogger;
  logCollector?: NativeLogCollector;
  metricsBuffer: MetricsBuffer | undefined;
}

export function compileOptions(options: RuntimeOptions): CompiledRuntimeOptions {
  const { metrics, noTemporalPrefixForMetrics } = options.telemetryOptions ?? {}; // oxlint-disable-line typescript/no-deprecated
  const { logger, logExporter, logCollector } = compileLoggerOptions(options);

  const heartbeatMillis = msToNumber(options.workerHeartbeatInterval ?? '60s');

  return {
    logger,
    userLogger: options.logger,
    logCollector,
    shutdownSignals: options.shutdownSignals ?? ['SIGINT', 'SIGTERM', 'SIGQUIT', 'SIGUSR2'],
    runtimeOptions: {
      logExporter,
      telemetry: {
        metricPrefix: metrics?.metricPrefix ?? (noTemporalPrefixForMetrics ? '' : 'temporal_'),
        attachServiceName: metrics?.attachServiceName ?? true,
      },
      metricsExporter:
        metrics && isPrometheusMetricsExporter(metrics)
          ? ({
              type: 'prometheus',
              socketAddr: metrics.prometheus.bindAddress,
              countersTotalSuffix: metrics.prometheus.countersTotalSuffix ?? false,
              unitSuffix: metrics.prometheus.unitSuffix ?? false,
              useSecondsForDurations: metrics.prometheus.useSecondsForDurations ?? false,
              histogramBucketOverrides: metrics.prometheus.histogramBucketOverrides ?? {},
              globalTags: metrics.globalTags ?? {},
            } satisfies native.MetricExporterOptions)
          : metrics && isOtelCollectorExporter(metrics)
            ? ({
                type: 'otel',
                url: metrics.otel.url,
                protocol: metrics.otel.http ? 'http' : 'grpc',
                headers: metrics.otel.headers ?? {},
                metricPeriodicity: msToNumber(metrics.otel.metricsExportInterval ?? '1s'),
                useSecondsForDurations: metrics.otel.useSecondsForDurations ?? false,
                metricTemporality: metrics.otel.temporality ?? metrics.temporality ?? 'cumulative', // oxlint-disable-line typescript/no-deprecated
                histogramBucketOverrides: metrics.otel.histogramBucketOverrides ?? {},
                histogramAggregation: compileHistogramAggregation(
                  metrics.otel.histogramAggregation,
                  metrics.otel.histogramBucketOverrides
                ),
                globalTags: metrics.globalTags ?? {},
              } satisfies native.MetricExporterOptions)
            : metrics && isBufferedMetricsExporter(metrics)
              ? ({
                  type: 'buffer',
                  maxBufferSize: metrics.buffer.maxBufferSize ?? 10000,
                  useSecondsForDurations: metrics.buffer.useSecondsForDurations ?? false,
                } satisfies native.MetricExporterOptions)
              : null,
      workerHeartbeatIntervalMillis: heartbeatMillis === 0 ? null : heartbeatMillis,
    },
    metricsBuffer: metrics && isBufferedMetricsExporter(metrics) ? metrics.buffer : undefined,
  };
}

function compileIntegerOption(
  value: number | undefined,
  name: 'maxSize' | 'maxScale',
  min: number,
  max: number
): number | null {
  if (value == null) return null;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(
      `Invalid metrics.otel.histogramAggregation.${name}: expected an integer from ${min} to ${max}, got ${value}`
    );
  }
  return value;
}

function compileHistogramAggregation(
  aggregation: HistogramAggregation | undefined,
  histogramBucketOverrides: Record<string, number[]> | undefined
): native.HistogramAggregationOptions {
  if (aggregation == null) return { type: 'explicit-buckets' };
  switch (aggregation.type) {
    case 'explicit-buckets':
      return { type: 'explicit-buckets' };
    case 'exponential':
      if (Object.keys(histogramBucketOverrides ?? {}).length > 0) {
        throw new TypeError(
          "Invalid metrics.otel.histogramAggregation: type 'exponential' cannot be combined with histogramBucketOverrides"
        );
      }
      if (aggregation.nameSuffix === '') {
        throw new TypeError('Invalid metrics.otel.histogramAggregation.nameSuffix: must not be empty');
      }
      return {
        type: 'exponential',
        maxSize: compileIntegerOption(aggregation.maxSize, 'maxSize', 1, 2 ** 31 - 1),
        maxScale: compileIntegerOption(aggregation.maxScale, 'maxScale', -10, 20),
        nameSuffix: aggregation.nameSuffix ?? null,
      };
    default:
      throw new TypeError(`Invalid metrics.otel.histogramAggregation: ${JSON.stringify(aggregation)}`);
  }
}

function compileLoggerOptions(options: RuntimeOptions): {
  logger: FlushableLogger;
  logExporter: native.LogExporterOptions;
  logCollector?: NativeLogCollector;
} {
  const { logging, tracingFilter } = options.telemetryOptions ?? {}; // oxlint-disable-line typescript/no-deprecated

  const logger = new NonThrowingLogger(options.logger ?? new DefaultLogger('INFO'));

  // Unfortunately, "filter" has changed place and semantics a few times in the past, and we want to
  // do our best not to break existing users, so this gets a bit more complex than it should be.
  const defaultFilter = tracingFilter ?? makeTelemetryFilterString({ core: 'WARN', other: 'ERROR' });
  let loggingFilter: string | undefined = undefined;
  if (logging?.filter) {
    if (typeof logging.filter === 'string') {
      loggingFilter = logging.filter;
    } else if (typeof logging.filter === 'object') {
      loggingFilter = makeTelemetryFilterString(logging.filter);
    } else {
      throw new TypeError('Invalid logging filter');
    }
  }
  // oxlint-disable-next-line typescript/no-deprecated
  const forwardLevel = (logging as ForwardLogger | undefined)?.forward?.level;
  const forwardLevelFilter =
    forwardLevel &&
    makeTelemetryFilterString({
      core: forwardLevel,
      other: forwardLevel,
    });

  if (logging && isForwardingLogger(logging)) {
    const collector = new NativeLogCollector(logger);
    return {
      logger: collector.logger,
      logCollector: collector,
      logExporter: {
        type: 'forward',
        filter: loggingFilter ?? forwardLevelFilter ?? defaultFilter,
        receiver: collector.receive,
      },
    };
  } else {
    return {
      logger,
      logExporter: {
        type: 'console',
        filter: loggingFilter ?? defaultFilter,
        format: logging && 'console' in logging ? (logging.console?.format ?? null) : null,
      },
    };
  }
}

// Utilities //////////////////////////////////////////////////////////////////////////////////////

/**
 * @deprecated Use {@link CoreLogFilterOptions} instead.
 */
/* @lintignore Retain the deprecated compatibility alias. */
export type MakeTelemetryFilterStringOptions = CoreLogFilterOptions;

/**
 * A helper to build a filter string for use in `RuntimeOptions.telemetryOptions.tracingFilter`.
 *
 * Note that one may instead simply pass a {@link CoreLogFilterOptions} object directly to
 * `RuntimeOptions.telemetryOptions.logging.filter`. This function may however still be useful
 * in some particular use cases and will therefore be kept around.
 */
export function makeTelemetryFilterString(options: CoreLogFilterOptions): string {
  const { core, other } = options;
  return `${other ?? 'ERROR'},temporalio_sdk_core=${core},temporalio_client=${core},temporalio_common=${core}`;
}

function isOtelCollectorExporter(metrics: MetricsExporterConfig): metrics is OtelCollectorExporter {
  return 'otel' in metrics && typeof metrics.otel === 'object';
}

function isPrometheusMetricsExporter(metrics: MetricsExporterConfig): metrics is PrometheusMetricsExporter {
  return 'prometheus' in metrics && typeof metrics.prometheus === 'object';
}

function isBufferedMetricsExporter(metrics: MetricsExporterConfig): metrics is BufferedMetricsExporter {
  return 'buffer' in metrics && typeof metrics.buffer === 'object';
}

function isForwardingLogger(options: LogExporterConfig): boolean {
  return 'forward' in options && typeof options.forward === 'object';
}
