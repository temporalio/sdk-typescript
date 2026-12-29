import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { prepareUpdate } from './publish.mjs';
import { sha256 } from './protocol.mjs';

async function fixture() {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'ts-history-publish-'));
  const checkout = path.join(temporary, 'corpus'),
    source = path.join(temporary, 'validated-update');
  await mkdir(path.join(checkout, 'typescript'), { recursive: true });
  await mkdir(source);
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: checkout,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      },
    }).trim();
  git('init', '-q');
  await writeFile(path.join(checkout, 'README.md'), 'Keep all SDK links');
  await mkdir(path.join(checkout, 'python'));
  await writeFile(path.join(checkout, 'python/unchanged'), 'python');
  await writeFile(
    path.join(checkout, 'typescript/sources.json'),
    JSON.stringify({
      schema_version: 1,
      repository: 'temporalio/sdk-typescript',
      sources: [],
    })
  );
  const old = `typescript/0.9.0/${'b'.repeat(64)}/${'c'.repeat(64)}/history.json`;
  await mkdir(path.dirname(path.join(checkout, old)), { recursive: true });
  await writeFile(path.join(checkout, old), '{}');
  git('add', '.');
  git('commit', '-qm', 'reviewed corpus');
  const baseline = git('rev-parse', 'HEAD');
  const history = Buffer.from('{"events":[]}'),
    payload = Buffer.from('original-payload');
  const runtime = {
    kind: 'release-tarballs',
    version: '1.0.0',
    packages: ['worker', 'core-bridge'].map((name) => ({
      name: '@temporalio/' + name,
      version: '1.0.0',
      tarball_sha256: 'd'.repeat(64),
    })),
  };
  const manifest = Buffer.from(
    JSON.stringify({
      schema_version: 1,
      source_revision: 'a'.repeat(40),
      producing_sdk_version: '1.0.0',
      workflow_environment: 'local',
      history_sha256: sha256(history),
      runtime_artifact: runtime,
      in_memory_storage: {
        schema_version: 1,
        drivers: [
          {
            name: 'mem',
            entries: [
              {
                claim: { id: 'mem-0' },
                file: `payloads/${sha256(payload)}.payload`,
                sha256: sha256(payload),
              },
            ],
          },
        ],
      },
    })
  );
  const item = {
    case: `1.0.0/${sha256(manifest)}/${sha256(history)}`,
    manifest_sha256: sha256(manifest),
    history_sha256: sha256(history),
  };
  const directory = path.join(source, 'typescript', item.case);
  await mkdir(path.join(directory, 'payloads'), { recursive: true });
  await writeFile(directory + '/manifest.json', manifest);
  await writeFile(directory + '/history.json', history);
  await writeFile(directory + `/payloads/${sha256(payload)}.payload`, payload);
  const update = {
    schema_version: 1,
    version: '1.0.0',
    source_revision: 'a'.repeat(40),
    source_ref: 'refs/tags/v1.0.0',
    baseline_revision: baseline,
    runtime,
    cases: [item],
    noop: false,
    replay: ['producing', 'current'].map((role) => ({ role, cases: [item] })),
  };
  await writeFile(source + '/update.json', JSON.stringify(update));
  return { source, checkout, directory, update, old, payload, git };
}

test('append-only publication dry run preserves every existing SDK file and payload byte; repeat is a no-op', async () => {
  const input = await fixture();
  assert.equal((await prepareUpdate(input.source, input.checkout)).changed, true);
  assert.equal(await readFile(path.join(input.checkout, 'python/unchanged'), 'utf8'), 'python');
  assert.equal(await readFile(path.join(input.checkout, input.old), 'utf8'), '{}');
  assert.deepEqual(
    await readFile(
      path.join(input.checkout, 'typescript', input.update.cases[0].case, `payloads/${sha256(input.payload)}.payload`)
    ),
    input.payload
  );
  assert.equal((await prepareUpdate(input.source, input.checkout)).changed, false);
});

test('publication accepts a non-ancestor baseline with the same corpus files', async () => {
  const input = await fixture();
  input.update.baseline_revision = input.git('commit-tree', 'HEAD^{tree}', '-m', 'Independent pinned baseline');
  await writeFile(input.source + '/update.json', JSON.stringify(input.update));
  assert.equal((await prepareUpdate(input.source, input.checkout)).changed, true);
});

test('publication rejects changed baseline, tampered payloads, missing receipts and raw diagnostics before writing', async () => {
  for (const mode of ['baseline', 'payload', 'evidence', 'diagnostic']) {
    const input = await fixture();
    if (mode === 'baseline') await writeFile(path.join(input.checkout, input.old), 'mutated');
    if (mode === 'payload') await writeFile(input.directory + `/payloads/${sha256(input.payload)}.payload`, 'changed');
    if (mode === 'evidence') {
      input.update.replay.pop();
      await writeFile(input.source + '/update.json', JSON.stringify(input.update));
    }
    if (mode === 'diagnostic') await writeFile(input.source + '/private.log', 'do not publish');
    await assert.rejects(prepareUpdate(input.source, input.checkout), /baseline|sidecar|receipts|Unexpected/i);
    await assert.rejects(
      readFile(path.join(input.checkout, 'typescript', input.update.cases[0].case, 'manifest.json')),
      { code: 'ENOENT' }
    );
  }
});

test('a validated empty update changes nothing and requires no publisher action', async () => {
  const input = await fixture();
  await writeFile(input.source + '/update.json', JSON.stringify({ ...input.update, cases: [], noop: true }));
  assert.equal((await prepareUpdate(input.source, input.checkout)).changed, false);
  assert.equal(input.git('status', '--porcelain'), '');
});
