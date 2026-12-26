import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { copyFile, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { files, sha256, verifiedStorageFiles } from './protocol.mjs';

const toolRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const [corpusArgument = 'build/history-corpus/cases', ...options] = process.argv.slice(2);
let root = toolRoot;
let validationRole;
for (let index = 0; index < options.length; index += 2) {
  assert(options[index + 1], `Missing value: ${options[index]}`);
  if (options[index] === '--runtime-root') root = path.resolve(options[index + 1]);
  else if (options[index] === '--role') validationRole = options[index + 1];
  else throw new Error(`Unknown option: ${options[index]}`);
}
assert(
  validationRole === undefined || ['producing', 'current'].includes(validationRole),
  'Invalid replay evidence role'
);
const require = createRequire(path.join(root, 'package.json'));
const runtimeManifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const ts = require(runtimeManifest.devDependencies?.['typescript-compat'] ? 'typescript-compat' : 'typescript');
const repository =
  process.env.TEMPORAL_HISTORY_REPOSITORY ??
  execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8' }).trim();
const corpus = path.resolve(corpusArgument);
const manifests = await files(corpus, 'manifest.json');
assert(manifests.length, 'Corpus contains no manifests');
const run = path.join(root, 'build/history-corpus/replay', `${Date.now()}-${process.pid}`);
await mkdir(run, { recursive: true });
const snapshots = new Map();
const plan = [];
const errors = [];

async function snapshot(revision) {
  if (snapshots.has(revision)) return snapshots.get(revision);
  assert.match(revision, /^[a-f0-9]{40}$/);
  const directory = path.join(run, 'sources', revision);
  await mkdir(directory, { recursive: true });
  const sourcePackages = ['packages/test', 'packages/test-helpers'].filter(
    (name) => execFileSync('git', ['ls-tree', revision, name], { cwd: repository }).length > 0
  );
  const archive = execFileSync('git', ['archive', revision, ...sourcePackages], {
    cwd: repository,
    maxBuffer: 64 * 1024 * 1024,
  });
  execFileSync('tar', ['-xf', '-', '-C', directory], { input: archive });
  for (const asset of await files(directory, '.json')) {
    if (!asset.includes('/src/')) continue;
    const output = asset.replace('/src/', '/lib/');
    await mkdir(path.dirname(output), { recursive: true });
    await copyFile(asset, output);
  }
  for (const source of await files(directory, '.ts')) {
    if (source.endsWith('.d.ts') || !source.includes('/src/')) continue;
    const output = source.replace('/src/', '/lib/').replace(/\.ts$/, '.js');
    const result = ts.transpileModule(await readFile(source, 'utf8'), {
      fileName: source,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
        experimentalDecorators: true,
        resolveJsonModule: true,
      },
      reportDiagnostics: true,
    });
    const diagnostics = result.diagnostics?.filter((item) => item.category === ts.DiagnosticCategory.Error) ?? [];
    assert.equal(diagnostics.length, 0, JSON.stringify(diagnostics));
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, result.outputText);
  }
  // Historical test helpers are source dependencies. SDK packages, third-party
  // modules and native code must instead resolve to the SDK runtime under test.
  const modules = path.join(directory, 'node_modules');
  await mkdir(modules);
  const currentModules = path.join(root, 'packages/test/node_modules');
  for (const entry of await readdir(currentModules)) {
    if (entry === '.bin') continue;
    if (!entry.startsWith('@')) await symlink(path.join(currentModules, entry), path.join(modules, entry));
    else {
      await mkdir(path.join(modules, entry));
      for (const name of await readdir(path.join(currentModules, entry))) {
        const source =
          entry === '@temporalio' &&
          name === 'test-helpers' &&
          existsSync(path.join(directory, 'packages/test-helpers'))
            ? path.join(directory, 'packages/test-helpers')
            : path.join(currentModules, entry, name);
        await symlink(source, path.join(modules, entry, name));
      }
    }
  }
  snapshots.set(revision, directory);
  return directory;
}

for (const file of manifests) {
  const caseId = path.relative(corpus, path.dirname(file));
  try {
    const manifestBytes = await readFile(file);
    const manifest = JSON.parse(manifestBytes);
    assert.equal(manifest.schema_version, 1);
    assert.equal(manifest.workflow_environment, 'local');
    const history = path.join(path.dirname(file), 'history.json');
    assert.equal(sha256(await readFile(history)), manifest.history_sha256, 'History checksum mismatch');
    await verifiedStorageFiles(path.dirname(file), manifest.in_memory_storage);
    const reference = manifest.replay_factory;
    assert(!path.isAbsolute(reference.module) && !reference.module.split('/').includes('..'));
    assert.match(reference.module, /^packages\/test\/src\/.+\.ts$/);
    const directory = await snapshot(manifest.source_revision);
    plan.push({
      case: caseId,
      history,
      factory: path.join(directory, reference.module.replace('/src/', '/lib/').replace(/\.ts$/, '.js')),
      export: reference.export,
      source_revision: manifest.source_revision,
      manifest_sha256: sha256(manifestBytes),
      history_sha256: manifest.history_sha256,
      in_memory_storage: manifest.in_memory_storage,
    });
  } catch (error) {
    errors.push({ case: caseId, phase: 'load', error: String(error) });
  }
}
const planPath = path.join(run, 'plan.json');
await writeFile(planPath, JSON.stringify(plan, null, 2));
let result = { status: 1, stdout: '', stderr: '' };
if (plan.length) {
  result = spawnSync('pnpm', ['ava', 'lib/history-corpus/replay.js', '--tap', '--timeout=2m'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, TEMPORAL_HISTORY_REPLAY_PLAN: planPath },
  });
  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
}
await writeFile(path.join(run, 'ava.log'), `${result.stdout ?? ''}\n${result.stderr ?? ''}`);
const report = {
  runtime_version: JSON.parse(await readFile(path.join(root, 'packages/worker/package.json'), 'utf8')).version,
  node: process.version,
  repository,
  runtime_worker_path: require.resolve('@temporalio/worker', { paths: [path.join(root, 'packages/test')] }),
  attempted: plan.length,
  load_errors: errors,
  ava_exit_code: result.status,
  spawn_error: result.error ? String(result.error) : undefined,
  validation_role: validationRole,
  validated_cases:
    result.status === 0 && !result.error && !errors.length
      ? plan.map(({ case: caseId, manifest_sha256, history_sha256, source_revision }) => ({
          case: caseId,
          manifest_sha256,
          history_sha256,
          source_revision,
        }))
      : [],
};
await writeFile(path.join(run, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ artifacts: run, ...report }, null, 2));
process.exitCode = errors.length || result.error || result.status !== 0 ? 1 : 0;
