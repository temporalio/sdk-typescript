import { readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import test from 'ava';
import { repoRoot } from '../release/changelog.ts';
import { stageDecision } from '../release/publish-packages.ts';
import { distTagFor, isReleaseVersion } from '../release/version.ts';

test('a version npm already lists is left alone', (t) => {
  t.is(stageDecision(['1.27.0', '1.28.0'], [], '1.28.0'), 'published');
  t.is(stageDecision(['1.28.0'], ['1.28.0'], '1.28.0'), 'published');
});

test('a staged version is not staged again, because npm view does not list it', (t) => {
  t.is(stageDecision(['1.27.0'], ['1.28.0'], '1.28.0'), 'already-staged');
  t.is(stageDecision(undefined, ['1.28.0'], '1.28.0'), 'already-staged');
});

test('a package that has never been published is created with the stage token', (t) => {
  t.is(stageDecision(undefined, [], '1.28.0'), 'stage-new');
});

test('an existing package is staged with the trusted publisher', (t) => {
  t.is(stageDecision(['1.27.0'], [], '1.28.0'), 'stage-existing');
});

test('release versions are X.Y.Z or X.Y.Z-rc.N, and nothing else', (t) => {
  for (const version of ['1.28.0', '1.27.1', '10.0.0', '1.28.0-rc.1', '1.27.1-rc.12']) {
    t.true(isReleaseVersion(version), version);
  }
  for (const version of [
    'v1.28.0',
    '1.28',
    '01.28.0',
    '1.28.0-beta.1',
    '1.28.0-alpha.1',
    '1.28.0-rc',
    '1.28.0-rc.01',
    '1.28.0-rc.0a',
    '1.28.0+build.1',
    '1.28.0 ',
  ]) {
    t.false(isReleaseVersion(version), version);
  }
});

test('an rc is tagged rc, and a stable version is tagged latest', (t) => {
  t.is(distTagFor('1.28.0-rc.1'), 'rc');
  t.is(distTagFor('1.28.0'), 'latest');
});

// The stage job runs publish-packages.ts with no node_modules. Everything it loads, directly or
// through relative imports, must be a Node built-in or a file in this repository.
test('the stage path imports only Node built-ins and its own files', (t) => {
  const pending = ['scripts/release/publish-packages.ts'];
  const visited = new Set<string>();
  const bare: string[] = [];
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    const source = readFileSync(resolve(repoRoot, file), 'utf8');
    for (const [, specifier] of source.matchAll(
      /^\s*(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?'([^']+)'/gm
    )) {
      if (specifier.startsWith('node:')) continue;
      if (specifier.startsWith('.')) {
        pending.push(
          relative(repoRoot, resolve(repoRoot, dirname(file), specifier))
            .split(sep)
            .join('/')
        );
        continue;
      }
      bare.push(`${file} imports ${specifier}`);
    }
  }
  t.deepEqual(bare, []);
  t.true(visited.has('scripts/release/version.ts'));
  t.true(visited.has('scripts/utils.ts'));
});
