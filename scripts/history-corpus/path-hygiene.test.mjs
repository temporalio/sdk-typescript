import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeHistory, assertPublicPaths } from './path-hygiene.mjs';

test('only exact known checkout prefixes in nested failure stack traces are sanitized', () => {
  const root = '/home/runner/work/sdk-typescript/sdk-typescript';
  const history = {
    events: [
      {
        failure: {
          stackTrace: `at run (${root}/packages/test/a.ts:1:2)`,
          cause: { stackTrace: `at child (${root}/packages/test/b.ts:3:4)` },
          message: 'unchanged',
        },
        workflowTaskCompletedEventAttributes: { sdkMetadata: { langUsedFlags: [1, 2] } },
      },
    ],
  };
  const input = Buffer.from(JSON.stringify(history));
  const result = sanitizeHistory(input, [root]);
  assert.equal(result.replacements, 2);
  const actual = JSON.parse(result.bytes);
  assert.equal(actual.events[0].failure.stackTrace, 'at run (/sdk-typescript/packages/test/a.ts:1:2)');
  assert.deepEqual(
    actual.events[0].workflowTaskCompletedEventAttributes,
    history.events[0].workflowTaskCompletedEventAttributes
  );
  assert.equal(JSON.parse(input).events[0].failure.message, 'unchanged');
  assert.equal(sanitizeHistory(result.bytes, [root]).bytes, result.bytes);
});

test('unknown paths, payload/message paths, sibling prefixes and sidecars fail closed', () => {
  const root = '/Users/person/work/sdk-typescript';
  for (const value of [
    { events: [{ failure: { stackTrace: '/Users/another/private/a.ts' } }] },
    { events: [{ failure: { stackTrace: root + '-other/a.ts' } }] },
    { events: [{ failure: { message: root + '/a.ts' } }] },
    { events: [{ payload: root + '/a.ts', stackTrace: root + '/a.ts' }] },
  ])
    assert.throws(() => sanitizeHistory(Buffer.from(JSON.stringify(value)), [root]), /machine-local path/);
  assert.throws(() => assertPublicPaths(Buffer.from('C:\\Users\\person\\secret'), 'payload'), /machine-local path/);
  assert.throws(
    () =>
      assertPublicPaths(
        Buffer.from(
          JSON.stringify({
            data: Buffer.from('/home/person/private').toString('base64'),
          })
        ),
        'payload'
      ),
    /encoded payload/
  );
  assert.throws(() => sanitizeHistory(Buffer.from('{}'), ['/']), /exact checkout/);
});
