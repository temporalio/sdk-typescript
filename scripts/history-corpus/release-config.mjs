import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { approvedRevision } from './ci.mjs';

export function comparatorConfig(config) {
  assert.equal(config.repository, 'temporalio/sdk-rust');
  approvedRevision(config.source_revision, 'comparator source_revision');
  assert.match(config.sha256, /^[a-f0-9]{64}$/, 'Set the reviewed immutable core-history binary checksum');
  assert.match(
    config.asset_url,
    /^https:\/\/github\.com\/temporalio\/sdk-rust\/releases\/download\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/,
    'Set a reviewed core-history release asset URL; no substitute comparator is allowed'
  );
  return config;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = comparatorConfig(JSON.parse(await readFile('packages/test/history-corpus-comparator.json')));
  const corpus = approvedRevision(await readFile('packages/test/history-corpus-ref', 'utf8'));
  console.log(`corpus=${corpus}\nurl=${config.asset_url}\nsha256=${config.sha256}`);
}
