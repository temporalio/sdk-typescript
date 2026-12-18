import { createHash } from 'node:crypto';
import * as proto from '@temporalio/proto';
import {
  StorageDriverClaim,
  ValueError,
  type Payload,
  type StorageDriver,
  type StorageDriverStoreContext,
  type StorageDriverRetrieveContext,
} from '@temporalio/common';
import type { GcsStorageDriverClient } from './client';

const PayloadProto = proto.temporal.api.common.v1.Payload;

const DRIVER_TYPE = 'gcp.gcsdriver';
const DEFAULT_MAX_PAYLOAD_SIZE = 50 * 1024 * 1024;
/** Object name segment written when a context value is empty or absent. */
const NULL_SEGMENT = 'null';
const MAX_OBJECT_NAME_BYTES = 1024;

/** Picks the destination bucket for a given payload. Enables dynamic per-payload routing. */
export type BucketSelector = (context: StorageDriverStoreContext, payload: Payload) => string;

/**
 * Configuration for a {@link GcsStorageDriver}.
 *
 * @experimental
 */
export interface GcsStorageDriverOptions {
  /**
   * A {@link GcsStorageDriverClient} that performs the underlying requests,
   * e.g. a `GoogleCloudGcsStorageDriverClient`.
   */
  client: GcsStorageDriverClient;
  /** Static bucket name or a {@link BucketSelector}. */
  bucket: string | BucketSelector;
  /**
   * Per-instance routing name written into the wire format. Defaults to
   * `"gcp.gcsdriver"`. Override only when registering multiple GCS drivers with
   * distinct configurations under the same `ExternalStorage.drivers` list.
   */
  driverName?: string;
  /**
   * Hard upper limit, in bytes, on the serialized size of a single payload.
   * Defaults to 52428800 (50 MiB). Stores larger than this throw.
   */
  maxPayloadSize?: number;
}

/**
 * GCS object names accept any Unicode, but Google forbids carriage-return and
 * line-feed and the literal segments `.` and `..`, and strongly recommends
 * avoiding `# [ ] * ? : " < > |` and control characters. This escapes only that
 * set, plus `/` (so a value cannot introduce extra path segments) and `%` (so the
 * encoding stays injective), leaving readable Unicode intact.
 * See https://cloud.google.com/storage/docs/objects#naming.
 */
// oxlint-disable-next-line no-control-regex -- intentionally matches the control characters GCS recommends avoiding
const GCS_UNSAFE_SEGMENT = /[\u0000-\u001f\u007f-\u009f#[\]*?:"<>|/%]/g;

function percentEncodeChar(char: string): string {
  let encoded = '';
  for (const byte of new TextEncoder().encode(char)) {
    encoded += '%' + byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return encoded;
}

function encodeObjectNameSegment(value: string | undefined): string {
  if (!value) return NULL_SEGMENT;
  const encoded = value.replace(GCS_UNSAFE_SEGMENT, percentEncodeChar);
  if (encoded === '.') return '%2E';
  if (encoded === '..') return '%2E%2E';
  return encoded;
}

interface ContextSegments {
  /** The namespace or endpoint segment. */
  scope: string;
  /** The segments that identify the target within the scope. */
  target: string;
}

function buildContextSegments({ target, namespace }: StorageDriverStoreContext): ContextSegments {
  if (target?.kind === 'workflow') {
    return {
      scope: `/ns/${encodeObjectNameSegment(target.namespace)}`,
      target:
        `/wt/${encodeObjectNameSegment(target.type)}` +
        `/wi/${encodeObjectNameSegment(target.id)}` +
        `/ri/${encodeObjectNameSegment(target.runId)}`,
    };
  }
  if (target?.kind === 'activity') {
    return {
      scope: `/ns/${encodeObjectNameSegment(target.namespace)}`,
      target:
        `/at/${encodeObjectNameSegment(target.type)}` +
        `/ai/${encodeObjectNameSegment(target.id)}` +
        `/ri/${encodeObjectNameSegment(target.runId)}`,
    };
  }
  // Without an endpoint there is no authorization scope to key by.
  if (target?.kind === 'nexus' && target.endpoint) {
    return {
      scope: `/ep/${encodeObjectNameSegment(target.endpoint)}`,
      target: `/sv/${encodeObjectNameSegment(target.service)}/op/${encodeObjectNameSegment(target.operation)}`,
    };
  }
  return { scope: `/ns/${encodeObjectNameSegment(namespace)}`, target: '' };
}

function objectName({ scope, target }: ContextSegments, hashValue: string): string {
  const digest = `/d/sha256/${hashValue}`;
  const name = `v0${scope}${target}${digest}`;
  if (Buffer.byteLength(name) <= MAX_OBJECT_NAME_BYTES) return name;
  // Keep the namespace or endpoint scope for authorization policies. A name
  // that is still too long is left for GCS to reject.
  return `v0${scope}${digest}`;
}

/**
 * Formats `describe()` output as ", k=v, k=v" for error messages. Returns an
 * empty string when the client reports no metadata or `describe` itself throws.
 */
function formatClientContext(client: GcsStorageDriverClient): string {
  let info: Record<string, string>;
  try {
    info = client.describe?.() ?? {};
  } catch {
    return '';
  }
  const entries = Object.entries(info);
  return entries.map(([k, v]) => `, ${k}=${v}`).join('');
}

/**
 * Runs the per-payload operations concurrently. On the first failure, aborts the
 * shared signal so in-flight sibling requests are cancelled, then waits for them
 * to settle before propagating the original error.
 */
async function runAllWithAbortOnError<T>(
  external: AbortSignal | undefined,
  makeTasks: (signal: AbortSignal) => Promise<T>[]
): Promise<T[]> {
  const controller = new AbortController();
  const signal = external ? AbortSignal.any([external, controller.signal]) : controller.signal;
  const tasks = makeTasks(signal);
  try {
    return await Promise.all(tasks);
  } catch (err) {
    controller.abort();
    await Promise.allSettled(tasks);
    throw err;
  }
}

/**
 * Stores and retrieves Temporal payloads in Google Cloud Storage.
 *
 * Payloads are content-addressed by a SHA-256 hash of their serialized bytes. Object
 * names are created using the namespace, workflow/activity type, and other metadata
 * from the store context.
 *
 * @experimental
 */
export class GcsStorageDriver implements StorageDriver {
  readonly name: string;
  readonly type = DRIVER_TYPE;
  private readonly client: GcsStorageDriverClient;
  private readonly bucket: BucketSelector;
  private readonly maxPayloadSize: number;

  constructor(options: GcsStorageDriverOptions) {
    const { client, bucket, driverName = DRIVER_TYPE, maxPayloadSize = DEFAULT_MAX_PAYLOAD_SIZE } = options;
    if (!Number.isFinite(maxPayloadSize) || maxPayloadSize <= 0) {
      throw new ValueError(`maxPayloadSize must be a positive finite number, got ${String(maxPayloadSize)}`);
    }
    this.client = client;
    this.bucket = typeof bucket === 'string' ? () => bucket : bucket;
    this.name = driverName;
    this.maxPayloadSize = maxPayloadSize;
  }

  async store(context: StorageDriverStoreContext, payloads: Payload[]): Promise<StorageDriverClaim[]> {
    const contextSegments = buildContextSegments(context);
    return runAllWithAbortOnError(context.abortSignal, (signal) => {
      const uploads = new Map<string, Promise<void>>();
      return payloads.map((payload) => this.storePayload(context, payload, contextSegments, signal, uploads));
    });
  }

  async retrieve(context: StorageDriverRetrieveContext, claims: StorageDriverClaim[]): Promise<Payload[]> {
    return runAllWithAbortOnError(context.abortSignal, (signal) =>
      claims.map((claim) => context.limiter.permit(claim, () => this.retrievePayload(claim, signal)))
    );
  }

  private async storePayload(
    context: StorageDriverStoreContext,
    payload: Payload,
    contextSegments: ContextSegments,
    abortSignal: AbortSignal,
    uploads: Map<string, Promise<void>>
  ): Promise<StorageDriverClaim> {
    const bucket = this.bucket(context, payload);
    let object: string | undefined;

    try {
      return await context.limiter.permit(payload, async () => {
        const payloadBytes = PayloadProto.encode(payload).finish();
        if (payloadBytes.length > this.maxPayloadSize) {
          throw new ValueError(
            `Payload size ${payloadBytes.length} bytes exceeds the configured maxPayloadSize of ${this.maxPayloadSize} bytes`
          );
        }

        const hashValue = createHash('sha256').update(payloadBytes).digest('hex');
        object = objectName(contextSegments, hashValue);

        const dedupeKey = `${bucket} ${object}`;
        let upload = uploads.get(dedupeKey);
        if (!upload) {
          upload = this.client.save(bucket, object, payloadBytes, { abortSignal });
          uploads.set(dedupeKey, upload);
        }
        await upload;

        return new StorageDriverClaim({ bucket, object_name: object, hash_algorithm: 'sha256', hash_value: hashValue });
      });
    } catch (err) {
      if (err instanceof ValueError) throw err;
      throw new Error(
        `GcsStorageDriver store failed [bucket=${bucket}, object=${object}${formatClientContext(this.client)}]`,
        { cause: err }
      );
    }
  }

  private async retrievePayload(claim: StorageDriverClaim, abortSignal: AbortSignal): Promise<Payload> {
    const { bucket } = claim.claimData;
    // TODO: drop the backwards compat check (camelCase and "object") once we have GA release
    const object = claim.claimData.object_name ?? claim.claimData.object;
    const hashAlgorithm = claim.claimData.hash_algorithm ?? claim.claimData.hashAlgorithm;
    const expectedHash = claim.claimData.hash_value ?? claim.claimData.hashValue;
    if (!bucket || !object) {
      throw new ValueError(
        `GcsStorageDriver claim is missing required location information: ` +
          `claimData must contain 'bucket' and 'object_name'`
      );
    }
    if (!hashAlgorithm || !expectedHash) {
      throw new ValueError(
        `GcsStorageDriver claim is missing required content hash information [bucket=${bucket}, object=${object}]: ` +
          `claimData must contain 'hash_algorithm' and 'hash_value'`
      );
    }
    if (hashAlgorithm !== 'sha256') {
      throw new ValueError(
        `GcsStorageDriver unsupported hash algorithm [bucket=${bucket}, object=${object}]: expected sha256, got ${hashAlgorithm}`
      );
    }

    let payloadBytes: Uint8Array;
    try {
      payloadBytes = await this.client.download(bucket, object, { abortSignal });
    } catch (err) {
      throw new Error(
        `GcsStorageDriver retrieve failed [bucket=${bucket}, object=${object}${formatClientContext(this.client)}]`,
        { cause: err }
      );
    }

    const actualHash = createHash('sha256').update(payloadBytes).digest('hex');
    if (actualHash !== expectedHash) {
      throw new ValueError(
        `GcsStorageDriver integrity check failed [bucket=${bucket}, object=${object}]: ` +
          `expected ${hashAlgorithm}:${expectedHash}, got ${hashAlgorithm}:${actualHash}`
      );
    }

    return PayloadProto.decode(payloadBytes);
  }
}
