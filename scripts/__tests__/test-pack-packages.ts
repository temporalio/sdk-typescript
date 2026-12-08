import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'ava';
import { repoRoot } from '../release/changelog.ts';
import { checkVersions, publishablePackages } from '../release/pack-packages.ts';

function fixture(): string {
  const root = mkdtempSync(resolve(tmpdir(), 'sdk-typescript-pack-'));
  const files = {
    'packages/common/package.json': '{"name":"@temporalio/common","version":"1.25.0"}\n',
    'packages/meta/package.json': '{"name":"temporalio","version":"1.24.0","private":true}\n',
    'packages/docs/package.json': '{"private":true}\n',
    'contrib/example/package.json': '{"name":"@temporalio/example","version":"1.25.0"}\n',
    'scripts/package.json': '{"name":"scripts","version":"1.24.0"}\n',
  };
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(resolve(root, path)), { recursive: true });
    writeFileSync(resolve(root, path), contents);
  }
  return root;
}

test('publishable packages are the named, non-private ones, all at the same version', (t) => {
  const root = fixture();
  try {
    const packages = publishablePackages(root);
    t.deepEqual(packages.map(({ name }) => name).sort(), ['@temporalio/common', '@temporalio/example']);
    checkVersions(packages);
    checkVersions(packages, '1.25.0');
    t.throws(() => checkVersions(packages, '1.25.1'), { message: /@temporalio\/common is at 1\.25\.0/ });

    writeFileSync(resolve(root, 'contrib/example/package.json'), '{"name":"@temporalio/example"}\n');
    t.throws(() => checkVersions(publishablePackages(root)), { message: /@temporalio\/example is at no version/ });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A new scoped package that omits this publishes as restricted, and nobody can install it.
test('every publishable package in the repository publishes as public', (t) => {
  const restricted = publishablePackages(repoRoot)
    .filter(
      ({ dir }) => JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8')).publishConfig?.access !== 'public'
    )
    .map(({ name }) => name);
  t.deepEqual(restricted, []);
});
