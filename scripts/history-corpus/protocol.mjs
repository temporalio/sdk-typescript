import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function verifiedStorageFiles(directory, index) {
  if (!index) return [];
  assert.equal(index.schema_version, 1, 'Unsupported memory-storage schema');
  assert(Array.isArray(index.drivers), 'Invalid memory-storage driver index');
  const result = [];
  const drivers = new Set();
  for (const driver of index.drivers) {
    assert(
      typeof driver.name === 'string' && driver.name && !drivers.has(driver.name),
      'Missing/ambiguous driver name'
    );
    drivers.add(driver.name);
    const claims = new Set();
    for (const entry of driver.entries) {
      assert(
        entry.claim && Object.keys(entry.claim).length === 1 && typeof entry.claim.id === 'string',
        'Invalid claim identity'
      );
      assert(!claims.has(entry.claim.id), `Duplicate claim ${entry.claim.id}`);
      claims.add(entry.claim.id);
      assert.match(entry.file, /^payloads\/[a-f0-9]{64}\.payload$/);
      assert.equal(entry.file, `payloads/${entry.sha256}.payload`, 'Payload filename/hash mismatch');
      const bytes = await readFile(path.join(directory, entry.file));
      assert.equal(sha256(bytes), entry.sha256, `Missing/tampered sidecar ${entry.file}`);
      result.push({ file: entry.file, sha256: entry.sha256, bytes });
    }
  }
  return result;
}

export async function files(directory, suffix) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory() && !entry.name.includes('.staging-')) result.push(...(await files(file, suffix)));
    else if (entry.name.endsWith(suffix)) result.push(file);
  }
  return result;
}

/**
 * AVA's exit code covers assertions, hooks, teardown, uncaught errors, and worker
 * crashes. Publishing nothing on any failure avoids guessing hook attribution.
 */
export async function finalize(stage, corpus, exitCode, expected) {
  const candidates = await files(stage, '.manifest.json');
  const report = {
    ava_exit_code: exitCode,
    candidates: candidates.length,
    retained: 0,
    exact_repeats: 0,
    omitted: (await files(stage, '.omitted.json')).length,
    finalized: false,
  };
  if (exitCode !== 0) return report;
  assert(candidates.length > 0 || report.omitted > 0, 'No replay histories captured; nothing to finalize');
  for (const file of candidates) {
    const manifestBytes = await readFile(file);
    const manifest = JSON.parse(manifestBytes);
    const history = await readFile(file.replace(/\.manifest\.json$/, '.history.json'));
    assert.equal(sha256(history), manifest.history_sha256, `Corrupt staged history: ${file}`);
    assert.match(manifest.source_revision, /^[a-f0-9]{40}$/);
    assert.equal(manifest.workflow_environment, 'local');
    if (expected) {
      assert.equal(manifest.source_revision, expected.source, `Wrong PR source or capture source: ${file}`);
      assert.equal(manifest.producing_sdk_revision, expected.sdkRevision, `Wrong producing revision: ${file}`);
      assert.equal(manifest.producing_sdk_version, expected.version);
      assert.match(manifest.test_file, /^lib\/test-[\w.-]+\.js$/);
    }
    assert(manifest.run_id && manifest.replay_factory?.module && manifest.replay_factory?.export);
    const identity = sha256(manifestBytes);
    const directory = path.join(corpus, manifest.producing_sdk_version, identity, manifest.history_sha256);
    await mkdir(path.dirname(directory), { recursive: true });
    const temporary = `${directory}.staging-${randomUUID()}`;
    await mkdir(temporary);
    await writeFile(path.join(temporary, 'manifest.json'), manifestBytes);
    await writeFile(path.join(temporary, 'history.json'), history);
    for (const payload of await verifiedStorageFiles(
      file.replace(/\.manifest\.json$/, '.storage'),
      manifest.in_memory_storage
    )) {
      await mkdir(path.dirname(path.join(temporary, payload.file)), { recursive: true });
      await writeFile(path.join(temporary, payload.file), payload.bytes);
    }
    try {
      await rename(temporary, directory);
      report.retained++;
    } catch (error) {
      if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
      assert.deepEqual(await readFile(path.join(directory, 'manifest.json')), manifestBytes);
      assert.deepEqual(await readFile(path.join(directory, 'history.json')), history);
      // Keep the duplicate staging directory as an audit artifact.
      report.exact_repeats++;
    }
  }
  report.finalized = true;
  return report;
}
