// Imports nothing, so the stage job can run publish-packages.ts without installing dependencies.

const releaseVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-rc\.(0|[1-9]\d*))?$/;

/** True for `X.Y.Z` or `X.Y.Z-rc.N`, the only forms a release may take. */
export function isReleaseVersion(version: string): boolean {
  return releaseVersion.test(version);
}

/** `rc` for a release candidate, otherwise `latest`. Expects a version that passed `isReleaseVersion`. */
export function distTagFor(version: string): 'latest' | 'rc' {
  return version.includes('-rc.') ? 'rc' : 'latest';
}
