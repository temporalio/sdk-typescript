import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { replayGroups } from './replay-groups.mjs';

const require = createRequire(path.resolve('packages/test/package.json'));
const ava = require.resolve('ava');
const avaCli = path.join(path.dirname(ava), 'cli.mjs');
const protobuf = require.resolve('protobufjs');
const revisionA = 'a'.repeat(40);
const revisionB = 'b'.repeat(40);
const revisionC = 'c'.repeat(40);
const quiet = { stdout() {}, stderr() {} };

async function fixture() {
  const run = await mkdtemp(path.join(os.tmpdir(), 'ts-replay-groups-'));
  const runner = path.join(run, 'runner.cjs');
  await writeFile(
    runner,
    `
    const test = require(${JSON.stringify(ava)});
    const fs = require('node:fs');
    const plan = JSON.parse(fs.readFileSync(process.env.TEMPORAL_HISTORY_REPLAY_PLAN));
    const factories = new Map();
    for (const item of plan) test.serial(item.case, async t => {
      let factory = factories.get(item.factory);
      if (!factory) {
        factory = Promise.resolve().then(() => require(item.factory)[item.export]());
        factories.set(item.factory, factory);
      }
      await factory;
      t.pass();
    });
  `
  );
  const factories = [];
  for (const revision of [revisionA, revisionB]) {
    const factory = path.join(run, `${revision}.cjs`);
    await writeFile(
      factory,
      `
      const protobuf = require(${JSON.stringify(protobuf)});
      exports.originalFactory = () => {
        const root = protobuf.roots.historyIsolationFixture ||= new protobuf.Root();
        root.define('Uppercase').add(new protobuf.Type('UpperMessage'));
      };
    `
    );
    factories.push(factory);
  }
  const plan = [
    {
      case: 'a/one',
      source_revision: revisionA,
      factory: factories[0],
      export: 'originalFactory',
      history: 'unchanged-a.json',
      history_sha256: 'payload-checksum-a',
      manifest_sha256: 'manifest-a',
      in_memory_storage: { opaque: 'unchanged storage metadata' },
    },
    {
      case: 'b/one',
      source_revision: revisionB,
      factory: factories[1],
      export: 'originalFactory',
      history: 'unchanged-b.json',
      history_sha256: 'payload-checksum-b',
      manifest_sha256: 'manifest-b',
    },
    {
      case: 'a/two',
      source_revision: revisionA,
      factory: factories[0],
      export: 'originalFactory',
      history: 'unchanged-a-two.json',
      history_sha256: 'payload-checksum-a-two',
      manifest_sha256: 'manifest-a-two',
    },
  ];
  const invocations = [];
  const spawn = (command, args, options) => {
    assert.equal(command, 'pnpm');
    assert.deepEqual(args, ['ava', 'lib/history-corpus/replay.js', '--tap', '--timeout=2m']);
    assert.equal(options.cwd, process.cwd());
    assert.equal(options.env.REPLAY_TEST_OPTION, 'preserved');
    invocations.push(options);
    // Use the installed ordinary AVA CLI, with a synthetic factory-only runner
    // rather than native workflow execution. Production arguments stay fixed.
    return spawnSync(process.execPath, [avaCli, runner, '--tap', '--timeout=2m'], options);
  };
  const options = {
    root: process.cwd(),
    run,
    spawn,
    env: { ...process.env, REPLAY_TEST_OPTION: 'preserved' },
    ...quiet,
  };
  return { run, runner, plan, invocations, options };
}

test('mixed producing sources isolate real AVA/protobuf globals and preserve every case exactly once', async () => {
  const { run, runner, plan, invocations, options } = await fixture();
  const combined = path.join(run, 'combined.json');
  await writeFile(combined, JSON.stringify(plan));
  const collision = spawnSync(process.execPath, [avaCli, runner, '--tap'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: { ...process.env, TEMPORAL_HISTORY_REPLAY_PLAN: combined },
  });
  assert.equal(collision.status, 1);
  assert.match(collision.stdout + collision.stderr, /duplicate name.*UpperMessage/);

  const result = await replayGroups(plan, options);
  assert.equal(result.status, 0, JSON.stringify(result.groups));
  assert.equal(invocations.length, 2);
  assert.deepEqual(
    result.groups.map((group) => [group.source_revision, group.attempted]),
    [
      [revisionA, 2],
      [revisionB, 1],
    ]
  );
  const grouped = [];
  for (const group of result.groups) grouped.push(...JSON.parse(await readFile(group.plan)));
  assert.equal(new Set(grouped.map((item) => item.case)).size, plan.length);
  assert.deepEqual(
    grouped.sort((a, b) => a.case.localeCompare(b.case)),
    [...plan].sort((a, b) => a.case.localeCompare(b.case))
  );
  assert.deepEqual(JSON.parse(await readFile(path.join(run, 'plan.json'))), plan);
  for (const group of result.groups) {
    const log = await readFile(group.log, 'utf8');
    assert.match(log, new RegExp(`# pass ${group.attempted}`));
  }
  assert.match(await readFile(path.join(run, 'ava.log'), 'utf8'), /Replay source a{40}/);
});

test('single-source replay keeps one ordinary AVA invocation and existing artifact paths', async () => {
  const { plan, options, run, invocations } = await fixture();
  const items = plan.filter((item) => item.source_revision === revisionA);
  const result = await replayGroups(items, options);
  assert.equal(result.status, 0);
  assert.equal(invocations.length, 1);
  assert.equal(result.groups[0].plan, path.join(run, 'plan.json'));
  assert.equal(result.groups[0].log, path.join(run, 'ava.log'));
  assert.deepEqual(JSON.parse(await readFile(result.groups[0].plan)), items);
});

test('bounded same-source batches preserve every case and ordinary AVA results exactly once', async () => {
  const { plan, options, invocations } = await fixture();
  const items = Array.from({ length: 5 }, (_, index) => ({ ...plan[0], case: `bounded/${index}` }));
  const result = await replayGroups(items, { ...options, batchSize: 2 });
  assert.equal(result.status, 0);
  assert.equal(invocations.length, 3);
  assert.deepEqual(
    result.groups.map((group) => group.attempted),
    [2, 2, 1]
  );
  const actual = [];
  for (const group of result.groups) actual.push(...JSON.parse(await readFile(group.plan)));
  assert.deepEqual(actual, items);
  await assert.rejects(replayGroups(items, { ...options, batchSize: 0 }), /positive integer/);
});

test('a failed batch remains a hard failure and does not skip later batches', async () => {
  const { plan, options } = await fixture();
  let invoked = 0;
  const items = Array.from({ length: 5 }, (_, index) => ({ ...plan[0], case: `failure/${index}` }));
  const result = await replayGroups(items, {
    ...options,
    batchSize: 2,
    spawn() {
      return { status: ++invoked === 2 ? 1 : 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(result.status, 1);
  assert.equal(invoked, 3);
  assert.deepEqual(
    result.groups.map((group) => group.ava_exit_code),
    [0, 1, 0]
  );
});

test('failed source factory preserves case diagnostics and still attempts later source groups', async () => {
  const { plan, options, invocations, run } = await fixture();
  const failedFactory = path.join(run, 'failed.cjs');
  await writeFile(failedFactory, "exports.originalFactory = () => { throw Error('intentional source failure') };");
  const items = [{ ...plan[0], factory: failedFactory }, plan[1]];
  const result = await replayGroups(items, options);
  assert.equal(result.status, 1);
  assert.equal(invocations.length, 2);
  assert.deepEqual(
    result.groups.map((group) => group.ava_exit_code),
    [1, 0]
  );
  const failure = await readFile(result.groups[0].log, 'utf8');
  assert.match(failure, /a\/one/);
  assert.match(failure, /intentional source failure/);
});

test('spawn errors/signals fail the command without skipping other groups; duplicate cases cannot be replayed twice', async () => {
  const { plan, options } = await fixture();
  let invoked = 0;
  const result = await replayGroups([plan[0], plan[1], { ...plan[0], case: 'c/one', source_revision: revisionC }], {
    ...options,
    spawn() {
      invoked++;
      if (invoked === 1) throw Error('cannot start AVA');
      if (invoked === 2) return { status: null, signal: 'SIGTERM', stdout: '', stderr: 'terminated' };
      return { status: 0, stdout: 'last source attempted', stderr: '' };
    },
  });
  assert.equal(result.status, 1);
  assert.equal(invoked, 3);
  assert.match(result.spawn_error, /cannot start AVA/);
  assert.equal(result.groups[1].signal, 'SIGTERM');
  await assert.rejects(replayGroups([plan[0], plan[0]], options), /Duplicate replay case ID/);
});

test('an entirely unloadable/empty plan cannot emit a successful replay result', async () => {
  const { options } = await fixture();
  const result = await replayGroups([], {
    ...options,
    spawn() {
      assert.fail('Must not spawn an empty plan');
    },
  });
  assert.equal(result.status, 1);
  assert.deepEqual(result.groups, []);
});
