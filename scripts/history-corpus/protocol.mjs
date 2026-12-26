import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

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
export async function finalize(stage, corpus, exitCode) {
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
    assert(manifest.run_id && manifest.replay_factory?.module && manifest.replay_factory?.export);
    const identity = sha256(manifestBytes);
    const directory = path.join(corpus, manifest.producing_sdk_version, identity, manifest.history_sha256);
    await mkdir(path.dirname(directory), { recursive: true });
    const temporary = `${directory}.staging-${randomUUID()}`;
    await mkdir(temporary);
    await writeFile(path.join(temporary, 'manifest.json'), manifestBytes);
    await writeFile(path.join(temporary, 'history.json'), history);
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
