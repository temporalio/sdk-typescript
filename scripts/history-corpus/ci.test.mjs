import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { approvedRevision, capturePRHistories, fetchSources, replayPRHistories, testWithHistories } from './ci.mjs';
import { files, sha256 } from './protocol.mjs';
import { captureTests } from './capture.mjs';

test('approved corpus pins require reviewed full SHAs, never branches or an unreviewed placeholder', () => {
  assert.equal(approvedRevision('a'.repeat(40) + '\n'), 'a'.repeat(40));
  for (const value of ['main', 'latest', 'REQUIRED_REVIEWED_CORPUS_SHA', 'a'.repeat(39), 'A'.repeat(40)]) {
    assert.throws(() => approvedRevision(value), /reviewed full/);
  }
});

test('trusted corpus sources fetch exact documented refs and reject missing, wrong or undocumented revisions', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ts-history-ci-'));
  const source = path.join(root, 'source');
  const target = path.join(root, 'target');
  const corpus = path.join(root, 'corpus');
  for (const directory of [source, target, corpus]) await mkdir(directory);
  const git = (cwd, ...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git(source, 'init', '--quiet');
  await writeFile(path.join(source, 'source.txt'), 'trusted original workflow source');
  git(source, 'add', '.');
  git(source, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  const revision = git(source, 'rev-parse', 'HEAD');
  git(source, 'branch', 'histories/stable');
  git(target, 'init', '--quiet');
  git(target, 'remote', 'add', 'origin', source);
  const writeIndex = async (sources) =>
    writeFile(
      path.join(corpus, 'sources.json'),
      JSON.stringify({
        schema_version: 1,
        repository: 'temporalio/sdk-typescript',
        sources,
      })
    );
  await writeIndex([{ revision, ref: 'refs/heads/histories/stable' }]);
  await mkdir(path.join(corpus, 'case'));
  await writeFile(path.join(corpus, 'case/manifest.json'), JSON.stringify({ source_revision: revision }));
  assert.deepEqual(await fetchSources(corpus, { repository: target }), [
    { revision, ref: 'refs/heads/histories/stable', fetched: true },
  ]);
  assert.equal((await fetchSources(corpus, { repository: target }))[0].fetched, false);
  await writeFile(path.join(corpus, 'case/manifest.json'), JSON.stringify({ source_revision: 'b'.repeat(40) }));
  await assert.rejects(fetchSources(corpus, { repository: target }), /No documented SDK source ref/);
  await writeIndex([{ revision: 'b'.repeat(40), ref: 'refs/heads/histories/stable' }]);
  await assert.rejects(fetchSources(corpus, { repository: target }), /does not resolve/);
  await writeIndex([{ revision: 'b'.repeat(40), ref: 'refs/heads/missing' }]);
  await assert.rejects(fetchSources(corpus, { repository: target }), /Command failed/);
});

async function prFixture({ testExit = 0, replayExit = 0, wrongSource = false, testFile, onlyOmissions = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ts-pr-histories-'));
  await mkdir(path.join(root, 'packages/worker'), { recursive: true });
  await writeFile(path.join(root, 'packages/worker/package.json'), '{"version":"1.0.0"}');
  await writeFile(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'source',
    ],
    { cwd: root }
  );
  const calls = [];
  const execute = (command, args, options) => {
    assert.equal(command, 'pnpm');
    calls.push(args);
    if (calls.length === 1) {
      assert.deepEqual(args, testFile ? ['ava', testFile, '--tap'] : ['--filter', '@temporalio/test', 'run', 'test']);
      const history = Buffer.from('{"events":[]}');
      const payload = Buffer.from('original storage bytes');
      const stage = options.env.TEMPORAL_HISTORY_STAGE;
      if (onlyOmissions) {
        writeFileSync(stage + '/execution.omitted.json', '{"reason":"no completed workflow task"}');
        return { status: testExit };
      }
      mkdirSync(stage + '/execution.storage/payloads', { recursive: true });
      writeFileSync(stage + '/execution.history.json', history);
      writeFileSync(stage + `/execution.storage/payloads/${sha256(payload)}.payload`, payload);
      writeFileSync(
        stage + '/execution.manifest.json',
        JSON.stringify({
          schema_version: 1,
          source_revision: wrongSource ? 'b'.repeat(40) : options.env.TEMPORAL_HISTORY_SOURCE,
          producing_sdk_revision: options.env.TEMPORAL_HISTORY_PRODUCING_REVISION,
          producing_sdk_version: '1.0.0',
          workflow_environment: 'local',
          test_file: 'lib/test-fixture.js',
          workflow_id: 'workflow',
          run_id: 'concrete-run',
          replay_factory: { module: 'packages/test/src/replay-fixture.ts', export: 'makeReplay' },
          history_sha256: sha256(history),
          in_memory_storage: {
            schema_version: 1,
            drivers: [
              {
                name: 'mem',
                entries: [
                  { claim: { id: 'mem-0' }, file: `payloads/${sha256(payload)}.payload`, sha256: sha256(payload) },
                ],
              },
            ],
          },
        })
      );
      return { status: testExit };
    }
    assert.equal(args[0], 'history:replay');
    assert.deepEqual(args.slice(2), ['--role', 'current']);
    assert(!options.env.TEMPORAL_HISTORY_STAGE, 'Replay must not recapture tests');
    return { status: replayExit };
  };
  return { root, execute, calls };
}

test('PR lane runs the ordinary suite exactly once, then validates and strictly replays fresh histories', async () => {
  const input = await prFixture();
  assert.equal((await capturePRHistories(input)).ava_exit_code, 0);
  assert.equal(input.calls.length, 1);
  await assert.rejects(readFile(path.join(input.root, 'build/history-corpus/pr/capture-report.json')), {
    code: 'ENOENT',
  });
  const report = await replayPRHistories(input);
  assert.equal(report.finalized, true);
  assert.equal(report.retained, 1);
  assert.equal(input.calls.length, 2);
  const manifests = await files(path.join(input.root, 'build/history-corpus/pr/cases'), 'manifest.json');
  assert.equal(manifests.length, 1);
});

test('release file captures share source validation, finalization and storage preservation', async () => {
  const input = await prFixture({ testFile: 'lib/test-fixture.js' });
  const report = await captureTests({ ...input, testFile: 'lib/test-fixture.js' });
  assert.equal(report.finalized, true);
  assert.equal(report.retained, 1);
  assert.equal(input.calls.length, 1);
});

test('PR test failures withhold candidates; wrong identities and replay failures remain hard failures', async () => {
  const failed = await prFixture({ testExit: 1 });
  await assert.rejects(testWithHistories(failed), /integration tests failed/);
  assert.equal(failed.calls.length, 1);
  const report = JSON.parse(await readFile(path.join(failed.root, 'build/history-corpus/pr/capture-report.json')));
  assert.equal(report.finalized, false);
  const wrong = await prFixture({ wrongSource: true });
  await assert.rejects(testWithHistories(wrong), /Wrong PR source/);
  assert.equal(wrong.calls.length, 1);
  await assert.rejects(testWithHistories(await prFixture({ replayExit: 1 })), /failed strict replay/);
  await assert.rejects(testWithHistories(await prFixture({ onlyOmissions: true })), /no replayable histories/);
});
