import { EventEmitter } from 'node:events';
import type * as activity from '@temporalio/activity';
import type { ActivityFunction, Logger, MetricMeter } from '@temporalio/common';
import {
  SdkComponent,
  defaultFailureConverter,
  defaultPayloadConverter,
  noopMetricMeter,
  ActivityCancellationDetails,
  LoggerWithComposedMetadata,
} from '@temporalio/common';
import type { Client } from '@temporalio/client';
import type { ActivityInterceptorsFactory } from '@temporalio/worker';
import { DefaultLogger } from '@temporalio/worker';
import { Activity, type CancelReason } from '@temporalio/worker/internal';

export interface MockActivityEnvironmentOptions {
  interceptors?: ActivityInterceptorsFactory[];
  logger?: Logger;
  metricMeter?: MetricMeter;
  client?: Client;
}

/**
 * An execution environment for testing Activities.
 *
 * Mocks Activity {@link Context | activity.Context} and exposes hooks for cancellation and heartbeats.
 *
 * Note that the `Context` object used by this environment will be reused for all activities that are run in this
 * environment. Consequently, once `cancel()` is called, any further activity that gets executed in this environment
 * will immediately be in a cancelled state.
 */
export class MockActivityEnvironment extends EventEmitter {
  public cancel: (reason?: CancelReason, details?: ActivityCancellationDetails) => void = () => undefined;
  public readonly context: activity.Context;
  private readonly activity: Activity;

  constructor(info?: Partial<activity.Info>, opts?: MockActivityEnvironmentOptions) {
    super();
    const heartbeatCallback = (details?: unknown) => this.emit('heartbeat', details);
    const loadedDataConverter = {
      payloadConverter: defaultPayloadConverter,
      payloadCodecs: [],
      failureConverter: defaultFailureConverter,
    };
    const activityInfo = { ...defaultActivityInfo, ...info };
    this.activity = new Activity(
      activityInfo,
      undefined,
      loadedDataConverter,
      {
        type: 'activity',
        namespace: activityInfo.activityNamespace, // oxlint-disable-line typescript/no-deprecated
        activityId: activityInfo.activityId,
        workflowId: activityInfo.workflowExecution?.workflowId,
        isLocal: activityInfo.isLocal,
      },
      undefined,
      heartbeatCallback,
      opts?.client,
      LoggerWithComposedMetadata.compose(opts?.logger ?? new DefaultLogger(), { sdkComponent: SdkComponent.worker }),
      opts?.metricMeter ?? noopMetricMeter,
      opts?.interceptors ?? []
    );
    this.context = this.activity.context;
    this.cancel = (reason?: CancelReason, details?: ActivityCancellationDetails) => {
      // Default to CANCELLED if nothing provided.
      const r = reason ?? 'CANCELLED';
      const d = details ?? new ActivityCancellationDetails({ cancelRequested: true });
      this.activity.cancel(r, d);
    };
  }

  /**
   * Run a function in Activity Context
   */
  public async run<F extends ActivityFunction>(fn: F, ...args: Parameters<F>): Promise<Awaited<ReturnType<F>>> {
    return this.activity.runNoEncoding(fn, { args, headers: {} }) as Promise<Awaited<ReturnType<F>>>;
  }
}

/**
 * Used as the default activity info for Activities executed in the {@link MockActivityEnvironment}
 *
 * @hidden
 */
export const defaultActivityInfo: activity.Info = {
  attempt: 1,
  taskQueue: 'test',
  isLocal: false,
  taskToken: Buffer.from('test'),
  activityId: 'test',
  activityType: 'unknown',
  workflowType: 'test',
  base64TaskToken: Buffer.from('test').toString('base64'),
  heartbeatTimeoutMs: undefined,
  heartbeatDetails: undefined,
  // oxlint-disable-next-line typescript/no-deprecated -- Preserve the legacy namespace alias.
  activityNamespace: 'default',
  // oxlint-disable-next-line typescript/no-deprecated -- Preserve the legacy namespace alias.
  workflowNamespace: 'default',
  workflowExecution: { workflowId: 'test', runId: '00000000-0000-0000-0000-000000000000' },
  scheduledTimestampMs: 1,
  startToCloseTimeoutMs: 1000,
  scheduleToCloseTimeoutMs: 1000,
  currentAttemptScheduledTimestampMs: 1,
  priority: undefined,
  retryPolicy: undefined,
  namespace: 'test',
  activityRunId: undefined,
  inWorkflow: true,
};
