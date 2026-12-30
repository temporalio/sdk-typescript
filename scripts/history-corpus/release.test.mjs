import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runRelease } from './release.mjs';
import { files, sha256 } from './protocol.mjs';
import { publicRuntimeIdentity } from './release-runtime.mjs';

async function fixture({
  sameHistory = false,
  failedCapture = false,
  emptyCapture = false,
  wrongRuntime = false,
  tamperStaged = false,
} = {}) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'ts-release-pipeline-'));
  const root = path.join(temporary, 'sdk'),
    baseline = path.join(temporary, 'corpus/typescript');
  for (const directory of [root, baseline]) await mkdir(directory, { recursive: true });
  const git = (cwd, ...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      },
    }).trim();
  git(root, 'init', '-q');
  for (const directory of ['packages/worker/lib', 'packages/core-bridge/releases/linux'])
    await mkdir(path.join(root, directory), { recursive: true });
  await writeFile(path.join(root, 'packages/worker/package.json'), '{"version":"1.0.0"}');
  await writeFile(path.join(root, 'packages/worker/lib/index.js'), 'release-artifact');
  await writeFile(path.join(root, 'packages/core-bridge/releases/linux/index.node'), 'native-artifact');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'source');
  git(root, 'tag', 'v1.0.0');
  const revision = git(root, 'rev-parse', 'HEAD');
  const runtime = {
    kind: 'release-tarballs',
    version: '1.0.0',
    packages: ['worker', 'core-bridge'].map((name) => ({
      name: '@temporalio/' + name,
      version: '1.0.0',
      tarball_sha256: 'a'.repeat(64),
    })),
    outputs: [
      { file: 'packages/worker/lib/index.js', sha256: sha256('release-artifact') },
      { file: 'packages/core-bridge/releases/linux/index.node', sha256: sha256('native-artifact') },
    ],
  };
  const attestationFile = path.join(root, 'runtime.json');
  await writeFile(attestationFile, JSON.stringify(runtime));
  async function addCase(corpus, value, id) {
    const history = JSON.stringify({
      id,
      events: value === 'new' ? [{ failure: { stackTrace: `at workflow (${root}/packages/test/a.ts:1:2)` } }] : [],
    });
    const manifest = Buffer.from(
      JSON.stringify({
        schema_version: 1,
        producing_sdk_version: '1.0.0',
        source_revision: revision,
        workflow_environment: 'local',
        namespace: 'default',
        workflow_type: 'workflow',
        replay_factory: { module: 'packages/test/src/factory.ts', export: 'make' },
        runtime_artifact: publicRuntimeIdentity(runtime),
        history_sha256: sha256(history),
      })
    );
    const directory = path.join(corpus, '1.0.0', sha256(manifest), sha256(history));
    await mkdir(directory, { recursive: true });
    await writeFile(directory + '/manifest.json', manifest);
    await writeFile(directory + '/history.json', history);
  }
  await addCase(baseline, 'baseline', 'old');
  await writeFile(
    baseline + '/sources.json',
    JSON.stringify({
      schema_version: 1,
      repository: 'temporalio/sdk-typescript',
      sources: [{ revision, ref: 'refs/tags/v1.0.0' }],
    })
  );
  git(path.dirname(baseline), 'init', '-q');
  git(path.dirname(baseline), 'add', '.');
  git(path.dirname(baseline), 'commit', '-qm', 'reviewed baseline');
  const baselineRef = git(path.dirname(baseline), 'rev-parse', 'HEAD');
  const executable = path.join(temporary, 'core-history');
  await writeFile(
    executable,
    `#!/usr/bin/env node
const fs=require('fs');
for(const p of process.argv.slice(3)) console.log(JSON.stringify({path:p,
  fingerprint:'core-v1:'+(${sameHistory ? 'true' : 'false'}||JSON.parse(fs.readFileSync(p)).id==='old'?'1':'2').repeat(64)}));
`
  );
  await chmod(executable, 0o755);
  const output = path.join(root, 'build/history-corpus/export');
  await mkdir(path.dirname(output), { recursive: true });
  const commands = [];
  // The orchestration test checks command boundaries with deterministic receipts;
  // native replay and real AVA isolation are covered by their separate tests.
  function execute(command, args, options) {
    commands.push(args);
    assert.equal(command, 'pnpm');
    if (args[0] === 'history:capture') {
      assert.deepEqual(args, ['history:capture', '1.0.0']);
      assert.equal(options.env.TEMPORAL_HISTORY_RUNTIME_ATTESTATION, attestationFile);
      assert.equal(options.env.TEMPORAL_HISTORY_CORPUS_OUTPUT, path.join(output, 'raw'));
      if (failedCapture) return { status: 1 };
      if (emptyCapture) return { status: 0 };
      const history = JSON.stringify({
        id: sameHistory ? 'old' : 'new',
        events: sameHistory ? [] : [{ failure: { stackTrace: `at workflow (${root}/packages/test/a.ts:1:2)` } }],
      });
      const manifest = JSON.stringify({
        schema_version: 1,
        producing_sdk_version: '1.0.0',
        producing_sdk_revision: revision,
        producing_tag: 'v1.0.0',
        source_revision: revision,
        workflow_environment: 'local',
        namespace: 'default',
        workflow_type: 'workflow',
        replay_factory: { module: 'packages/test/src/factory.ts', export: 'make' },
        runtime_artifact: wrongRuntime
          ? publicRuntimeIdentity({
              ...runtime,
              packages: runtime.packages.map((item) => ({ ...item, tarball_sha256: 'b'.repeat(64) })),
            })
          : publicRuntimeIdentity(runtime),
        history_sha256: sha256(history),
      });
      execFileSync(process.execPath, [
        '-e',
        `const fs=require('fs');const d=${JSON.stringify(
          path.join(output, 'raw', '1.0.0', sha256(manifest), sha256(history))
        )};
        fs.mkdirSync(d,{recursive:true});fs.writeFileSync(d+'/manifest.json',${JSON.stringify(manifest)});
        fs.writeFileSync(d+'/history.json',${JSON.stringify(history)});`,
      ]);
    } else {
      const [_, corpus, __, role] = args;
      const reportDirectory = path.join(temporary, 'report-' + commands.length);
      const script = `const fs=require('fs'),path=require('path'),crypto=require('crypto');
        const corpus=${JSON.stringify(corpus)},cases=[];
        const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
        function visit(d){for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);
          if(e.isDirectory())visit(p);else if(e.name==='manifest.json')cases.push({case:path.relative(corpus,d),
          manifest_sha256:hash(fs.readFileSync(p)),history_sha256:hash(fs.readFileSync(path.join(d,'history.json')))});}}
        visit(corpus);fs.mkdirSync(${JSON.stringify(reportDirectory)},{recursive:true});
        fs.writeFileSync(${JSON.stringify(reportDirectory + '/report.json')},JSON.stringify({validation_role:${JSON.stringify(role)},
          runtime_version:'1.0.0',ava_exit_code:0,load_errors:[],attempted:cases.length,validated_cases:cases}));`;
      execFileSync(process.execPath, ['-e', script]);
      writeSync(options.stdio[1], JSON.stringify({ artifacts: reportDirectory }));
      if (tamperStaged && corpus === path.join(output, 'combined')) {
        execFileSync(process.execPath, [
          '-e',
          `const fs=require('fs'),path=require('path');
          const dir=${JSON.stringify(path.join(output, 'update', 'typescript'))};
          const history=fs.readdirSync(dir,{recursive:true}).find(p=>p.endsWith('history.json'));
          fs.appendFileSync(path.join(dir,history),' ');`,
        ]);
      }
    }
    return { status: 0 };
  }
  return {
    root,
    baseline,
    baselineRef,
    attestationFile,
    executable,
    output,
    execute,
    commands,
    comparatorRevision: 'c'.repeat(40),
  };
}

test('release replays each transformation and the combined corpus, and reuses receipts for exact outgoing bytes', async () => {
  const input = await fixture();
  const result = await runRelease(input);
  assert.equal(result.cases, 1);
  assert.deepEqual(
    input.commands.filter((args) => args[0] === 'history:capture'),
    [['history:capture', '1.0.0']]
  );
  assert.deepEqual(
    input.commands.filter((args) => args[0] === 'history:replay').map(([, corpus]) => path.basename(corpus)),
    ['typescript', 'raw', 'sanitized', 'combined']
  );
  const update = JSON.parse(await readFile(path.join(result.update, 'update.json')));
  assert.deepEqual(update.comparator, {
    source_revision: input.comparatorRevision,
    sha256: sha256(await readFile(input.executable)),
  });
  assert.deepEqual(update.replay, [
    { role: 'producing', cases: update.cases },
    { role: 'current', cases: update.cases },
  ]);
  assert.equal(update.noop, false);
  assert.equal((await files(path.join(result.update, 'typescript'), 'manifest.json')).length, 1);
});

test('an entirely deduplicated fresh batch is a no-additions no-op; capture errors remain hard failures', async () => {
  const noop = await fixture({ sameHistory: true });
  const result = await runRelease(noop);
  assert.equal(result.cases, 0);
  assert.equal(JSON.parse(await readFile(path.join(result.update, 'update.json'))).noop, true);
  assert.deepEqual(
    noop.commands.filter((args) => args[0] === 'history:replay').map(([, corpus]) => path.basename(corpus)),
    ['typescript', 'raw']
  );
  const failed = await fixture({ failedCapture: true });
  await assert.rejects(runRelease(failed), /capture-suite failed/);
  const empty = await fixture({ emptyCapture: true });
  await assert.rejects(runRelease(empty), /no replayable histories/);
});

test('refuse to reuse evidence for different tarballs or changed outgoing bytes', async () => {
  await assert.rejects(runRelease(await fixture({ wrongRuntime: true })), /Producing runtime differs/);
  await assert.rejects(runRelease(await fixture({ tamperStaged: true })), /Replayed history bytes changed/);
});
