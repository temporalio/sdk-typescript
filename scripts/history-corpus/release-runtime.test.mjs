import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installRuntime, verifyRuntime } from './release-runtime.mjs';

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ts-artifact-runtime-'));
  const tarballs = path.join(root, 'tarballs');
  await mkdir(tarballs);
  await mkdir(path.join(root, 'contrib'));
  execFileSync('git', ['init', '-q', root]);
  await writeFile(path.join(root, '.gitignore'), 'lib/\nreleases/\n');
  for (const name of ['worker', 'core-bridge']) {
    const directory = path.join(root, 'packages', name);
    await mkdir(directory, { recursive: true });
    const manifest = {
      name: '@temporalio/' + name,
      version: '1.0.0',
      main: name === 'worker' ? 'lib/index.js' : 'index.js',
    };
    await writeFile(path.join(directory, 'package.json'), JSON.stringify(manifest));
    const packed = path.join(root, 'packed-' + name, 'package');
    await mkdir(packed, { recursive: true });
    await writeFile(path.join(packed, 'package.json'), JSON.stringify(manifest));
    if (name === 'worker') {
      await mkdir(path.join(directory, 'lib'));
      await mkdir(path.join(packed, 'lib'));
      await writeFile(path.join(directory, 'lib/index.js'), 'source-build-fallback');
      await writeFile(path.join(packed, 'lib/index.js'), 'exact-release-runtime');
    } else {
      await writeFile(path.join(directory, 'index.js'), 'module.exports = {};');
      await writeFile(path.join(packed, 'index.js'), 'module.exports = {};');
      await mkdir(path.join(packed, 'releases/linux'), { recursive: true });
      await writeFile(path.join(packed, 'releases/linux/index.node'), 'exact-native-artifact');
    }
    execFileSync('tar', ['-czf', path.join(tarballs, name + '.tgz'), '-C', path.dirname(packed), 'package']);
  }
  execFileSync('git', ['add', '.gitignore', 'packages'], { cwd: root });
  return { root, tarballs };
}

test('release outputs replace source builds while tracked roots stay identical; later changes invalidate attestation', async () => {
  const { root, tarballs } = await fixture();
  const attestation = await installRuntime(root, tarballs, '1.0.0');
  assert.equal(await readFile(path.join(root, 'packages/worker/lib/index.js'), 'utf8'), 'exact-release-runtime');
  assert.equal(execFileSync('git', ['diff', '--name-only'], { cwd: root }).toString(), '');
  await verifyRuntime(root, attestation);
  await writeFile(path.join(root, 'packages/worker/lib/index.js'), 'recompiled-source');
  await assert.rejects(verifyRuntime(root, attestation), /Release runtime changed/);
});

test('missing native artifacts, entry points, packages, links and differing tracked entries fail closed', async () => {
  for (const mode of ['missing-native', 'missing-entry', 'missing-package', 'link', 'tracked-entry']) {
    const { root, tarballs } = await fixture();
    if (mode === 'missing-package') await rm(path.join(tarballs, 'worker.tgz'));
    else {
      const name = mode === 'missing-entry' ? 'worker' : 'core-bridge';
      const packed = path.join(root, 'packed-' + name, 'package');
      if (mode === 'missing-native') await rm(path.join(packed, 'releases'), { recursive: true });
      if (mode === 'missing-entry') await rm(path.join(packed, 'lib/index.js'));
      if (mode === 'tracked-entry') await writeFile(path.join(packed, 'index.js'), 'different');
      if (mode === 'link') await symlink('index.js', path.join(packed, 'link.js'));
      execFileSync('tar', ['-czf', path.join(tarballs, name + '.tgz'), '-C', path.dirname(packed), 'package']);
    }
    await assert.rejects(installRuntime(root, tarballs, '1.0.0'), /native|entry|Every publishable|links|root entry/i);
  }
});
