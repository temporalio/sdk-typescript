import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'ava';
import { corePath, repoRoot } from '../release/changelog.ts';
import { changelogSectionProblem, mismatchedPackageVersions, releaseBranchProblem } from '../release/check-release.ts';

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(resolve(tmpdir(), 'sdk-typescript-check-release-'));
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(resolve(root, path)), { recursive: true });
    writeFileSync(resolve(root, path), contents);
  }
  mkdirSync(dirname(resolve(root, corePath)), { recursive: true });
  symlinkSync(resolve(repoRoot, corePath), resolve(root, corePath), 'junction');
  return root;
}

test('package version check reports every versioned package not at the version', (t) => {
  const root = fixture({
    'packages/client/package.json': '{"name":"@temporalio/client","version":"1.25.0"}\n',
    'packages/common/package.json': '{"name":"@temporalio/common","version":"1.24.0"}\n',
    'packages/docs/package.json': '{"name":"@temporalio/docs","private":true}\n',
    'contrib/example/package.json': '{"name":"@temporalio/example","version":"0.0.1"}\n',
    'scripts/package.json': '{"name":"scripts","version":"1.24.0","private":true}\n',
  });
  try {
    t.deepEqual(mismatchedPackageVersions('1.25.0', root), [
      'contrib/example/package.json 0.0.1',
      'packages/common/package.json 1.24.0',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('changelog check requires a section with at least one entry', (t) => {
  const root = fixture({
    'CHANGELOG.md':
      '# Changelog\n\n## [1.25.0] - 2026-10-08\n\n### Fixed\n\n- A fix.\n\n## [1.24.0] - 2026-09-14\n\n## [1.23.0] - 2026-08-01\n\n- Older.\n',
  });
  try {
    t.is(changelogSectionProblem('1.25.0', root), undefined);
    t.regex(changelogSectionProblem('1.24.0', root) ?? '', /section for 1\.24\.0 is empty/);
    t.regex(changelogSectionProblem('1.26.0', root) ?? '', /Cannot read the changelog section for 1\.26\.0/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('branch check accepts main and the matching release branch only', (t) => {
  t.is(releaseBranchProblem('1.25.1', 'main'), undefined);
  t.is(releaseBranchProblem('1.25.1', 'releases/1.25.x'), undefined);
  t.is(releaseBranchProblem('1.25.0-rc.1', 'releases/1.25.x'), undefined);
  t.regex(
    releaseBranchProblem('1.25.1', 'releases/1.24.x') ?? '',
    /main or releases\/1\.25\.x, not releases\/1\.24\.x/
  );
  t.regex(releaseBranchProblem('1.25.1', 'release-1.25.1-bump') ?? '', /not release-1\.25\.1-bump/);
  t.regex(releaseBranchProblem('1.25.1', '') ?? '', /not a detached HEAD/);
});
