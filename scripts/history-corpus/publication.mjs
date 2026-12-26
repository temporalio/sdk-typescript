import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { files, sha256, verifiedStorageFiles } from './protocol.mjs';

const evidenceKey = (item) => JSON.stringify([item.manifest_sha256, item.history_sha256]);
const knownManifestFields = new Set([
  'schema_version',
  'source_revision',
  'producing_sdk_version',
  'producing_sdk_revision',
  'producing_tag',
  'workflow_environment',
  'test',
  'test_file',
  'registration_title',
  'namespace',
  'workflow_id',
  'run_id',
  'workflow_type',
  'closed',
  'history_sha256',
  'replay_factory',
  'worker_profile',
  'capture_origin',
]);

export async function publicationPlan({ corpus, executable, evidence }) {
  assert(path.isAbsolute(executable), 'Supply an absolute prebuilt --core-history executable; no build is performed');
  const cases = [];
  for (const file of (await files(corpus, 'manifest.json')).sort()) {
    const bytes = await readFile(file);
    const manifest = JSON.parse(bytes);
    assert.equal(manifest.schema_version, 1, `Unsupported manifest schema: ${file}`);
    assert.equal(manifest.workflow_environment, 'local', `Unsupported workflow environment: ${file}`);
    assert(
      typeof manifest.replay_factory?.module === 'string' && typeof manifest.replay_factory?.export === 'string',
      `Missing named replay factory: ${file}`
    );
    const history = path.resolve(path.dirname(file), 'history.json');
    assert.equal(sha256(await readFile(history)), manifest.history_sha256, `History checksum mismatch: ${file}`);
    assert.match(manifest.source_revision, /^[a-f0-9]{40}$/);
    await verifiedStorageFiles(path.dirname(file), manifest.in_memory_storage);
    cases.push({
      case: path.relative(corpus, path.dirname(file)),
      history,
      manifest,
      manifest_sha256: sha256(bytes),
      history_sha256: manifest.history_sha256,
    });
  }
  assert(cases.length, 'No cases to compare');
  const receipts = new Map();
  for (const file of evidence) {
    const report = JSON.parse(await readFile(file, 'utf8'));
    assert(['producing', 'current'].includes(report.validation_role), `Missing explicit replay role: ${file}`);
    assert.equal(report.ava_exit_code, 0, `Replay failed: ${file}`);
    assert(!report.spawn_error && report.load_errors?.length === 0, `Replay did not load every case: ${file}`);
    assert.equal(report.attempted, report.validated_cases?.length, `Incomplete replay evidence: ${file}`);
    for (const item of report.validated_cases) {
      const key = evidenceKey(item);
      const entries = receipts.get(key) ?? [];
      entries.push({ file: path.resolve(file), role: report.validation_role, runtime_version: report.runtime_version });
      receipts.set(key, entries);
    }
  }
  for (const item of cases) {
    await verifiedStorageFiles(path.dirname(item.history), item.manifest.in_memory_storage);
    item.evidence = receipts.get(evidenceKey(item)) ?? [];
    assert(
      item.evidence.some((r) => r.role === 'producing' && r.runtime_version === item.manifest.producing_sdk_version),
      `Missing matching producing-SDK replay evidence: ${item.case}`
    );
    assert(
      item.evidence.some((r) => r.role === 'current'),
      `Missing current-SDK replay evidence: ${item.case}`
    );
  }

  // Nothing executes until exact case bytes have both replay receipts.
  await access(executable, constants.X_OK);
  const executableSha256 = sha256(await readFile(executable));
  const fingerprints = new Map();
  const comparisonErrors = [];
  // Snapshot verified bytes so concurrent artifact edits cannot change the CLI's
  // actual inputs between the evidence check and fingerprinting.
  const snapshots = await mkdtemp(path.join(os.tmpdir(), 'ts-core-history-'));
  try {
    for (let offset = 0; offset < cases.length; offset += 128) {
      const batch = cases.slice(offset, offset + 128);
      const inputs = new Map();
      for (const [index, item] of batch.entries()) {
        const bytes = await readFile(item.history);
        assert.equal(sha256(bytes), item.history_sha256, `History changed before comparison: ${item.case}`);
        const filename = path.join(snapshots, `${offset + index}.json`);
        await writeFile(filename, bytes, { mode: 0o400, flag: 'wx' });
        inputs.set(filename, item);
      }
      const result = spawnSync(executable, ['fingerprint', ...inputs.keys()], {
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
      });
      const rows = new Map();
      let batchError;
      try {
        if (result.error) throw result.error;
        assert.equal(result.status, 0, `core-history exit ${result.status}: ${result.stderr}`);
        for (const line of result.stdout.split('\n').filter((line) => line.trim())) {
          const row = JSON.parse(line);
          assert(typeof row.path === 'string', 'Missing comparator path');
          const filename = path.resolve(row.path);
          assert(inputs.has(filename), `Unexpected comparator path: ${row.path}`);
          assert(!rows.has(filename), `Duplicate comparator row: ${row.path}`);
          rows.set(filename, row);
        }
      } catch (error) {
        batchError = String(error);
      }
      for (const [filename, item] of inputs) {
        const row = rows.get(filename);
        if (batchError || row?.error || !/^core-v\d+:[a-f0-9]{64}$/.test(row?.fingerprint ?? '')) {
          comparisonErrors.push({
            case: item.case,
            reason: batchError ?? String(row?.error ?? 'Missing or invalid shared fingerprint'),
          });
        } else fingerprints.set(item.case, row.fingerprint);
      }
    }
  } finally {
    await rm(snapshots, { recursive: true, force: true });
  }
  assert.equal(sha256(await readFile(executable)), executableSha256, 'Comparator changed during comparison');
  for (const item of cases) {
    await verifiedStorageFiles(path.dirname(item.history), item.manifest.in_memory_storage);
    assert.equal(
      sha256(await readFile(item.history)),
      item.history_sha256,
      `History changed during comparison: ${item.case}`
    );
    assert.equal(
      sha256(await readFile(path.join(path.dirname(item.history), 'manifest.json'))),
      item.manifest_sha256,
      `Manifest changed during comparison: ${item.case}`
    );
  }

  const historyGroups = new Map();
  const eligibleGroups = new Map();
  const exactGroups = new Set();
  const decisions = [];
  const sourceConfigUnresolved = [];
  for (const item of cases) {
    const manifest = item.manifest;
    const sourceConfig = JSON.stringify([
      manifest.source_revision,
      manifest.replay_factory,
      manifest.workflow_environment,
      manifest.namespace,
      manifest.workflow_type,
      manifest.worker_profile,
    ]);
    exactGroups.add(JSON.stringify([sourceConfig, item.history_sha256]));
    const fingerprint = fingerprints.get(item.case);
    if (fingerprint) {
      const members = historyGroups.get(fingerprint) ?? [];
      members.push(item.case);
      historyGroups.set(fingerprint, members);
    }
    // Same committed factory/source is the only proof implemented here. Similar
    // histories alone never establish workflow or converter equivalence.
    const unknown = Object.keys(manifest).filter((field) => !knownManifestFields.has(field));
    const factoryUnknown = Object.keys(manifest.replay_factory).filter(
      (field) => !['module', 'export'].includes(field)
    );
    const missingIdentity = ['namespace', 'workflow_type'].filter(
      (field) => typeof manifest[field] !== 'string' || !manifest[field]
    );
    if (unknown.length || factoryUnknown.length || missingIdentity.length)
      sourceConfigUnresolved.push({
        case: item.case,
        reason: 'Unrecognized configuration/storage metadata; no alias proof',
        fields: unknown,
        factory_fields: factoryUnknown,
        missing_identity: missingIdentity,
      });
    const eligibility =
      fingerprint && !unknown.length && !factoryUnknown.length && !missingIdentity.length
        ? JSON.stringify([sourceConfig, fingerprint])
        : undefined;
    const representative = eligibility ? eligibleGroups.get(eligibility) : undefined;
    if (eligibility && !representative) eligibleGroups.set(eligibility, item.case);
    decisions.push({
      case: item.case,
      decision: representative ? 'alias' : 'keep',
      representative,
      fingerprint,
      source_config_proof: representative
        ? 'Identical source revision, replay factory, workflow type, namespace and environment'
        : undefined,
      reason: representative
        ? 'Shared history fingerprint and proven source/configuration identity'
        : fingerprint
          ? 'No proven equivalent source/configuration representative; retain'
          : 'Shared comparison unresolved; retain',
      manifest_sha256: item.manifest_sha256,
      history_sha256: item.history_sha256,
      evidence: item.evidence,
    });
  }
  const groups = [...historyGroups].map(([fingerprint, members]) => ({ fingerprint, cases: members }));
  return {
    schema_version: 2,
    comparator: { executable, sha256: executableSha256, command: 'fingerprint' },
    summary: {
      cases_before: cases.length,
      exact_source_config_history_groups_before: exactGroups.size,
      shared_history_groups: groups.length,
      fingerprinted_cases: fingerprints.size,
      eligible_aliases: decisions.filter((item) => item.decision === 'alias').length,
      retained_representatives: decisions.filter((item) => item.decision === 'keep').length,
      unresolved_comparisons: comparisonErrors.length,
      unresolved_source_configurations: sourceConfigUnresolved.length,
      history_only_aliases_not_authorized:
        fingerprints.size - groups.length - decisions.filter((item) => item.decision === 'alias').length,
    },
    history_groups: groups,
    analysis: {
      unresolved: comparisonErrors,
      unresolved_source_configurations: sourceConfigUnresolved,
      source_config_rule:
        'Only identical committed source, factory, workflow type, namespace and environment with known metadata authorize aliases',
    },
    decisions,
  };
}
