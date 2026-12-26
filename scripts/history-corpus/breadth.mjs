import { readFile, readdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript-compat');
const root = path.resolve('packages/test/src');
const rows = [];
for (const filename of (await readdir(root)).filter((name) => /^test-.*\.ts$/.test(name)).sort()) {
  const contents = await readFile(path.join(root, filename), 'utf8');
  const source = ts.createSourceFile(filename, contents, ts.ScriptTarget.Latest, true);
  const registrations = [];
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const expression = node.expression.getText(source);
      if (/^(test|integrationTest)(\.(serial|history|skip|only|failing))*$/.test(expression)) {
        const opted = expression.endsWith('.history');
        const title = node.arguments[opted ? 1 : 0];
        registrations.push({
          line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          expression,
          opted_in: opted,
          title_source: title?.getText(source),
          title_kind: title ? ts.SyntaxKind[title.kind] : undefined,
        });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  rows.push({
    file: `packages/test/src/${filename}`,
    registration_sites: registrations.length,
    opted_registration_sites: registrations.filter((item) => item.opted_in).length,
    local_fixture_helper: contents.includes('makeTestFunction('),
    time_skipping_present: contents.includes('createTimeSkipping('),
    multi_codec_macro_present: contents.includes('configMacro'),
    registrations,
  });
}
const report = {
  schema_version: 1,
  note: 'Syntactic inventory, not a semantic eligibility decision. Loops/macros require actual AVA instance evidence.',
  test_files: rows.length,
  files_with_opt_ins: rows.filter((row) => row.opted_registration_sites).length,
  registration_sites: rows.reduce((sum, row) => sum + row.registration_sites, 0),
  opted_registration_sites: rows.reduce((sum, row) => sum + row.opted_registration_sites, 0),
  review_exclusions: [
    {
      family: 'multi-codec suites',
      reason:
        'A single test drives incompatible converter configurations; requires separate explicitly configured instances',
    },
    {
      file: 'test-patch-and-condition.ts',
      reason: 'Switches workflow implementations mid-run; needs an explicitly reviewed migration factory',
    },
    {
      file: 'test-custom-payload-codec.ts',
      reason:
        'Inline test-local codec classes/order-check closures need shared committed configuration before opt-in; no approximate codec substituted',
    },
    {
      family: 'time-skipping, cloud/external storage, secret-bearing tests',
      reason: 'Not eligible for this local-server corpus',
    },
    {
      family: 'mock-native/unit/fixture-only replay tests',
      reason: 'No new local-server workflow histories to collect',
    },
    {
      family: 'intentional unhandled rejection/crash/nondeterminism tests',
      reason: 'Need dedicated replay policy/factories; not auto-whitelisted',
    },
    {
      family: 'older raw default-server converter tests',
      reason: 'Clients/workers bypass local fixture ownership; normal bodies are not rewritten to redirect them',
    },
  ],
  files: rows,
};
await writeFile(process.argv[2] ?? 'build/history-corpus/breadth-audit.json', JSON.stringify(report, null, 2));
console.log(
  JSON.stringify(
    {
      test_files: report.test_files,
      files_with_opt_ins: report.files_with_opt_ins,
      registration_sites: report.registration_sites,
      opted_registration_sites: report.opted_registration_sites,
    },
    null,
    2
  )
);
