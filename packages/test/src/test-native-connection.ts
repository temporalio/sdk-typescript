import { execFile } from 'node:child_process';
import { randomUUID } from 'crypto';
import os from 'node:os';
import util from 'node:util';
import path from 'node:path';
import fs from 'node:fs/promises';
import test from 'ava';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { Client, NamespaceNotFoundError, WorkflowNotFoundError } from '@temporalio/client';
import { type InternalConnectionOptions, InternalConnectionOptionsSymbol } from '@temporalio/client/internal';
import type { NativeConnectionOptions } from '@temporalio/worker';
import { NativeConnection, TransportError } from '@temporalio/worker';
import { toNativeClientOptions } from '@temporalio/worker/internal';
import type { temporal } from '@temporalio/proto';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { RUN_INTEGRATION_TESTS } from './helpers';

const workflowServicePackageDefinition = protoLoader.loadSync(
  path.resolve(
    __dirname,
    '../../core-bridge/sdk-core/crates/protos/protos/api_upstream/temporal/api/workflowservice/v1/service.proto'
  ),
  { includeDirs: [path.resolve(__dirname, '../../core-bridge/sdk-core/crates/protos/protos/api_upstream')] }
);
const workflowServiceProtoDescriptor = grpc.loadPackageDefinition(workflowServicePackageDefinition) as any;

const operatorServicePackageDefinition = protoLoader.loadSync(
  path.resolve(
    __dirname,
    '../../core-bridge/sdk-core/crates/protos/protos/api_upstream/temporal/api/operatorservice/v1/service.proto'
  ),
  { includeDirs: [path.resolve(__dirname, '../../core-bridge/sdk-core/crates/protos/protos/api_upstream')] }
);
const operatorServiceProtoDescriptor = grpc.loadPackageDefinition(operatorServicePackageDefinition) as any;

const healthServicePackageDefinition = protoLoader.loadSync(
  path.resolve(__dirname, '../../core-bridge/sdk-core/crates/protos/protos/grpc/health/v1/health.proto'),
  { includeDirs: [] }
);
const healthServiceProtoDescriptor = grpc.loadPackageDefinition(healthServicePackageDefinition) as any;

const testServicePackageDefinition = protoLoader.loadSync(
  path.resolve(
    __dirname,
    '../../core-bridge/sdk-core/crates/protos/protos/testsrv_upstream/temporal/api/testservice/v1/service.proto'
  ),
  { includeDirs: [path.resolve(__dirname, '../../core-bridge/sdk-core/crates/protos/protos/testsrv_upstream')] }
);
const testServiceProtoDescriptor = grpc.loadPackageDefinition(testServicePackageDefinition) as any;

async function bindLocalhostIpv6(server: grpc.Server): Promise<number> {
  return await util.promisify(server.bindAsync.bind(server))('[::1]:0', grpc.ServerCredentials.createInsecure());
}

async function bindLocalhostTls(server: grpc.Server): Promise<number> {
  const caCert = await fs.readFile(path.resolve(__dirname, `../tls_certs/test-ca.crt`));
  const serverChainCert = await fs.readFile(path.resolve(__dirname, `../tls_certs/test-server-chain.crt`));
  const serverKey = await fs.readFile(path.resolve(__dirname, `../tls_certs/test-server.key`));
  const credentials = grpc.ServerCredentials.createSsl(
    caCert,
    [
      {
        cert_chain: serverChainCert,
        private_key: serverKey,
      },
    ],
    false
  );
  return await util.promisify(server.bindAsync.bind(server))('127.0.0.1:0', credentials);
}

function addGetSystemInfoMock(server: grpc.Server): void {
  server.addService(workflowServiceProtoDescriptor.temporal.api.workflowservice.v1.WorkflowService.service, {
    getSystemInfo(
      _call: grpc.ServerUnaryCall<
        temporal.api.workflowservice.v1.IGetSystemInfoRequest,
        temporal.api.workflowservice.v1.IGetSystemInfoResponse
      >,
      callback: grpc.sendUnaryData<temporal.api.workflowservice.v1.IGetSystemInfoResponse>
    ) {
      callback(null, {});
    },
  });
}

test('NativeConnection.connect() throws meaningful error when passed invalid address', async (t) => {
  await t.throwsAsync(NativeConnection.connect({ address: ':invalid' }), {
    instanceOf: TypeError,
    message: /Invalid address for Temporal gRPC endpoint.*/,
  });
});

test('NativeConnection.connect() throws meaningful error when passed invalid clientCertPair', async (t) => {
  await t.throwsAsync(NativeConnection.connect({ tls: { clientCertPair: {} as any } }), {
    instanceOf: TypeError,
    message: /tls\.clientTlsOptions\.clientCert: Missing property 'clientCert'/,
  });
});

if (RUN_INTEGRATION_TESTS) {
  test('NativeConnection errors have detail', async (t) => {
    await t.throwsAsync(() => NativeConnection.connect({ address: '127.0.0.1:1' }), {
      instanceOf: TransportError, // oxlint-disable-line typescript/no-deprecated
      message: /.*Connection[ ]?refused.*/i,
    });
  });
}

test('NativeConnection can connect using "[ipv6]:port" address', async (t) => {
  let gotRequest = false;
  const server = new grpc.Server();
  server.addService(workflowServiceProtoDescriptor.temporal.api.workflowservice.v1.WorkflowService.service, {
    getSystemInfo(
      _call: grpc.ServerUnaryCall<
        temporal.api.workflowservice.v1.IGetSystemInfoRequest,
        temporal.api.workflowservice.v1.IGetSystemInfoResponse
      >,
      callback: grpc.sendUnaryData<temporal.api.workflowservice.v1.IGetSystemInfoResponse>
    ) {
      gotRequest = true;
      callback(null, {});
    },
  });
  const port = await bindLocalhostIpv6(server);
  const connection = await NativeConnection.connect({
    address: `[::1]:${port}`,
  });
  t.true(gotRequest);
  await connection.close();
  server.forceShutdown();
});

test('Can configure TLS + call credentials', async (t) => {
  let gotRequest = false;
  const server = new grpc.Server();
  server.addService(workflowServiceProtoDescriptor.temporal.api.workflowservice.v1.WorkflowService.service, {
    getSystemInfo(
      _call: grpc.ServerUnaryCall<
        temporal.api.workflowservice.v1.IGetSystemInfoRequest,
        temporal.api.workflowservice.v1.IGetSystemInfoResponse
      >,
      callback: grpc.sendUnaryData<temporal.api.workflowservice.v1.IGetSystemInfoResponse>
    ) {
      gotRequest = true;
      callback(null, {});
    },
  });

  const port = await bindLocalhostTls(server);
  const connection = await NativeConnection.connect({
    address: `127.0.0.1:${port}`,
    tls: {
      serverRootCACertificate: await fs.readFile(path.resolve(__dirname, `../tls_certs/test-ca.crt`)),
      clientCertPair: {
        crt: await fs.readFile(path.resolve(__dirname, `../tls_certs/test-client-chain.crt`)),
        key: await fs.readFile(path.resolve(__dirname, `../tls_certs/test-client.key`)),
      },
      serverNameOverride: 'server',
    },
  });

  t.true(gotRequest);
  await connection.close();
  server.forceShutdown();
});

async function startTlsGetSystemInfoServer(): Promise<{ server: grpc.Server; port: number; requests: () => number }> {
  let requests = 0;
  const server = new grpc.Server();
  server.addService(workflowServiceProtoDescriptor.temporal.api.workflowservice.v1.WorkflowService.service, {
    getSystemInfo(
      _call: grpc.ServerUnaryCall<
        temporal.api.workflowservice.v1.IGetSystemInfoRequest,
        temporal.api.workflowservice.v1.IGetSystemInfoResponse
      >,
      callback: grpc.sendUnaryData<temporal.api.workflowservice.v1.IGetSystemInfoResponse>
    ) {
      requests++;
      callback(null, {});
    },
  });
  const port = await bindLocalhostTls(server);
  return { server, port, requests: () => requests };
}

async function verificationTlsConfig(verificationServerNames: string[]) {
  return {
    serverRootCACertificate: await fs.readFile(path.resolve(__dirname, `../tls_certs/test-ca.crt`)),
    clientCertPair: {
      crt: await fs.readFile(path.resolve(__dirname, `../tls_certs/test-client-chain.crt`)),
      key: await fs.readFile(path.resolve(__dirname, `../tls_certs/test-client.key`)),
    },
    // The test server certificate does not carry this name, so default verification would fail.
    serverNameOverride: 'unmatched.test',
    verificationServerNames,
  };
}

test('TLS verificationServerNames accepts a certificate valid for any listed name', async (t) => {
  const { server, port, requests } = await startTlsGetSystemInfoServer();
  try {
    const connection = await NativeConnection.connect({
      address: `127.0.0.1:${port}`,
      tls: await verificationTlsConfig(['nope.test', 'server']),
    });
    t.is(requests(), 1);
    await connection.close();
  } finally {
    server.forceShutdown();
  }
});

test('TLS verificationServerNames rejects a certificate valid for none of the names', async (t) => {
  const { server, port, requests } = await startTlsGetSystemInfoServer();
  try {
    await t.throwsAsync(
      NativeConnection.connect({
        address: `127.0.0.1:${port}`,
        tls: await verificationTlsConfig(['nope.test', 'other.test']),
      })
    );
    t.is(requests(), 0);
  } finally {
    server.forceShutdown();
  }
});

test('TLS verificationServerNames requires a root CA and at least one name', async (t) => {
  const { serverRootCACertificate: _, ...withoutRootCa } = await verificationTlsConfig(['server']);
  await t.throwsAsync(NativeConnection.connect({ address: '127.0.0.1:1', tls: withoutRootCa }), {
    instanceOf: TypeError,
    message: /requires tls\.serverRootCACertificate/,
  });
  await t.throwsAsync(NativeConnection.connect({ address: '127.0.0.1:1', tls: await verificationTlsConfig([]) }), {
    instanceOf: TypeError,
    message: /must not be empty/,
  });
});

test('withMetadata and withDeadline propagate metadata and deadline', async (t) => {
  const requests = new Array<{ metadata: grpc.Metadata; deadline: grpc.Deadline }>();
  const server = new grpc.Server();
  server.addService(workflowServiceProtoDescriptor.temporal.api.workflowservice.v1.WorkflowService.service, {
    getSystemInfo(
      call: grpc.ServerUnaryCall<
        temporal.api.workflowservice.v1.IGetSystemInfoRequest,
        temporal.api.workflowservice.v1.IGetSystemInfoResponse
      >,
      callback: grpc.sendUnaryData<temporal.api.workflowservice.v1.IGetSystemInfoResponse>
    ) {
      requests.push({ metadata: call.metadata, deadline: call.getDeadline() });
      call.getDeadline();
      callback(null, {});
    },
  });

  const port = await util.promisify(server.bindAsync.bind(server))(
    'localhost:0',
    grpc.ServerCredentials.createInsecure()
  );
  const connection = await NativeConnection.connect({
    address: `127.0.0.1:${port}`,
    metadata: { 'default-bin': Buffer.from([0x00]) },
  });

  await connection.withDeadline(Date.now() + 10_000, () =>
    connection.withMetadata({ test: 'true', 'other-bin': Buffer.from([0x01]) }, () =>
      connection.workflowService.getSystemInfo({})
    )
  );
  t.is(requests.length, 2);
  t.is(requests[1].metadata.get('test').toString(), 'true');
  t.deepEqual(requests[1].metadata.get('default-bin'), [Buffer.from([0x00])]);
  t.deepEqual(requests[1].metadata.get('other-bin'), [Buffer.from([0x01])]);
  t.true(typeof requests[1].deadline === 'number' && requests[1].deadline > 5_000);
  await connection.close();
  server.forceShutdown();
});

test('all WorkflowService methods are implemented', async (t) => {
  const server = new grpc.Server();
  const calledMethods = new Set<string>();
  server.addService(
    workflowServiceProtoDescriptor.temporal.api.workflowservice.v1.WorkflowService.service,
    new Proxy(
      {},
      {
        get() {
          return (
            call: grpc.ServerUnaryCall<any, any>,
            callback: grpc.sendUnaryData<temporal.api.workflowservice.v1.IGetSystemInfoResponse>
          ) => {
            const parts = call.getPath().split('/');
            const method = parts[parts.length - 1];
            calledMethods.add(method[0].toLowerCase() + method.slice(1));
            callback(null, {});
          };
        },
      }
    )
  );

  const port = await util.promisify(server.bindAsync.bind(server))(
    'localhost:0',
    grpc.ServerCredentials.createInsecure()
  );
  const connection = await NativeConnection.connect({
    address: `127.0.0.1:${port}`,
  });

  // Transform all methods from pascal case to lower case.
  const methods = Object.keys(
    workflowServiceProtoDescriptor.temporal.api.workflowservice.v1.WorkflowService.service
  ).map((k) => k[0].toLowerCase() + k.slice(1));
  methods.sort();
  for (const method of methods) {
    await (connection.workflowService as any)[method]({});
    t.true(calledMethods.has(method), `method ${method} not called`);
  }

  await connection.close();
  server.forceShutdown();
});

test('all OperatorService methods are implemented', async (t) => {
  const server = new grpc.Server();
  addGetSystemInfoMock(server);
  const calledMethods = new Set<string>();
  server.addService(
    operatorServiceProtoDescriptor.temporal.api.operatorservice.v1.OperatorService.service,
    new Proxy(
      {},
      {
        get() {
          return (
            call: grpc.ServerUnaryCall<any, any>,
            callback: grpc.sendUnaryData<temporal.api.workflowservice.v1.IGetSystemInfoResponse>
          ) => {
            const parts = call.getPath().split('/');
            const method = parts[parts.length - 1];
            calledMethods.add(method[0].toLowerCase() + method.slice(1));
            callback(null, {});
          };
        },
      }
    )
  );

  const port = await util.promisify(server.bindAsync.bind(server))(
    'localhost:0',
    grpc.ServerCredentials.createInsecure()
  );
  const connection = await NativeConnection.connect({
    address: `127.0.0.1:${port}`,
  });

  // Transform all methods from pascal case to lower case.
  const methods = Object.keys(
    operatorServiceProtoDescriptor.temporal.api.operatorservice.v1.OperatorService.service
  ).map((k) => k[0].toLowerCase() + k.slice(1));
  methods.sort();
  for (const method of methods) {
    await (connection.operatorService as any)[method]({});
    t.true(calledMethods.has(method), `method ${method} not called`);
  }

  await connection.close();
  server.forceShutdown();
});

test('all HealthService methods are implemented', async (t) => {
  const server = new grpc.Server();
  addGetSystemInfoMock(server);
  const calledMethods = new Set<string>();
  server.addService(
    healthServiceProtoDescriptor.grpc.health.v1.Health.service,
    new Proxy(
      {},
      {
        get() {
          return (
            call: grpc.ServerUnaryCall<any, any>,
            callback: grpc.sendUnaryData<temporal.api.workflowservice.v1.IGetSystemInfoResponse>
          ) => {
            const parts = call.getPath().split('/');
            const method = parts[parts.length - 1];
            calledMethods.add(method[0].toLowerCase() + method.slice(1));
            callback(null, {});
          };
        },
      }
    )
  );

  const port = await util.promisify(server.bindAsync.bind(server))(
    'localhost:0',
    grpc.ServerCredentials.createInsecure()
  );
  const connection = await NativeConnection.connect({
    address: `127.0.0.1:${port}`,
  });

  // Transform all methods from pascal case to lower case.
  const methods = Object.keys(healthServiceProtoDescriptor.grpc.health.v1.Health.service).map(
    (k) => k[0].toLowerCase() + k.slice(1)
  );
  methods.sort();
  for (const method of methods) {
    // Intentionally ignore 'watch' because it's a streaming method.
    if (method === 'watch') {
      continue;
    }
    await (connection.healthService as any)[method]({});
    t.true(calledMethods.has(method), `method ${method} not called`);
  }

  await connection.close();
  server.forceShutdown();
});

test('all TestService methods are implemented', async (t) => {
  const server = new grpc.Server();
  addGetSystemInfoMock(server);
  const calledMethods = new Set<string>();
  server.addService(
    testServiceProtoDescriptor.temporal.api.testservice.v1.TestService.service,
    new Proxy(
      {},
      {
        get() {
          return (
            call: grpc.ServerUnaryCall<any, any>,
            callback: grpc.sendUnaryData<temporal.api.workflowservice.v1.IGetSystemInfoResponse>
          ) => {
            const parts = call.getPath().split('/');
            const method = parts[parts.length - 1];
            calledMethods.add(method[0].toLowerCase() + method.slice(1));
            callback(null, {});
          };
        },
      }
    )
  );

  const port = await util.promisify(server.bindAsync.bind(server))(
    'localhost:0',
    grpc.ServerCredentials.createInsecure()
  );
  const connection = await NativeConnection.connect(<NativeConnectionOptions & InternalConnectionOptions>{
    address: `127.0.0.1:${port}`,
    [InternalConnectionOptionsSymbol]: { supportsTestService: true },
  });

  // Transform all methods from pascal case to lower case.
  const methods = Object.keys(testServiceProtoDescriptor.temporal.api.testservice.v1.TestService.service).map(
    (k) => k[0].toLowerCase() + k.slice(1)
  );
  methods.sort();
  for (const method of methods) {
    await (connection.testService as any)[method]({});
    t.true(calledMethods.has(method), `method ${method} not called`);
  }

  await connection.close();
  server.forceShutdown();
});

test('can power workflow client calls', async (t) => {
  const env = await TestWorkflowEnvironment.createLocal();
  try {
    {
      const client = new Client({ connection: env.nativeConnection });
      const handle = await client.workflow.start('dont-care', {
        workflowId: t.title + '-' + randomUUID(),
        taskQueue: 'dont-care',
      });
      await handle.terminate();
      const err = await t.throwsAsync(() => handle.terminate(), {
        instanceOf: WorkflowNotFoundError,
      });
      t.is(err?.workflowId, handle.workflowId);
    }
    {
      const client = new Client({ connection: env.nativeConnection, namespace: 'non-existing' });
      const err = await t.throwsAsync(
        () =>
          client.workflow.start('dont-care', {
            workflowId: 'dont-care',
            taskQueue: 'dont-care',
          }),
        {
          instanceOf: NamespaceNotFoundError,
          message: "Namespace not found: 'non-existing'",
        }
      );
      t.is(err?.namespace, 'non-existing');
    }
  } finally {
    await env.teardown();
  }
});

test('setMetadata accepts binary headers', async (t) => {
  const requests = new Array<{ metadata: grpc.Metadata; deadline: grpc.Deadline }>();
  const server = new grpc.Server();
  server.addService(workflowServiceProtoDescriptor.temporal.api.workflowservice.v1.WorkflowService.service, {
    getSystemInfo(
      call: grpc.ServerUnaryCall<
        temporal.api.workflowservice.v1.IGetSystemInfoRequest,
        temporal.api.workflowservice.v1.IGetSystemInfoResponse
      >,
      callback: grpc.sendUnaryData<temporal.api.workflowservice.v1.IGetSystemInfoResponse>
    ) {
      requests.push({ metadata: call.metadata, deadline: call.getDeadline() });
      callback(null, {});
    },
  });

  const port = await util.promisify(server.bindAsync.bind(server))(
    'localhost:0',
    grpc.ServerCredentials.createInsecure()
  );
  const connection = await NativeConnection.connect({
    address: `127.0.0.1:${port}`,
    metadata: { 'start-ascii': 'a', 'start-bin': Buffer.from([0x00]) },
  });

  await connection.setMetadata({ 'end-bin': Buffer.from([0x01]) });

  await connection.workflowService.getSystemInfo({});
  t.is(requests.length, 2);
  t.deepEqual(requests[1].metadata.get('start-bin'), []);
  t.deepEqual(requests[1].metadata.get('start-ascii'), []);
  t.deepEqual(requests[1].metadata.get('end-bin'), [Buffer.from([0x01])]);
  await connection.close();
  server.forceShutdown();
});

test('NativeConnection: TLS is enabled by default when apiKey is provided and tls is not configured', (t) => {
  // Use toNativeClientOptions to inspect the resulting config without actually connecting
  const options = toNativeClientOptions({ apiKey: 'test-api-key' });
  // When TLS is enabled, targetUrl should use https://
  t.true(options.targetUrl.startsWith('https://'), 'targetUrl should use https when apiKey is provided');
  t.not(options.tls, null, 'TLS config should not be null when apiKey is provided');
});

test('NativeConnection: TLS can be explicitly disabled even when apiKey is provided', (t) => {
  const options = toNativeClientOptions({ apiKey: 'test-api-key', tls: false });
  // When TLS is explicitly disabled, targetUrl should use http://
  t.true(options.targetUrl.startsWith('http://'), 'targetUrl should use http when tls: false');
  t.is(options.tls, null, 'TLS config should be null when tls: false');
});

test('NativeConnection: DNS load balancing is disabled by default', (t) => {
  const options = toNativeClientOptions({});
  t.is(options.dnsLoadBalancingConfig, null);
});

test('NativeConnection: DNS load balancing can be explicitly disabled', (t) => {
  const options = toNativeClientOptions({ dnsLoadBalancingConfig: null });
  t.is(options.dnsLoadBalancingConfig, null);
});

test('NativeConnection: DNS load balancing config is converted to native milliseconds', (t) => {
  const options = toNativeClientOptions({
    dnsLoadBalancingConfig: { resolutionInterval: '5s' },
  });
  t.deepEqual(options.dnsLoadBalancingConfig, { resolutionIntervalMillis: 5000 });
});

test('NativeConnection: gRPC compression defaults to gzip', (t) => {
  const options = toNativeClientOptions({});
  t.deepEqual(options.grpcCompression, { codec: 'gzip' });
});

test('NativeConnection: keepalive defaults to enabled', (t) => {
  t.deepEqual(toNativeClientOptions({}).keepAlive, { interval: 30_000, timeout: 15_000 });
  t.deepEqual(toNativeClientOptions({ keepAlive: undefined }).keepAlive, { interval: 30_000, timeout: 15_000 });
});

test('NativeConnection: keepalive can be disabled', (t) => {
  t.is(toNativeClientOptions({ keepAlive: false }).keepAlive, null);
});

test('NativeConnection: keepalive durations are converted to native milliseconds', (t) => {
  t.deepEqual(toNativeClientOptions({ keepAlive: { interval: '5s', timeout: 1234 } }).keepAlive, {
    interval: 5000,
    timeout: 1234,
  });
});

test('NativeConnection: gRPC compression can be disabled', (t) => {
  const options = toNativeClientOptions({ grpcCompression: { codec: 'none' } });
  t.deepEqual(options.grpcCompression, { codec: 'none' });
});

test('NativeConnection: payload/memo warn sizes default when payloadLimits is unset', (t) => {
  const options = toNativeClientOptions({});
  t.is(options.payloadsWarnSize, 512 * 1024);
  t.is(options.memoWarnSize, 2 * 1024);
});

test('NativeConnection: setting payloadsWarnSize leaves memoWarnSize at its default', (t) => {
  const options = toNativeClientOptions({ payloadLimits: { payloadsWarnSize: 1024 } });
  t.is(options.payloadsWarnSize, 1024);
  t.is(options.memoWarnSize, 2 * 1024);
});

test('NativeConnection: setting memoWarnSize leaves payloadsWarnSize at its default', (t) => {
  const options = toNativeClientOptions({ payloadLimits: { memoWarnSize: 1024 } });
  t.is(options.memoWarnSize, 1024);
  t.is(options.payloadsWarnSize, 512 * 1024);
});

test('NativeConnection: a 0 warn size disables the warning instead of falling back to the default', (t) => {
  const options = toNativeClientOptions({ payloadLimits: { payloadsWarnSize: 0, memoWarnSize: 0 } });
  t.is(options.payloadsWarnSize, 0);
  t.is(options.memoWarnSize, 0);
});

test('NativeConnection.connect() reports NativeCertsNotFound when system CA certs are missing', async (t) => {
  const emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'temporal-empty-certs-'));
  try {
    const workerEntry = require.resolve('@temporalio/worker');
    const script = `
      const { NativeConnection, TransportError } = require(${JSON.stringify(workerEntry)});
      NativeConnection.connect({ address: '127.0.0.1:1', tls: true }).then(
        () => process.exit(2),
        (err) => {
          process.stdout.write(JSON.stringify({
            isTransportError: err instanceof TransportError,
            message: err?.message,
            causeIsTransportError: err?.cause instanceof TransportError,
            causeMessage: err?.cause?.message,
          }));
        }
      );
    `;
    const { stdout } = await util.promisify(execFile)(process.execPath, ['-e', script], {
      env: { ...process.env, SSL_CERT_DIR: emptyDir, SSL_CERT_FILE: path.join(emptyDir, 'missing.pem') },
    });
    const result = JSON.parse(stdout);
    t.true(result.isTransportError);
    t.regex(result.message, /NativeCertsNotFound/);
    t.regex(result.message, /ca-certificates/);
    t.regex(result.message, /serverRootCACertificate/);
    t.true(result.causeIsTransportError);
    t.regex(result.causeMessage, /NativeCertsNotFound/);
  } finally {
    await fs.rm(emptyDir, { recursive: true, force: true });
  }
});

test('NativeConnection.connect() reports UnknownIssuer with actionable guidance', async (t) => {
  const { server, port } = await startTlsGetSystemInfoServer();
  try {
    const err = await t.throwsAsync(
      NativeConnection.connect({
        address: `127.0.0.1:${port}`,
        tls: true,
      }),
      {
        instanceOf: TransportError, // oxlint-disable-line typescript/no-deprecated
        message: /UnknownIssuer.*certificate chain.*system CA.*serverRootCACertificate/i,
      }
    );
    const cause = err?.cause;
    t.true(cause instanceof TransportError); // oxlint-disable-line typescript/no-deprecated
    t.regex((cause as Error).message, /UnknownIssuer/);
  } finally {
    server.forceShutdown();
  }
});

test('NativeConnection.connect() tailors UnknownIssuer guidance when serverRootCACertificate is set', async (t) => {
  const { server, port } = await startTlsGetSystemInfoServer();
  try {
    const err = await t.throwsAsync(
      NativeConnection.connect({
        address: `127.0.0.1:${port}`,
        tls: {
          serverRootCACertificate: await fs.readFile(path.resolve(__dirname, '../tls_certs/test-client.crt')),
        },
      }),
      {
        instanceOf: TransportError, // oxlint-disable-line typescript/no-deprecated
        message: /UnknownIssuer.*configured `tls\.serverRootCACertificate`/,
      }
    );
    t.notRegex(err!.message, /ca-certificates/);
    const cause = err?.cause;
    t.true(cause instanceof TransportError); // oxlint-disable-line typescript/no-deprecated
    t.regex((cause as Error).message, /UnknownIssuer/);
  } finally {
    server.forceShutdown();
  }
});

test('NativeConnection.connect() does not rewrite RPC errors containing UnknownIssuer', async (t) => {
  const server = new grpc.Server();
  server.addService(workflowServiceProtoDescriptor.temporal.api.workflowservice.v1.WorkflowService.service, {
    getSystemInfo(
      _call: grpc.ServerUnaryCall<
        temporal.api.workflowservice.v1.IGetSystemInfoRequest,
        temporal.api.workflowservice.v1.IGetSystemInfoResponse
      >,
      callback: grpc.sendUnaryData<temporal.api.workflowservice.v1.IGetSystemInfoResponse>
    ) {
      callback({ code: grpc.status.PERMISSION_DENIED, message: 'rejected: UnknownIssuer' });
    },
  });
  const port = await util.promisify(server.bindAsync.bind(server))(
    '127.0.0.1:0',
    grpc.ServerCredentials.createInsecure()
  );
  try {
    const err = await t.throwsAsync(NativeConnection.connect({ address: `127.0.0.1:${port}` }), {
      instanceOf: TransportError, // oxlint-disable-line typescript/no-deprecated
      message: /Failed to call GetSystemInfo.*UnknownIssuer/,
    });
    t.notRegex(err!.message, /TLS connection failed/);
    t.is(err!.cause, undefined);
  } finally {
    server.forceShutdown();
  }
});
