import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'ava';
import { corePath, repoRoot } from '../release/changelog.ts';
import {
  bumpPackageVersions,
  packageJsonsWithVersion,
  rollChangelog,
  unexpectedReleasePaths,
  updateLockfile,
} from '../release/prepare-release.ts';

function fixture(): string {
  const root = mkdtempSync(resolve(tmpdir(), 'sdk-typescript-release-'));
  const files = {
    'package.json': '{"name":"release-fixture","private":true}\n',
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - 'contrib/*'\n  - scripts\n",
    'packages/common/package.json': '{"name":"@temporalio/common","version":"1.24.0"}\n',
    'packages/docs/package.json': '{"name":"@temporalio/docs","private":true}\n',
    'contrib/example/package.json': '{"name":"@temporalio/example","version":"1.24.0"}\n',
    'scripts/package.json': '{"name":"scripts","version":"1.24.0","private":true}\n',
    'CHANGELOG.md': '# Changelog\n\n## [1.24.0] - 2026-09-14\n\n- Previous release.\n',
    'changelog/stabilized/dancing-teapot.md': 'Feature is stable.\nAnother feature is stable.\n',
  };
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(resolve(root, path)), { recursive: true });
    writeFileSync(resolve(root, path), contents);
  }
  mkdirSync(dirname(resolve(root, corePath)), { recursive: true });
  symlinkSync(resolve(repoRoot, corePath), resolve(root, corePath), 'junction');
  return root;
}

test('release preparation updates versions and lockfile, then consumes fragments', (t) => {
  const root = fixture();
  try {
    const history = readFileSync(resolve(root, 'CHANGELOG.md'), 'utf8');
    bumpPackageVersions('1.25.0', packageJsonsWithVersion(root));
    updateLockfile(root);
    const notes = rollChangelog('1.25.0', '2026-10-08', root);
    t.is(notes, '## Notable Changes\n\n### Stabilized\n\n- Feature is stable.\n- Another feature is stable.');
    for (const path of ['packages/common', 'contrib/example']) {
      t.is(JSON.parse(readFileSync(resolve(root, path, 'package.json'), 'utf8')).version, '1.25.0');
    }
    t.is(JSON.parse(readFileSync(resolve(root, 'scripts/package.json'), 'utf8')).version, '1.24.0');
    t.is(JSON.parse(readFileSync(resolve(root, 'packages/docs/package.json'), 'utf8')).version, undefined);
    t.true(existsSync(resolve(root, 'pnpm-lock.yaml')));
    const changelog = readFileSync(resolve(root, 'CHANGELOG.md'), 'utf8');
    t.true(changelog.endsWith(history.slice('# Changelog\n\n'.length)));
    t.regex(
      changelog,
      /## \[1\.25\.0\] - 2026-10-08\n\n### Stabilized\n\n- Feature is stable\.\n- Another feature is stable\./
    );
    t.false(existsSync(resolve(root, 'changelog/stabilized/dancing-teapot.md')));
    writeFileSync(resolve(root, 'changelog/stabilized/late-marshmallow.md'), 'Keep for the next release.\n');
    t.throws(() => rollChangelog('1.25.0', '2026-10-08', root));
    t.is(readFileSync(resolve(root, 'CHANGELOG.md'), 'utf8'), changelog);
    t.true(existsSync(resolve(root, 'changelog/stabilized/late-marshmallow.md')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('changed paths guard accepts only release files', (t) => {
  const allowed = [
    ' M CHANGELOG.md',
    ' M pnpm-lock.yaml',
    ' M packages/common/package.json',
    ' M contrib/example/package.json',
    ' D changelog/added/tap-dancing-teapot.md',
    '',
  ];
  t.deepEqual(unexpectedReleasePaths(allowed.join('\n')), []);
  const rejected = [
    ' M README.md',
    '?? packages/common/notes.md',
    '?? changelog/fixed/late-marshmallow.md',
    ' M changelog/fixed/sleepy-starfruit.md',
    ' D changelog/README.md',
    ' D packages/common/package.json',
    ' M packages/core-bridge/sdk-core',
    ' M scripts/package.json',
    'R  CHANGELOG.md -> HISTORY.md',
  ];
  t.deepEqual(unexpectedReleasePaths(rejected.join('\n')), rejected);
});
