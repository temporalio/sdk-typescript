import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Historical source modules can initialize process-global registries. An AVA
 * process must therefore never load factories from two source revisions.
 */
export async function replayGroups(
  plan,
  {
    root,
    run,
    env = process.env,
    spawn = spawnSync,
    stdout = (text) => process.stdout.write(text),
    stderr = (text) => process.stderr.write(text),
    batchSize = 100,
  }
) {
  assert(Number.isSafeInteger(batchSize) && batchSize > 0, 'Replay batch size must be a positive integer');
  const revisions = new Map();
  const cases = new Set();
  for (const item of plan) {
    assert.match(item.source_revision, /^[a-f0-9]{40}$/);
    assert.equal(typeof item.case, 'string', 'Missing replay case ID');
    assert(!cases.has(item.case), `Duplicate replay case ID: ${item.case}`);
    cases.add(item.case);
    const group = revisions.get(item.source_revision) ?? [];
    group.push(item);
    revisions.set(item.source_revision, group);
  }
  await writeFile(path.join(run, 'plan.json'), JSON.stringify(plan, null, 2));
  // Historical source-map WASM allocators retain memory across workers. Bound
  // process lifetime without changing pinned dependencies or dropping cases.
  const batches = [...revisions].flatMap(([revision, items]) => {
    const result = [];
    for (let offset = 0; offset < items.length; offset += batchSize) {
      result.push({ revision, batch: result.length, items: items.slice(offset, offset + batchSize) });
    }
    return result;
  });
  const groups = [];
  const logs = [];
  for (const { revision, batch, items } of batches) {
    const directory = batches.length === 1 ? run : path.join(run, 'groups', `${revision}-${batch}`);
    await mkdir(directory, { recursive: true });
    const planPath = path.join(directory, 'plan.json');
    if (batches.length !== 1) await writeFile(planPath, JSON.stringify(items, null, 2));
    const heading =
      batches.length === 1 ? '' : `\n# Replay source ${revision} batch ${batch} (${items.length} cases)\n`;
    if (heading) stdout(heading);
    let result;
    try {
      result = spawn('pnpm', ['ava', 'lib/history-corpus/replay.js', '--tap', '--timeout=2m'], {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        env: { ...env, TEMPORAL_HISTORY_REPLAY_PLAN: planPath },
      });
    } catch (error) {
      result = { status: null, error };
    }
    stdout(result.stdout ?? '');
    stderr(result.stderr ?? '');
    const spawnError = result.error ? String(result.error) : undefined;
    const diagnostics = spawnError ? `\nReplay process error for ${revision}: ${spawnError}\n` : '';
    if (diagnostics) stderr(diagnostics);
    const log = `${result.stdout ?? ''}\n${result.stderr ?? ''}${diagnostics}`;
    const logPath = path.join(directory, 'ava.log');
    await writeFile(logPath, log);
    logs.push(heading + log);
    groups.push({
      source_revision: revision,
      batch,
      attempted: items.length,
      ava_exit_code: result.status,
      signal: result.signal ?? undefined,
      spawn_error: spawnError,
      plan: planPath,
      log: logPath,
    });
  }
  if (batches.length !== 1) await writeFile(path.join(run, 'ava.log'), logs.join(''));
  assert.equal(
    groups.reduce((count, group) => count + group.attempted, 0),
    plan.length
  );
  const failed = groups.find((group) => group.ava_exit_code !== 0 || group.spawn_error || group.signal);
  return {
    groups,
    status: failed ? failed.ava_exit_code || 1 : groups.length ? 0 : 1,
    spawn_error:
      groups
        .filter((group) => group.spawn_error)
        .map((group) => `${group.source_revision}: ${group.spawn_error}`)
        .join('\n') || undefined,
  };
}
