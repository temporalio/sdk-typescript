import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { finalize, sha256 } from './protocol.mjs';
import { verifyRuntime, publicRuntimeIdentity } from './release-runtime.mjs';

const toolRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

async function runTests(command, args, { cwd, env }, directory) {
  const log = [];
  const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      process.stdout.write(chunk);
      log.push(chunk);
    });
  }
  const result = await new Promise((resolve) => {
    child.on('error', (error) => resolve({ status: 1, error }));
    child.on('close', (status, signal) => resolve({ status: status ?? 1, signal }));
  });
  await writeFile(path.join(directory, 'ava.log'), Buffer.concat(log));
  return result;
}

/** Shared by release and PR suite capture, and manual single-file capture. */
export async function captureTests({
  root = toolRoot,
  requested = 'current',
  testFile,
  avaArgs = [],
  directory,
  corpus,
  execute,
  deferFinalization = false,
} = {}) {
  const worker = JSON.parse(await readFile(path.join(root, 'packages/worker/package.json'), 'utf8'));
  const version = requested === 'current' ? worker.version : requested;
  assert.match(version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);
  if (testFile) assert.match(testFile, /^lib\/test-[\w.-]+\.js$/);
  assert(
    !avaArgs.some((arg) => /^(--config|--require|--node-arguments|--watch|--fail-fast)(=|$)/.test(arg)),
    'Capture does not accept runner replacement, watch, or fail-fast options'
  );
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const source = git('rev-parse', 'HEAD');
  const tag = requested === 'current' ? source : git('rev-parse', `v${version}^{commit}`);
  assert.equal(
    git(
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--',
      'packages',
      'contrib',
      'scripts/history-corpus',
      'package.json',
      'pnpm-lock.yaml',
      'tsconfig.base.json'
    ),
    '',
    'Commit test sources, factories, capture plumbing, and dependency files before capture'
  );
  assert.equal(
    git(
      'diff',
      `${tag}..${source}`,
      '--',
      'packages',
      'contrib',
      'pnpm-lock.yaml',
      ':!packages/test',
      ':!packages/test-helpers'
    ),
    '',
    'Producing SDK sources/dependencies differ from the release tag'
  );
  assert.equal(worker.version, version);
  let runtimeArtifact;
  if (process.env.TEMPORAL_HISTORY_RUNTIME_ATTESTATION) {
    const attestation = JSON.parse(await readFile(process.env.TEMPORAL_HISTORY_RUNTIME_ATTESTATION, 'utf8'));
    assert.equal(attestation.version, version);
    await verifyRuntime(root, attestation);
    runtimeArtifact = publicRuntimeIdentity(attestation);
  }
  directory ??= path.join(root, 'build/history-corpus/captures', `${version}-${Date.now()}-${process.pid}`);
  corpus ??= path.resolve(process.env.TEMPORAL_HISTORY_CORPUS_OUTPUT ?? path.join(root, 'build/history-corpus/cases'));
  for (const destination of [directory, corpus])
    assert(
      path.resolve(destination).startsWith(path.join(root, 'build/history-corpus') + path.sep),
      'Capture artifacts must remain under ignored build/history-corpus'
    );
  await mkdir(path.dirname(directory), { recursive: true });
  await mkdir(directory);
  const stage = path.join(directory, 'stage');
  await mkdir(stage);
  await writeFile(
    path.join(directory, 'provenance.json'),
    JSON.stringify(
      {
        source_revision: source,
        producing_tag: requested === 'current' ? null : `v${version}`,
        producing_sdk_revision: tag,
        node: process.version,
        test_file: testFile,
        ava_args: avaArgs,
        lockfile_sha256: sha256(await readFile(path.join(root, 'pnpm-lock.yaml'))),
        runtime_artifact: runtimeArtifact,
      },
      null,
      2
    )
  );
  const args = testFile ? ['ava', testFile, '--tap', ...avaArgs] : ['--filter', '@temporalio/test', 'run', 'test'];
  const options = {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      RUN_INTEGRATION_TESTS: 'true',
      TEMPORAL_HISTORY_STAGE: stage,
      TEMPORAL_HISTORY_SOURCE: source,
      TEMPORAL_HISTORY_SDK: version,
      TEMPORAL_HISTORY_PRODUCING_REVISION: tag,
      TEMPORAL_HISTORY_PRODUCING_TAG: requested === 'current' ? '' : `v${version}`,
      TEMPORAL_HISTORY_TEST_FILE: testFile ?? '',
      TEMPORAL_HISTORY_RUNTIME_ARTIFACT: runtimeArtifact ? JSON.stringify(runtimeArtifact) : '',
    },
  };
  const result = execute ? await execute('pnpm', args, options) : await runTests('pnpm', args, options, directory);
  const exitCode = result.error || result.signal ? 1 : (result.status ?? 1);
  const receipt = { exitCode, expected: { source, sdkRevision: tag, version } };
  if (deferFinalization) {
    await writeFile(path.join(directory, 'test-result.json'), JSON.stringify(receipt));
    return { ava_exit_code: exitCode };
  }
  return finishCapture(directory, corpus, receipt);
}

async function finishCapture(directory, corpus, { exitCode, expected }) {
  const report = await finalize(path.join(directory, 'stage'), corpus, exitCode, expected);
  await writeFile(path.join(directory, 'capture-report.json'), JSON.stringify(report, null, 2));
  return { ...report, artifacts: directory, corpus };
}

export async function finalizeDeferredCapture(directory, corpus) {
  const receipt = JSON.parse(await readFile(path.join(directory, 'test-result.json'), 'utf8'));
  return finishCapture(directory, corpus, receipt);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [requested, testFile, ...avaArgs] = process.argv.slice(2);
  assert(requested, 'Usage: pnpm history:capture VERSION|current [lib/test-file.js [AVA options]]');
  const report = await captureTests({ requested, testFile, avaArgs });
  console.log(JSON.stringify(report, null, 2));
  if (!testFile && report.ava_exit_code === 0)
    assert(report.retained + report.exact_repeats > 0, 'The full suite produced no replayable histories');
  process.exitCode = report.ava_exit_code;
}
