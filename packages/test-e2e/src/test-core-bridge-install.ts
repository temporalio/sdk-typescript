import { existsSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'ava';
import { npm, runLogged, sdkVersion, tempDir } from './helpers';

test('npm installs only the native Core bridge for this platform', async (t) => {
  const dir = tempDir(t);
  const manifest = join(dir, 'package.json');
  writeFileSync(manifest, JSON.stringify({ private: true }));
  await runLogged(
    npm,
    ['install', '--ignore-scripts', '--no-audit', '--no-fund', `@temporalio/core-bridge@${sdkVersion}`],
    { cwd: dir },
    'core-bridge-install.log'
  );

  const app = createRequire(manifest);
  const bridge = createRequire(app.resolve('@temporalio/core-bridge'));
  const { optionalDependencies } = bridge('./package.json');
  const expected = `@temporalio/core-bridge-${process.platform}-${process.arch}`;
  t.false(existsSync(join(dir, 'node_modules/@temporalio/core-bridge/releases')));
  t.is(optionalDependencies[expected], sdkVersion);
  for (const name of Object.keys(optionalDependencies)) {
    if (name !== expected) t.throws(() => bridge.resolve(name), { code: 'MODULE_NOT_FOUND' });
  }
  t.is(bridge(`${expected}/package.json`).version, sdkVersion);
  t.is(bridge('./common').getPrebuiltPath(), bridge.resolve(expected));
  t.is(typeof app('@temporalio/core-bridge').native.newRuntime, 'function');
});
