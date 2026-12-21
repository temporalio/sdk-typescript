import Long from 'long';
import * as proto from '@temporalio/proto';
import { decode, encode } from '../encoding';
import { ExternalStorageReferenceError, ValueError } from '../errors';
import type { Payload } from '../interfaces';
import { ProtobufJsonPayloadConverter } from '../converter/protobuf-payload-converters';
import { encodingTypes, METADATA_ENCODING_KEY, METADATA_MESSAGE_TYPE_KEY } from '../converter/types';
import type { ExternalStorage, StorageDriverClaim, StorageDriverNexusInfo } from '../converter/extstore';
import type { NexusSerializationContext } from '../converter/serialization-context';

const ExternalStorageReferenceProto = proto.temporal.api.sdk.v1.ExternalStorageReference;
const PayloadProto = proto.temporal.api.common.v1.Payload;
const storageReferenceConverter = new ProtobufJsonPayloadConverter(proto);

const EXTSTORE_REFERENCE_MESSAGE_TYPE = 'temporal.api.sdk.v1.ExternalStorageReference';
const EXTSTORE_REFERENCE_ENCODING = encodingTypes.METADATA_ENCODING_PROTOBUF_JSON;
const EXTSTORE_CACHE_KEY_PREFIX = 'v0/temporal/extstore/';

/**
 * Metadata that marks a payload as an External Storage reference, so a reference can be recognized
 * even after a payload codec has encoded it.
 */
const EXTSTORE_REFERENCE_MARKER_KEY = '__temporal_external_storage_reference';
const EXTSTORE_REFERENCE_MARKER_VALUE = 'true';

/**
 * The endpoint is empty when the server did not tell the handler which endpoint the task was
 * addressed to.
 *
 * @internal
 * @experimental
 */
export function nexusStorageTarget(context: NexusSerializationContext): StorageDriverNexusInfo {
  return {
    kind: 'nexus',
    endpoint: context.endpoint || undefined,
    service: context.service || undefined,
    operation: context.operation || undefined,
  };
}

/**
 * A marked payload may be encoded by a payload codec and must be decoded before it is read as a
 * reference.
 *
 * @internal
 * @experimental
 */
export function hasReferenceMarker(payload: Payload): boolean {
  return readMetadataString(payload, EXTSTORE_REFERENCE_MARKER_KEY) === EXTSTORE_REFERENCE_MARKER_VALUE;
}

/**
 * Returns a copy of `payload` marked as an External Storage reference.
 *
 * @internal
 * @experimental
 */
export function markReferencePayload(payload: Payload): Payload {
  return {
    ...payload,
    metadata: { ...payload.metadata, [EXTSTORE_REFERENCE_MARKER_KEY]: encode(EXTSTORE_REFERENCE_MARKER_VALUE) },
  };
}

const plainReferenceStorages = new WeakSet<ExternalStorage>();

/**
 * Turns on or off the payload codec encoding of the references written with `externalStorage`. On
 * by default. SDK releases that predate encoded references cannot read them: TypeScript before
 * v1.28.0, Go before v1.53.0, Java before v1.42.0, Python before 1.38.0, .NET before 1.23.0, Ruby
 * before v1.13.0 and Rust before v1.4.0.
 *
 * @internal
 * @experimental
 */
export function setExternalStorageReferenceEncoding(externalStorage: ExternalStorage, enabled: boolean): void {
  if (enabled) {
    plainReferenceStorages.delete(externalStorage);
  } else {
    plainReferenceStorages.add(externalStorage);
  }
}

/**
 * Whether the references written with `externalStorage` are encoded with the payload codec.
 *
 * @internal
 * @experimental
 */
export function encodesExternalStorageReferences(externalStorage: ExternalStorage | undefined): boolean {
  return externalStorage !== undefined && !plainReferenceStorages.has(externalStorage);
}

/**
 * The error for a marked payload that is not a plain reference, which means it was encoded by a
 * payload codec this side does not have.
 *
 * @internal
 * @experimental
 */
export function undecodableReferenceError(): ExternalStorageReferenceError {
  return new ExternalStorageReferenceError(
    '[TMPRL1106] Encountered an encoded external storage reference that could not be decoded. ' +
      'Check that the payload codec used to write it is configured.'
  );
}

/**
 * True if the payload is an External Storage reference:
 * `temporal.api.sdk.v1.ExternalStorageReference`.
 *
 * @internal
 * @experimental
 */
export function isReferencePayload(payload: Payload): boolean {
  const encodingValue = readMetadataString(payload, METADATA_ENCODING_KEY);
  if (encodingValue === EXTSTORE_REFERENCE_ENCODING) {
    return readMetadataString(payload, METADATA_MESSAGE_TYPE_KEY) === EXTSTORE_REFERENCE_MESSAGE_TYPE;
  }
  return false;
}

/**
 * Parsed contents of a reference payload.
 *
 * @internal
 * @experimental
 */
export interface DecodedReferencePayload {
  driverName: string;
  claimData: Record<string, string>;
  sizeBytes: number;
}

/**
 * Decode a reference payload from the wire format {@link ExternalStorageReference}.
 * Throws {@link ValueError} if the payload is not a reference or is malformed.
 * Callers should gate on {@link isReferencePayload} first.
 *
 * @internal
 * @experimental
 */
export function decodeReferencePayload(payload: Payload): DecodedReferencePayload {
  const ref = storageReferenceConverter.fromPayload<proto.temporal.api.sdk.v1.IExternalStorageReference>(payload);
  if (!ref.driverName) {
    // TODO: use the new stable error codes here
    throw new ValueError("Reference payload field 'driverName' must be a non-empty string");
  }
  return {
    driverName: ref.driverName,
    claimData: { ...ref.claimData },
    sizeBytes: readSizeBytes(payload),
  };
}

/**
 * Encode a reference payload to wire format.
 *
 * @internal
 * @experimental
 */
export function encodeReferencePayload({
  driverName,
  claim,
  sizeBytes,
}: {
  driverName: string;
  claim: StorageDriverClaim;
  sizeBytes: number;
}): Payload {
  const ref = ExternalStorageReferenceProto.create({ driverName, claimData: claim.claimData });
  const payload = storageReferenceConverter.toPayload(ref);
  if (payload === undefined) {
    // TODO: use the new stable error codes here
    throw new ValueError('Failed to serialize ExternalStorageReference');
  }
  return {
    ...payload,
    externalPayloads: [PayloadProto.ExternalPayloadDetails.create({ sizeBytes: Long.fromNumber(sizeBytes) })],
  };
}

/**
 * Deterministic cache key for an External Storage claim within a namespace.
 *
 * Claim entries are ordered by the UTF-8 bytes of their keys, so the result does not depend on the
 * property order of `claimData`.
 *
 * @internal
 * @experimental
 */
export function externalStorageClaimCacheKey(
  namespace: string,
  driverName: string,
  claimData: Record<string, string>
): string {
  const keys = Object.keys(claimData)
    .map((key) => ({ key, bytes: encode(key) }))
    .sort((left, right) => compareBytesLexicographically(left.bytes, right.bytes));

  let result = EXTSTORE_CACHE_KEY_PREFIX + lengthPrefixed(namespace) + lengthPrefixed(driverName);
  for (const { key } of keys) {
    result += lengthPrefixed(key) + lengthPrefixed(claimData[key] ?? '');
  }
  return result;
}

function lengthPrefixed(value: string): string {
  return `${encode(value).byteLength}:${value}`;
}

function compareBytesLexicographically(left: Uint8Array, right: Uint8Array): number {
  const sharedLength = Math.min(left.length, right.length);
  for (let index = 0; index < sharedLength; index++) {
    if (left[index] !== right[index]) return left[index]! - right[index]!;
  }
  return left.length - right.length;
}

function readMetadataString(payload: Payload, key: string): string | undefined {
  const raw = payload.metadata?.[key];
  if (!raw) return undefined;
  return decode(raw);
}

function readSizeBytes(payload: Payload): number {
  const details = payload.externalPayloads?.[0];
  if (!details?.sizeBytes) return 0;
  return Long.isLong(details.sizeBytes) ? details.sizeBytes.toNumber() : Number(details.sizeBytes);
}
