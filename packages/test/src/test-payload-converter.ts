import { randomUUID } from 'crypto';
import test from 'ava';
import { WorkflowClient } from '@temporalio/client';
import {
  BinaryPayloadConverter,
  defaultPayloadConverter,
  encodingKeys,
  JsonPayloadConverter,
  METADATA_ENCODING_KEY,
  METADATA_MESSAGE_TYPE_KEY,
  PayloadConverterError,
  UndefinedPayloadConverter,
  ValueError,
} from '@temporalio/common';
import { encode } from '@temporalio/common/encoding';
import { SearchAttributePayloadConverter } from '@temporalio/common/internal/internal-workflow';
import {
  DefaultPayloadConverterWithProtobufs,
  ProtobufBinaryPayloadConverter,
  ProtobufJsonPayloadConverter,
} from '@temporalio/common/protobufs';
import { DefaultLogger, Runtime } from '@temporalio/worker';
import root from '../protos/root'; // oxlint-disable-line import/default
import { RUN_INTEGRATION_TESTS, Worker } from './helpers';
import { createTestWorkflowEnvironment } from './helpers-integration';
import { defaultOptions } from './mock-native-worker';
import { messageInstance } from './payload-converters/proto-payload-converter';
import { protobufWorkflow } from './workflows/protobufs';
import { echoBinaryProtobuf } from './workflows/echo-binary-protobuf';

test('UndefinedPayloadConverter converts from undefined only', (t) => {
  const converter = new UndefinedPayloadConverter();
  t.is(converter.toPayload(null), undefined);
  t.is(converter.toPayload({}), undefined);
  t.is(converter.toPayload(1), undefined);
  t.is(converter.toPayload(0), undefined);
  t.is(converter.toPayload('abc'), undefined);

  t.deepEqual(converter.toPayload(undefined), {
    metadata: { [METADATA_ENCODING_KEY]: encodingKeys.METADATA_ENCODING_NULL },
  });
});

test('UndefinedPayloadConverter converts to undefined', (t) => {
  const converter = new UndefinedPayloadConverter();
  t.is(converter.fromPayload(converter.toPayload(undefined)!), undefined);
});

test('BinaryPayloadConverter converts from Uint8Array', (t) => {
  const converter = new BinaryPayloadConverter();
  t.is(converter.toPayload(null), undefined);
  t.is(converter.toPayload({}), undefined);
  t.is(converter.toPayload(1), undefined);
  t.is(converter.toPayload(0), undefined);
  t.is(converter.toPayload('abc'), undefined);

  t.deepEqual(converter.toPayload(encode('abc')), {
    metadata: { [METADATA_ENCODING_KEY]: encodingKeys.METADATA_ENCODING_RAW },
    data: encode('abc'),
  });
});

test('BinaryPayloadConverter converts to Uint8Array', (t) => {
  const converter = new BinaryPayloadConverter();
  t.deepEqual(converter.fromPayload(converter.toPayload(encode('abc'))!), encode('abc'));
});

test('JsonPayloadConverter converts from non undefined', (t) => {
  const payload = (val: any) => ({
    metadata: { [METADATA_ENCODING_KEY]: encodingKeys.METADATA_ENCODING_JSON },
    data: encode(JSON.stringify(val)),
  });
  const converter = new JsonPayloadConverter();
  t.deepEqual(converter.toPayload(null), payload(null));
  t.deepEqual(converter.toPayload({ a: 1 }), payload({ a: 1 }));
  t.deepEqual(converter.toPayload(1), payload(1));
  t.deepEqual(converter.toPayload(0), payload(0));
  t.deepEqual(converter.toPayload('abc'), payload('abc'));

  t.is(converter.toPayload(undefined), undefined);
  t.is(converter.toPayload(0n), undefined);
});

test('JsonPayloadConverter converts to object', (t) => {
  const converter = new JsonPayloadConverter();
  t.deepEqual(converter.fromPayload(converter.toPayload({ a: 1 })!), { a: 1 });
});

const valuesWithoutJsonRepresentation: [string, unknown][] = [
  ['a function', () => 1],
  ['a symbol', Symbol('x')],
  [
    'an object whose toJSON returns undefined',
    {
      toJSON() {
        return undefined;
      },
    },
  ],
];

for (const [name, value] of valuesWithoutJsonRepresentation) {
  test(`JsonPayloadConverter does not produce a payload for ${name}`, (t) => {
    t.is(new JsonPayloadConverter().toPayload(value), undefined);
  });

  test(`defaultPayloadConverter throws a ValueError for ${name}`, (t) => {
    t.throws(() => defaultPayloadConverter.toPayload(value), { instanceOf: ValueError, message: /Unable to convert/ });
  });
}

test('defaultPayloadConverter throws a ValueError, not a TypeError, for a symbol', (t) => {
  const err = t.throws(() => defaultPayloadConverter.toPayload(Symbol('x')));
  t.false(err instanceof TypeError);
  t.true(err instanceof ValueError);
  t.is(err?.message, 'Unable to convert Symbol(x) to payload');
});

test('JsonPayloadConverter still encodes values that serialize to JSON null', (t) => {
  const converter = new JsonPayloadConverter();
  t.deepEqual(converter.fromPayload(converter.toPayload(null)!), null);
  t.deepEqual(converter.fromPayload(converter.toPayload(NaN)!), null);
});

test('ProtobufBinaryPayloadConverter converts from an instance', (t) => {
  const instance = root.ProtoActivityInput.create({ name: 'Proto', age: 1 });
  const converter = new ProtobufBinaryPayloadConverter(root);
  t.deepEqual(converter.toPayload(instance), {
    metadata: {
      [METADATA_ENCODING_KEY]: encodingKeys.METADATA_ENCODING_PROTOBUF,
      [METADATA_MESSAGE_TYPE_KEY]: encode('ProtoActivityInput'),
    },
    data: root.ProtoActivityInput.encode(instance).finish(),
  });
});

test('ProtobufBinaryPayloadConverter converts to an instance', (t) => {
  const instance = root.ProtoActivityInput.create({ name: 'Proto', age: 1 });
  const converter = new ProtobufBinaryPayloadConverter(root);
  const testInstance = converter.fromPayload(converter.toPayload(instance)!);
  // tests that both are instances of the same class with the same properties
  t.deepEqual(testInstance, instance);
});

test('ProtobufBinaryPayloadConverter throws detailed errors', (t) => {
  const instance = root.ProtoActivityInput.create({ name: 'Proto', age: 1 });
  const converter = new ProtobufBinaryPayloadConverter(root);

  t.throws(
    () =>
      converter.fromPayload({
        metadata: { [METADATA_ENCODING_KEY]: encodingKeys.METADATA_ENCODING_PROTOBUF },
        data: root.ProtoActivityInput.encode(instance).finish(),
      }),
    { instanceOf: ValueError, message: 'Got protobuf payload without metadata.messageType' }
  );
  t.throws(
    () =>
      converter.fromPayload({
        metadata: {
          [METADATA_ENCODING_KEY]: encodingKeys.METADATA_ENCODING_PROTOBUF,
          [METADATA_MESSAGE_TYPE_KEY]: encode('NonExistentMessageClass'),
        },
        data: root.ProtoActivityInput.encode(instance).finish(),
      }),
    {
      instanceOf: PayloadConverterError,
      message: 'Got a `NonExistentMessageClass` protobuf message but cannot find corresponding message class in `root`',
    }
  );
});

test('ProtobufJSONPayloadConverter converts from an instance to JSON', (t) => {
  const instance = root.foo.bar.ProtoActivityInput.create({ name: 'Proto', age: 1 });
  const converter = new ProtobufJsonPayloadConverter(root);
  t.deepEqual(converter.toPayload(instance), {
    metadata: {
      [METADATA_ENCODING_KEY]: encodingKeys.METADATA_ENCODING_PROTOBUF_JSON,
      [METADATA_MESSAGE_TYPE_KEY]: encode('foo.bar.ProtoActivityInput'),
    },
    data: encode(JSON.stringify(instance)),
  });
});

test('ProtobufJSONPayloadConverter converts to an instance from JSON', (t) => {
  const instance = root.foo.bar.ProtoActivityInput.create({ name: 'Proto', age: 1 });
  const converter = new ProtobufJsonPayloadConverter(root);
  const testInstance = converter.fromPayload(converter.toPayload(instance)!);
  // tests that both are instances of the same class with the same properties
  t.deepEqual(testInstance, instance);
});

test('ProtobufJSONPayloadConverter converts binary', (t) => {
  // binary should be base64-encoded:
  // https://developers.google.com/protocol-buffers/docs/proto3#json
  const instance = root.BinaryMessage.create({ data: encode('abc') });
  const converter = new ProtobufJsonPayloadConverter(root);
  const encoded = converter.toPayload(instance);
  t.deepEqual(encoded, {
    metadata: {
      [METADATA_ENCODING_KEY]: encodingKeys.METADATA_ENCODING_PROTOBUF_JSON,
      [METADATA_MESSAGE_TYPE_KEY]: encode('BinaryMessage'),
    },
    data: encode(JSON.stringify({ data: Buffer.from('abc').toString('base64') })),
  });

  const testInstance = converter.fromPayload<root.BinaryMessage>(encoded!);
  t.deepEqual(testInstance.data, instance.data);
});

test(`SearchAttributePayloadConverter doesn't fail if Array.prototype contains enumerable properties`, (t) => {
  try {
    const converter = new SearchAttributePayloadConverter();
    // oxlint-disable-next-line no-extend-native -- Exercise the converter with an enumerable prototype property.
    Object.defineProperty(Array.prototype, 'foo', {
      configurable: true,
      value: 123,
      enumerable: true,
    });
    converter.toPayload(['test']);
    t.pass();
  } finally {
    delete (Array.prototype as any).foo;
  }
});

if (RUN_INTEGRATION_TESTS) {
  test('Worker throws decoding proto JSON without WorkerOptions.dataConverter', async (t) => {
    let markErrorThrown: () => void;
    const expectedErrorWasThrown = new Promise<void>((resolve) => {
      markErrorThrown = resolve;
    });

    Runtime.install({
      logger: new DefaultLogger('WARN', (entry) => {
        if (
          entry.message.includes('Failing workflow task') &&
          entry.meta?.failure?.includes('Unknown encoding: json/protobuf')
        ) {
          markErrorThrown();
        }
      }),
      telemetryOptions: { logging: { forward: {}, filter: 'WARN' } },
    });

    const env = await createTestWorkflowEnvironment();
    t.teardown(() => env.teardown());

    const taskQueue = `${__filename}/${t.title}`;
    const worker = await Worker.create({
      ...defaultOptions,
      connection: env.nativeConnection,
      namespace: env.client.options.namespace,
      workflowsPath: require.resolve('./workflows/protobufs'),
      taskQueue,
    });
    const client = new WorkflowClient({
      connection: env.client.connection,
      namespace: env.client.options.namespace,
      dataConverter: { payloadConverterPath: require.resolve('./payload-converters/proto-payload-converter') },
    });

    const handle = await client.start(protobufWorkflow, {
      args: [messageInstance],
      workflowId: randomUUID(),
      taskQueue,
    });

    await worker.runUntil(async () => {
      try {
        await expectedErrorWasThrown;
      } finally {
        await handle.terminate();
      }
    });
    t.pass();
  });

  test('Worker encodes/decodes a protobuf containing a binary array', async (t) => {
    const env = await createTestWorkflowEnvironment();
    t.teardown(() => env.teardown());
    const binaryInstance = root.BinaryMessage.create({ data: encode('abc') });
    const dataConverter = { payloadConverterPath: require.resolve('./payload-converters/proto-payload-converter') };
    const taskQueue = `${__filename}/${t.title}`;

    const worker = await Worker.create({
      ...defaultOptions,
      connection: env.nativeConnection,
      namespace: env.client.options.namespace,
      workflowsPath: require.resolve('./workflows/echo-binary-protobuf'),
      taskQueue,
      dataConverter,
    });

    const client = new WorkflowClient({
      connection: env.client.connection,
      namespace: env.client.options.namespace,
      dataConverter,
    });

    await worker.runUntil(async () => {
      const result = await client.execute(echoBinaryProtobuf, {
        args: [binaryInstance],
        workflowId: randomUUID(),
        taskQueue,
      });
      t.deepEqual(result, binaryInstance);
    });
  });
}

test('DefaultPayloadConverterWithProtobufs converts protobufs', (t) => {
  const instance = root.ProtoActivityInput.create({ name: 'Proto', age: 1 });
  const defaultPayloadConverterWithProtos = new DefaultPayloadConverterWithProtobufs({ protobufRoot: root });
  t.deepEqual(
    defaultPayloadConverterWithProtos.toPayload(instance),
    // It will always use JSON because it appears before binary in the list
    new ProtobufJsonPayloadConverter(root).toPayload(instance)
  );
});

test('DefaultPayloadConverterWithProtobufs converts to payload by trying each converter in order', (t) => {
  const defaultPayloadConverterWithProtos = new DefaultPayloadConverterWithProtobufs({ protobufRoot: root });
  const instance = root.ProtoActivityInput.create({ name: 'Proto', age: 1 });
  t.deepEqual(
    defaultPayloadConverterWithProtos.toPayload(instance),
    new ProtobufJsonPayloadConverter().toPayload(instance)
  );

  t.deepEqual(defaultPayloadConverterWithProtos.toPayload('abc'), new JsonPayloadConverter().toPayload('abc'));
  t.deepEqual(
    defaultPayloadConverterWithProtos.toPayload(undefined),
    new UndefinedPayloadConverter().toPayload(undefined)
  );
  t.deepEqual(
    defaultPayloadConverterWithProtos.toPayload(encode('abc')),
    new BinaryPayloadConverter().toPayload(encode('abc'))
  );
  t.throws(() => defaultPayloadConverterWithProtos.toPayload(0n), { instanceOf: ValueError });
});

test('defaultPayloadConverter converts from payload by payload type', (t) => {
  t.deepEqual(defaultPayloadConverter.fromPayload(new JsonPayloadConverter().toPayload('abc')!), 'abc');
  t.deepEqual(defaultPayloadConverter.fromPayload(new UndefinedPayloadConverter().toPayload(undefined)!), undefined);
  t.deepEqual(
    defaultPayloadConverter.fromPayload(new BinaryPayloadConverter().toPayload(encode('abc'))!),
    encode('abc')
  );
  t.throws(
    () => defaultPayloadConverter.fromPayload({ metadata: { [METADATA_ENCODING_KEY]: encode('not-supported') } }),
    {
      instanceOf: ValueError,
      message: 'Unknown encoding: not-supported',
    }
  );
  t.throws(
    () =>
      defaultPayloadConverter.fromPayload({
        metadata: { [METADATA_ENCODING_KEY]: encodingKeys.METADATA_ENCODING_JSON },
      }),
    { instanceOf: ValueError, message: 'Got payload with no data' }
  );

  const instance = root.ProtoActivityInput.create({ name: 'Proto', age: 1 });
  const protoError = {
    instanceOf: ValueError,
    message: /Unknown encoding: .*protobuf/,
  };
  t.throws(
    () => defaultPayloadConverter.fromPayload(new ProtobufBinaryPayloadConverter(root).toPayload(instance)!),
    protoError
  );
  t.throws(
    () => defaultPayloadConverter.fromPayload(new ProtobufJsonPayloadConverter(root).toPayload(instance)!),
    protoError
  );
});
