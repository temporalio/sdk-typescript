import type * as nexus from 'nexus-rpc';
import type { Client } from '@temporalio/client';
import type { DataConverter } from '@temporalio/common';
import { noopMetricMeter } from '@temporalio/common';
import { loadDataConverter } from '@temporalio/common/internal/internal-non-workflow';
import type { NexusInterceptorsFactory } from '@temporalio/worker';
import { DefaultLogger } from '@temporalio/worker';
import { NexusHandler } from '@temporalio/worker/internal';

export const ENDPOINT = 'my-endpoint';
export const SERVICE = 'my-service';
export const OPERATION = 'my-operation';

export function makeHandler(
  services: Map<string, nexus.ServiceHandler<any>>,
  {
    abortController = new AbortController(),
    headers = {},
    interceptors = [],
    dataConverter = {},
  }: {
    abortController?: AbortController;
    headers?: Record<string, string>;
    interceptors?: NexusInterceptorsFactory[];
    dataConverter?: DataConverter;
  } = {}
): NexusHandler {
  return new NexusHandler(
    new Uint8Array([1, 2, 3]),
    'default',
    'my-task-queue',
    {
      service: SERVICE,
      operation: OPERATION,
      headers,
      abortSignal: abortController.signal,
      requestDeadline: undefined,
    } as nexus.OperationContext,
    // `run` only uses the client to tie outbound calls to the abort signal.
    {
      withAbortSignal: (_signal: AbortSignal, fn: () => unknown) => fn(),
    } as unknown as Client,
    abortController,
    services,
    loadDataConverter(dataConverter),
    new DefaultLogger('ERROR'),
    noopMetricMeter,
    interceptors
  );
}
