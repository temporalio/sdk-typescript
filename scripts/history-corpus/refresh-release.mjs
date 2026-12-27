import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const [version] = process.argv.slice(2);
assert(['1.16.3', '1.20.3', '1.24.0'].includes(version));
const directory = path.join(root, 'build/history-corpus/releases', version);
const experiment = JSON.parse(await readFile(path.join(directory, 'experiment.json'), 'utf8'));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const plumbing = git('rev-parse', 'HEAD');
const previous = experiment.source_revision;
const env = { ...process.env, GIT_INDEX_FILE: path.join(directory, 'refresh.index') };
const indexGit = (args, input) => execFileSync('git', args, { cwd: root, env, input, encoding: 'utf8' }).trim();
indexGit(['read-tree', previous]);
for (const filename of [
  'packages/test/src/helpers-history-corpus.ts',
  'packages/test/src/history-corpus/observer.ts',
  'packages/test/src/history-corpus/replay.ts',
  'packages/test/src/history-corpus/storage.ts',
  'scripts/history-corpus/protocol.mjs',
  'scripts/history-corpus/capture.mjs',
  'scripts/history-corpus/replay.mjs',
  'scripts/history-corpus/replay-groups.mjs',
  'scripts/history-corpus/release-runtime.mjs',
  'scripts/history-corpus/dedup.mjs',
  'scripts/history-corpus/publication.mjs',
]) {
  const contents = execFileSync('git', ['show', `${plumbing}:${filename}`], { cwd: root });
  let original;
  try {
    original = execFileSync('git', ['show', `${previous}:${filename}`], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (error) {
    if (
      ![
        'scripts/history-corpus/publication.mjs',
        'scripts/history-corpus/replay-groups.mjs',
        'scripts/history-corpus/release-runtime.mjs',
        'packages/test/src/history-corpus/storage.ts',
      ].includes(filename)
    )
      throw error;
    assert(!existsSync(path.join(directory, filename)), `New plumbing path already exists: ${filename}`);
  }
  if (original)
    assert.deepEqual(await readFile(path.join(directory, filename)), original, `Archive was modified: ${filename}`);
  await writeFile(path.join(directory, filename), contents);
  const blob = indexGit(['hash-object', '-w', '--stdin'], contents);
  indexGit(['update-index', '--add', '--cacheinfo', `100644,${blob},${filename}`]);
}
const tree = indexGit(['write-tree']);
const revision = indexGit([
  'commit-tree',
  tree,
  '-p',
  previous,
  '-m',
  `Refresh history capture plumbing for v${version}`,
]);
git('branch', `history-corpus/v${version}-${revision.slice(0, 8)}`, revision);
experiment.previous_source_revisions = [...(experiment.previous_source_revisions ?? []), previous];
experiment.source_revision = revision;
experiment.plumbing_revision = plumbing;
experiment.capture_environment.TEMPORAL_HISTORY_SOURCE_REVISION = revision;
await writeFile(path.join(directory, 'experiment.json'), JSON.stringify(experiment, null, 2));
await writeFile(path.join(directory, 'backport.patch'), git('diff', experiment.producing_sdk_revision, revision));
console.log(JSON.stringify({ version, source_revision: revision }, null, 2));
