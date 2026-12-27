import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { approvedRevision, fetchSources } from './ci.mjs';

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
