import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, readdir, mkdtemp, rm, cp } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { files, sha256 } from './protocol.mjs';

export async function verifyRuntime(root, attestation) {
  assert.equal(attestation.kind, 'release-tarballs');
  for (const item of attestation.outputs) {
    assert.match(item.file, /^(?:packages|contrib)\/[^/]+\/(?:lib|releases|protos)\//);
    assert(!item.file.split('/').includes('..'));
    assert.equal(
      sha256(await readFile(path.join(root, item.file))),
      item.sha256,
      `Release runtime changed: ${item.file}`
    );
  }
  assert(attestation.outputs.length && attestation.packages.some((item) => item.name === '@temporalio/worker'));
  assert(attestation.packages.some((item) => item.name === '@temporalio/core-bridge'));
  assert(
    attestation.outputs.some((item) => /^packages\/core-bridge\/releases\/.+\.node$/.test(item.file)),
    'Release tarballs must supply the native bridge; source-build fallback is forbidden'
  );
}

/** Replace generated outputs only; tracked SDK sources, manifests and locks stay original. */
export async function installRuntime(root, tarballs, version) {
  const packages = new Map();
  for (const parent of ['packages', 'contrib'])
    for (const directory of await readdir(path.join(root, parent))) {
      let manifest;
      try {
        manifest = JSON.parse(await readFile(path.join(root, parent, directory, 'package.json')));
      } catch {
        continue;
      }
      if (manifest.name && !manifest.private)
        packages.set(manifest.name, { manifest, directory: `${parent}/${directory}` });
    }
  const attestation = { kind: 'release-tarballs', version, packages: [], outputs: [] };
  const seen = new Set();
  for (const name of (await readdir(tarballs)).filter((name) => name.endsWith('.tgz')).sort()) {
    const archive = path.join(tarballs, name);
    const listing = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n');
    assert(
      listing.every((file) => /^package\/[^\\]*$/.test(file) && !file.split('/').includes('..')),
      'Unsafe release archive path'
    );
    const types = execFileSync('tar', ['-tvzf', archive], { encoding: 'utf8' }).trim().split('\n');
    assert(
      types.every((line) => /^[d-]/.test(line)),
      'Release archives may not contain links or special files'
    );
    const manifest = JSON.parse(execFileSync('tar', ['-xOf', archive, 'package/package.json']));
    const item = packages.get(manifest.name);
    assert(item && !seen.has(manifest.name), `Unknown or duplicate release package: ${manifest.name}`);
    assert.equal(manifest.version, version);
    assert.equal(item.manifest.version, version);
    if (manifest.main)
      assert(
        listing.includes('package/' + manifest.main.replace(/^\.\//, '')),
        `Missing shipped runtime entry: ${manifest.name}`
      );
    if (manifest.name === '@temporalio/core-bridge')
      assert(
        listing.some((file) => /^package\/releases\/.+\.node$/.test(file)),
        'Missing shipped native bridge'
      );
    for (const field of ['main', 'exports', 'browser'])
      assert.deepEqual(
        manifest[field],
        item.manifest[field],
        `Release runtime entry points differ: ${manifest.name}:${field}`
      );
    seen.add(manifest.name);
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'ts-release-runtime-'));
    try {
      execFileSync('tar', ['-xzf', archive, '-C', temporary]);
      for (const generated of ['lib', 'releases', 'protos']) {
        const source = path.join(temporary, 'package', generated);
        let entries;
        try {
          entries = await readdir(source);
        } catch {
          continue;
        }
        assert(entries.length);
        const destination = path.join(root, item.directory, generated);
        const tracked = execFileSync('git', ['ls-files', '-z', '--', item.directory + '/' + generated], { cwd: root })
          .toString()
          .split('\0')
          .filter(Boolean);
        for (const file of tracked)
          assert.deepEqual(
            await readFile(path.join(root, file)),
            await readFile(path.join(source, path.relative(destination, path.join(root, file)))),
            `Release output would change tracked source: ${file}`
          );
        await rm(destination, { recursive: true, force: true });
        await cp(source, destination, { recursive: true });
        for (const file of await files(destination, ''))
          attestation.outputs.push({
            file: path.relative(root, file).split(path.sep).join('/'),
            sha256: sha256(await readFile(file)),
          });
      }
      // Root entry points are tracked source. A differing shipped entry cannot
      // silently replace them and invalidate capture's source identity guard.
      for (const file of await readdir(path.join(temporary, 'package'))) {
        if (!/\.(?:js|cjs|mjs)$/.test(file)) continue;
        assert.deepEqual(
          await readFile(path.join(root, item.directory, file)),
          await readFile(path.join(temporary, 'package', file)),
          `Shipped root entry differs: ${manifest.name}/${file}`
        );
      }
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
    attestation.packages.push({ name: manifest.name, version, tarball_sha256: sha256(await readFile(archive)) });
  }
  assert.equal(seen.size, packages.size, 'Every publishable workspace package needs its exact release tarball');
  await verifyRuntime(root, attestation);
  return attestation;
}

export function publicRuntimeIdentity(attestation) {
  return { kind: attestation.kind, version: attestation.version, packages: attestation.packages };
}
