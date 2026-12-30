/**
 * Shared code for scripts/build.js and index.js
 *
 * @module
 */

const os = require('os');
const path = require('path');
const fs = require('fs');

// List of tested compile targets
const targets = [
  'x86_64-apple-darwin',
  'aarch64-apple-darwin',
  'x86_64-unknown-linux-gnu',
  'aarch64-unknown-linux-gnu',
  // TODO: this is not supported on macos
  'x86_64-pc-windows-msvc',
  'x86_64-pc-windows-gnu',
];

const archAlias = { x64: 'x86_64', arm64: 'aarch64' };
const platformMapping = { darwin: 'apple-darwin', linux: 'unknown-linux-gnu', win32: 'pc-windows-msvc' };

class PrebuildError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PrebuildError';
  }
}

function getPrebuiltTargetName() {
  const arch = archAlias[os.arch()];
  if (arch === undefined) {
    throw new PrebuildError(`No prebuilt module for arch ${os.arch()}`);
  }
  const platform = platformMapping[os.platform()];
  if (platform === undefined) {
    throw new PrebuildError(`No prebuilt module for platform ${os.platform()}`);
  }
  return `${arch}-${platform}`;
}

function localBinaryPath() {
  return path.resolve(__dirname, 'releases', getPrebuiltTargetName(), 'index.node');
}

function getPrebuiltPath() {
  const binary = localBinaryPath();
  if (fs.existsSync(binary)) return binary;

  const target = getPrebuiltTargetName();
  if (!targets.includes(target)) throw new PrebuildError(`No prebuilt module for ${target}`);
  const name = `@temporalio/core-bridge-${process.platform}-${process.arch}`;
  try {
    return require.resolve(name);
  } catch (err) {
    if (err?.code !== 'MODULE_NOT_FOUND') throw err;
    throw new PrebuildError(`Missing ${name}. Reinstall with optional dependencies enabled.`);
  }
}

/**
 * Load the prebuilt native module for the current platform.
 *
 * Each target is required through a literal path, so that bundlers that embed native modules
 * (such as `bun build --compile`, or esbuild and webpack with a `.node` loader) can find it: a
 * path computed at run time, as in {@link getPrebuiltPath}, is invisible to them. The platform and
 * architecture checks are literal too, so a bundler that knows its target can drop the modules of
 * the other platforms. Unsupported targets and missing modules fail with the same
 * {@link PrebuildError} as before.
 */
function requirePrebuilt() {
  // An explicit source build (including FIPS) takes precedence over the npm binary.
  const local = localBinaryPath();
  if (fs.existsSync(local)) return require(local);

  try {
    if (process.platform === 'darwin' && process.arch === 'arm64') {
      return require('@temporalio/core-bridge-darwin-arm64');
    }
    if (process.platform === 'darwin' && process.arch === 'x64') {
      return require('@temporalio/core-bridge-darwin-x64');
    }
    if (process.platform === 'linux' && process.arch === 'arm64') {
      return require('@temporalio/core-bridge-linux-arm64');
    }
    if (process.platform === 'linux' && process.arch === 'x64') {
      return require('@temporalio/core-bridge-linux-x64');
    }
    if (process.platform === 'win32' && process.arch === 'x64') {
      return require('@temporalio/core-bridge-win32-x64');
    }
  } catch (err) {
    if (err?.code !== 'MODULE_NOT_FOUND') throw err;
  }
  return require(getPrebuiltPath());
}

module.exports = {
  targets,
  archAlias,
  platformMapping,
  PrebuildError,
  getPrebuiltPath,
  getPrebuiltTargetName,
  requirePrebuilt,
};
