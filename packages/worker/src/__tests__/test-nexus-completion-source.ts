import test from 'ava';
import type { LoadedDataConverter, NexusSerializationContext, Payload, TypeInfo } from '@temporalio/common';
import { ApplicationFailure, defaultDataConverter } from '@temporalio/common';
import {
  SYSTEM_NEXUS_PAYLOAD_METADATA_KEY,
  SYSTEM_NEXUS_PAYLOAD_METADATA_VALUE,
} from '@temporalio/common/internal/internal-workflow';
import { ProtobufBinaryPayloadConverter } from '@temporalio/common/lib/protobufs';
import { onCompleteRequestTransferTypeConverter } from '@temporalio/common/lib/nexus';
import * as protoRoot from '@temporalio/proto';
import { decodePayload } from '../nexus/conversions';
import { visitNexusTask } from '../system-nexus-operations';

const original = { type: 'nexus', endpoint: 'reports-e', service: 'reports', operation: 'export' } as const;
const receiver = { type: 'nexus', endpoint: '', service: 'notifications', operation: 'on-complete' } as const;
const { OnCompleteRequest } = protoRoot.temporal.api.notificationservice.v1;
const protobufConverter = new ProtobufBinaryPayloadConverter(protoRoot);
const typeInfo: TypeInfo = { transferTypeConverter: onCompleteRequestTransferTypeConverter };

function encodeField(value: string, context: NexusSerializationContext): Payload {
  const payload = defaultDataConverter.payloadConverter.toPayload(value)!;
  payload.metadata!.testContext = Buffer.from(JSON.stringify(context));
  return payload;
}

function envelope(wire: protoRoot.temporal.api.notificationservice.v1.IOnCompleteRequest): Payload {
  const payload = protobufConverter.toPayload(OnCompleteRequest.create(wire))!;
  payload.metadata![SYSTEM_NEXUS_PAYLOAD_METADATA_KEY] = SYSTEM_NEXUS_PAYLOAD_METADATA_VALUE;
  return payload;
}

function checkContext(payload: Payload, context: unknown): void {
  if (Buffer.from(payload.metadata!.testContext!).toString() !== JSON.stringify(context)) {
    throw new Error('wrong serialization context');
  }
}

const dataConverter: LoadedDataConverter = {
  ...defaultDataConverter,
  payloadConverter: {
    toPayload: defaultDataConverter.payloadConverter.toPayload.bind(defaultDataConverter.payloadConverter),
    fromPayload(payload, context, hint) {
      checkContext(payload, context);
      return defaultDataConverter.payloadConverter.fromPayload(payload, context, hint);
    },
  },
  payloadCodecs: [
    {
      async encode(payloads) {
        return payloads;
      },
      async decode(payloads, context) {
        for (const payload of payloads) {
          checkContext(payload, context);
        }
        return payloads;
      },
    },
  ],
};

test('completion source selects the outcome context and keeps the receiver context for tracking', async (t) => {
  const payload = envelope({
    success: encodeField('report URL', original),
    sourceContext: encodeField('tracking ID', receiver),
    source: { nexus: { ...original, operationId: 'op-123' } },
  });
  const result = await decodePayload(dataConverter, payload, typeInfo, receiver, false, true);
  t.like(result as object, { result: { tag: 'success', value: 'report URL' }, sourceContext: 'tracking ID' });
});

test('failure details and storage-reference transforms use the source context', async (t) => {
  const payload = envelope({
    failure: {
      message: 'export failed',
      applicationFailureInfo: { details: { payloads: [encodeField('failure detail', original)] } },
    },
    sourceContext: encodeField('tracking ID', receiver),
    source: { nexus: { ...original, operationId: 'op-123' } },
  });
  const task = { task: { request: { startOperation: { payload } } } };
  const contexts: unknown[] = [];
  await visitNexusTask(
    task,
    {
      initialContext: receiver as NexusSerializationContext,
      transformPayload: async (field, context) => {
        contexts.push(context);
        return field;
      },
      transformPayloads: async (fields, context) => {
        contexts.push(context);
        return fields;
      },
    },
    (context) => context
  );
  t.deepEqual(
    new Set(contexts.map((context) => JSON.stringify(context))),
    new Set([JSON.stringify(original), JSON.stringify(receiver)])
  );

  const result = (await decodePayload(
    dataConverter,
    task.task.request.startOperation.payload,
    typeInfo,
    receiver,
    false,
    true
  )) as {
    result: { tag: 'failure'; value: ApplicationFailure };
    sourceContext: string;
  };
  t.is(result.result.tag, 'failure');
  t.deepEqual(result.result.value.details, ['failure detail']);
  t.is(result.sourceContext, 'tracking ID');
});

test('older completion envelopes can still use the receiver context on workers that did not opt in', async (t) => {
  const payload = envelope({
    success: encodeField('report URL', receiver),
    sourceContext: encodeField('tracking ID', receiver),
  });
  await t.throwsAsync(() => decodePayload(dataConverter, payload, typeInfo, receiver, false, true), {
    message: /requires the original Nexus/,
  });
  const result = await decodePayload(dataConverter, payload, typeInfo, receiver);
  t.like(result as object, { result: { tag: 'success', value: 'report URL' }, sourceContext: 'tracking ID' });
});
