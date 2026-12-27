import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { openSync, closeSync } from 'node:fs';
import { mkdir, readFile, writeFile, cp } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { approvedRevision, fetchSources } from './ci.mjs';
import { files, sha256 } from './protocol.mjs';
import { assertCorpusPaths, sanitizeCorpus } from './path-hygiene.mjs';
import { fullSelection } from './selection.mjs';
import { installRuntime, verifyRuntime, publicRuntimeIdentity } from './release-runtime.mjs';
import { publicationPlan } from './publication.mjs';
import { comparatorConfig } from './release-config.mjs';

export async function runRelease({
  root,
  baseline,
  baselineRef,
  attestationFile,
  executable,
  output,
  config,
  execute = spawnSync,
}) {
  assert(
    path.resolve(output).startsWith(path.join(path.resolve(root), 'build/history-corpus') + path.sep),
    'Release artifacts must stay under ignored build/history-corpus'
  );
  for (const key of ['TEMPORAL_HISTORY_REPOSITORY', 'TEMPORAL_HISTORY_SOURCE_REVISION', 'TEMPORAL_HISTORY_STAGE'])
    assert(!process.env[key], `Release identity cannot be overridden by ${key}`);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const version = JSON.parse(await readFile(path.join(root, 'packages/worker/package.json'))).version;
  assert.match(version, /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/);
  const source = git('rev-parse', 'HEAD'),
    tag = `v${version}`;
  assert.equal(git('rev-parse', `${tag}^{commit}`), source, 'Capture must run the release tag, not main');
  approvedRevision(baselineRef);
  comparatorConfig(config);
  assert.equal(sha256(await readFile(executable)), config.sha256, 'Comparator binary does not match reviewed checksum');
  for (const key of [
    'TEMPORAL_ADDRESS',
    'TEMPORAL_NAMESPACE',
    'TEMPORAL_CLIENT_CERT',
    'TEMPORAL_CLIENT_KEY',
    'TEMPORAL_TEST_SERVER_ADDRESS',
  ])
    assert(!process.env[key], `${key} must not be set for credential-free local capture`);
  const runtime = JSON.parse(await readFile(attestationFile));
  assert.equal(runtime.version, version);
  await verifyRuntime(root, runtime);
  await mkdir(output, { recursive: false });
  const logDirectory = path.join(output, 'private-logs');
  await mkdir(logDirectory);
  async function command(label, args, environment = {}) {
    const log = path.join(logDirectory, `${label}.log`),
      fd = openSync(log, 'wx');
    let result;
    try {
      result = execute('pnpm', args, {
        cwd: root,
        env: { ...process.env, ...environment },
        stdio: ['ignore', fd, fd],
      });
    } finally {
      closeSync(fd);
    }
    assert(
      !result.error && !result.signal && result.status === 0,
      `${label} failed; original artifacts preserved; inspect ${log}`
    );
    return log;
  }
  async function replay(label, corpus, role) {
    const log = await command(label, ['history:replay', corpus, '--role', role]);
    const text = await readFile(log, 'utf8');
    const match = [...text.matchAll(/"artifacts"\s*:\s*"([^"]+)"/g)].at(-1);
    assert(match, `No replay receipt: ${label}`);
    return path.join(match[1], 'report.json');
  }
  await fetchSources(baseline, { repository: root });
  await assertCorpusPaths(baseline);
  const baselineEvidence = await replay('baseline-current', baseline, 'current');
  const selection = await fullSelection(root);
  const raw = path.join(output, 'raw');
  const failures = [];
  for (const [index, item] of selection.entries()) {
    try {
      await command(`capture-${index}`, ['history:capture', version, item.compiled], {
        TEMPORAL_HISTORY_ONLY: '1',
        TEMPORAL_HISTORY_RUNTIME_ATTESTATION: path.resolve(attestationFile),
        TEMPORAL_HISTORY_CORPUS_OUTPUT: raw,
      });
    } catch (error) {
      failures.push({ file: item.file, error: String(error) });
    }
  }
  await writeFile(path.join(output, 'capture-selection.json'), JSON.stringify({ selection, failures }, null, 2));
  assert.equal(failures.length, 0, 'Release capture failures are not whitelisted; inspect capture-selection.json');
  const rawCases = await files(raw, 'manifest.json').catch(() => []);
  const update = path.join(output, 'update');
  await mkdir(update);
  if (!rawCases.length) {
    await writeFile(
      path.join(update, 'update.json'),
      JSON.stringify({
        schema_version: 1,
        version,
        source_revision: source,
        baseline_revision: baselineRef,
        cases: [],
        noop: true,
      })
    );
    return { cases: 0, update };
  }
  await replay('raw-producing', raw, 'producing');
  await replay('raw-current', raw, 'current');
  const sanitized = path.join(output, 'sanitized');
  await sanitizeCorpus(raw, sanitized, [path.resolve(root)]);
  const evidence = [
    baselineEvidence,
    await replay('sanitized-producing', sanitized, 'producing'),
    await replay('sanitized-current', sanitized, 'current'),
  ];
  const plan = await publicationPlan({
    corpus: sanitized,
    executable,
    evidence,
    baseline: { corpus: baseline, revision: baselineRef },
  });
  await writeFile(path.join(output, 'publication-plan.json'), JSON.stringify(plan, null, 2));
  const staged = path.join(update, 'typescript');
  const additions = [];
  for (const item of plan.decisions.filter((item) => !item.reviewed_baseline && item.decision === 'keep')) {
    const candidate = path.join(sanitized, item.case);
    let existing;
    try {
      existing = await readFile(path.join(baseline, item.case, 'manifest.json'));
    } catch {}
    if (existing) {
      assert.equal(sha256(existing), item.manifest_sha256, 'Existing reviewed case identity changed');
      assert.equal(sha256(await readFile(path.join(baseline, item.case, 'history.json'))), item.history_sha256);
      continue;
    }
    await cp(candidate, path.join(staged, item.case), { recursive: true, errorOnExist: true, force: false });
    additions.push({ case: item.case, manifest_sha256: item.manifest_sha256, history_sha256: item.history_sha256 });
  }
  let stagedEvidence = [];
  if (additions.length) {
    stagedEvidence = [
      await replay('staged-producing', staged, 'producing'),
      await replay('staged-current', staged, 'current'),
    ];
    await assertCorpusPaths(staged);
    const combined = path.join(output, 'combined');
    await cp(baseline, combined, { recursive: true });
    for (const item of additions)
      await cp(path.join(staged, item.case), path.join(combined, item.case), {
        recursive: true,
        errorOnExist: true,
        force: false,
      });
    await replay('complete-reviewed-update-current', combined, 'current');
  }
  await verifyRuntime(root, runtime);
  git('diff', '--exit-code', '--', 'packages', 'contrib', 'pnpm-lock.yaml');
  const receipts = [];
  for (const file of stagedEvidence) {
    const report = JSON.parse(await readFile(file));
    assert.equal(report.ava_exit_code, 0);
    assert.equal(report.validated_cases.length, additions.length);
    receipts.push({ role: report.validation_role, cases: report.validated_cases });
  }
  const report = {
    schema_version: 1,
    version,
    source_revision: source,
    source_ref: `refs/tags/${tag}`,
    baseline_revision: baselineRef,
    cases: additions,
    noop: !additions.length,
    replay: receipts,
    runtime: publicRuntimeIdentity(runtime),
    comparator: { source_revision: config.source_revision, sha256: config.sha256 },
    comparison: plan.summary,
  };
  await writeFile(path.join(update, 'update.json'), JSON.stringify(report, null, 2));
  return { cases: additions.length, update };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'config') {
    const config = comparatorConfig(JSON.parse(await readFile('packages/test/history-corpus-comparator.json')));
    const corpus = approvedRevision(await readFile('packages/test/history-corpus-ref', 'utf8'));
    console.log(`corpus=${corpus}\nurl=${config.asset_url}\nsha256=${config.sha256}`);
  } else if (command === 'paths') {
    assert.equal(args.length, 1);
    await assertCorpusPaths(args[0]);
  } else if (command === 'install-runtime') {
    assert.equal(args.length, 2);
    const version = JSON.parse(await readFile('packages/worker/package.json')).version;
    const attestation = await installRuntime(process.cwd(), path.resolve(args[0]), version);
    await mkdir(path.dirname(args[1]), { recursive: true });
    await writeFile(args[1], JSON.stringify(attestation, null, 2));
  } else if (command === 'run') {
    const { values } = parseArgs({
      args,
      options: Object.fromEntries(
        ['baseline', 'baseline-ref', 'attestation', 'comparator', 'output'].map((key) => [key, { type: 'string' }])
      ),
    });
    for (const key of ['baseline', 'baseline-ref', 'attestation', 'comparator', 'output'])
      assert(values[key], `Missing --${key}`);
    console.log(
      JSON.stringify(
        await runRelease({
          root: process.cwd(),
          baseline: path.resolve(values.baseline),
          baselineRef: values['baseline-ref'],
          attestationFile: path.resolve(values.attestation),
          executable: path.resolve(values.comparator),
          output: path.resolve(values.output),
          config: JSON.parse(await readFile('packages/test/history-corpus-comparator.json')),
        }),
        null,
        2
      )
    );
  } else throw Error('Expected config | paths CORPUS | install-runtime TARBALLS ATTESTATION | run OPTIONS');
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
