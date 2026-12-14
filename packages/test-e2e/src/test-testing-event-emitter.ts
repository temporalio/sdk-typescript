import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'ava';
import { npm, runLogged, sdkVersion, tempDir } from './helpers';

test('MockActivityEnvironment preserves EventEmitter methods without default-import interop', async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true }));
  await runLogged(
    npm,
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      `@temporalio/testing@${sdkVersion}`,
      'typescript@5.7.3',
      '@types/node@20',
    ],
    { cwd: dir },
    'testing-event-emitter-install.log'
  );
  writeFileSync(
    join(dir, 'consumer.ts'),
    `import { EventEmitter } from 'node:events';
import { MockActivityEnvironment } from '@temporalio/testing';

const environment = new MockActivityEnvironment();
const emitter: EventEmitter = environment;
environment.on('heartbeat', (details: unknown) => { void details; });
environment.emit('heartbeat', 'details');
const result: Promise<number> = environment.run(async (value: number) => value + 1, 41);
void emitter;
void result;
`
  );
  await runLogged(
    npm,
    [
      'exec',
      '--offline',
      '--',
      'tsc',
      '--strict',
      '--noEmit',
      '--skipLibCheck',
      '--esModuleInterop',
      'false',
      '--allowSyntheticDefaultImports',
      'false',
      '--target',
      'es2022',
      '--module',
      'node16',
      'consumer.ts',
    ],
    { cwd: dir },
    'testing-event-emitter-compile.log'
  );
  t.pass();
});
