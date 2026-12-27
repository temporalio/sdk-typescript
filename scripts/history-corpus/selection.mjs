import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ts = require('typescript-compat');

export function historyRegistrations(file, source) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  let count = 0;
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'history'
    ) {
      assert(node.arguments.length >= 3, `Incomplete explicit history registration: ${file}`);
      count++;
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return count;
}

export async function fullSelection(repository = process.cwd()) {
  const names = execFileSync('git', ['ls-files', '-z', 'packages/test/src/test-*.ts'], { cwd: repository })
    .toString()
    .split('\0')
    .filter(Boolean);
  const result = [];
  for (const file of names) {
    const count = historyRegistrations(file, await readFile(repository + '/' + file, 'utf8'));
    if (count)
      result.push({ file, registrations: count, compiled: 'lib/' + file.split('/').at(-1).replace(/\.ts$/, '.js') });
  }
  assert(result.length, 'No explicit SDK workflow history opt-ins found');
  return result;
}
