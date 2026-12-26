import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const [version] = process.argv.slice(2);
assert(['1.16.3', '1.20.3', '1.24.0'].includes(version), 'Only audited archives may be expanded');
const directory = path.join(root, 'build/history-corpus/releases', version);
const experiment = JSON.parse(await readFile(path.join(directory, 'experiment.json'), 'utf8'));
if (version === '1.20.3')
  assert.equal(
    experiment.producing_build?.kind,
    'tagged-source-regenerated-bridge-lock',
    'v1.20.3 requires explicit authorized dependency provenance'
  );
const previous = experiment.source_revision;
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const current = (filename) => execFileSync('git', ['show', `HEAD:${filename}`], { cwd: root, encoding: 'utf8' });
const env = { ...process.env, GIT_INDEX_FILE: path.join(directory, 'expansion.index') };
const indexGit = (args, input) => execFileSync('git', args, { cwd: root, env, input, encoding: 'utf8' }).trim();
indexGit(['read-tree', previous]);
async function change(filename, contents) {
  const original = execFileSync('git', ['show', `${previous}:${filename}`], { cwd: root });
  assert.deepEqual(
    await readFile(path.join(directory, filename)),
    original,
    `Archive source was modified: ${filename}`
  );
  await writeFile(path.join(directory, filename), contents);
  const blob = indexGit(['hash-object', '-w', '--stdin'], contents);
  indexGit(['update-index', '--add', '--cacheinfo', `100644,${blob},${filename}`]);
}
function titles(file) {
  return [
    ...current(`packages/test/src/${file}`).matchAll(
      /(?:test|integrationTest)(?:\.serial)?\.history\(\s*\w+,\s*(['"])(.*?)\1/g
    ),
  ].map((match) => match[2]);
}
const info = titles('test-integration-workflow-info.ts');
if (version === '1.16.3') info.push('workflow and activity can receive/return RawValue');
const plans = [
  { file: 'test-local-activities.ts', titles: titles('test-local-activities.ts'), interceptors: true },
  { file: 'test-integration-update.ts', titles: titles('test-integration-update.ts') },
  { file: 'test-workflow-cancellation.ts', macro: true },
  ...(version === '1.16.3'
    ? [
        {
          file: 'test-integration-workflows.ts',
          titles: [...info, ...titles('test-integration-replay-and-flags.ts')],
          interceptors: true,
        },
      ]
    : [
        { file: 'test-integration-workflow-info.ts', titles: info, interceptors: true },
        {
          file: 'test-integration-replay-and-flags.ts',
          titles: titles('test-integration-replay-and-flags.ts'),
          interceptors: true,
        },
      ]),
];
let factories = await readFile(path.join(directory, 'packages/test/src/history-corpus/factories.ts'), 'utf8');
const inventory = [];
for (const [index, plan] of plans.entries()) {
  const filename = `packages/test/src/${plan.file}`;
  let source = await readFile(path.join(directory, filename), 'utf8');
  assert(!source.includes('const historyExpansion'), `Expansion already present: ${filename}`);
  const name = `makeExpansion${index}`;
  const selected = [];
  if (plan.macro) {
    const before = source;
    source = source.replaceAll(
      'test(testWorkflowCancellation,',
      "test.history(historyExpansion, 'workflow cancellation', testWorkflowCancellation,"
    );
    assert.notEqual(source, before);
    for (const match of source.matchAll(
      /test\.history\(historyExpansion, 'workflow cancellation', testWorkflowCancellation, '(\w+)', '([\w-]+)'/g
    )) {
      selected.push(`workflow cancellation scenario ${match[1]} ${match[2]}`);
    }
  } else {
    source = source.replace(/test(\.serial)?\((['"])(.*?)\2,/g, (registration, serial, quote, title) => {
      if (!plan.titles.includes(title)) return registration;
      selected.push(title);
      return `test${serial ?? ''}.history(historyExpansion, ${quote}${title}${quote},`;
    });
  }
  assert(selected.length, `No matching original tests: ${filename}`);
  if (plan.file === 'test-local-activities.ts' && /const test = anyTest as TestFn<[^;]+>;/.test(source)) {
    source = "import { withHistoryCapture } from './helpers-history-corpus';\n" + source;
    source = source.replace(
      /const test = anyTest as (TestFn<[^;]+>);/,
      'const test = withHistoryCapture(anyTest as $1);'
    );
    source = source.replace(
      '...bundlerOptions,',
      "...bundlerOptions,\n    ignoreModules: [...(bundlerOptions.ignoreModules ?? []), require.resolve('./history-corpus/observer')],"
    );
  }
  const metadata = `const historyExpansion = { module: 'packages/test/src/history-corpus/factories.ts', export: '${name}' };\n`;
  const start = source.indexOf('const test = ');
  assert(start >= 0);
  source = source.slice(0, start) + metadata + source.slice(start);
  await change(filename, source);
  const module = `../${plan.file.replace(/\.ts$/, '')}`;
  factories += `\nexport async function ${name}(): Promise<ReplayWorkerOptions> {\n return { workflowBundle: await createTestWorkflowBundle({ workflowsPath: require.resolve('${module}'), ${plan.interceptors ? `workflowInterceptorModules: [require.resolve('${module}')],` : ''} }) };\n}\n`;
  inventory.push({
    file: filename,
    factory: name,
    titles: selected,
    missing_titles: (plan.titles ?? []).filter((title) => !selected.includes(title)),
    registration_sites: selected.length,
    reusable_macro_definitions: plan.macro ? 1 : 0,
  });
}
await change('packages/test/src/history-corpus/factories.ts', factories);
const revision = indexGit([
  'commit-tree',
  indexGit(['write-tree']),
  '-p',
  previous,
  '-m',
  `Expand original replay scenarios on v${version}`,
]);
git('branch', `history-corpus/v${version}-expanded-${revision.slice(0, 8)}`, revision);
experiment.previous_source_revisions = [...(experiment.previous_source_revisions ?? []), previous];
experiment.source_revision = revision;
experiment.capture_environment.TEMPORAL_HISTORY_SOURCE_REVISION = revision;
experiment.expansion = inventory;
experiment.expansion_exclusions = [
  'Old protobuf/codec tests create default-server clients outside the local fixture lifecycle; bodies were not rewritten',
  'Current-only local-activity marker-argument option and Nexus TemporalOperationHandler scenario are not reconstructed on older tags',
];
await writeFile(path.join(directory, 'experiment.json'), JSON.stringify(experiment, null, 2));
await writeFile(path.join(directory, 'backport.patch'), git('diff', experiment.producing_sdk_revision, revision));
console.log(JSON.stringify({ version, source_revision: revision, expansion: inventory }, null, 2));
