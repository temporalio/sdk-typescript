import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { publicationPlan } from './publication.mjs';
import { sha256 } from './protocol.mjs';

async function fixture({ comparisonError = false, mutateCase = false } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ts-publication-'));
  const corpus = path.join(directory, 'cases');
  const receipts = [];
  for (const [name, revision] of [
    ['a', 'a'],
    ['b', 'a'],
    ['c', 'b'],
  ]) {
    const caseDirectory = path.join(corpus, name);
    await mkdir(caseDirectory, { recursive: true });
    const history = JSON.stringify({ name, compareError: comparisonError && name === 'b' });
    const manifest = JSON.stringify({
      schema_version: 1,
      producing_sdk_version: '1.0.0',
      source_revision: revision.repeat(40),
      workflow_environment: 'local',
      namespace: 'default',
      workflow_type: 'workflow',
      replay_factory: { module: 'factory.ts', export: 'makeReplay' },
      history_sha256: sha256(history),
    });
    await writeFile(path.join(caseDirectory, 'history.json'), history);
    await writeFile(path.join(caseDirectory, 'manifest.json'), manifest);
    receipts.push({ case: name, manifest_sha256: sha256(manifest), history_sha256: sha256(history) });
  }
  const evidence = [];
  for (const role of ['producing', 'current']) {
    const filename = path.join(directory, `${role}.json`);
    await writeFile(
      filename,
      JSON.stringify({
        validation_role: role,
        runtime_version: role === 'producing' ? '1.0.0' : '2.0.0',
        ava_exit_code: 0,
        attempted: 3,
        load_errors: [],
        validated_cases: receipts,
      })
    );
    evidence.push(filename);
  }
  const invoked = path.join(directory, 'invoked');
  const executable = path.join(directory, 'prebuilt-core-history');
  await writeFile(
    executable,
    `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(invoked)}, 'invoked\\n');
if (process.argv[2] !== 'fingerprint') process.exit(3);
${mutateCase ? `fs.writeFileSync(${JSON.stringify(path.join(corpus, 'a/history.json'))}, 'modified during comparison');` : ''}
for (const path of process.argv.slice(3)) {
  const history = JSON.parse(fs.readFileSync(path));
  console.log(JSON.stringify(history.compareError ? {path, error:'unknown representation'} :
    {path, fingerprint:'core-v1:' + '1'.repeat(64)}));
}
`
  );
  await chmod(executable, 0o755);
  return { directory, corpus, evidence, executable, invoked };
}

test('shared history grouping never authorizes aliases across unproven source/configuration', async () => {
  const input = await fixture();
  const result = await publicationPlan(input);
  assert.equal(result.summary.cases_before, 3);
  assert.equal(result.summary.exact_source_config_history_groups_before, 3);
  assert.equal(result.summary.shared_history_groups, 1);
  assert.equal(result.summary.eligible_aliases, 1);
  assert.equal(result.summary.retained_representatives, 2);
  assert.equal(result.summary.history_only_aliases_not_authorized, 1);
  assert.equal(result.decisions.find((item) => item.case === 'c').decision, 'keep');
  assert.equal((await readFile(input.invoked, 'utf8')).trim(), 'invoked');
});

test('missing replay evidence blocks comparison before executing the supplied binary', async () => {
  const input = await fixture();
  await assert.rejects(publicationPlan({ ...input, evidence: [input.evidence[0]] }), /Missing current-SDK/);
  await assert.rejects(readFile(input.invoked), { code: 'ENOENT' });
});

test('modified case bytes or failed replay receipts cannot authorize a publication plan', async () => {
  const input = await fixture();
  const manifestFile = path.join(input.corpus, 'a/manifest.json');
  const manifest = JSON.parse(await readFile(manifestFile));
  manifest.test = 'modified after validation';
  await writeFile(manifestFile, JSON.stringify(manifest));
  await assert.rejects(publicationPlan(input), /Missing matching producing-SDK/);
  await assert.rejects(readFile(input.invoked), { code: 'ENOENT' });
});

test('comparison errors retain affected cases explicitly rather than using a fallback comparator', async () => {
  const input = await fixture({ comparisonError: true });
  const result = await publicationPlan(input);
  assert.equal(result.summary.unresolved_comparisons, 1);
  assert.equal(result.summary.eligible_aliases, 0);
  assert.equal(result.decisions.find((item) => item.case === 'b').decision, 'keep');
  assert.match(result.analysis.unresolved[0].reason, /unknown representation/);
});

test('failed replay evidence and unknown storage/configuration metadata cannot authorize aliases', async () => {
  const input = await fixture();
  const report = JSON.parse(await readFile(input.evidence[1]));
  await writeFile(input.evidence[1], JSON.stringify({ ...report, ava_exit_code: 1 }));
  await assert.rejects(publicationPlan(input), /Replay failed/);
  await assert.rejects(readFile(input.invoked), { code: 'ENOENT' });

  const manifestFile = path.join(input.corpus, 'b/manifest.json');
  const manifest = { ...JSON.parse(await readFile(manifestFile)), unrecognized_configuration: { unreviewed: true } };
  const bytes = JSON.stringify(manifest);
  await writeFile(manifestFile, bytes);
  for (const filename of input.evidence) {
    const receipt = filename === input.evidence[1] ? report : JSON.parse(await readFile(filename));
    receipt.validated_cases.find((item) => item.case === 'b').manifest_sha256 = sha256(bytes);
    await writeFile(filename, JSON.stringify(receipt));
  }
  const result = await publicationPlan(input);
  assert.equal(result.decisions.find((item) => item.case === 'b').decision, 'keep');
  assert.equal(result.summary.unresolved_source_configurations, 1);
});

test('a shared bundle does not prove different workflow types equivalent', async () => {
  const input = await fixture();
  const filename = path.join(input.corpus, 'c/manifest.json');
  const manifest = {
    ...JSON.parse(await readFile(filename)),
    source_revision: 'a'.repeat(40),
    workflow_type: 'differentWorkflow',
  };
  const bytes = JSON.stringify(manifest);
  await writeFile(filename, bytes);
  for (const file of input.evidence) {
    const receipt = JSON.parse(await readFile(file));
    receipt.validated_cases.find((item) => item.case === 'c').manifest_sha256 = sha256(bytes);
    await writeFile(file, JSON.stringify(receipt));
  }
  const result = await publicationPlan(input);
  assert.equal(result.summary.shared_history_groups, 1);
  assert.equal(result.summary.eligible_aliases, 1);
  assert.equal(result.decisions.find((item) => item.case === 'c').decision, 'keep');
});

test('concurrent case edits invalidate the plan even though the comparator reads verified snapshots', async () => {
  const input = await fixture({ mutateCase: true });
  await assert.rejects(publicationPlan(input), /History changed during comparison/);
});
