import { mkdtempSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { SpawnSyncOptions } from 'node:child_process';
import semver from 'semver';
import { pathToFileURL } from 'node:url';
import { tarballsIn } from './pack-packages.ts';
import { parseVersion } from './prepare-release.ts';
import { ChildProcessError, run } from '../utils.ts';

const repoRoot = resolve(import.meta.dirname, '../..');
const attempts = 3;

function main(): void {
  const tarballDir = parseArguments();
  const tarballs = tarballsIn(tarballDir);
  if (tarballs.length === 0) throw new Error(`No tarballs in ${tarballDir}`);

  const waiting: string[] = [];
  for (const tarball of tarballs) {
    const staged = publishTarball(tarball);
    if (staged) waiting.push(staged);
  }

  const installable = waiting.length === 0;
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `staged=${installable ? 'false' : 'true'}\n`);
  }
  if (!installable) {
    console.log(
      `::warning::Staged ${waiting.join(', ')}. Approve each version on npm with 2FA, then re-run this workflow. A staged version cannot be installed, so the smoke test runs only after approval.`
    );
  }
}

////////////////////////////////////////////////////////////////////////////////////////////////////

const help = `Usage: pnpm release:publish --tarball-dir <dir>

Stage each tarball that is not already on npm. A maintainer approves the staged
version with 2FA before anyone can install it. A stable version is tagged latest
and an rc version is tagged rc. Retries each stage ${attempts} times.

A package that already exists is staged with the trusted publisher. A package
npm does not know yet is created with NPM_STAGE_TOKEN, a stage-only granular
token. npm view does not list a staged version; a rerun checks npm stage list.

Options:
  --tarball-dir <dir>  Directory of package tarballs
  -h, --help           Show this help
`;

function parseArguments(args = process.argv.slice(2)): string {
  try {
    const { values } = parseArgs({
      args,
      options: {
        'tarball-dir': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (values.help) {
      console.log(help);
      process.exit(0);
    }
    if (!values['tarball-dir']) throw new Error('Expected --tarball-dir; see --help');
    return resolve(values['tarball-dir']);
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    process.exit(1);
  }
}

////////////////////////////////////////////////////////////////////////////////////////////////////

/** What to do with a tarball, given the versions npm already shows and the versions waiting for approval. */
export function stageDecision(
  published: readonly string[] | undefined,
  staged: readonly string[],
  version: string
): 'published' | 'already-staged' | 'stage-new' | 'stage-existing' {
  if (published?.includes(version)) return 'published';
  if (staged.includes(version)) return 'already-staged';
  // `npm view` 404s for a package that has never been published. A trusted publisher cannot create it.
  if (published === undefined) return 'stage-new';
  return 'stage-existing';
}

/** Stages the tarball when it is not already published. Returns `name@version` when it is waiting for approval. */
function publishTarball(tarball: string): string | undefined {
  const manifest = JSON.parse(run`tar -xOf ${tarball} package/package.json`) as { name: string; version: string };
  const { name, version } = manifest;
  const tag = distTag(parseVersion(version));
  const published = publishedVersions(name);
  if (published?.includes(version)) {
    console.log(`${name}@${version} is already published`);
    return;
  }
  const decision = stageDecision(published, stagedVersions(name), version);
  if (decision === 'already-staged') {
    console.log(`${name}@${version} is already staged`);
    return `${name}@${version}`;
  }

  const stage =
    decision === 'stage-new' ? npmWithStageToken({ stdio: 'inherit' }) : npm({ cwd: repoRoot, stdio: 'inherit' });
  for (let attempt = 1; ; attempt++) {
    try {
      stage`stage publish ${tarball} --provenance --tag ${tag}`;
      console.log(`Staged ${name}@${version} with tag ${tag}`);
      return `${name}@${version}`;
    } catch (error) {
      if (attempt >= attempts) throw error;
      console.warn(`Staging ${name}@${version} failed (${attempt}/${attempts}); retrying`);
      run`sleep 10`;
    }
  }
}

/** `latest` for a stable version, otherwise `rc`. */
function distTag(version: semver.SemVer): string {
  return version.prerelease.length === 0 ? 'latest' : 'rc';
}

/** npm on PATH. Windows invokes `npm.cmd`. */
function npm(options: SpawnSyncOptions = {}) {
  return run({ ...options, command: process.platform === 'win32' ? 'npm.cmd' : 'npm' });
}

/**
 * npm authenticated with `NPM_STAGE_TOKEN`. A short-lived trusted-publisher token can stage an
 * existing package, and it cannot create a package or run `npm stage list`.
 */
function npmWithStageToken(options: SpawnSyncOptions = {}) {
  const token = process.env.NPM_STAGE_TOKEN;
  if (!token) {
    throw new Error(
      'NPM_STAGE_TOKEN is required to list staged versions and to create a package that has never been published'
    );
  }
  const userconfig = join(mkdtempSync(join(tmpdir(), 'npm-stage-')), 'npmrc');
  writeFileSync(userconfig, `//registry.npmjs.org/:_authToken=${token}\n`, { mode: 0o600 });
  return npm({ ...options, env: { ...process.env, NPM_CONFIG_USERCONFIG: userconfig } });
}

/** Versions of `name` on the registry, or `undefined` when the package does not exist. */
function publishedVersions(name: string): string[] | undefined {
  try {
    const versions = JSON.parse(npm({ cwd: repoRoot, stdio: 'pipe' })`view ${name} versions --json`) as unknown;
    if (typeof versions === 'string') return [versions];
    if (Array.isArray(versions) && versions.every((version) => typeof version === 'string')) return versions;
    throw new Error(`Unexpected npm view output for ${name}`);
  } catch (error) {
    if (error instanceof ChildProcessError && error.stderr.includes('E404')) return undefined;
    throw error;
  }
}

/** Versions of `name` waiting for approval. `npm view` does not list them. */
function stagedVersions(name: string): string[] {
  const items = JSON.parse(npmWithStageToken({ cwd: repoRoot, stdio: 'pipe' })`stage list ${name} --json`) as unknown;
  if (!Array.isArray(items)) throw new Error(`Unexpected npm stage list output for ${name}`);
  return items.flatMap((item) => {
    if (typeof item !== 'object' || item === null || !('version' in item)) return [];
    return typeof item.version === 'string' ? [item.version] : [];
  });
}

////////////////////////////////////////////////////////////////////////////////////////////////////

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
