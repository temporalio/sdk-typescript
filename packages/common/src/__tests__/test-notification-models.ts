import test from 'ava';
import * as protoRoot from '@temporalio/proto';
import type { temporal } from '@temporalio/proto';
import type {
  ConverterHint,
  LoadedDataConverter,
  Payload,
  PayloadCodec,
  PayloadConverter,
  SerializationContext,
  TypeInfo,
} from '../index';
import {
  ApplicationFailure,
  CancelledFailure,
  defaultDataConverter,
  defaultPayloadConverter,
  DefaultFailureConverter,
  fromPayloadWithTypeInfo,
  toPayloadWithTypeInfo,
} from '../index';
import { ProtobufBinaryPayloadConverter } from '../protobufs';
import { decode, encode, visit, walkPayloadsInMessage } from '../internal-non-workflow';
import {
  type OnCompleteRequest,
  type OnCompleteResponse,
  createOnCompleteRequestTransferTypeConverter,
  onCompleteRequestTransferTypeConverter,
  onCompleteResponseTransferTypeConverter,
} from '../nexus';
import { withSystemNexusPayloadConversion } from '../nexus/system/user-payload-converter';

const { OnCompleteRequest: Request, OnCompleteResponse: Response } = protoRoot.temporal.api.notificationservice.v1;
const protobufConverter = new ProtobufBinaryPayloadConverter(protoRoot);
const context = {
  type: 'nexus',
  endpoint: 'test-endpoint',
  service: 'Notifications',
  operation: 'onComplete',
} as const;
type Notification = OnCompleteRequest<{ value: string }, { source: string }>;
const requestType: TypeInfo<Notification, temporal.api.notificationservice.v1.IOnCompleteRequest> = {
  transferTypeConverter: onCompleteRequestTransferTypeConverter,
};
const responseType: TypeInfo<OnCompleteResponse, temporal.api.notificationservice.v1.IOnCompleteResponse> = {
  transferTypeConverter: onCompleteResponseTransferTypeConverter,
};

// Exercise the same boundary as System Nexus: convert values inside the request, visit only
// the nested payloads for codecs, and serialize the outer message as binary/protobuf.
async function encodeNotification<Model, Wire extends object>(
  dataConverter: LoadedDataConverter,
  model: Model,
  typeInfo: TypeInfo<Model, Wire>,
  create: (wire: Wire) => object
): Promise<Payload> {
  // Materialize protobuf properties after TypeInfo conversion, as the Worker does for an envelope.
  const envelopeConverter: PayloadConverter = {
    toPayload: (wire) => protobufConverter.toPayload(create(wire as unknown as Wire))!,
    fromPayload: (payload) => protobufConverter.fromPayload(payload),
  };
  const payload = withSystemNexusPayloadConversion(dataConverter, context, () =>
    toPayloadWithTypeInfo(envelopeConverter, model, context, typeInfo)
  );
  const message = protobufConverter.fromPayload<object>(payload);
  await transformNestedPayloads(message, dataConverter, 'encode');
  return protobufConverter.toPayload(message)!;
}

async function decodeNotification<Model, Wire>(
  dataConverter: LoadedDataConverter,
  payload: Payload,
  typeInfo: TypeInfo<Model, Wire>
): Promise<Model> {
  const message = protobufConverter.fromPayload<object>(payload);
  await transformNestedPayloads(message, dataConverter, 'decode');
  return withSystemNexusPayloadConversion(dataConverter, context, () =>
    fromPayloadWithTypeInfo(protobufConverter, protobufConverter.toPayload(message)!, context, typeInfo)
  );
}

async function transformNestedPayloads(
  message: object,
  dataConverter: LoadedDataConverter,
  direction: 'encode' | 'decode'
): Promise<void> {
  const transform = direction === 'encode' ? encode : decode;
  await visit(message, walkPayloadsInMessage, {
    transformPayload: async (payload, ctx) => (await transform(dataConverter.payloadCodecs, [payload], ctx))[0]!,
    transformPayloads: (payloads, ctx) => transform(dataConverter.payloadCodecs, payloads, ctx),
    initialContext: context,
  });
}

// Replace each entire leaf payload, not just its data. Missing or repeated codec visits will
// fail decoding; walking the outer envelope instead of its leaves will fail the wire assertions.
function makeCodec(): PayloadCodec {
  return {
    async encode(payloads) {
      return payloads.map((payload) => ({
        metadata: { encoding: new TextEncoder().encode('binary/test-codec') },
        data: protoRoot.temporal.api.common.v1.Payload.encode(payload).finish(),
      }));
    },
    async decode(payloads) {
      return payloads.map((payload) => {
        if (new TextDecoder().decode(payload.metadata?.encoding) !== 'binary/test-codec') {
          throw new Error('expected a codec-encoded nested payload');
        }
        return protoRoot.temporal.api.common.v1.Payload.decode(payload.data!);
      });
    },
  };
}

function encoding(payload: temporal.api.common.v1.IPayload | null | undefined): string {
  return new TextDecoder().decode(payload?.metadata?.encoding);
}

test('notification converter applies nested output and source context TypeInfo', (t) => {
  const outputT: TypeInfo<number, string> = {
    transferTypeConverter: {
      toTransferType: (value) => `output:${value}`,
      fromTransferType: (value) => Number(value.slice('output:'.length)),
    },
  };
  const sourceContextT: TypeInfo<number, string> = {
    transferTypeConverter: {
      toTransferType: (value) => `source:${value}`,
      fromTransferType: (value) => Number(value.slice('source:'.length)),
    },
  };
  const converter = createOnCompleteRequestTransferTypeConverter({ outputT, sourceContextT });
  const request: OnCompleteRequest<number, number> = {
    result: { tag: 'success', value: 42 },
    sourceContext: 7,
  };
  withSystemNexusPayloadConversion(defaultDataConverter, context, () => {
    const wire = converter.toTransferType(request);
    t.is(defaultPayloadConverter.fromPayload(wire.success!), 'output:42');
    t.is(defaultPayloadConverter.fromPayload(wire.sourceContext!), 'source:7');
    t.deepEqual(converter.fromTransferType(wire), request);
  });
});

test('notification success round trips typed output and source context without codec', async (t) => {
  const request: Notification = {
    result: { tag: 'success', value: { value: 'finished' } },
    sourceContext: { source: 'caller' },
  };
  const payload = await encodeNotification(defaultDataConverter, request, requestType, (wire) => Request.create(wire));
  t.is(encoding(payload), 'binary/protobuf');
  t.is(
    new TextDecoder().decode(payload.metadata?.messageType),
    'temporal.api.notificationservice.v1.OnCompleteRequest'
  );
  const wire = Request.decode(payload.data!);
  t.is(wire.result, 'success');
  t.is(encoding(wire.success), 'json/plain');
  t.is(encoding(wire.sourceContext), 'json/plain');
  t.deepEqual(await decodeNotification(defaultDataConverter, payload, requestType), request);
});

test('notification success round trips typed output and source context with codec', async (t) => {
  const converter: LoadedDataConverter = {
    ...defaultDataConverter,
    payloadCodecs: [makeCodec()],
  };
  const request: Notification = {
    result: { tag: 'success', value: { value: 'finished' } },
    sourceContext: { source: 'caller' },
  };
  const payload = await encodeNotification(converter, request, requestType, (wire) => Request.create(wire));
  t.is(encoding(payload), 'binary/protobuf');
  t.is(
    new TextDecoder().decode(payload.metadata?.messageType),
    'temporal.api.notificationservice.v1.OnCompleteRequest'
  );
  const wire = Request.decode(payload.data!);
  t.is(wire.result, 'success');
  t.is(encoding(wire.success), 'binary/test-codec');
  t.is(encoding(wire.sourceContext), 'binary/test-codec');
  t.deepEqual(await decodeNotification(converter, payload, requestType), request);
});

test('notification failure round trips application failure details and cause without codec', async (t) => {
  const failure = ApplicationFailure.create({
    message: 'failed',
    type: 'OperationError',
    nonRetryable: true,
    details: ['diagnostic', { code: 42 }],
    cause: new CancelledFailure('cancelled', ['cancellation detail']),
  });
  const request: Notification = {
    result: { tag: 'failure', value: failure },
    sourceContext: { source: 'caller' },
  };
  const payload = await encodeNotification(defaultDataConverter, request, requestType, (wire) => Request.create(wire));
  const wire = Request.decode(payload.data!);
  t.is(encoding(payload), 'binary/protobuf');
  t.is(wire.result, 'failure');
  t.is(wire.failure?.applicationFailureInfo?.type, 'OperationError');
  t.is(encoding(wire.sourceContext), 'json/plain');
  t.is(encoding(wire.failure?.applicationFailureInfo?.details?.payloads?.[0]), 'json/plain');
  t.is(encoding(wire.failure?.applicationFailureInfo?.details?.payloads?.[1]), 'json/plain');
  t.is(encoding(wire.failure?.cause?.canceledFailureInfo?.details?.payloads?.[0]), 'json/plain');

  const restored = await decodeNotification(defaultDataConverter, payload, requestType);
  t.deepEqual(restored.sourceContext, request.sourceContext);
  t.is(restored.result.tag, 'failure');
  t.true(restored.result.value instanceof ApplicationFailure);
  const error = restored.result.value as ApplicationFailure;
  t.is(error.message, 'failed');
  t.is(error.type, 'OperationError');
  t.true(error.nonRetryable);
  t.deepEqual(error.details, ['diagnostic', { code: 42 }]);
  t.true(error.cause instanceof CancelledFailure);
  t.deepEqual((error.cause as CancelledFailure).details, ['cancellation detail']);
});

test('notification failure round trips application failure details and cause with codec', async (t) => {
  const converter: LoadedDataConverter = {
    ...defaultDataConverter,
    payloadCodecs: [makeCodec()],
  };
  const failure = ApplicationFailure.create({
    message: 'failed',
    type: 'OperationError',
    nonRetryable: true,
    details: ['diagnostic', { code: 42 }],
    cause: new CancelledFailure('cancelled', ['cancellation detail']),
  });
  const request: Notification = {
    result: { tag: 'failure', value: failure },
    sourceContext: { source: 'caller' },
  };
  const payload = await encodeNotification(converter, request, requestType, (wire) => Request.create(wire));
  const wire = Request.decode(payload.data!);
  t.is(encoding(payload), 'binary/protobuf');
  t.is(wire.result, 'failure');
  t.is(wire.failure?.applicationFailureInfo?.type, 'OperationError');
  t.is(encoding(wire.sourceContext), 'binary/test-codec');
  t.is(encoding(wire.failure?.applicationFailureInfo?.details?.payloads?.[0]), 'binary/test-codec');
  t.is(encoding(wire.failure?.applicationFailureInfo?.details?.payloads?.[1]), 'binary/test-codec');
  t.is(encoding(wire.failure?.cause?.canceledFailureInfo?.details?.payloads?.[0]), 'binary/test-codec');

  const restored = await decodeNotification(converter, payload, requestType);
  t.deepEqual(restored.sourceContext, request.sourceContext);
  t.is(restored.result.tag, 'failure');
  t.true(restored.result.value instanceof ApplicationFailure);
  const error = restored.result.value as ApplicationFailure;
  t.is(error.message, 'failed');
  t.is(error.type, 'OperationError');
  t.true(error.nonRetryable);
  t.deepEqual(error.details, ['diagnostic', { code: 42 }]);
  t.true(error.cause instanceof CancelledFailure);
  t.deepEqual((error.cause as CancelledFailure).details, ['cancellation detail']);
});

test('empty notification response round trips without codec', async (t) => {
  const payload = await encodeNotification(defaultDataConverter, {}, responseType, (wire) => Response.create(wire));
  t.is(encoding(payload), 'binary/protobuf');
  t.is(
    new TextDecoder().decode(payload.metadata?.messageType),
    'temporal.api.notificationservice.v1.OnCompleteResponse'
  );
  t.is(payload.data?.length, 0);
  t.deepEqual(await decodeNotification(defaultDataConverter, payload, responseType), {});
});

test('empty notification response round trips with codec', async (t) => {
  const converter: LoadedDataConverter = {
    ...defaultDataConverter,
    payloadCodecs: [makeCodec()],
  };
  const payload = await encodeNotification(converter, {}, responseType, (wire) => Response.create(wire));
  t.is(encoding(payload), 'binary/protobuf');
  t.is(
    new TextDecoder().decode(payload.metadata?.messageType),
    'temporal.api.notificationservice.v1.OnCompleteResponse'
  );
  t.is(payload.data?.length, 0);
  t.deepEqual(await decodeNotification(converter, payload, responseType), {});
});

test('notification failures use the configured failure converter without codec', async (t) => {
  const failureConverter = new DefaultFailureConverter({ encodeCommonAttributes: true });
  let encoded = 0;
  let decoded = 0;
  const dataConverter: LoadedDataConverter = {
    ...defaultDataConverter,
    failureConverter: {
      errorToFailure(error, payloadConverter, ctx) {
        t.is(payloadConverter, dataConverter.payloadConverter);
        t.deepEqual(ctx, context);
        encoded++;
        return failureConverter.errorToFailure(error, payloadConverter, ctx);
      },
      failureToError(failure, payloadConverter, ctx) {
        t.is(payloadConverter, dataConverter.payloadConverter);
        t.deepEqual(ctx, context);
        decoded++;
        return failureConverter.failureToError(failure, payloadConverter, ctx);
      },
    },
  };
  const failure = ApplicationFailure.nonRetryable('private message', 'OperationError', 'private detail');
  failure.stack = 'private stack trace';
  const request: Notification = {
    result: { tag: 'failure', value: failure },
    sourceContext: { source: 'caller' },
  };
  const payload = await encodeNotification(dataConverter, request, requestType, (wire) => Request.create(wire));
  const wire = Request.decode(payload.data!);
  t.is(wire.failure?.message, 'Encoded failure');
  t.is(wire.failure?.stackTrace, '');
  t.is(encoding(wire.failure?.encodedAttributes), 'json/plain');
  t.is(encoding(wire.failure?.applicationFailureInfo?.details?.payloads?.[0]), 'json/plain');
  t.is(encoding(wire.sourceContext), 'json/plain');

  const restored = await decodeNotification(dataConverter, payload, requestType);
  t.is(restored.result.tag, 'failure');
  t.true(restored.result.value instanceof ApplicationFailure);
  const error = restored.result.value as ApplicationFailure;
  t.is(error.message, failure.message);
  t.is(error.stack, failure.stack);
  t.is(error.type, 'OperationError');
  t.true(error.nonRetryable);
  t.deepEqual(error.details, ['private detail']);
  t.deepEqual(restored.sourceContext, request.sourceContext);
  t.is(encoded, 1);
  t.is(decoded, 1);
});

test('notification failures use the configured failure converter with codec', async (t) => {
  const failureConverter = new DefaultFailureConverter({ encodeCommonAttributes: true });
  let encoded = 0;
  let decoded = 0;
  const dataConverter: LoadedDataConverter = {
    ...defaultDataConverter,
    payloadCodecs: [makeCodec()],
    failureConverter: {
      errorToFailure(error, payloadConverter, ctx) {
        t.is(payloadConverter, dataConverter.payloadConverter);
        t.deepEqual(ctx, context);
        encoded++;
        return failureConverter.errorToFailure(error, payloadConverter, ctx);
      },
      failureToError(failure, payloadConverter, ctx) {
        t.is(payloadConverter, dataConverter.payloadConverter);
        t.deepEqual(ctx, context);
        decoded++;
        return failureConverter.failureToError(failure, payloadConverter, ctx);
      },
    },
  };
  const failure = ApplicationFailure.nonRetryable('private message', 'OperationError', 'private detail');
  failure.stack = 'private stack trace';
  const request: Notification = {
    result: { tag: 'failure', value: failure },
    sourceContext: { source: 'caller' },
  };
  const payload = await encodeNotification(dataConverter, request, requestType, (wire) => Request.create(wire));
  const wire = Request.decode(payload.data!);
  t.is(wire.failure?.message, 'Encoded failure');
  t.is(wire.failure?.stackTrace, '');
  t.is(encoding(wire.failure?.encodedAttributes), 'binary/test-codec');
  t.is(encoding(wire.failure?.applicationFailureInfo?.details?.payloads?.[0]), 'binary/test-codec');
  t.is(encoding(wire.sourceContext), 'binary/test-codec');

  const restored = await decodeNotification(dataConverter, payload, requestType);
  t.is(restored.result.tag, 'failure');
  t.true(restored.result.value instanceof ApplicationFailure);
  const error = restored.result.value as ApplicationFailure;
  t.is(error.message, failure.message);
  t.is(error.stack, failure.stack);
  t.is(error.type, 'OperationError');
  t.true(error.nonRetryable);
  t.deepEqual(error.details, ['private detail']);
  t.deepEqual(restored.sourceContext, request.sourceContext);
  t.is(encoded, 1);
  t.is(decoded, 1);
});

test('notification TypeInfo forwards the envelope converter hint and serialization context', (t) => {
  const hint = { converter: 'test-notification-protobuf' };
  const typeInfo: typeof requestType = { ...requestType, payloadConverterHint: hint };
  let encoded = 0;
  let decoded = 0;
  const envelopeConverter: PayloadConverter = {
    toPayload(wire, ctx, receivedHint) {
      t.is(receivedHint, hint);
      t.deepEqual(ctx, context);
      encoded++;
      return protobufConverter.toPayload(
        Request.create(wire as temporal.api.notificationservice.v1.IOnCompleteRequest)
      )!;
    },
    fromPayload<T>(payload: Payload, ctx?: SerializationContext, receivedHint?: ConverterHint<T>): T {
      t.is(receivedHint, hint);
      t.deepEqual(ctx, context);
      decoded++;
      return protobufConverter.fromPayload<T>(payload);
    },
  };
  const request: Notification = {
    result: { tag: 'success', value: { value: 'finished' } },
    sourceContext: { source: 'caller' },
  };
  const payload = withSystemNexusPayloadConversion(defaultDataConverter, context, () =>
    toPayloadWithTypeInfo(envelopeConverter, request, context, typeInfo)
  );
  const restored = withSystemNexusPayloadConversion(defaultDataConverter, context, () =>
    fromPayloadWithTypeInfo(envelopeConverter, payload, context, typeInfo)
  );
  t.deepEqual(restored, request);
  t.is(encoded, 1);
  t.is(decoded, 1);
});

test('notification conversion uses the configured payload converter and serialization context', async (t) => {
  let encoded = 0;
  let decoded = 0;
  const converter: LoadedDataConverter = {
    ...defaultDataConverter,
    payloadConverter: {
      toPayload(value, ctx) {
        t.deepEqual(ctx, context);
        encoded++;
        return defaultPayloadConverter.toPayload({ wrapped: value });
      },
      fromPayload<T>(payload: Payload, ctx?: typeof context): T {
        t.deepEqual(ctx, context);
        decoded++;
        return defaultPayloadConverter.fromPayload<{ wrapped: T }>(payload).wrapped;
      },
    },
    payloadCodecs: [makeCodec()],
  };
  const request: Notification = {
    result: { tag: 'success', value: { value: 'finished' } },
    sourceContext: { source: 'caller' },
  };
  const payload = await encodeNotification(converter, request, requestType, (wire) => Request.create(wire));
  t.deepEqual(await decodeNotification(converter, payload, requestType), request);
  t.is(encoded, 2);
  t.is(decoded, 2);
});

test('notification request rejects a missing result and accepts a missing source context', (t) => {
  const value = defaultPayloadConverter.toPayload('value');
  t.throws(
    () =>
      withSystemNexusPayloadConversion(defaultDataConverter, context, () =>
        onCompleteRequestTransferTypeConverter.fromTransferType(Request.create({ sourceContext: value }))
      ),
    { message: 'missing required field OnCompleteRequest.result' }
  );
  t.deepEqual(
    withSystemNexusPayloadConversion(defaultDataConverter, context, () =>
      onCompleteRequestTransferTypeConverter.fromTransferType(Request.create({ success: value }))
    ),
    { result: { tag: 'success', value: 'value' }, sourceContext: undefined }
  );
});

for (const outcome of ['success', 'failure'] as const) {
  test(`notification request round-trips ${outcome} without source context`, async (t) => {
    const request: Notification = {
      result:
        outcome === 'success'
          ? { tag: 'success', value: { value: 'finished' } }
          : { tag: 'failure', value: ApplicationFailure.nonRetryable('failed', 'OperationError') },
    };
    const converter = { ...defaultDataConverter, payloadCodecs: [makeCodec()] };
    const payload = await encodeNotification(converter, request, requestType, (wire) => Request.create(wire));
    t.is(Request.decode(payload.data!).sourceContext, null);

    const restored = await decodeNotification(converter, payload, requestType);
    t.is(restored.sourceContext, undefined);
    t.is(restored.result.tag, outcome);
    if (restored.result.tag === 'success') {
      t.deepEqual(restored.result.value, { value: 'finished' });
    } else {
      t.true(restored.result.value instanceof ApplicationFailure);
      t.is(restored.result.value.message, 'failed');
    }
  });
}

test('notification request rejects a selected result with no payload', (t) => {
  const sourceContext = defaultPayloadConverter.toPayload('source');
  for (const result of ['success', 'failure'] as const) {
    t.throws(
      () =>
        withSystemNexusPayloadConversion(defaultDataConverter, context, () =>
          onCompleteRequestTransferTypeConverter.fromTransferType({ result, sourceContext })
        ),
      { message: `missing required field OnCompleteRequest.${result}` }
    );
  }
});

test('notification success and source context can contain undefined values', async (t) => {
  const request: OnCompleteRequest<undefined, undefined> = {
    result: { tag: 'success', value: undefined },
    sourceContext: undefined,
  };
  const typeInfo: TypeInfo<typeof request, temporal.api.notificationservice.v1.IOnCompleteRequest> = {
    transferTypeConverter: onCompleteRequestTransferTypeConverter,
  };
  const converter = { ...defaultDataConverter, payloadCodecs: [makeCodec()] };
  const payload = await encodeNotification(converter, request, typeInfo, (wire) => Request.create(wire));
  t.deepEqual(await decodeNotification(converter, payload, typeInfo), request);
});
