/**
 * SDK version surface (#417).
 *
 * Root cause: the TypeScript SDK does not expose its own version at runtime, so
 * callers cannot log which SDK produced a workflow history, gate behaviour on a
 * minimum SDK version, or report it in diagnostics. Reading package.json at
 * runtime is not an option here: the SDK ships bundled ESM/CJS for Node and
 * bundlers, where fs access and package resolution are unreliable.
 *
 * This module keeps version parsing/comparison pure and dependency-free. The
 * version string itself is expected to be injected at build time (see the
 * suggestion in the PR description) and re-exported from `@temporalio/meta`.
 */
export interface SdkVersionInfo {
  readonly version: string;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease?: string;
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** Parse a semver string into structured components. Throws on malformed input. */
export function parseSdkVersion(version: string): SdkVersionInfo {
  const match = SEMVER.exec(version.trim());
  if (!match) {
    throw new TypeError(`Invalid SDK version: ${JSON.stringify(version)}`);
  }
  const [, major, minor, patch, prerelease] = match;
  return {
    version: version.trim(),
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    ...(prerelease ? { prerelease } : {}),
  };
}

/** True when `actual` satisfies the same major and at least the required minor. */
export function isCompatibleSdkVersion(actual: string | SdkVersionInfo, required: string | SdkVersionInfo): boolean {
  const a = typeof actual === 'string' ? parseSdkVersion(actual) : actual;
  const r = typeof required === 'string' ? parseSdkVersion(required) : required;
  if (a.major !== r.major) return false;
  if (a.minor !== r.minor) return a.minor > r.minor;
  return a.patch >= r.patch;
}

/** Compact form for logging / user-agent style diagnostics. */
export function formatSdkVersion(info: SdkVersionInfo): string {
  return info.prerelease ? `${info.version} (pre-release ${info.prerelease})` : info.version;
}
