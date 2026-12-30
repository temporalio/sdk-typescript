import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { approvedRevision } from './ci.mjs';
import { sha256, verifiedStorageFiles } from './protocol.mjs';
import { assertPublicPaths } from './path-hygiene.mjs';

export async function prepareUpdate(source, checkout) {
  const update = JSON.parse(await readFile(path.join(source, 'update.json')));
  assert.equal(update.schema_version, 1);
  assert.match(update.version, /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/);
  approvedRevision(update.source_revision);
  approvedRevision(update.baseline_revision);
  assert(Array.isArray(update.cases));
  if (update.noop) {
    assert.equal(update.cases.length, 0);
    return { changed: false, update };
  }
  assert.equal(update.source_ref, `refs/tags/v${update.version}`);
  assert(update.cases.length);
  assert.equal(update.runtime?.kind, 'release-tarballs', 'Missing release-artifact runtime identity');
  assert.equal(update.runtime.version, update.version);
  const runtimeNames = new Set();
  for (const item of update.runtime.packages) {
    assert(!runtimeNames.has(item.name), 'Ambiguous runtime package identity');
    runtimeNames.add(item.name);
    assert.equal(item.version, update.version);
    assert.match(item.tarball_sha256, /^[a-f0-9]{64}$/);
  }
  assert(
    runtimeNames.has('@temporalio/worker') && runtimeNames.has('@temporalio/core-bridge'),
    'Worker and native bridge release artifacts are required'
  );
  const git = (...args) => execFileSync('git', args, { cwd: checkout });
  const baselinePaths = git('ls-tree', '-rz', '--name-only', update.baseline_revision, '--', 'typescript')
    .toString()
    .split('\0')
    .filter((file) => /^typescript\/[^/]+\/[a-f0-9]{64}\/[a-f0-9]{64}\//.test(file));
  for (const file of baselinePaths) {
    assert.deepEqual(
      git('show', `HEAD:${file}`),
      git('show', `${update.baseline_revision}:${file}`),
      `Reviewed baseline changed on main; refresh the reviewed SDK pin: ${file}`
    );
    assert.deepEqual(
      await readFile(path.join(checkout, file)),
      git('show', `${update.baseline_revision}:${file}`),
      `Working baseline changed: ${file}`
    );
  }
  const pending = new Map(),
    seen = new Set(),
    allowed = new Set(['update.json']);
  for (const item of update.cases) {
    assert.match(item.case, /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?\/[a-f0-9]{64}\/[a-f0-9]{64}$/);
    assert(!seen.has(item.case), 'Duplicate update case');
    seen.add(item.case);
    assert(item.case.startsWith(update.version + '/'));
    const directory = path.join(source, 'typescript', item.case);
    const bytes = await readFile(path.join(directory, 'manifest.json')),
      manifest = JSON.parse(bytes);
    const history = await readFile(path.join(directory, 'history.json'));
    assert.equal(sha256(bytes), item.manifest_sha256);
    assert.equal(sha256(history), item.history_sha256);
    assert.equal(
      item.case,
      `${update.version}/${item.manifest_sha256}/${item.history_sha256}`,
      'Noncanonical case identity'
    );
    assert.equal(manifest.history_sha256, item.history_sha256);
    assert.equal(manifest.source_revision, update.source_revision);
    assert.equal(manifest.producing_sdk_version, update.version);
    assert.equal(manifest.workflow_environment, 'local');
    assert.deepEqual(manifest.runtime_artifact, update.runtime);
    for (const role of ['producing', 'current']) {
      const evidence = update.replay?.filter((report) => report.role === role);
      assert.equal(evidence?.length, 1, `Missing/ambiguous strict ${role} replay receipts`);
      const matching = evidence[0].cases.filter((receipt) => receipt.case === item.case);
      assert.equal(matching.length, 1, `Missing/duplicate staged ${role} case receipt`);
      assert.equal(matching[0].manifest_sha256, item.manifest_sha256);
      assert.equal(matching[0].history_sha256, item.history_sha256);
    }
    const payloads = await verifiedStorageFiles(directory, manifest.in_memory_storage);
    const caseFiles = new Map([
      ['manifest.json', bytes],
      ['history.json', history],
      ...payloads.map((item) => [item.file, item.bytes]),
    ]);
    for (const [file, contents] of caseFiles) {
      const relative = `typescript/${item.case}/${file}`;
      allowed.add(relative);
      assertPublicPaths(contents, relative);
      let existing;
      try {
        existing = await readFile(path.join(checkout, relative));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (existing) assert.deepEqual(existing, contents, `Append-only update would change ${relative}`);
      else pending.set(relative, contents);
    }
  }
  async function inspect(directory, prefix = '') {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      assert(!entry.isSymbolicLink(), 'Publication artifacts may not contain symlinks');
      const relative = prefix + entry.name;
      if (entry.isDirectory()) await inspect(path.join(directory, entry.name), relative + '/');
      else assert(allowed.has(relative), `Unexpected publication artifact: ${relative}`);
    }
  }
  await inspect(source);
  if (!pending.size) return { changed: false, update };
  const indexFile = path.join(checkout, 'typescript/sources.json');
  const index = JSON.parse(await readFile(indexFile));
  assert.equal(index.schema_version, 1);
  assert.equal(index.repository, 'temporalio/sdk-typescript');
  const existing = index.sources.filter((item) => item.revision === update.source_revision);
  assert(existing.length <= 1, 'Ambiguous existing source identity');
  if (existing.length) assert.equal(existing[0].ref, update.source_ref, 'Existing source ref differs');
  else
    index.sources.push({
      revision: update.source_revision,
      ref: update.source_ref,
      base_tag: `v${update.version}`,
      base_revision: update.source_revision,
    });
  pending.set('typescript/sources.json', Buffer.from(JSON.stringify(index, null, 2) + '\n'));
  const batch = sha256(JSON.stringify(update.cases)).slice(0, 16);
  const provenance = {
    schema_version: 1,
    version: update.version,
    source_revision: update.source_revision,
    source_ref: update.source_ref,
    baseline_revision: update.baseline_revision,
    runtime: update.runtime,
    comparator: update.comparator,
    added_histories: update.cases.length,
    comparison: update.comparison,
  };
  const batchFile = `typescript/batches/${update.version}-${batch}.json`;
  try {
    assert.deepEqual(
      await readFile(path.join(checkout, batchFile)),
      Buffer.from(JSON.stringify(provenance, null, 2) + '\n')
    );
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    pending.set(batchFile, Buffer.from(JSON.stringify(provenance, null, 2) + '\n'));
  }
  for (const [file, bytes] of pending) {
    assertPublicPaths(bytes, file);
    await mkdir(path.dirname(path.join(checkout, file)), { recursive: true });
    await writeFile(path.join(checkout, file), bytes, { flag: file === 'typescript/sources.json' ? 'w' : 'wx' });
  }
  return { changed: true, update };
}

async function main() {
  const arguments_ = process.argv.slice(2);
  assert.equal(arguments_.length, 2, 'Usage: node scripts/history-corpus/publish.mjs UPDATE CORPUS_CHECKOUT');
  const [source, checkout] = arguments_.map((value) => path.resolve(value));
  const metadata = JSON.parse(await readFile(path.join(source, 'update.json')));
  assert.match(metadata.version, /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/);
  const branch = `histories/typescript-v${metadata.version}-${approvedRevision(metadata.source_revision).slice(0, 12)}`;
  const repository = 'temporalio/sdk-history-corpus';
  const remoteURL = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: checkout, encoding: 'utf8' }).trim();
  assert.match(
    remoteURL,
    /^(?:https:\/\/github\.com\/|git@github\.com:)temporalio\/sdk-history-corpus(?:\.git)?$/,
    'Publisher can push only to the canonical corpus repository'
  );
  assert.equal(
    execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: checkout }).toString(),
    '',
    'Publisher requires a clean isolated corpus checkout'
  );
  const gh = (...args) => execFileSync('gh', args, { cwd: checkout, encoding: 'utf8' }).trim();
  // A retry never replaces an existing reviewed branch with a different capture.
  const existing = JSON.parse(
    gh('pr', 'list', '--repo', repository, '--head', branch, '--state', 'all', '--json', 'url,state')
  );
  if (existing.length) {
    console.log(JSON.stringify({ existing: existing[0], unchanged: true }));
    return;
  }
  const git = (...args) => execFileSync('git', args, { cwd: checkout, encoding: 'utf8' }).trim();
  if (!metadata.noop) {
    const baseline = approvedRevision(metadata.baseline_revision);
    try {
      execFileSync('git', ['cat-file', '-e', `${baseline}^{commit}`], { cwd: checkout, stdio: 'ignore' });
    } catch {
      git('fetch', '--no-tags', 'origin', baseline);
    }
  }
  const prepared = await prepareUpdate(source, checkout);
  if (!prepared.changed) {
    console.log(JSON.stringify({ noop: true }));
    return;
  }
  const sourceRefs = execFileSync(
    'git',
    ['ls-remote', 'https://github.com/temporalio/sdk-typescript.git', metadata.source_ref, metadata.source_ref + '^{}'],
    { encoding: 'utf8' }
  )
    .trim()
    .split('\n');
  const resolved = sourceRefs.find((line) => line.endsWith('^{}')) ?? sourceRefs[0];
  assert.equal(
    resolved?.split(/\s+/)[0],
    metadata.source_revision,
    'Release source tag is not publicly accessible at the exact recorded commit'
  );
  git('switch', '-c', branch);
  git('add', '--', 'typescript');
  assert(
    git('diff', '--cached', '--name-only')
      .split('\n')
      .every((file) => file.startsWith('typescript/'))
  );
  for (const item of metadata.cases) {
    const directory = `typescript/${item.case}`;
    const bytes = execFileSync('git', ['show', ':' + directory + '/manifest.json'], { cwd: checkout });
    assert.equal(sha256(bytes), item.manifest_sha256, 'Git index changed validated manifest bytes');
    assert.equal(
      sha256(execFileSync('git', ['show', ':' + directory + '/history.json'], { cwd: checkout })),
      item.history_sha256,
      'Git index changed validated history bytes'
    );
    for (const payload of await verifiedStorageFiles(path.join(source, directory), JSON.parse(bytes).in_memory_storage))
      assert.equal(
        sha256(execFileSync('git', ['show', ':' + directory + '/' + payload.file], { cwd: checkout })),
        payload.sha256,
        'Git index changed validated sidecar bytes'
      );
  }
  git(
    '-c',
    'user.name=github-actions[bot]',
    '-c',
    'user.email=41898282+github-actions[bot]@users.noreply.github.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-m',
    `Add TypeScript ${metadata.version} release histories`
  );
  const token = process.env.GH_TOKEN;
  assert(token, 'A corpus-scoped GitHub App token is required');
  const auth = {
    ...process.env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from('x-access-token:' + token).toString('base64')}`,
  };
  const remote = git('ls-remote', 'origin', `refs/heads/${branch}`);
  if (remote) {
    git('fetch', '--no-tags', 'origin', `refs/heads/${branch}`);
    assert.equal(
      git('rev-parse', 'FETCH_HEAD^{tree}'),
      git('rev-parse', 'HEAD^{tree}'),
      'Existing publication branch differs; never overwrite it automatically'
    );
  } else
    execFileSync('git', ['push', 'origin', `HEAD:refs/heads/${branch}`], {
      cwd: checkout,
      env: auth,
      stdio: 'inherit',
    });
  console.log(
    gh(
      'pr',
      'create',
      '--repo',
      repository,
      '--base',
      'main',
      '--head',
      branch,
      '--draft',
      '--title',
      `Add TypeScript ${metadata.version} release histories`,
      '--body',
      `Append ${metadata.cases.length} release-artifact histories with pinned original sources and verified payload sidecars. Publication path hygiene and strict replay validate the exact staged bytes; existing cases are not changed. SDK replay picks up new cases on its next run after merge.`
    )
  );
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
