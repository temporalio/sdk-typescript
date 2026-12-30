import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { files } from './protocol.mjs';

export async function testWithHistories({ root = process.cwd(), execute } = {}) {
  await capturePRHistories({ root, execute });
  return replayPRHistories({ root, execute });
}

export async function capturePRHistories({ root = process.cwd(), execute } = {}) {
  const output = path.join(root, 'build/history-corpus/pr');
  const { captureTests } = await import('./capture.mjs');
  return captureTests({
    root,
    directory: output,
    corpus: path.join(output, 'cases'),
    execute,
    deferFinalization: true,
  });
}

export async function replayPRHistories({ root = process.cwd(), execute } = {}) {
  const output = path.join(root, 'build/history-corpus/pr');
  const { finalizeDeferredCapture } = await import('./capture.mjs');
  const report = await finalizeDeferredCapture(output, path.join(output, 'cases'));
  assert.equal(report.ava_exit_code, 0, 'SDK integration tests failed; fresh candidates were not finalized');
  assert(report.retained + report.exact_repeats > 0, 'The full PR lane produced no replayable histories');
  const replay = (execute ?? spawnSync)('pnpm', ['history:replay', report.corpus, '--role', 'current'], {
    cwd: root,
    stdio: 'inherit',
    env: process.env,
  });
  assert(!replay.error && !replay.signal && replay.status === 0, 'Fresh PR histories failed strict replay');
  return report;
}

export function approvedRevision(text, label = 'corpus pin') {
  const revision = text.trim();
  assert.match(revision, /^[a-f0-9]{40}$/, `Replace the ${label} with a reviewed full commit SHA`);
  return revision;
}

export async function fetchSources(corpus, { repository = process.cwd(), remote = 'origin' } = {}) {
  const index = JSON.parse(await readFile(path.join(corpus, 'sources.json'), 'utf8'));
  assert.equal(index.schema_version, 1);
  assert.equal(
    index.repository,
    'temporalio/sdk-typescript',
    'Only the trusted TypeScript SDK source repository is supported'
  );
  const sources = new Map();
  for (const source of index.sources) {
    approvedRevision(source.revision);
    assert.match(source.ref, /^refs\/(?:heads|tags)\/[A-Za-z0-9_./-]+$/);
    assert(!source.ref.includes('..'), 'Invalid source ref');
    assert(!sources.has(source.revision), `Ambiguous source ref ${source.revision}`);
    sources.set(source.revision, source.ref);
  }
  const required = new Set();
  for (const file of await files(corpus, 'manifest.json')) {
    const manifest = JSON.parse(await readFile(file, 'utf8'));
    required.add(approvedRevision(manifest.source_revision));
  }
  assert(required.size, 'Approved TypeScript corpus contains no cases');
  const git = (args) =>
    execFileSync('git', args, { cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const resolved = [];
  for (const revision of required) {
    const ref = sources.get(revision);
    assert(ref, `No documented SDK source ref for ${revision}`);
    let present = false;
    try {
      git(['cat-file', '-e', `${revision}^{commit}`]);
      present = true;
    } catch {}
    if (!present) {
      git(['fetch', '--no-tags', remote, ref]);
      assert.equal(
        git(['rev-parse', 'FETCH_HEAD^{commit}']),
        revision,
        `Source ref ${ref} does not resolve to ${revision}`
      );
      git(['cat-file', '-e', `${revision}^{commit}`]);
    }
    resolved.push({ revision, ref, fetched: !present });
  }
  return resolved;
}

async function main() {
  const [command, argument, ...options] = process.argv.slice(2);
  if (command === 'test') {
    assert(!argument && !options.length);
    console.log(JSON.stringify(await testWithHistories(), null, 2));
  } else if (command === 'capture') {
    assert(!argument && !options.length);
    process.exitCode = (await capturePRHistories()).ava_exit_code;
  } else if (command === 'replay-fresh') {
    assert(!argument && !options.length);
    console.log(JSON.stringify(await replayPRHistories(), null, 2));
  } else if (command === 'fetch-sources') {
    assert(argument, 'Usage: node scripts/history-corpus/ci.mjs fetch-sources CORPUS [--remote NAME]');
    assert(!options.length || (options.length === 2 && options[0] === '--remote'));
    console.log(JSON.stringify(await fetchSources(argument, { remote: options[1] ?? 'origin' }), null, 2));
  } else {
    throw new Error(
      'Usage: node scripts/history-corpus/ci.mjs test | capture | replay-fresh | fetch-sources CORPUS [--remote NAME]'
    );
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
