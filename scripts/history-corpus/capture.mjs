import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, readFile, readlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { finalize, sha256 } from './protocol.mjs';
import { verifyRuntime, publicRuntimeIdentity } from './release-runtime.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const [requested, testFile, ...avaArgs] = process.argv.slice(2);
assert(requested && testFile, 'Usage: pnpm history:capture VERSION|current lib/test-file.js [AVA options]');
const worker = JSON.parse(await readFile(path.join(root, 'packages/worker/package.json'), 'utf8'));
const version = requested === 'current' ? worker.version : requested;
assert.match(version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);
assert.match(testFile, /^lib\/test-[\w.-]+\.js$/);
assert(
  !avaArgs.some((arg) => /^(--config|--require|--node-arguments|--watch|--fail-fast)(=|$)/.test(arg)),
  'Capture does not accept runner replacement, watch, or fail-fast options'
);
const repository = process.env.TEMPORAL_HISTORY_REPOSITORY ?? root;
const git = (...args) => execFileSync('git', args, { cwd: repository, encoding: 'utf8' }).trim();
const source = process.env.TEMPORAL_HISTORY_SOURCE_REVISION ?? git('rev-parse', 'HEAD');
assert.match(source, /^[a-f0-9]{40}$/);
const tag = requested === 'current' ? source : git('rev-parse', `v${version}^{commit}`);
let runtimeArtifact;
if (process.env.TEMPORAL_HISTORY_RUNTIME_ATTESTATION) {
  const attestation = JSON.parse(await readFile(process.env.TEMPORAL_HISTORY_RUNTIME_ATTESTATION, 'utf8'));
  assert.equal(attestation.version, version);
  await verifyRuntime(root, attestation);
  runtimeArtifact = publicRuntimeIdentity(attestation);
}
let dependencyExperiment;
if (process.env.TEMPORAL_HISTORY_DEPENDENCY_EXPERIMENT) {
  assert.equal(version, '1.20.3', 'Only the explicitly authorized v1.20.3 dependency experiment is supported');
  assert.notEqual(requested, 'current');
  dependencyExperiment = JSON.parse(await readFile(process.env.TEMPORAL_HISTORY_DEPENDENCY_EXPERIMENT, 'utf8'));
  assert.equal(dependencyExperiment.kind, 'tagged-source-regenerated-bridge-lock');
  assert.equal(dependencyExperiment.sdk_revision, tag);
  const lock = 'packages/core-bridge/Cargo.lock';
  assert.equal(
    sha256(execFileSync('git', ['show', `${tag}:${lock}`], { cwd: repository })),
    dependencyExperiment.original_lock_sha256
  );
  assert.equal(sha256(await readFile(path.join(root, lock))), dependencyExperiment.regenerated_lock_sha256);
  assert.equal(
    git('ls-tree', tag, 'packages/core-bridge/sdk-core').split(/\s+/)[2],
    dependencyExperiment.core_revision
  );
  assert.match(dependencyExperiment.native_binary, /^packages\/core-bridge\/releases\/[\w-]+\/index\.node$/);
  assert.equal(
    sha256(await readFile(path.join(root, dependencyExperiment.native_binary))),
    dependencyExperiment.native_sha256
  );
}
const sourcePaths = [
  'packages/test',
  'packages/test-helpers',
  'scripts/history-corpus',
  'package.json',
  'pnpm-lock.yaml',
  'tsconfig.base.json',
  'packages',
  'contrib',
];
if (path.resolve(repository) === root) {
  assert.equal(
    git('status', '--porcelain', '--untracked-files=all', '--', ...sourcePaths),
    '',
    'Commit test sources, factories, capture plumbing, and dependency files before capture'
  );
} else {
  // A plain source archive in the attached workspace has no independent Git
  // checkout. Validate its actual inputs against the durable source commit.
  const tree = execFileSync('git', ['ls-tree', '-rz', source, '--', ...sourcePaths], { cwd: repository }).toString();
  for (const entry of tree.split('\0').filter(Boolean)) {
    const [metadata, filename] = entry.split('\t');
    const [mode, type, oid] = metadata.split(' ');
    if (type !== 'blob') continue;
    const bytes =
      mode === '120000'
        ? Buffer.from(await readlink(path.join(root, filename)))
        : await readFile(path.join(root, filename));
    const hash = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    assert.equal(hash, oid, `Source archive differs from ${source}: ${filename}`);
  }
}
assert.equal(
  git(
    'diff',
    `${tag}..${source}`,
    '--',
    'packages',
    'contrib',
    'pnpm-lock.yaml',
    ':!packages/test',
    ':!packages/test-helpers',
    ...(dependencyExperiment ? [':!packages/core-bridge/Cargo.lock'] : [])
  ),
  '',
  'Producing SDK sources/dependencies differ from the release tag'
);
assert.equal(worker.version, version);
const run = path.join(root, 'build/history-corpus/experiments', `${version}-${Date.now()}`);
const stage = path.join(run, 'stage');
await mkdir(stage, { recursive: true });
await writeFile(
  path.join(run, 'provenance.json'),
  JSON.stringify(
    {
      source_revision: source,
      producing_tag: requested === 'current' ? null : `v${version}`,
      producing_sdk_revision: tag,
      node: process.version,
      test_file: testFile,
      ava_args: avaArgs,
      lockfile_sha256: (await import('./protocol.mjs')).sha256(await readFile(path.join(root, 'pnpm-lock.yaml'))),
      producing_build: dependencyExperiment,
      runtime_artifact: runtimeArtifact,
    },
    null,
    2
  )
);
const log = [];
const child = spawn('pnpm', ['ava', testFile, '--tap', ...avaArgs], {
  cwd: root,
  env: {
    ...process.env,
    RUN_INTEGRATION_TESTS: 'true',
    TEMPORAL_HISTORY_STAGE: stage,
    TEMPORAL_HISTORY_SOURCE: source,
    TEMPORAL_HISTORY_SDK: version,
    TEMPORAL_HISTORY_PRODUCING_REVISION: tag,
    TEMPORAL_HISTORY_PRODUCING_TAG: requested === 'current' ? '' : `v${version}`,
    TEMPORAL_HISTORY_TEST_FILE: testFile,
    TEMPORAL_HISTORY_BUILD_PROVENANCE: dependencyExperiment ? JSON.stringify(dependencyExperiment) : '',
    TEMPORAL_HISTORY_RUNTIME_ARTIFACT: runtimeArtifact ? JSON.stringify(runtimeArtifact) : '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
for (const stream of [child.stdout, child.stderr]) {
  stream.on('data', (chunk) => {
    process.stdout.write(chunk);
    log.push(chunk);
  });
}
const exitCode = await new Promise((resolve, reject) => {
  child.on('error', reject);
  child.on('exit', (code) => resolve(code ?? 1));
});
await writeFile(path.join(run, 'ava.log'), Buffer.concat(log));
const corpusOutput = path.resolve(
  process.env.TEMPORAL_HISTORY_CORPUS_OUTPUT ?? path.join(root, 'build/history-corpus/cases')
);
assert(
  corpusOutput.startsWith(path.join(root, 'build/history-corpus') + path.sep),
  'Capture output must remain under ignored build/history-corpus'
);
const report = await finalize(stage, corpusOutput, exitCode);
await writeFile(path.join(run, 'capture-report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ experiment: run, ...report }, null, 2));
process.exitCode = exitCode;
