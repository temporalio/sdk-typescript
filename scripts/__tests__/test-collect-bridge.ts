import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'ava';
import { binaryTargets, collectBinaries, missingTargets } from '../release/collect-bridge.ts';

function fixture(): string {
  const root = mkdtempSync(resolve(tmpdir(), 'sdk-typescript-collect-'));
  const files = {
    'artifacts/corebridge-native-linux-x64/x86_64-unknown-linux-gnu/index.node': 'linux',
    'artifacts/corebridge-native-macos-arm/aarch64-apple-darwin/index.node': 'macos',
  };
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(resolve(root, path)), { recursive: true });
    writeFileSync(resolve(root, path), contents);
  }
  return root;
}

test('bridge binaries are collected from downloaded artifacts', (t) => {
  const root = fixture();
  const releases = resolve(root, 'releases');
  try {
    collectBinaries(resolve(root, 'artifacts'), releases);
    t.deepEqual(binaryTargets(releases), ['aarch64-apple-darwin', 'x86_64-unknown-linux-gnu']);
    t.is(readFileSync(resolve(releases, 'x86_64-unknown-linux-gnu/index.node'), 'utf8'), 'linux');

    writeFileSync(resolve(root, 'artifacts/index.node'), 'stray');
    t.throws(() => collectBinaries(resolve(root, 'artifacts'), releases), { message: /known target/ });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('targets shipped by releases without a binary are reported missing', (t) => {
  const root = fixture();
  const releases = resolve(root, 'releases');
  try {
    collectBinaries(resolve(root, 'artifacts'), releases);
    t.deepEqual(missingTargets(releases), [
      'aarch64-unknown-linux-gnu',
      'x86_64-apple-darwin',
      'x86_64-pc-windows-msvc',
    ]);

    for (const target of ['aarch64-unknown-linux-gnu', 'x86_64-apple-darwin', 'x86_64-pc-windows-msvc']) {
      mkdirSync(resolve(releases, target), { recursive: true });
      writeFileSync(resolve(releases, target, 'index.node'), target);
    }
    t.deepEqual(missingTargets(releases), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
