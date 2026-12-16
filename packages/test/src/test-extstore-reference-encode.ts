/* eslint @typescript-eslint/no-non-null-assertion: 0 */
import test from 'ava';
import type { Payload, PayloadCodec, SerializationContext } from '@temporalio/common';
import {
  defaultPayloadConverter,
  ExternalStorage,
  ExternalStorageError,
  METADATA_ENCODING_KEY,
  ValueError,
} from '@temporalio/common';
import {
  decodeExternalStorageReferences,
  encodeExternalStorageReferences,
  externalStorageRetrieveVisitOptions,
  externalStorageStoreVisitOptions,
  hasReferenceMarker,
  isReferencePayload,
  setExternalStorageReferenceEncoding,
  visit,
  walkActivityTaskCompletion,
  walkSignalWithStartWorkflowExecutionRequest,
  walkStartWorkflowExecutionRequest,
  walkWorkflowActivationCompletion,
} from '@temporalio/common/internal/internal-non-workflow';
import { decode, encode } from '@temporalio/common/encoding';
import {
  encodeSystemNexusEnvelopeBytes,
  SYSTEM_NEXUS_STORAGE_TARGET_METADATA_KEY,
} from '@temporalio/common/internal/internal-workflow';
import { ProtobufBinaryPayloadConverter } from '@temporalio/common/protobufs';
import * as protoRoot from '@temporalio/proto';
import { temporal } from '@temporalio/proto';
import type { coresdk } from '@temporalio/proto';
import { WorkflowCodecRunner } from '@temporalio/worker/internal';
import { makeFakeDriver, testDriverOperationLimit } from './extstore-fake-driver';

const RECORDED_ENCODING = 'binary/recorded';

/**
 * Wraps each payload in a new payload, and records the input and context of each encode. Decodes
 * the payloads it wrapped.
 */
class RecordingCodec implements PayloadCodec {
  readonly encodedInputs: Payload[] = [];
  readonly encodedContexts: (SerializationContext | undefined)[] = [];

  async encode(payloads: Payload[], context?: SerializationContext): Promise<Payload[]> {
    return payloads.map((payload) => {
      this.encodedInputs.push(payload);
      this.encodedContexts.push(context);
      return {
        metadata: { [METADATA_ENCODING_KEY]: encode(RECORDED_ENCODING) },
        data: temporal.api.common.v1.Payload.encode(payload).finish(),
      };
    });
  }

  async decode(payloads: Payload[]): Promise<Payload[]> {
    return payloads.map((payload) => {
      const encoding = payload.metadata?.[METADATA_ENCODING_KEY];
      if (encoding == null || decode(encoding) !== RECORDED_ENCODING) return payload;
      const message = temporal.api.common.v1.Payload.decode(payload.data!);
      const decoded: Payload = {
        metadata: Object.fromEntries(Object.entries(message.metadata).map(([k, v]) => [k, new Uint8Array(v)])),
        data: new Uint8Array(message.data),
      };
      if (message.externalPayloads.length > 0) decoded.externalPayloads = message.externalPayloads;
      return decoded;
    });
  }
}

function makePayload(bodyBytes: number, fill = 0): Payload {
  return {
    metadata: { [METADATA_ENCODING_KEY]: encode('binary/plain') },
    data: new Uint8Array(bodyBytes).fill(fill),
  };
}

function makeExternalStorage({ plainReferences = false } = {}): ExternalStorage {
  const externalStorage = new ExternalStorage({ drivers: [makeFakeDriver({ name: 's3' })], payloadSizeThreshold: 96 });
  if (plainReferences) setExternalStorageReferenceEncoding(externalStorage, false);
  return externalStorage;
}

function storeOptions(externalStorage: ExternalStorage) {
  return externalStorageStoreVisitOptions({
    externalStorage,
    namespace: 'ns',
    payloadCache: false,
    driverOperationLimit: testDriverOperationLimit(),
  });
}

const workflowContext: SerializationContext = { type: 'workflow', namespace: 'ns', workflowId: 'wf-1' };
const activityContext: SerializationContext = {
  type: 'activity',
  namespace: 'ns',
  workflowId: 'wf-1',
  activityId: 'act-1',
  isLocal: false,
};

function activityCompletion(payload: Payload): coresdk.IActivityTaskCompletion {
  return { taskToken: new Uint8Array([1]), result: { completed: { result: payload } } };
}

async function storeActivityCompletion(externalStorage: ExternalStorage, payload: Payload) {
  const completion = activityCompletion(payload);
  await visit(completion, walkActivityTaskCompletion, storeOptions(externalStorage));
  const reference = completion.result!.completed!.result!;
  return { completion, reference };
}

const result = (completion: coresdk.IActivityTaskCompletion) => completion.result!.completed!.result!;

test('references are encoded with the context, marked, and keep their externalPayloads', async (t) => {
  const externalStorage = makeExternalStorage();
  const codec = new RecordingCodec();
  const { completion, reference } = await storeActivityCompletion(externalStorage, makePayload(256));
  t.true(isReferencePayload(reference));

  await encodeExternalStorageReferences(
    completion,
    walkActivityTaskCompletion,
    { externalStorage, payloadCodecs: [codec] },
    { initialContext: activityContext }
  );

  const encoded = result(completion);
  t.deepEqual(codec.encodedInputs, [reference]);
  t.deepEqual(codec.encodedContexts, [activityContext]);
  t.true(hasReferenceMarker(encoded));
  t.false(isReferencePayload(encoded));
  t.is(decode(encoded.metadata![METADATA_ENCODING_KEY]!), RECORDED_ENCODING);
  t.deepEqual(encoded.externalPayloads, reference.externalPayloads);
});

test('references are marked without codecs', async (t) => {
  const externalStorage = makeExternalStorage();
  const { completion, reference } = await storeActivityCompletion(externalStorage, makePayload(256));

  await encodeExternalStorageReferences(completion, walkActivityTaskCompletion, {
    externalStorage,
    payloadCodecs: [],
  });

  const marked = result(completion);
  t.true(hasReferenceMarker(marked));
  t.true(isReferencePayload(marked));
  t.deepEqual(marked.data, reference.data);
  t.deepEqual(marked.externalPayloads, reference.externalPayloads);
});

test('references are left plain when reference encoding is turned off', async (t) => {
  const externalStorage = makeExternalStorage({ plainReferences: true });
  const codec = new RecordingCodec();
  const { completion, reference } = await storeActivityCompletion(externalStorage, makePayload(256));

  await encodeExternalStorageReferences(completion, walkActivityTaskCompletion, {
    externalStorage,
    payloadCodecs: [codec],
  });

  t.is(result(completion), reference);
  t.is(codec.encodedInputs.length, 0);
});

test('payloads that are not plain references are left untouched', async (t) => {
  const externalStorage = makeExternalStorage();
  const codec = new RecordingCodec();
  const small = makePayload(8);
  const { completion } = await storeActivityCompletion(externalStorage, makePayload(256));
  await encodeExternalStorageReferences(completion, walkActivityTaskCompletion, {
    externalStorage,
    payloadCodecs: [],
  });
  const marked = result(completion);

  // A marked reference is not encoded again.
  await encodeExternalStorageReferences(completion, walkActivityTaskCompletion, {
    externalStorage,
    payloadCodecs: [codec],
  });
  t.is(result(completion), marked);

  const inline = activityCompletion(small);
  await encodeExternalStorageReferences(inline, walkActivityTaskCompletion, {
    externalStorage,
    payloadCodecs: [codec],
  });
  t.is(result(inline), small);
  t.is(codec.encodedInputs.length, 0);
});

test('a codec that returns other than one payload for a reference fails as a codec error', async (t) => {
  const externalStorage = makeExternalStorage();
  const { completion } = await storeActivityCompletion(externalStorage, makePayload(256));
  const duplicating: PayloadCodec = {
    encode: async (payloads) => [...payloads, ...payloads],
    decode: async (payloads) => payloads,
  };

  const error = await t.throwsAsync(
    encodeExternalStorageReferences(completion, walkActivityTaskCompletion, {
      externalStorage,
      payloadCodecs: [duplicating],
    }),
    { instanceOf: ValueError }
  );
  t.false(error instanceof ExternalStorageError);
});

test('references in headers are encoded whether or not header values are', async (t) => {
  const externalStorage = makeExternalStorage();
  const codec = new RecordingCodec();
  const request: temporal.api.workflowservice.v1.IStartWorkflowExecutionRequest = {
    workflowId: 'wf-1',
    input: { payloads: [makePayload(256, 1)] },
    header: { fields: { big: makePayload(256, 2) } },
  };
  await visit(request, walkStartWorkflowExecutionRequest, storeOptions(externalStorage));
  const inputReference = request.input!.payloads![0]!;
  const headerReference = request.header!.fields!.big!;

  await encodeExternalStorageReferences(
    request,
    walkStartWorkflowExecutionRequest,
    { externalStorage, payloadCodecs: [codec] },
    { initialContext: workflowContext }
  );

  t.deepEqual(codec.encodedInputs, [inputReference, headerReference]);
  t.deepEqual(codec.encodedContexts, [workflowContext, workflowContext]);
  t.true(hasReferenceMarker(request.input!.payloads![0]!));
  t.true(hasReferenceMarker(request.header!.fields!.big!));
});

test('encoded references are decoded and retrieved back to the stored payloads', async (t) => {
  const externalStorage = makeExternalStorage();
  const codec = new RecordingCodec();
  const original = makePayload(256, 7);
  const { completion } = await storeActivityCompletion(externalStorage, original);
  const dataConverter = { externalStorage, payloadCodecs: [codec] };

  await encodeExternalStorageReferences(completion, walkActivityTaskCompletion, dataConverter);
  await decodeExternalStorageReferences(completion, walkActivityTaskCompletion, dataConverter);
  await visit(
    completion,
    walkActivityTaskCompletion,
    externalStorageRetrieveVisitOptions({
      externalStorage,
      payloadCache: false,
      driverOperationLimit: testDriverOperationLimit(),
    })
  );

  t.deepEqual(result(completion), original);
});

test('workflow completion references are encoded with the contexts their payloads were encoded with', async (t) => {
  const externalStorage = makeExternalStorage();
  const codec = new RecordingCodec();
  const runner = new WorkflowCodecRunner([codec], workflowContext);
  const handlerContext: SerializationContext = {
    type: 'nexus',
    endpoint: 'handler-endpoint',
    service: 'handler-service',
    operation: 'handler-operation',
  };
  await runner.decodeActivation({
    runId: 'run-1',
    jobs: [
      {
        doUpdate: {
          id: 'u-1',
          protocolInstanceId: 'p-1',
          name: 'u',
          propagatedNexusSerializationContext: {
            endpoint: handlerContext.endpoint,
            service: handlerContext.service,
            operation: handlerContext.operation,
          },
        },
      },
    ],
  });

  const encoded = await runner.encodeCompletion({
    runId: 'run-1',
    successful: {
      commands: [
        {
          scheduleActivity: {
            seq: 1,
            activityId: 'act-1',
            activityType: 'a',
            arguments: [makePayload(256, 1)],
            headers: { big: makePayload(256, 2) },
          },
        },
        // Finishing the Update releases its context before the references are encoded.
        { updateResponse: { protocolInstanceId: 'p-1', completed: makePayload(256, 3) } },
        { completeWorkflowExecution: { result: makePayload(256, 4) } },
      ],
    },
  });
  codec.encodedInputs.length = 0;
  codec.encodedContexts.length = 0;

  await visit(encoded, walkWorkflowActivationCompletion, storeOptions(externalStorage));
  const commands = encoded.successful!.commands!;
  const references = [
    commands[0]!.scheduleActivity!.arguments![0]!,
    commands[0]!.scheduleActivity!.headers!.big!,
    commands[1]!.updateResponse!.completed!,
    commands[2]!.completeWorkflowExecution!.result!,
  ];
  t.true(references.every(isReferencePayload));

  await runner.encodeCompletionReferences(encoded, { externalStorage, payloadCodecs: [codec] });

  const contextOf = new Map(codec.encodedInputs.map((input, i) => [input, codec.encodedContexts[i]]));
  // The header reference gets the activity context although the header value was not encoded.
  t.deepEqual(
    references.map((reference) => contextOf.get(reference)),
    [activityContext, activityContext, handlerContext, workflowContext]
  );
  t.is(codec.encodedInputs.length, references.length);
  t.true(
    [
      commands[0]!.scheduleActivity!.arguments![0]!,
      commands[0]!.scheduleActivity!.headers!.big!,
      commands[1]!.updateResponse!.completed!,
      commands[2]!.completeWorkflowExecution!.result!,
    ].every(hasReferenceMarker)
  );
});

test('System Nexus input references are encoded with the context the input was encoded with', async (t) => {
  const externalStorage = makeExternalStorage();
  const codec = new RecordingCodec();
  const runner = new WorkflowCodecRunner([codec], workflowContext);
  const targetContext: SerializationContext = { type: 'workflow', namespace: 'target-ns', workflowId: 'target-id' };
  const envelope = defaultPayloadConverter.toPayload(
    encodeSystemNexusEnvelopeBytes({ workflowId: 'target-id', input: { payloads: [makePayload(256, 1)] } })
  )!;
  envelope.metadata = {
    ...envelope.metadata,
    __temporal_system_payload: encode('true'),
    __temporal_system_context: encode(JSON.stringify(targetContext)),
    [SYSTEM_NEXUS_STORAGE_TARGET_METADATA_KEY]: encode(
      JSON.stringify({ kind: 'workflow', namespace: 'target-ns', id: 'target-id' })
    ),
  };
  const encoded = await runner.encodeCompletion({
    runId: 'run-1',
    successful: {
      commands: [
        {
          scheduleNexusOperation: {
            seq: 1,
            endpoint: '__temporal_system',
            service: 'temporal.api.workflowservice.v1.WorkflowService',
            operation: 'SignalWithStartWorkflowExecution',
            input: envelope,
          },
        },
      ],
    },
  });
  codec.encodedInputs.length = 0;
  codec.encodedContexts.length = 0;

  // As the Worker does: store the input's nested payloads, then encode the references.
  const command = encoded.successful!.commands![0]!.scheduleNexusOperation!;
  const converter = new ProtobufBinaryPayloadConverter(protoRoot);
  const storedRequest = converter.fromPayload<any>(command.input!);
  await visit(storedRequest, walkSignalWithStartWorkflowExecutionRequest, storeOptions(externalStorage));
  const reference = storedRequest.input.payloads[0];
  t.true(isReferencePayload(reference));
  command.input = converter.toPayload(storedRequest) as typeof command.input;
  await runner.encodeSystemNexusInputReferences(command, { externalStorage, payloadCodecs: [codec] });

  t.deepEqual(codec.encodedContexts, [targetContext]);
  const request = converter.fromPayload<any>(command.input!);
  t.true(hasReferenceMarker(request.input.payloads[0]));
  t.false(isReferencePayload(request.input.payloads[0]));
});
