import {
  defaultPayloadConverter,
  type Payload,
  type SerializationContext,
  type StorageDriverTargetInfo,
  type TypeInfo,
  fromPayloadWithTypeInfo,
} from '@temporalio/common';
import { type SystemNexusDataConverter, withSystemNexusPayloadConversion } from '@temporalio/common/internal/nexus';
import { operationRegistry } from './generated/registry';

export function isSystemNexusOperation(service: string | undefined, operation: string | undefined): boolean {
  return (
    service != null &&
    operation != null &&
    operationRegistry.some((entry) => entry.service === service && entry.operation === operation)
  );
}

interface SystemNexusOperationDefinition {
  readonly serializationContext?: (input: unknown) => SerializationContext;
  readonly storageTarget?: (input: unknown) => StorageDriverTargetInfo;
}

export function systemNexusOperationDefinition(
  service: string,
  operation: string
): SystemNexusOperationDefinition | undefined {
  return operationRegistry.find((entry) => entry.service === service && entry.operation === operation) as
    | SystemNexusOperationDefinition
    | undefined;
}

/** Decode the JSON envelope returned by the Worker runtime to its generated protobuf shape. */
export function deserializeSystemNexusOutput(
  service: string | undefined,
  operation: string | undefined,
  payload: Payload | undefined,
  dataConverter: SystemNexusDataConverter,
  context: SerializationContext | undefined,
  outputType: TypeInfo | undefined
): unknown | undefined {
  if (!isSystemNexusOperation(service, operation) || payload == null) return undefined;
  return withSystemNexusPayloadConversion(dataConverter, context, () =>
    fromPayloadWithTypeInfo(defaultPayloadConverter, payload, undefined, outputType)
  );
}
