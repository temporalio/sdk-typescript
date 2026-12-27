import { execFileSync } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';

/** Rebuild test-schema assets from this factory's committed source snapshot. */
export async function prepareTestProtos(): Promise<void> {
  const testPackage = path.resolve(__dirname, '../..');
  try {
    await access(path.join(testPackage, 'protos/json-module.js'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    execFileSync('pnpm', ['run', 'build:protos'], { cwd: testPackage, stdio: 'pipe' });
  }
}
