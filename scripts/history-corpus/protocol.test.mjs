import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { files, finalize, sha256 } from './protocol.mjs';

const root = process.cwd();
const require = createRequire(path.join(root, 'package.json'));

async function stageCase() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ts-history-protocol-'));
  const stage = path.join(directory, 'stage');
  const corpus = path.join(directory, 'cases');
  await mkdir(stage);
  const history = '{"events":[{"eventId":"1"}]}';
  const manifest = {
    source_revision: 'a'.repeat(40),
    producing_sdk_version: '1.0.0',
    workflow_environment: 'local',
    replay_factory: { module: 'packages/test/src/factories.ts', export: 'makeReplay' },
    run_id: 'concrete-run-id',
    history_sha256: sha256(history),
  };
  await writeFile(path.join(stage, 'one.history.json'), history);
  await writeFile(path.join(stage, 'one.manifest.json'), JSON.stringify(manifest));
  return { directory, stage, corpus, history };
}

test('successful finalization preserves history bytes and reports exact repeats', async () => {
  const { stage, corpus, history } = await stageCase();
  assert.equal((await finalize(stage, corpus, 0)).retained, 1);
  const [file] = await files(corpus, 'history.json');
  assert.equal(await readFile(file, 'utf8'), history);
  assert.equal((await finalize(stage, corpus, 0)).exact_repeats, 1);
});

test('failed AVA invocations never finalize staged candidates', async () => {
  const { stage, corpus } = await stageCase();
  const report = await finalize(stage, corpus, 1);
  assert.equal(report.retained, 0);
  assert.equal(report.finalized, false);
  await assert.rejects(files(corpus, 'manifest.json'), { code: 'ENOENT' });
});

test('successful but empty or corrupt captures fail explicitly', async () => {
  const { stage, corpus } = await stageCase();
  await writeFile(path.join(stage, 'one.history.json'), 'changed');
  await assert.rejects(finalize(stage, corpus, 0), /Corrupt staged history/);
  const empty = await mkdtemp(path.join(os.tmpdir(), 'ts-history-empty-'));
  await assert.rejects(finalize(empty, corpus, 0), /No replay histories/);
});

test('a reported no-completed-task execution is a successful omission, not a capture failure', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ts-history-omission-'));
  await writeFile(
    path.join(directory, 'one.omitted.json'),
    JSON.stringify({
      test: 'delayed start',
      workflow_id: 'workflow',
      run_id: 'concrete',
      reason: 'No completed workflow task',
    })
  );
  const report = await finalize(directory, path.join(directory, 'cases'), 0);
  assert.equal(report.finalized, true);
  assert.equal(report.retained, 0);
  assert.equal(report.omitted, 1);
});

for (const [name, hook] of [
  ['assertion', "test('case', t => t.fail('intentional'))"],
  ['test teardown', "test('case', t => { t.teardown(() => { throw Error('intentional') }); t.pass() })"],
  ['afterEach', "test.afterEach(() => { throw Error('intentional') }); test('case', t => t.pass())"],
  ['afterEach.always', "test.afterEach.always(() => { throw Error('intentional') }); test('case', t => t.pass())"],
  ['shared teardown', "test.after.always(() => { throw Error('intentional') }); test('case', t => t.pass())"],
]) {
  test(`real AVA ${name} failure rejects finalization`, async () => {
    const { directory, stage, corpus } = await stageCase();
    const fixture = path.join(directory, 'fixture.cjs');
    const ava = require.resolve('ava', { paths: [path.join(root, 'packages/test')] });
    await writeFile(fixture, `const test = require(${JSON.stringify(ava)});\n${hook};\n`);
    const result = spawnSync('pnpm', ['ava', fixture, '--tap'], { cwd: root, encoding: 'utf8' });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.match(`${result.stdout}\n${result.stderr}`, /intentional/);
    assert.equal((await finalize(stage, corpus, result.status)).finalized, false);
  });
}

test('ordinary and workflow-context registrations never load the observer', async () => {
  const ts = require('typescript-compat');
  const source = await readFile(path.join(root, 'packages/test/src/helpers-history-corpus.ts'), 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  for (const workflowContext of [false, true]) {
    const module = { exports: {} };
    let registered = 0;
    const registration = () => registered++;
    registration.serial = registration;
    const sandbox = {
      exports: module.exports,
      module,
      process: { env: {} },
      require(name) {
        assert.equal(name, '@temporalio/workflow', `Unexpected runtime import: ${name}`);
        return { inWorkflowContext: () => workflowContext };
      },
    };
    vm.runInNewContext(js, sandbox);
    const adapted = module.exports.withHistoryCapture(registration);
    adapted.history({ module: 'unused', export: 'unused' }, 'ordinary', () => {});
    adapted.serial.history({ module: 'unused', export: 'unused' }, 'serial', () => {});
    assert.equal(registered, workflowContext ? 0 : 2);
  }
});

test('real AVA runs ordinary tests and observes only marked macros, with scoped hooks and teardown', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ts-history-ava-adapter-'));
  const ts = require('typescript-compat');
  const source = await readFile(path.join(root, 'packages/test/src/helpers-history-corpus.ts'), 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const ava = require.resolve('ava', { paths: [path.join(root, 'packages/test')] });
  const fixture = path.join(directory, 'adapter.cjs');
  await writeFile(
    fixture,
    `
    const ava = require(${JSON.stringify(ava)});
    const { AsyncLocalStorage } = require('node:async_hooks');
    const vm = require('node:vm');
    const storage = new AsyncLocalStorage();
    const key = Symbol();
    const enrolled = [];
    let nextId = 0;
    const collector = {
      installObserver() {},
      beginScope(context) { context[key] = ++nextId },
      runInScope(context, fn) { return storage.run(context[key], fn) },
      observeTest(context, factory, title, fn) {
        enrolled.push(title);
        return storage.run(context[key], fn);
      },
    };
    const moduleObject = { exports: {} };
    vm.runInNewContext(${JSON.stringify(js)}, {
      module: moduleObject, exports: moduleObject.exports,
      process: { env: { TEMPORAL_HISTORY_STAGE: 'test-only' } },
      require(name) {
        if (name === '@temporalio/workflow') return { inWorkflowContext: () => false };
        if (name === './history-corpus/observer') return collector;
        throw Error(name);
      },
    });
    const test = moduleObject.exports.withHistoryCapture(ava);
    test.beforeEach(t => { t.context.id = storage.getStore() });
    test.afterEach.always(t => t.is(storage.getStore(), t.context.id));
    test.after(t => t.deepEqual(enrolled.sort(), ['concurrent:42', 'serial:42']));
    const factory = { module: 'unused.ts', export: 'unused' };
    const macro = test.macro({
      title: (title, parameter) => title + ':' + parameter,
      async exec(t, parameter) {
        await Promise.resolve();
        t.truthy(storage.getStore());
        t.is(storage.getStore(), t.context.id);
        t.is(parameter, 42);
        t.teardown(async () => {
          await Promise.resolve();
          require('node:assert/strict').equal(storage.getStore(), t.context.id);
        });
      },
    });
    test('ordinary', t => t.is(storage.getStore(), undefined));
    test.serial('ordinary serial', t => t.is(storage.getStore(), undefined));
    test.serial.history(factory, 'serial', macro, 42);
    test.history(factory, 'concurrent', macro, 42);
  `
  );
  const result = spawnSync('pnpm', ['ava', fixture, '--tap'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /^ok \d+ - ordinary$/m);
  assert.match(result.stdout, /^ok \d+ - ordinary serial$/m);
  assert.match(result.stdout, /serial:42/);
  assert.match(result.stdout, /concurrent:42/);
});

test('capture-only selection registers all opt-ins and keeps hooks/macros without executing ordinary registrations', async () => {
  const ts = require('typescript-compat');
  const source = await readFile(path.join(root, 'packages/test/src/helpers-history-corpus.ts'), 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  for (const only of [false, true]) {
    const registered = [],
      registration = (title) => registered.push(title);
    registration.serial = registration;
    registration.beforeEach = () => {};
    registration.only = registration;
    const module = { exports: {} };
    vm.runInNewContext(js, {
      module,
      exports: module.exports,
      process: { env: { TEMPORAL_HISTORY_STAGE: 'fixture', TEMPORAL_HISTORY_ONLY: only ? '1' : '' } },
      require(name) {
        if (name === '@temporalio/workflow') return { inWorkflowContext: () => false };
        return { installObserver() {} };
      },
    });
    const test = module.exports.withHistoryCapture(registration);
    test('ordinary', () => {});
    test.serial('serial ordinary', () => {});
    test.only('focused ordinary', () => {});
    test.serial.only('focused serial', () => {});
    test.history({}, 'captured', () => {});
    test.serial.history({}, 'captured serial', () => {});
    assert.deepEqual(
      registered,
      only
        ? ['captured', 'captured serial']
        : ['ordinary', 'serial ordinary', 'focused ordinary', 'focused serial', 'captured', 'captured serial']
    );
  }
});
