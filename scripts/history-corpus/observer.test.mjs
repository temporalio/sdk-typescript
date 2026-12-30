import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { files } from './protocol.mjs';

const require = createRequire(import.meta.url);

async function harness(histories) {
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'ts-history-observer-'));
  class Client {
    getChannel() {
      return { getTarget: () => 'dns:127.0.0.1:7233' };
    }
    makeUnaryRequest(...args) {
      const request = JSON.parse(args[3]);
      queueMicrotask(() =>
        args.at(-1)(
          request.fail ? Error('RPC failed') : null,
          Buffer.from(
            JSON.stringify(
              request.operations
                ? {
                    responses: request.operations.map((op) => ({
                      startWorkflow: { runId: op.startWorkflow.workflowId },
                    })),
                  }
                : { runId: request.workflowId ?? request.workflowExecution.workflowId }
            )
          )
        )
      );
      return 'original-call-object';
    }
  }
  let tornDown = false;
  const environment = {
    address: '127.0.0.1:7233',
    client: {
      workflow: {
        getHandle(workflowId, runId) {
          assert(workflowId && runId);
          return {
            fetchHistory: async () => {
              assert(!tornDown, 'History fetched after server teardown');
              assert(histories[runId], `Missing fixture run ${runId}`);
              return histories[runId];
            },
          };
        },
      },
    },
    teardown: async () => {
      tornDown = true;
    },
  };
  const Environment = {
    createLocal: async () => {
      environment.sendNative = native.clientSendWorkflowServiceRequest.bind(undefined, environment.nativeConnection);
      return environment;
    },
    createTimeSkipping: async () => 'ordinary-time-skipping-environment',
    createFromExistingServer: async () => 'ordinary-external-environment',
  };
  environment.nativeConnection = {};
  class Worker {
    constructor(options) {
      this.options = { ...options, identity: options.identity ?? 'owner' };
      this.connection = options.connection;
    }
    static async create(options) {
      return new Worker(options);
    }
  }
  const service = new Proxy({}, { get: () => ({ decode: (bytes) => JSON.parse(bytes) }) });
  const native = {
    clientSendWorkflowServiceRequest: async (_client, call) => {
      const request = JSON.parse(call.req);
      return Buffer.from(JSON.stringify({ runId: request.workflowId }));
    },
  };
  const dependencies = {
    'node:assert/strict': assert,
    'node:async_hooks': { AsyncLocalStorage },
    'node:crypto': crypto,
    'node:fs/promises': fs,
    'node:path': path,
    'node:url': require('node:url'),
    '@grpc/grpc-js': { Client },
    '@temporalio/proto': { temporal: { api: { workflowservice: { v1: service } } } },
    '@temporalio/testing': { TestWorkflowEnvironment: Environment },
    '@temporalio/worker/package.json': { version: '1.0.0' },
    '@temporalio/worker': { Worker },
    '@temporalio/worker/lib/connection': { extractNativeClient: (connection) => connection },
    '@temporalio/core-bridge': { native },
    '@temporalio/common/lib/proto-utils': { historyToJSON: (history) => JSON.stringify(history) },
    './storage': { snapshotStorage: async () => undefined },
  };
  const source = await fs.readFile('packages/test/src/history-corpus/observer.ts', 'utf8');
  const ts = require('typescript-compat');
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(js, {
    module,
    exports: module.exports,
    __dirname: path.join(stage, 'lib/history-corpus'),
    Buffer,
    process: {
      pid: process.pid,
      env: {
        TEMPORAL_HISTORY_STAGE: stage,
        TEMPORAL_HISTORY_SOURCE: 'a'.repeat(40),
        TEMPORAL_HISTORY_SDK: '1.0.0',
      },
    },
    require(name) {
      assert(name in dependencies, name);
      return dependencies[name];
    },
  });
  const observer = module.exports;
  observer.installObserver();
  await Environment.createLocal();
  const client = new Client();
  const raw = (request, operation) =>
    new Promise((resolve, reject) => {
      const call = client.makeUnaryRequest(
        `/temporal.api.workflowservice.v1.WorkflowService/${operation}`,
        null,
        null,
        Buffer.from(JSON.stringify(request)),
        (error) => (error ? reject(error) : resolve())
      );
      assert.equal(call, 'original-call-object');
    });
  const start = (workflowId, fail = false, operation = 'StartWorkflowExecution') =>
    raw({ namespace: 'default', workflowId, fail }, operation);
  return { observer, stage, start, raw, environment, Environment, Worker, native };
}

const completed = (name, extra = []) => ({
  events: [
    { workflowExecutionStartedEventAttributes: { workflowType: { name } } },
    { workflowTaskCompletedEventAttributes: {} },
    ...extra,
  ],
});
const factory = { module: 'packages/test/src/history-corpus/factories.ts', export: 'makeDefaultReplay' };

test('service observer tracks concurrent tests, setup, multiple roots, children and successors with pinned runs', async () => {
  const fixtures = {
    root: completed('parent', [
      {
        childWorkflowExecutionStartedEventAttributes: {
          workflowExecution: { workflowId: 'child', runId: 'child-run' },
        },
      },
      { workflowExecutionContinuedAsNewEventAttributes: { newExecutionRunId: 'next-run' } },
    ]),
    'child-run': completed('child', [{ workflowExecutionCompletedEventAttributes: {} }]),
    'next-run': completed('parent', [{ workflowExecutionCompletedEventAttributes: {} }]),
    other: completed('other'),
    setup: completed('setup'),
    unprocessed: { events: [{ workflowExecutionStartedEventAttributes: {} }] },
  };
  const { observer, stage, start, environment } = await harness(fixtures);
  const first = {};
  const second = {};
  observer.beginScope(first);
  observer.beginScope(second);
  await observer.runInScope(first, () => start('setup'));
  await Promise.all([
    observer.observeTest(
      first,
      factory,
      'first [parameter=1]',
      async () => {
        await start('root');
        await start('unprocessed');
        await assert.rejects(start('failed', true), /RPC failed/);
      },
      'first',
      require('node:url').pathToFileURL(path.join(stage, 'lib/test-first.js')).href
    ),
    observer.observeTest(
      second,
      factory,
      'second',
      () => start('other', false, 'SignalWithStartWorkflowExecution'),
      'second',
      require('node:url').pathToFileURL(path.join(stage, 'lib/test-second.js')).href
    ),
  ]);
  await environment.teardown();
  const manifests = await Promise.all(
    (await files(stage, '.manifest.json')).map(async (file) => JSON.parse(await fs.readFile(file, 'utf8')))
  );
  assert.equal(manifests.length, 5);
  assert.deepEqual(
    manifests
      .filter((item) => item.test.startsWith('first'))
      .map((item) => item.run_id)
      .sort(),
    ['child-run', 'next-run', 'root', 'setup']
  );
  assert.equal(manifests.find((item) => item.run_id === 'other').test, 'second');
  for (const manifest of manifests) {
    assert.equal(manifest.test_file, manifest.test.startsWith('first') ? 'lib/test-first.js' : 'lib/test-second.js');
    assert.equal(manifest.source_revision, 'a'.repeat(40));
    assert.equal(
      manifest.history_sha256,
      crypto.createHash('sha256').update(JSON.stringify(fixtures[manifest.run_id])).digest('hex')
    );
  }
  assert.equal((await files(stage, '.omitted.json')).length, 1);
});

test('capture refuses time-skipping/external environments and lost fixture scope', async () => {
  const { observer, Environment } = await harness({});
  assert.equal(await Environment.createTimeSkipping(), 'ordinary-time-skipping-environment');
  assert.equal(await Environment.createFromExistingServer(), 'ordinary-external-environment');
  for (const method of ['createTimeSkipping', 'createFromExistingServer']) {
    const context = {};
    observer.beginScope(context);
    await assert.rejects(
      observer.observeTest(context, factory, 'ineligible', () => Environment[method]()),
      /requires createLocal/
    );
  }
  assert.throws(() => observer.runInScope({}, () => {}), /scope lost/);
});

test('multi-operation starts and reset responses retain concrete execution identity', async () => {
  const { observer, stage, raw, environment } = await harness({
    multi: completed('multi'),
    reset: completed('reset'),
  });
  const context = {};
  observer.beginScope(context);
  await observer.observeTest(
    context,
    factory,
    'parameterized [42]',
    async () => {
      await raw(
        { operations: [{ startWorkflow: { namespace: 'default', workflowId: 'multi' } }] },
        'ExecuteMultiOperation'
      );
      await raw(
        { namespace: 'default', workflowExecution: { workflowId: 'reset', runId: 'old-run' } },
        'ResetWorkflowExecution'
      );
    },
    'parameterized'
  );
  await environment.teardown();
  const manifests = await Promise.all(
    (await files(stage, '.manifest.json')).map(async (file) => JSON.parse(await fs.readFile(file)))
  );
  assert.deepEqual(manifests.map((item) => [item.workflow_id, item.run_id]).sort(), [
    ['multi', 'multi'],
    ['reset', 'reset'],
  ]);
  assert(manifests.every((item) => item.test === 'parameterized [42]' && item.registration_title === 'parameterized'));
});

const profiledHistory = (name, queue, extra = []) => ({
  events: [
    { workflowExecutionStartedEventAttributes: { workflowType: { name }, taskQueue: { name: queue } } },
    { workflowTaskStartedEventAttributes: { identity: 'owner' } },
    { workflowTaskCompletedEventAttributes: { identity: 'owner' } },
    ...extra,
  ],
});
const profileFactories = {
  profiles: {
    plain: { ...factory, export: 'makePlain' },
    byteSkewer: { ...factory, export: 'makeByteSkewer' },
  },
};

test('explicit profiles assign each root, child and successor independently without defaulting', async () => {
  const { observer, stage, start, environment, Worker } = await harness({
    root: profiledHistory('parent', 'parents', [
      { childWorkflowExecutionStartedEventAttributes: { workflowExecution: { workflowId: 'child', runId: 'child' } } },
      { workflowExecutionContinuedAsNewEventAttributes: { newExecutionRunId: 'successor' } },
    ]),
    child: profiledHistory('child', 'children'),
    successor: profiledHistory('parent', 'successors'),
  });
  const context = {};
  observer.beginScope(context);
  await observer.observeTest(context, profileFactories, 'profiles', async () => {
    for (const [taskQueue, profile] of [
      ['parents', 'plain'],
      ['children', 'byteSkewer'],
      ['successors', 'byteSkewer'],
    ]) {
      const worker = await Worker.create({ connection: environment.nativeConnection, taskQueue });
      observer.bindWorkerProfile(worker, profile);
    }
    await start('root');
  });
  const manifests = await Promise.all(
    (await files(stage, '.manifest.json')).map(async (file) => JSON.parse(await fs.readFile(file)))
  );
  assert.deepEqual(Object.fromEntries(manifests.map((item) => [item.run_id, item.replay_factory.export])), {
    root: 'makePlain',
    child: 'makeByteSkewer',
    successor: 'makeByteSkewer',
  });
});

test('profiles reject zero, conflicting, changed and unknown bindings and replay-affecting overrides', async () => {
  for (const mode of ['zero', 'conflict', 'changed', 'unknown', 'unknown-profile', 'override']) {
    const { observer, start, environment, Worker } = await harness({ root: profiledHistory('parent', 'shared') });
    const context = {};
    observer.beginScope(context);
    await assert.rejects(
      observer.observeTest(context, profileFactories, `profile-${mode}`, async () => {
        if (mode === 'override') observer.assertProfileOverrides({ dataConverter: {} });
        if (mode !== 'zero') {
          const worker = await Worker.create({ connection: environment.nativeConnection, taskQueue: 'shared' });
          if (mode !== 'unknown')
            observer.bindWorkerProfile(worker, mode === 'unknown-profile' ? 'not-declared' : 'plain');
          if (mode === 'changed') worker.connection = {};
          if (mode === 'conflict') {
            const other = await Worker.create({ connection: environment.nativeConnection, taskQueue: 'shared' });
            observer.bindWorkerProfile(other, 'byteSkewer');
          }
        }
        await start('root');
      }),
      /binding|factories|overrides|No explicit replay factory/i
    );
  }
});

test('native observer binds early and exports only starts from enrolled tests', async () => {
  const { observer, stage, environment } = await harness({ nativeRoot: completed('native') });
  await environment.sendNative({
    rpc: 'StartWorkflowExecution',
    req: Buffer.from(JSON.stringify({ namespace: 'default', workflowId: 'outsideScope' })),
  });
  const unmarked = {};
  observer.beginScope(unmarked);
  await observer.runInScope(unmarked, () =>
    environment.sendNative({
      rpc: 'StartWorkflowExecution',
      req: Buffer.from(JSON.stringify({ namespace: 'default', workflowId: 'unmarkedHook' })),
    })
  );
  const scoped = {};
  observer.beginScope(scoped);
  await observer.observeTest(scoped, factory, 'native test', async () => {
    const bytes = await environment.sendNative({
      rpc: 'StartWorkflowExecution',
      req: Buffer.from(JSON.stringify({ namespace: 'default', workflowId: 'nativeRoot' })),
    });
    assert.equal(JSON.parse(bytes).runId, 'nativeRoot');
  });
  const manifests = await Promise.all(
    (await files(stage, '.manifest.json')).map(async (file) => JSON.parse(await fs.readFile(file)))
  );
  assert.equal(manifests.length, 1);
  assert.equal(manifests[0].run_id, 'nativeRoot');
  assert.equal(manifests[0].capture_origin, 'native-service');
});
