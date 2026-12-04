const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

function loadBridge(tracing) {
  const logs = [];
  let settle;
  const handle = {};
  const native = {
    newRuntime: () => handle,
    workerPollActivityTask: () =>
      new Promise((resolve, reject) => {
        settle = { resolve, reject };
      }),
    runtimeShutdown: () => undefined,
  };
  for (const [name, fn] of Object.entries(native)) {
    const rustName = name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
    Object.defineProperty(fn, 'name', { value: `bridge::${rustName}` });
  }
  class NativePromiseDroppedError extends Error {}
  const context = {
    module: { exports: {} },
    process: { pid: 123, env: tracing === undefined ? {} : { TEMPORAL_TRACE_NATIVE_CALLS: String(tracing) } },
    console: { error: (line) => logs.push(line) },
    require: (name) => {
      switch (name) {
        case 'node:util/types':
          return require(name);
        case './common':
          return { requirePrebuilt: () => native };
        case './lib/index':
          return {};
        case './lib/errors':
          return {
            convertFromNamedError: (error) =>
              error.message === '`neon::types::Deferred` was dropped without being settled'
                ? new NativePromiseDroppedError('Native Promise was dropped without being settled')
                : error,
          };
        default:
          throw new Error(`Unexpected import: ${name}`);
      }
    },
  };
  vm.runInNewContext(readFileSync(`${__dirname}/index.js`, 'utf8'), context);
  return { bridge: context.module.exports.native, logs, settle: () => settle };
}

test('native diagnostics correlate objects, pending calls, and dropped-promise call sites', async () => {
  const { bridge, logs, settle } = loadBridge(true);
  const runtime = bridge.newRuntime({ apiKey: 'must-not-be-logged' });
  const poll = bridge.workerPollActivityTask(runtime);
  bridge.runtimeShutdown(runtime);
  settle().reject(new Error('`neon::types::Deferred` was dropped without being settled'));
  await assert.rejects(poll, (error) => {
    assert.equal(error.nativeCall.operation, 'worker_poll_activity_task');
    assert.match(error.nativeCall.handles, /object:\d+/);
    assert.match(error.nativeCall.stack, /index\.test\.cjs/);
    return true;
  });
  assert.ok(logs.some((line) => line.includes('runtime shutdown; pending calls:') && line.includes('worker_poll')));
  assert.ok(logs.some((line) => line.includes('dropped promise created at:')));
  assert.ok(logs.every((line) => !line.includes('must-not-be-logged')));
  const before = logs.length;
  bridge.runtimeShutdown(runtime);
  assert.ok(logs.slice(before).some((line) => line.includes('pending calls: []')));
});

test('native diagnostics preserve successful results and remove settled calls', async () => {
  const { bridge, logs, settle } = loadBridge(true);
  const runtime = bridge.newRuntime();
  const poll = bridge.workerPollActivityTask(runtime);
  settle().resolve(runtime);
  assert.equal(await poll, runtime);
  bridge.runtimeShutdown(runtime);
  assert.ok(logs.some((line) => line.includes('pending calls: []')));
});

test('native diagnostics remain disabled by default', async () => {
  const { bridge, logs, settle } = loadBridge();
  const poll = bridge.workerPollActivityTask(bridge.newRuntime());
  const error = new Error('ordinary failure');
  settle().reject(error);
  await assert.rejects(poll, (actual) => actual === error && actual.nativeCall === undefined);
  assert.deepEqual(logs, []);
});

test('native diagnostics preserve ordinary rejection identity without annotating it', async () => {
  const { bridge, settle } = loadBridge(true);
  const poll = bridge.workerPollActivityTask(bridge.newRuntime());
  const error = new Error('ordinary failure');
  settle().reject(error);
  await assert.rejects(poll, (actual) => actual === error && actual.nativeCall === undefined);
});
