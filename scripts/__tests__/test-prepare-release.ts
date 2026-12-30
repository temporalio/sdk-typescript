import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'ava';
import { corePath, repoRoot } from '../release/changelog.ts';
import {
  bumpPackageVersions,
  packageJsonsWithVersion,
  parseVersion,
  releaseProblems,
  rollChangelog,
  unexpectedReleasePaths,
  updateLockfile,
  type ReleaseCheck,
} from '../release/prepare-release.ts';

function fixture(): string {
  const root = mkdtempSync(resolve(tmpdir(), 'sdk-typescript-release-'));
  const files = {
    'package.json': '{"name":"release-fixture","private":true}\n',
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - 'contrib/*'\n  - scripts\n",
    'packages/common/package.json': '{"name":"@temporalio/common","version":"1.24.0"}\n',
    'packages/core-bridge/releases/aarch64-apple-darwin/package.json':
      '{"name":"@temporalio/core-bridge-darwin-arm64","version":"1.24.0"}\n',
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
    for (const path of ['packages/common', 'contrib/example', 'packages/core-bridge/releases/aarch64-apple-darwin']) {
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

function check(overrides: Partial<ReleaseCheck> & Pick<ReleaseCheck, 'version'>): string[] {
  return releaseProblems({
    branch: 'main',
    branchVersion: '1.27.5',
    releaseBranchExists: false,
    published: ['1.27.4', '1.27.5'],
    tags: [],
    ...overrides,
  });
}

test('preparation accepts the next minor or the next patch, and an rc of either', (t) => {
  t.deepEqual(check({ version: '1.28.0' }), []);
  t.deepEqual(check({ version: '1.28.0-rc.1' }), []);
  t.deepEqual(check({ version: '1.28.0-rc.2', published: ['1.27.5', '1.28.0-rc.1'] }), []);
  t.deepEqual(check({ version: '1.27.6' }), []);
  t.deepEqual(check({ version: '1.27.6-rc.1' }), []);
  t.deepEqual(
    check({
      version: '1.27.6-rc.2',
      published: ['1.27.5', '1.27.6-rc.1'],
      branch: 'releases/1.27.x',
      releaseBranchExists: true,
    }),
    []
  );
});

test('preparation refuses a skipped number, another prerelease, and the wrong branch', (t) => {
  t.deepEqual(check({ version: '1.29.0' }), ['1.29.0 is not the next minor (1.28.0)']);
  t.deepEqual(check({ version: '1.27.7' }), [
    '1.27.7 is not the next minor (1.28.0) or the next patch of 1.27 (1.27.6)',
  ]);
  t.deepEqual(check({ version: '1.28.0-rc.2' }), ['Expected 1.28.0-rc.1, not 1.28.0-rc.2']);
  t.throws(() => parseVersion('1.28.0-beta.1'), { message: /next minor or patch/ });
  t.throws(() => parseVersion('1.28.0-alpha.1'), { message: /next minor or patch/ });

  t.deepEqual(check({ version: '1.28.0', releaseBranchExists: true }), [
    'Prepare 1.28.0 from releases/1.28.x; that branch already exists',
  ]);
  t.deepEqual(
    check({
      version: '1.28.0',
      branch: 'releases/1.28.x',
      branchVersion: '1.28.0-rc.1',
      releaseBranchExists: true,
    }),
    []
  );
  t.deepEqual(check({ version: '1.28.0', branch: 'releases/1.27.x' }), [
    'Prepare 1.28.0 from main, not releases/1.27.x',
  ]);
  t.deepEqual(check({ version: '1.28.0', branch: 'main', branchVersion: '1.26.3' }), [
    'Minor 1.28.0 does not continue the 1.27 line this branch carries (1.26)',
  ]);
});

test('a patch stays on the minor its branch carries', (t) => {
  t.deepEqual(check({ version: '1.27.6', releaseBranchExists: true }), [
    'Prepare 1.27.6 from releases/1.27.x; that branch already exists',
  ]);
  t.deepEqual(check({ version: '1.27.6', branch: 'releases/1.27.x', releaseBranchExists: true }), []);
  t.deepEqual(check({ version: '1.27.6', branchVersion: '1.28.0' }), [
    'Patch 1.27.6 does not belong on a branch that carries 1.28',
  ]);
  t.deepEqual(
    check({
      version: '1.26.4',
      branch: 'releases/1.26.x',
      branchVersion: '1.26.3',
      releaseBranchExists: true,
      published: ['1.26.3', '1.27.5'],
    }),
    []
  );
  t.deepEqual(
    check({
      version: '1.26.4',
      branch: 'main',
      branchVersion: '1.27.5',
      releaseBranchExists: true,
      published: ['1.26.3', '1.27.5'],
    }),
    [
      'Prepare 1.26.4 from releases/1.26.x; that branch already exists',
      'Patch 1.26.4 does not belong on a branch that carries 1.27',
    ]
  );
});

test('force bypasses only an already published version and an existing tag', (t) => {
  const published = ['1.27.5', '1.28.0'];
  t.deepEqual(check({ version: '1.28.0', published, branchVersion: '1.28.0' }), ['1.28.0 is already published']);
  t.deepEqual(check({ version: '1.28.0', published, branchVersion: '1.28.0', tags: ['v1.28.0'] }), [
    '1.28.0 is already published',
    'Tag v1.28.0 already exists',
  ]);
  t.deepEqual(check({ version: '1.28.0', published, branchVersion: '1.28.0', tags: ['v1.28.0'], force: true }), []);
  t.deepEqual(check({ version: '1.29.0', force: true }), ['1.29.0 is not the next minor (1.28.0)']);
  t.deepEqual(check({ version: '1.28.0-rc.2', force: true }), ['Expected 1.28.0-rc.1, not 1.28.0-rc.2']);
  t.deepEqual(check({ version: '1.28.0-rc.1', published: ['1.27.5', '1.28.0-rc.1'] }), [
    '1.28.0-rc.1 is already published',
  ]);
  t.deepEqual(check({ version: '1.28.0-rc.1', published: ['1.27.5', '1.28.0-rc.1'], force: true }), []);
});

test('changed paths guard accepts only release files', (t) => {
  const allowed = [
    ' M CHANGELOG.md',
    ' M pnpm-lock.yaml',
    ' M packages/common/package.json',
    ' M packages/core-bridge/releases/aarch64-apple-darwin/package.json',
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
