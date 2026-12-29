import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { files, finalize, sha256, verifiedStorageFiles } from './protocol.mjs';

export async function testWithHistories({ root = process.cwd(), execute = spawnSync } = {}) {
  const output = path.join(root, 'build/history-corpus/pr');
  await mkdir(path.dirname(output), { recursive: true });
  await mkdir(output, { recursive: false });
  const stage = path.join(output, 'stage'),
    corpus = path.join(output, 'cases');
  await mkdir(stage);
  const source = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  assert.equal(
    execFileSync(
      'git',
      [
        'status',
        '--porcelain',
        '--untracked-files=all',
        '--',
        'packages',
        'contrib',
        'scripts/history-corpus',
        'package.json',
        'pnpm-lock.yaml',
      ],
      { cwd: root, encoding: 'utf8' }
    ),
    '',
    'Fresh histories must use the committed PR sources'
  );
  const version = JSON.parse(await readFile(path.join(root, 'packages/worker/package.json'))).version;
  const result = execute('pnpm', ['--filter', '@temporalio/test', 'run', 'test'], {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      TEMPORAL_HISTORY_STAGE: stage,
      TEMPORAL_HISTORY_SOURCE: source,
      TEMPORAL_HISTORY_SDK: version,
      TEMPORAL_HISTORY_PRODUCING_REVISION: source,
      TEMPORAL_HISTORY_PRODUCING_TAG: '',
    },
  });
  const exitCode = result.error || result.signal ? 1 : (result.status ?? 1);
  const report = await finalize(stage, corpus, exitCode);
  await writeFile(path.join(output, 'capture-report.json'), JSON.stringify(report, null, 2));
  assert.equal(exitCode, 0, 'SDK integration tests failed; fresh candidates were not finalized');
  assert(report.finalized);
  const manifests = await files(corpus, 'manifest.json').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  for (const file of manifests) {
    const manifest = JSON.parse(await readFile(file));
    assert.equal(manifest.source_revision, source, `Wrong PR source: ${file}`);
    assert.equal(manifest.producing_sdk_revision, source, `Wrong producing revision: ${file}`);
    assert.equal(manifest.producing_sdk_version, version);
    assert.equal(manifest.workflow_environment, 'local');
    assert.match(manifest.test_file, /^lib\/test-[\w.-]+\.js$/);
    assert.equal(sha256(await readFile(path.join(path.dirname(file), 'history.json'))), manifest.history_sha256);
    await verifiedStorageFiles(path.dirname(file), manifest.in_memory_storage);
  }
  if (manifests.length) {
    const replay = execute('pnpm', ['history:replay', corpus, '--role', 'current'], {
      cwd: root,
      stdio: 'inherit',
      env: process.env,
    });
    assert(!replay.error && !replay.signal && replay.status === 0, 'Fresh PR histories failed strict replay');
  } else assert(report.omitted > 0, 'No fresh histories or explicit no-completed-task omissions');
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
  } else if (command === 'ref') {
    const pin = argument && argument !== '--github-output' ? argument : 'packages/test/history-corpus-ref';
    const args = argument === '--github-output' ? [argument, ...options] : options;
    const revision = approvedRevision(await readFile(pin, 'utf8'));
    if (args.length) {
      assert.equal(args[0], '--github-output');
      assert.equal(args.length, 2);
      await appendFile(args[1], `sha=${revision}\n`);
    }
    console.log(revision);
  } else if (command === 'fetch-sources') {
    assert(argument, 'Usage: node scripts/history-corpus/ci.mjs fetch-sources CORPUS [--remote NAME]');
    assert(!options.length || (options.length === 2 && options[0] === '--remote'));
    console.log(JSON.stringify(await fetchSources(argument, { remote: options[1] ?? 'origin' }), null, 2));
  } else {
    throw new Error(
      'Usage: node scripts/history-corpus/ci.mjs test | ref [PIN] [--github-output FILE] | fetch-sources CORPUS [--remote NAME]'
    );
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
