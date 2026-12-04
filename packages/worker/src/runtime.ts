import * as v8 from 'node:v8';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { native } from '@temporalio/core-bridge';
import { filterNullAndUndefined } from '@temporalio/common/internal/internal-workflow';
import type { MetricMeter } from '@temporalio/common';
import { IllegalStateError, MetricMeterWithComposedTags, noopMetricMeter, SdkComponent } from '@temporalio/common';
import { coresdk, temporal } from '@temporalio/proto';
import type { History } from '@temporalio/common/lib/proto-utils';
import type { FlushableLogger, Logger } from './logger';
import type { MetricsBuffer } from './runtime-metrics';
import { RuntimeMetricMeter } from './runtime-metrics';
import type { NativeConnectionOptions } from './connection-options';
import { toNativeClientOptions } from './connection-options';
import { byteArrayToBuffer, toMB } from './utils';
import type { CompiledRuntimeOptions, RuntimeOptions } from './runtime-options';
import { compileOptions } from './runtime-options';

export { History };

type TrackedNativeObject = native.Client | native.Worker | native.EphemeralServer;

/**
 * Core singleton representing an instance of the Rust Core SDK
 *
 * Use {@link install} in order to customize the server connection options or other global process options.
 */
export class Runtime {
  public readonly logger: FlushableLogger;

  /** The metric meter associated with this runtime. */
  public readonly metricMeter: MetricMeter;

  /**
   * The metrics buffer associated with this runtime, if buffered metrics are enabled.
   *
   * @experimental Buffered metrics is an experimental feature. APIs may be subject to change.
   */
  public readonly metricsBuffer: MetricsBuffer | undefined;

  /** Track the number of pending creation calls into the tokio runtime to prevent shut down */
  protected pendingCreations = 0;
  /** Track the registered native objects to automatically shutdown when all have been deregistered */
  protected readonly backRefs = new Set<TrackedNativeObject>();

  private static diagnosticSequence = 0;
  private readonly diagnosticId = ++Runtime.diagnosticSequence;

  private traceLifecycle(event: string): void {
    if (process.env.TEMPORAL_TRACE_NATIVE_CALLS?.toLowerCase() !== 'true') return;
    console.error(
      `${new Date().toISOString()} [runtime-lifecycle pid=${process.pid}] runtime=${this.diagnosticId} ${event} pendingCreations=${this.pendingCreations} backRefs=${this.backRefs.size}`
    );
  }

  protected readonly shutdownSignalCallbacks = new Set<() => void>();
  protected state: 'RUNNING' | 'SHUTTING_DOWN' = 'RUNNING';

  static _instance?: Runtime;
  static instantiator?: 'install' | 'instance';

  /**
   * Default options get overridden when Core is installed and are remembered in case Core is
   * re-instantiated after being shut down
   */
  static defaultOptions: RuntimeOptions = {};

  protected constructor(
    public readonly native: native.Runtime,
    public readonly options: CompiledRuntimeOptions
  ) {
    this.logger = options.logger;
    this.metricsBuffer = options.metricsBuffer?.bind(this);
    this.metricMeter = options.runtimeOptions.metricsExporter
      ? MetricMeterWithComposedTags.compose(new RuntimeMetricMeter(this.native), {}, true)
      : noopMetricMeter;

    this.checkHeapSizeLimit();
    this.setupShutdownHook();
    this.traceLifecycle('created');
  }

  /**
   * Instantiate a new Core object and set it as the singleton instance
   *
   * If Core has already been instantiated with {@link instance} or this method,
   * will throw a {@link IllegalStateError}.
   */
  public static install(options: RuntimeOptions): Runtime {
    if (this._instance !== undefined) {
      if (this.instantiator === 'install') {
        throw new IllegalStateError('Runtime singleton has already been installed');
      } else if (this.instantiator === 'instance') {
        throw new IllegalStateError(
          'Runtime singleton has already been instantiated. Did you start a Worker before calling `install`?'
        );
      }
    }
    return this.create(options, 'install');
  }

  /**
   * Get or instantiate the singleton Core object
   *
   * If Core has not been instantiated with {@link install} or this method,
   * a new Core instance will be installed and configured to connect to
   * a local server.
   */
  public static instance(): Runtime {
    const existingInst = this._instance;
    if (existingInst !== undefined) {
      return existingInst;
    }
    return this.create(this.defaultOptions, 'instance');
  }

  /**
   * Factory function for creating a new Core instance, not exposed because Core is meant to be used as a singleton
   */
  protected static create(options: RuntimeOptions, instantiator: 'install' | 'instance'): Runtime {
    const compiledOptions = compileOptions(options);
    const runtime = native.newRuntime(compiledOptions.runtimeOptions);

    // Remember the provided options in case Core is reinstantiated after being shut down
    this.defaultOptions = options;
    this.instantiator = instantiator;
    this._instance = new this(runtime, compiledOptions);
    return this._instance;
  }

  /**
   * Whether `logger` is this runtime's logger, either as exposed by {@link logger} or as provided
   * by the user in {@link RuntimeOptions.logger}.
   *
   * @hidden
   * @internal
   */
  public isRuntimeLogger(logger: Logger): boolean {
    return logger === this.logger || logger === this.options.userLogger;
  }

  /**
   * Flush any buffered logs.
   */
  flushLogs(): void {
    this.logger.flush?.();
  }

  /**
   * Create a Core Connection object to power Workers
   *
   * Hidden in the docs because it is only meant to be used internally by the Worker.
   * @hidden
   */
  public async createNativeClient(options?: NativeConnectionOptions): Promise<native.Client> {
    return await this.createNative(
      native.newClient,
      this.native,
      toNativeClientOptions(filterNullAndUndefined(options ?? {}))
    );
  }

  /**
   * Close a native Client, if this is the last registered Client or Worker, shutdown the core and unset the singleton instance
   *
   * Hidden in the docs because it is only meant to be used internally by the Worker.
   * @hidden
   */
  public async closeNativeClient(client: native.Client): Promise<void> {
    this.traceLifecycle('client-close-start');
    native.clientClose(client);
    this.backRefs.delete(client);
    this.traceLifecycle('client-deregistered');
    await this.shutdownIfIdle();
  }

  /**
   * Prepare and register a Worker, keeping the Runtime alive throughout preparation.
   * Registration allows automatically shutting down when all Workers have been deregistered.
   *
   * Hidden in the docs because it is only meant to be used internally by the Worker.
   * @hidden
   */
  public async registerWorker<T extends { client: native.Client; options: native.WorkerOptions }>(
    prepare: () => Promise<T>
  ): Promise<[native.Worker, T]> {
    return await this.createNativeNoBackRef(async () => {
      const prepared = await prepare();
      const { client, options } = prepared;
      const worker = native.newWorker(client, options);
      const buffer = await native.workerValidate(worker);
      const _namespaceInfo = coresdk.NamespaceInfo.decode(new Uint8Array(buffer));
      this.backRefs.add(worker);
      this.traceLifecycle('worker-registered');
      return [worker, prepared];
    });
  }

  /**
   * Prepare and create a replay Worker, keeping the Runtime alive throughout preparation.
   *
   * @hidden
   */
  public async createReplayWorker<T extends { options: native.WorkerOptions }>(
    prepare: () => Promise<T>
  ): Promise<[native.Worker, native.HistoryPusher, T]> {
    return await this.createNativeNoBackRef(async () => {
      const prepared = await prepare();
      const [worker, pusher] = native.newReplayWorker(this.native, prepared.options);
      this.backRefs.add(worker);
      this.traceLifecycle('replay-worker-registered');
      return [worker, pusher, prepared];
    });
  }

  /**
   * Push history to a replay worker's history pusher stream.
   *
   * Hidden in the docs because it is only meant to be used internally by the Worker.
   *
   * @hidden
   */
  public async pushHistory(pusher: native.HistoryPusher, workflowId: string, history: History): Promise<void> {
    const encoded = byteArrayToBuffer(temporal.api.history.v1.History.encodeDelimited(history).finish());
    return await native.pushHistory(pusher, workflowId, encoded);
  }

  /**
   * Close a replay worker's history pusher stream.
   *
   * Hidden in the docs because it is only meant to be used internally by the Worker.
   *
   * @hidden
   */
  public closeHistoryStream(pusher: native.HistoryPusher): void {
    native.closeHistoryStream(pusher);
  }

  /**
   * Deregister a Worker, if this is the last registered Worker or Client, shutdown the core and unset the singleton instance
   *
   * Hidden in the docs because it is only meant to be used internally by the Worker.
   * @hidden
   */
  public async deregisterWorker(worker: native.Worker): Promise<void> {
    this.traceLifecycle('worker-finalize-start');
    try {
      await native.workerFinalizeShutdown(worker);
      this.traceLifecycle('worker-finalize-complete');
    } catch (err) {
      this.traceLifecycle('worker-finalize-failed');
      throw err;
    } finally {
      this.backRefs.delete(worker);
      this.traceLifecycle('worker-deregistered');
      await this.shutdownIfIdle();
    }
  }

  /**
   * Create an ephemeral Temporal server.
   *
   * Hidden since it is meant to be used internally by the testing framework.
   * @hidden
   */
  public async createEphemeralServer(options: native.EphemeralServerConfig): Promise<native.EphemeralServer> {
    return await this.createNative(native.newEphemeralServer, this.native, options);
  }

  /**
   * Shut down an ephemeral Temporal server.
   *
   * Hidden since it is meant to be used internally by the testing framework.
   * @hidden
   */
  public async shutdownEphemeralServer(server: native.EphemeralServer): Promise<void> {
    this.traceLifecycle('ephemeral-server-shutdown-start');
    await native.ephemeralServerShutdown(server);
    this.backRefs.delete(server);
    this.traceLifecycle('ephemeral-server-deregistered');
    await this.shutdownIfIdle();
  }

  protected async createNative<
    R extends TrackedNativeObject,
    Args extends any[],
    F extends (...args: Args) => Promise<R>,
  >(f: F, ...args: Args): Promise<R> {
    return this.createNativeNoBackRef(async () => {
      const ref = await f(...args);
      this.backRefs.add(ref);
      this.traceLifecycle('native-object-registered');
      return ref;
    });
  }

  protected async createNativeNoBackRef<R, Args extends any[], F extends (...args: Args) => Promise<R>>(
    f: F,
    ...args: Args
  ): Promise<R> {
    this.pendingCreations++;
    this.traceLifecycle('creation-start');
    try {
      try {
        return await f(...args);
      } finally {
        this.pendingCreations--;
        this.traceLifecycle('creation-end');
      }
    } catch (err) {
      // Attempt to shutdown the runtime in case there's an error creating the
      // native object to avoid leaving an idle Runtime.
      await this.shutdownIfIdle();
      throw err;
    }
  }

  protected isIdle(): boolean {
    return this.pendingCreations === 0 && this.backRefs.size === 0;
  }

  protected async shutdownIfIdle(): Promise<void> {
    this.traceLifecycle(`idle-check idle=${this.isIdle()}`);
    if (this.isIdle()) await this.shutdown();
  }

  /**
   * Shutdown and unset the singleton instance.
   *
   * If the runtime is polling on Core logs, wait for those logs to be collected.
   *
   * @hidden
   * @internal
   */
  public async shutdown(): Promise<void> {
    this.traceLifecycle('shutdown-requested');
    if (this.native === undefined) return;
    try {
      if (Runtime._instance === this) delete Runtime._instance;
      (this as any).metricMeter = noopMetricMeter;
      if (this.metricsBuffer !== undefined) {
        this.metricsBuffer.unbind(this);
        (this as any).metricsBuffer = undefined;
      }
      this.teardownShutdownHook();
      // FIXME(JWH): I think we no longer need this, but will have to thoroughly validate.
      native.runtimeShutdown(this.native);
    } finally {
      delete (this as any).native;
      this.options.logCollector?.close();
      this.flushLogs();
      this.traceLifecycle('shutdown-complete');
    }
  }

  /**
   * Used by Workers to register for shutdown signals
   *
   * @hidden
   * @internal
   */
  public registerShutdownSignalCallback(callback: () => void): void {
    if (this.state === 'RUNNING') {
      this.shutdownSignalCallbacks.add(callback);
    } else {
      queueMicrotask(callback);
    }
  }

  /**
   * Used by Workers to deregister handlers registered with {@link registerShutdownSignalCallback}
   *
   * @hidden
   * @internal
   */
  public deregisterShutdownSignalCallback(callback: () => void): void {
    this.shutdownSignalCallbacks.delete(callback);
  }

  /**
   * Set up the shutdown hook, listen on shutdownSignals
   */
  protected setupShutdownHook(): void {
    for (const signal of this.options.shutdownSignals) {
      process.on(signal, this.startShutdownSequence);
    }
  }

  /**
   * Stop listening on shutdownSignals
   */
  protected teardownShutdownHook(): void {
    for (const signal of this.options.shutdownSignals) {
      process.off(signal, this.startShutdownSequence);
    }
  }

  /**
   * Bound to `this` for use with `process.on` and `process.off`
   */
  protected startShutdownSequence = (): void => {
    this.state = 'SHUTTING_DOWN';
    this.teardownShutdownHook();
    for (const callback of this.shutdownSignalCallbacks) {
      queueMicrotask(callback); // Run later
      this.deregisterShutdownSignalCallback(callback);
    }
  };

  protected checkHeapSizeLimit(): void {
    if (process.platform === 'linux') {
      // References:
      // - https://facebookmicrosites.github.io/cgroup2/docs/memory-controller.html
      // - https://www.kernel.org/doc/Documentation/cgroup-v1/memory.txt
      const cgroupMemoryConstraint =
        this.tryReadNumberFileSync(/* cgroup v2 */ '/sys/fs/cgroup/memory.high') ??
        this.tryReadNumberFileSync(/* cgroup v2 */ '/sys/fs/cgroup/memory.max') ??
        this.tryReadNumberFileSync(/* cgroup v1 */ '/sys/fs/cgroup/memory/memory.limit_in_bytes');
      const cgroupMemoryReservation =
        this.tryReadNumberFileSync(/* cgroup v2 */ '/sys/fs/cgroup/memory.low') ??
        this.tryReadNumberFileSync(/* cgroup v2 */ '/sys/fs/cgroup/memory.min') ??
        this.tryReadNumberFileSync(/* cgroup v1 */ '/sys/fs/cgroup/memory/soft_limit_in_bytes');

      const applicableMemoryConstraint = cgroupMemoryReservation ?? cgroupMemoryConstraint;
      if (
        applicableMemoryConstraint &&
        applicableMemoryConstraint < os.totalmem() &&
        applicableMemoryConstraint < v8.getHeapStatistics().heap_size_limit
      ) {
        let dockerArgs = '';
        if (cgroupMemoryConstraint) {
          dockerArgs += `--memory=${toMB(cgroupMemoryConstraint, 0)}m `;
        }
        if (cgroupMemoryReservation) {
          dockerArgs += `--memory-reservation=${toMB(cgroupMemoryReservation, 0)}m `;
        }

        const suggestedOldSpaceSizeInMb = toMB(applicableMemoryConstraint * 0.75, 0);

        this.logger.warn(
          `This program is running inside a containerized environment with a memory constraint ` +
            `(eg. '${dockerArgs}' or similar). Node itself does not consider this memory constraint ` +
            `in how it manages its heap memory. There is consequently a high probability that ` +
            `the process will crash due to running out of memory. To increase reliability, we recommend ` +
            `adding '--max-old-space-size=${suggestedOldSpaceSizeInMb}' to your node arguments. ` +
            `Refer to https://docs.temporal.io/develop/typescript/core-application#run-a-worker-on-docker ` +
            `for more advice on tuning your Workers.`,
          { sdkComponent: SdkComponent.worker }
        );
      }
    }
  }

  protected tryReadNumberFileSync(file: string): number | undefined {
    try {
      const val = Number(fs.readFileSync(file, { encoding: 'ascii' }));
      return isNaN(val) ? undefined : val;
    } catch (_e) {
      return undefined;
    }
  }
}
