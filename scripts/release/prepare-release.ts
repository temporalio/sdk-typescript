import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { globSync } from 'glob';
import semver from 'semver';
import { changelogToolFor } from './changelog.ts';
import { pnpm, run } from '../utils.ts';

const repoRoot = resolve(import.meta.dirname, '../..');
const git = run({ cwd: repoRoot, command: 'git' });
const gh = run({ cwd: repoRoot, command: 'gh' });

function main(): void {
  const { version, date, openPr, force } = parseArguments();
  const failure = assessCurrentCheckout(version, force);
  if (failure) throw new Error(failure);

  const packageJsons = packageJsonsWithVersion(repoRoot);

  const pullRequest = openPr ? planPullRequest(version) : undefined;
  if (pullRequest && packageJsons.every(({ json }) => json.version === version)) {
    console.log(`Packages are already at ${version}; nothing to do`);
    return;
  }

  try {
    bumpPackageVersions(version, packageJsons);
    updateLockfile();
    const changelogNotes = rollChangelog(version, date);

    if (pullRequest) {
      openPullRequest({ ...pullRequest, body: changelogNotes });
    }
  } catch (error) {
    console.warn('Warning: release preparation failed and the working copy is left in an unstable state');
    throw error;
  }
}

////////////////////////////////////////////////////////////////////////////////////////////////////

const help = `Usage: pnpm release:prepare <version> [options]

Update package versions, the lockfile, and the changelog for a release.

The version is the next minor (1.28.0), the next patch of one minor line (1.27.1), or an -rc of either
(1.28.0-rc.1, 1.27.1-rc.2). The kind is deduced from that number. A skipped number is refused.
main is refused once releases/X.Y.x exists. A patch must be prepared from the minor line the
checkout already carries.

Options:
  --date <YYYY-MM-DD>  Release date (default: today, UTC)
  --open-pr            Also commit the changes on release-<version>-bump, push that branch,
                       open or update a pull request, then check out the original branch.
                       Must run from a clean main or releases/X.Y.x checkout that matches its upstream.
  --force              Continue when this version is already published or its tag already exists.
                       Does not bypass a skipped number or a branch that cannot carry this release.
  -h, --help           Show this help
`;

function parseArguments(args = process.argv.slice(2)) {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        date: { type: 'string' },
        'open-pr': { type: 'boolean' },
        force: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (values.help) {
      console.log(help);
      process.exit(0);
    }
    if (positionals.length !== 1) throw new Error('Expected one release version; see --help');

    const [version] = positionals;
    parseVersion(version);
    return {
      version,
      date: parseDate(values.date ?? new Date().toISOString().slice(0, 10)),
      openPr: values['open-pr'] ?? false,
      force: values.force ?? false,
    };
  } catch (e) {
    console.error(`Error: ${(e as Error).message}`);
    process.exit(1);
  }
}

export function parseVersion(version: string): semver.SemVer {
  const parsed = semver.parse(version);
  const [id, n] = parsed?.prerelease ?? [];
  const release =
    parsed !== null &&
    parsed.version === version &&
    parsed.build.length === 0 &&
    (parsed.prerelease.length === 0 || (parsed.prerelease.length === 2 && id === 'rc' && typeof n === 'number'));
  if (!parsed || !release) {
    throw new Error('Expected the next minor or patch, or an rc of one, such as 1.28.0 or 1.27.1-rc.1');
  }
  return parsed;
}

function parseDate(date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(date).toISOString().slice(0, 10) !== date) {
    throw new Error('Expected a release date in YYYY-MM-DD format');
  }
  return date;
}

////////////////////////////////////////////////////////////////////////////////////////////////////
// Which versions this branch may prepare
////////////////////////////////////////////////////////////////////////////////////////////////////

export interface ReleaseCheck {
  /** Target version. A minor, a patch, or an `-rc` of either. */
  readonly version: string;
  /** Branch the checkout is on. Empty when HEAD is detached. */
  readonly branch: string;
  /** Version declared by packages/common on that branch. */
  readonly branchVersion: string;
  /** True when `releases/X.Y.x` for the target version already exists on the remote. */
  readonly releaseBranchExists: boolean;
  /** Versions already on npm, as `npm view` reports them. */
  readonly published: readonly string[];
  /** Tag names that already exist, including the `v` prefix. */
  readonly tags: readonly string[];
  /** Bypass only the already-published and tag-exists checks. */
  readonly force?: boolean;
}

/**
 * Reasons `version` cannot be prepared from this branch. Empty when it can.
 *
 * The previous release is the latest stable version on npm, ignoring `version` itself so that a
 * rerun of the version that was just published is still the next number. `--force` skips only an
 * already published version and an existing tag. A skipped minor, patch, or rc number is refused
 * either way.
 */
export function releaseProblems(check: ReleaseCheck): string[] {
  const parsed = parseVersion(check.version);
  const base = semver.parse(`${parsed.major}.${parsed.minor}.${parsed.patch}`);
  if (!base) throw new Error(`Expected a release version, not ${check.version}`);

  const stables = check.published
    .map((version) => semver.parse(version))
    .filter((version): version is semver.SemVer => version !== null && version.prerelease.length === 0)
    .filter((version) => version.version !== base.version);
  const latest = maxVersion(stables);
  if (!latest) return ['No published release to continue from'];

  const nextMinor = semver.parse(`${latest.major}.${latest.minor + 1}.0`);
  const onLine = stables.filter((version) => version.major === base.major && version.minor === base.minor);
  const latestOnLine = maxVersion(onLine);
  const nextPatch = latestOnLine
    ? semver.parse(`${latestOnLine.major}.${latestOnLine.minor}.${latestOnLine.patch + 1}`)
    : undefined;
  if (!nextMinor) throw new Error(`Cannot number the minor after ${latest.version}`);

  const kind = semver.eq(base, nextMinor) ? 'minor' : nextPatch && semver.eq(base, nextPatch) ? 'patch' : undefined;
  if (!kind) {
    const patch = nextPatch ? ` or the next patch of ${base.major}.${base.minor} (${nextPatch.version})` : '';
    return [`${base.version} is not the next minor (${nextMinor.version})${patch}`];
  }

  const problems: string[] = [];
  if (parsed.prerelease.length > 0) {
    const rc = parsed.prerelease[1];
    const publishedRcs = check.published
      .map((version) => semver.parse(version))
      .filter(
        (version): version is semver.SemVer =>
          version !== null &&
          version.version !== parsed.version &&
          version.major === base.major &&
          version.minor === base.minor &&
          version.patch === base.patch &&
          version.prerelease[0] === 'rc' &&
          typeof version.prerelease[1] === 'number'
      );
    const nextRc = publishedRcs.reduce((max, version) => Math.max(max, version.prerelease[1] as number), 0) + 1;
    if (rc !== nextRc) problems.push(`Expected ${base.version}-rc.${nextRc}, not ${parsed.version}`);
  }

  const carried = semver.parse(check.branchVersion);
  if (!carried) {
    problems.push(`This branch carries ${check.branchVersion}, which is not a version`);
    return problems;
  }

  const line = releaseBranchFor(check.version);
  const where = check.branch || 'a detached HEAD';
  if (check.releaseBranchExists && check.branch === 'main') {
    problems.push(`Prepare ${check.version} from ${line}; that branch already exists`);
  } else if (kind === 'minor' && check.releaseBranchExists && check.branch !== line) {
    problems.push(`Prepare ${check.version} from ${line}, not ${where}`);
  } else if (kind === 'minor' && !check.releaseBranchExists && check.branch !== 'main') {
    problems.push(`Prepare ${check.version} from main, not ${where}`);
  } else if (kind === 'patch' && check.branch !== 'main' && check.branch !== line) {
    problems.push(`Prepare ${check.version} from main or ${line}, not ${where}`);
  }

  if (kind === 'patch' && (carried.major !== parsed.major || carried.minor !== parsed.minor)) {
    problems.push(`Patch ${check.version} does not belong on a branch that carries ${carried.major}.${carried.minor}`);
  }
  if (kind === 'minor') {
    const continuesPrevious = carried.major === latest.major && carried.minor === latest.minor;
    const continuesTarget = carried.major === parsed.major && carried.minor === parsed.minor;
    if (!continuesPrevious && !continuesTarget) {
      problems.push(
        `Minor ${check.version} does not continue the ${latest.major}.${latest.minor} line this branch carries (${carried.major}.${carried.minor})`
      );
    }
  }

  if (!check.force && check.published.includes(check.version)) problems.push(`${check.version} is already published`);
  if (!check.force && check.tags.includes(`v${check.version}`)) problems.push(`Tag v${check.version} already exists`);
  return problems;
}

function maxVersion(versions: semver.SemVer[]): semver.SemVer | undefined {
  return versions.reduce<semver.SemVer | undefined>(
    (max, version) => (!max || semver.gt(version, max) ? version : max),
    undefined
  );
}

/** Asks npm and the remote whether `version` may be prepared from this checkout. */
function assessCurrentCheckout(version: string, force: boolean): string | undefined {
  const branch = git`branch --show-current`;
  const remote = branch ? trackingRemote(branch) : 'origin';
  const problems = releaseProblems({
    version,
    branch,
    branchVersion: commonPackageVersion(),
    releaseBranchExists: remoteRefExists(remote, `refs/heads/${releaseBranchFor(version)}`),
    published: npmVersions('@temporalio/common'),
    tags: remoteTagNames(remote, version),
    force,
  });
  return problems.length > 0 ? problems.join('\n') : undefined;
}

function commonPackageVersion(): string {
  const path = resolve(repoRoot, 'packages/common/package.json');
  const { version } = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown };
  if (typeof version !== 'string') throw new Error('packages/common/package.json has no version');
  return version;
}

function trackingRemote(branch: string): string {
  return git`for-each-ref --format=%(upstream:remotename) refs/heads/${branch}` || 'origin';
}

function remoteRefExists(remote: string, ref: string): boolean {
  return git`ls-remote ${remote} ${ref}` !== '';
}

function remoteTagNames(remote: string, version: string): string[] {
  const tag = `v${version}`;
  return git`ls-remote --tags ${remote} refs/tags/${tag}` ? [tag] : [];
}

function npmVersions(name: string): string[] {
  const npm = run({ cwd: repoRoot, command: 'npm' });
  const versions = JSON.parse(npm`view ${name} versions --json`) as unknown;
  if (typeof versions === 'string') return [versions];
  if (Array.isArray(versions) && versions.every((version) => typeof version === 'string')) return versions;
  throw new Error(`Unexpected npm view output for ${name}`);
}

////////////////////////////////////////////////////////////////////////////////////////////////////
// Package.json management
////////////////////////////////////////////////////////////////////////////////////////////////////

interface PackageJson {
  readonly path: string;
  readonly json: { version: string; [key: string]: unknown };
}

/**
 * List all "package.json" files under "packages/" and "contrib/" that declare a version.
 */
export function packageJsonsWithVersion(root: string): PackageJson[] {
  const packageJsons: PackageJson[] = [];
  for (const path of globSync('{packages,contrib}/*/package.json', { cwd: root, absolute: true })) {
    const json = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof json.version === 'string') packageJsons.push({ path, json });
  }
  return packageJsons;
}

/**
 * Bump the versions of the given packages to `version`.
 */
export function bumpPackageVersions(version: string, packageJsons: PackageJson[]): void {
  for (const { path, json } of packageJsons) {
    json.version = version;
    writeFileSync(path, `${JSON.stringify(json, null, 2)}\n`);
  }
}

/**
 * Update PNPM's lockfile.
 */
export function updateLockfile(root = repoRoot): void {
  pnpm({ cwd: root, stdio: 'inherit' })`install --lockfile-only --ignore-scripts`;
}

////////////////////////////////////////////////////////////////////////////////////////////////////
// Pull Request creation
////////////////////////////////////////////////////////////////////////////////////////////////////

interface PullRequest {
  /** The title of the pull request (e.g. "chore: prepare for 1.25.0 release"). */
  readonly title: string;

  /** The target branch for the pull request (e.g. "main" or "releases/1.25.x"). */
  readonly base: string;

  /** The branch for the pull request (e.g. "release-1.25.0-bump"). */
  readonly head: string;

  /** The remote the base branch tracks (e.g. "origin"), where the bump branch is pushed. */
  readonly remote: string;

  /**
   * The remote sha of the head branch when planning started, or empty if it did not exist.
   * Captured early to avoid race conditions when pushing the pull request.
   */
  readonly remoteHeadSha: string;

  /** Release notes for this version, without the version heading. */
  readonly body: string;
}

/**
 * Checks that the repository is in a state that will allow opening a release pull request,
 * before we start making any changes.
 */
function planPullRequest(version: string): Omit<PullRequest, 'body'> {
  // Working tree is clean
  if (git`status --porcelain`) {
    throw new Error('Working tree is not clean');
  }

  // The version and branch were checked before any file was changed.
  const currentBranch = git`branch --show-current`;

  // Current branch is in sync with the remote it tracks
  const remote = gitUpstreamRemote(currentBranch);
  if (gitRemoteSha(remote, currentBranch) !== git`rev-parse HEAD`) {
    throw new Error(`${currentBranch} is not in sync with ${remote}/${currentBranch}`);
  }

  const head = `release-${version}-bump`;
  return {
    title: `chore: prepare for ${version} release`,
    base: currentBranch,
    head,
    remote,
    remoteHeadSha: gitRemoteSha(remote, head),
  };
}

/** The release branch for `version`'s minor line (e.g. "releases/1.25.x"). */
export function releaseBranchFor(version: string): string {
  const { major, minor } = parseVersion(version);
  return `releases/${major}.${minor}.x`;
}

function openPullRequest(pullRequest: PullRequest): void {
  const { base, head, remote, title, remoteHeadSha, body } = pullRequest;

  // Assert no unexpected changes
  const unexpectedChanges = unexpectedReleasePaths(git`status --porcelain --untracked-files=all`);
  if (unexpectedChanges.length > 0) {
    throw new Error(`Release preparation changed unexpected paths:\n${unexpectedChanges.join('\n')}`);
  }

  // Commit the changes and push the branch
  git`checkout -B ${head}`;
  git`add --all`;
  git`commit --message ${title}`;
  git`push --force-with-lease=refs/heads/${head}:${remoteHeadSha} ${remote} HEAD:refs/heads/${head}`;

  // Open or update the pull request
  const existing = findOpenPullRequest(pullRequest);
  const ghWithBody = gh({ input: body });
  if (existing) {
    ghWithBody`pr edit ${existing} --add-label skip-changelog --body-file -`;
  } else {
    ghWithBody`pr create --base ${base} --head ${head} --title ${title} --label skip-changelog --body-file -`;
  }

  // Return to the branch the pull request targets, which is where preparation started.
  git`checkout ${base}`;
}

/** Returns the number of the open pull request from the release branch, if there is one. */
function findOpenPullRequest({ base, head }: Pick<PullRequest, 'base' | 'head'>): string | undefined {
  // `// empty` prints nothing when the list is empty. A bare `.[0].number` prints "null".
  return gh`pr list --head ${head} --base ${base} --json number --jq ${'.[0].number // empty'}` || undefined;
}

/** Name of the remote that `branch` tracks. */
function gitUpstreamRemote(branch: string): string {
  const remote = git`for-each-ref --format=%(upstream:remotename) refs/heads/${branch}`;
  if (!remote) throw new Error(`${branch} does not track a remote`);
  return remote;
}

/** Remote sha of `branch` on `remote`, or '' when that remote has no such branch. */
function gitRemoteSha(remote: string, branch: string): string {
  return git`ls-remote ${remote} refs/heads/${branch}`.split('\t')[0];
}

////////////////////////////////////////////////////////////////////////////////////////////////////
// CHANGELOG management
////////////////////////////////////////////////////////////////////////////////////////////////////

/** Prepares the changelog for `version` and returns that version's notes, without the version heading. */
export function rollChangelog(version: string, date: string, root = repoRoot): string {
  const tool = changelogToolFor(root);
  tool`prepare --version ${version} --date ${date}`;
  return tool({ stdio: ['pipe', 'pipe', 'inherit'] })`release-notes --version ${version}`;
}

////////////////////////////////////////////////////////////////////////////////////////////////////
// Git status management
////////////////////////////////////////////////////////////////////////////////////////////////////

/** Returns the `git status --porcelain` lines that release preparation is not expected to produce. */
export function unexpectedReleasePaths(status: string): string[] {
  return status.split('\n').filter((line) => line && !isReleaseChange(line.slice(0, 2).trim(), line.slice(3)));
}

function isReleaseChange(code: string, path: string): boolean {
  if (/^changelog\/[^/]+\/[^/]+\.md$/.test(path)) return code === 'D';
  return (
    code === 'M' &&
    (path === 'CHANGELOG.md' || path === 'pnpm-lock.yaml' || /^(packages|contrib)\/[^/]+\/package\.json$/.test(path))
  );
}

////////////////////////////////////////////////////////////////////////////////////////////////////

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
