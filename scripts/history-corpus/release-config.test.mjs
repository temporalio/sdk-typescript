import assert from 'node:assert/strict';
import test from 'node:test';
import { comparatorConfig } from './release-config.mjs';
test('release comparator requires a reviewed source SHA, binary digest and canonical asset', () => {
  const valid = {
    repository: 'temporalio/sdk-rust',
    source_revision: 'a'.repeat(40),
    sha256: 'b'.repeat(64),
    asset_url: 'https://github.com/temporalio/sdk-rust/releases/download/v1.0/core-history-linux',
  };
  assert.equal(comparatorConfig(valid), valid);
  for (const change of [
    { source_revision: 'REQUIRED_REVIEWED_COMPARATOR_SHA' },
    { sha256: 'latest' },
    { asset_url: 'https://example.com/core-history' },
    { repository: 'another/provider' },
  ])
    assert.throws(() => comparatorConfig({ ...valid, ...change }));
});
