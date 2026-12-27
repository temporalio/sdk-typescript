import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const [version] = process.argv.slice(2);
assert(['1.16.3', '1.20.3', '1.24.0'].includes(version), 'Select an audited release: 1.16.3, 1.20.3, 1.24.0');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const tag = git('rev-parse', `v${version}^{commit}`);
const plumbing = git('rev-parse', 'HEAD');
const directory = path.join(root, 'build/history-corpus/releases', version);
await mkdir(path.dirname(directory), { recursive: true });
await mkdir(directory, { recursive: false });
execFileSync('tar', ['-xf', '-', '-C', directory], {
  input: execFileSync('git', ['archive', tag], { cwd: root, maxBuffer: 64 * 1024 * 1024 }),
});
const changed = new Map();
async function change(filename, contents) {
  await mkdir(path.dirname(path.join(directory, filename)), { recursive: true });
  await writeFile(path.join(directory, filename), contents);
  changed.set(filename, contents);
}
const current = (filename) => execFileSync('git', ['show', `${plumbing}:${filename}`], { cwd: root, encoding: 'utf8' });
const plumbingFiles = [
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
];
for (const filename of plumbingFiles) await change(filename, current(filename));

const helperFile = 'packages/test/src/helpers-integration.ts';
let helper = await readFile(path.join(directory, helperFile), 'utf8');
const start = helper.indexOf('export function makeTestFunction<');
const end = helper.indexOf('\n}\n', start);
assert(start >= 0 && end > start);
let registration = helper.slice(start, end);
assert(registration.includes('return makeConfigurableEnvironmentTestFn<C>({'));
registration = registration
  .replace('): TestFn<C>', '): HistoryTestFn<C>')
  .replace(
    'return makeConfigurableEnvironmentTestFn<C>({',
    'return withHistoryCapture(makeConfigurableEnvironmentTestFn<C>({'
  );
const close = registration.lastIndexOf('});');
assert(close > 0);
registration = `${registration.slice(0, close)}}));${registration.slice(close + 3)}`;
helper = helper.slice(0, start) + registration + helper.slice(end);
helper = `import { withHistoryCapture, type HistoryTestFn } from './helpers-history-corpus';\n${helper}`;
if (
  helper.includes("additionalIgnoreModules: [require.resolve('./activities'), require.resolve('./mock-native-worker')]")
) {
  helper = helper.replace(
    "additionalIgnoreModules: [require.resolve('./activities'), require.resolve('./mock-native-worker')]",
    "additionalIgnoreModules: [require.resolve('./activities'), require.resolve('./mock-native-worker'), require.resolve('./history-corpus/observer')]"
  );
} else {
  assert(helper.includes('...bundlerOptions,'));
  helper = helper.replace(
    '...bundlerOptions,',
    "...bundlerOptions,\n    ignoreModules: [...(bundlerOptions.ignoreModules ?? []), require.resolve('./history-corpus/observer')],"
  );
}
await change(helperFile, helper);

const sourceFiles = [
  'test-default-activity.ts',
  'test-integration-activities.ts',
  'test-integration-cancellation-scopes.ts',
  'test-integration-workflow-start.ts',
  'test-integration-workflows-with-recorded-logs.ts',
];
const selectedTitles = new Set();
for (const file of sourceFiles) {
  for (const match of current(`packages/test/src/${file}`).matchAll(/test\.history\(\s*replay,\s*(['"])(.*?)\1/g)) {
    selectedTitles.add(match[2]);
  }
}
const targetFiles =
  version === '1.16.3'
    ? ['test-default-activity.ts', 'test-integration-workflows.ts', 'test-integration-workflows-with-recorded-logs.ts']
    : sourceFiles;
let factories =
  "import type { ReplayWorkerOptions } from '@temporalio/worker';\nimport { createTestWorkflowBundle } from '../helpers-integration';\n";
const inventory = [];
for (const file of targetFiles) {
  const filename = `packages/test/src/${file}`;
  let source = await readFile(path.join(directory, filename), 'utf8');
  const factory = `makeReplay${inventory.length}`;
  const titles = [];
  // This is a metadata-only backport over audited registration forms, not a
  // transformation of workflow implementations or test-driving code.
  source = source.replace(/test\((['"])(.*?)\1,/g, (registration, quote, title) => {
    if (!selectedTitles.has(title)) return registration;
    titles.push(title);
    return `test.history(historyReplay, ${quote}${title}${quote},`;
  });
  assert(titles.length > 0, `No matching original tests: ${filename}`);
  const metadata = `\nconst historyReplay = { module: 'packages/test/src/history-corpus/factories.ts', export: '${factory}' };\n`;
  const registrationStart = source.indexOf('const test = makeTestFunction(');
  assert(registrationStart >= 0);
  source = source.slice(0, registrationStart) + metadata + source.slice(registrationStart);
  await change(filename, source);
  const workflowModule =
    file === 'test-default-activity.ts' ? '../workflows/default-activity-wf' : `../${file.replace(/\.ts$/, '')}`;
  const interceptors =
    file === 'test-default-activity.ts' || file.includes('recorded-logs')
      ? ''
      : `workflowInterceptorModules: [require.resolve('${workflowModule}')],`;
  factories += `\nexport async function ${factory}(): Promise<ReplayWorkerOptions> {\n  return { workflowBundle: await createTestWorkflowBundle({ workflowsPath: require.resolve('${workflowModule}'), ${interceptors} }) };\n}\n`;
  inventory.push({ file: filename, factory, test_definitions: titles.length, titles });
}
await change('packages/test/src/history-corpus/factories.ts', factories);
const manifest = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'));
manifest.scripts['history:capture'] = 'node scripts/history-corpus/capture.mjs';
manifest.scripts['history:replay'] = 'node scripts/history-corpus/replay.mjs';
manifest.scripts['history:dedup'] = 'node scripts/history-corpus/dedup.mjs';
await change('package.json', `${JSON.stringify(manifest, null, 2)}\n`);

const index = path.join(directory, 'backport.index');
const env = { ...process.env, GIT_INDEX_FILE: index };
const indexGit = (args, input) => execFileSync('git', args, { cwd: root, env, input, encoding: 'utf8' }).trim();
indexGit(['read-tree', tag]);
for (const [filename, contents] of changed) {
  const blob = indexGit(['hash-object', '-w', '--stdin'], contents);
  indexGit(['update-index', '--add', '--cacheinfo', `100644,${blob},${filename}`]);
}
const tree = indexGit(['write-tree']);
const revision = indexGit(['commit-tree', tree, '-p', tag, '-m', `Backport opt-in history capture to v${version}`]);
git('branch', `history-corpus/v${version}`, revision);
await writeFile(path.join(directory, 'backport.patch'), git('diff', tag, revision));
await writeFile(
  path.join(directory, 'experiment.json'),
  JSON.stringify(
    {
      producing_tag: `v${version}`,
      producing_sdk_revision: tag,
      source_revision: revision,
      plumbing_revision: plumbing,
      inventory,
      absent_titles: [...selectedTitles].filter((title) => !inventory.some((item) => item.titles.includes(title))),
      capture_environment: {
        TEMPORAL_HISTORY_REPOSITORY: root,
        TEMPORAL_HISTORY_SOURCE_REVISION: revision,
      },
    },
    null,
    2
  )
);
console.log(JSON.stringify({ directory, source_revision: revision, inventory }, null, 2));
