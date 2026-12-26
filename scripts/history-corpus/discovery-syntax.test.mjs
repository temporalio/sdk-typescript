import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { discoverTestAliases } from './discovery-syntax.mjs';
const require = createRequire(import.meta.url);
const ts = require('typescript-compat');
const parse = (source) => ts.createSourceFile('test-event-groups.ts', source, ts.ScriptTarget.Latest, true);

test('shared local fixture factories returning a test helper retain every registration alias', () => {
  const source = parse(`
    import { makeConfigurableEnvironmentTestFn } from './helpers-integration';
    const test = makeSharedWorkerForEventGroupsTest();
    function makeSharedWorkerForEventGroupsTest() {
      return makeConfigurableEnvironmentTestFn({ createTestContext: async () => ({}) });
    }
    test('Event Group IDs are used verbatim', async t => {});
    test('Commands in an Event Group scope carry its marker', async t => {});
  `);
  assert.equal(discoverTestAliases(source).get('test'), 'import-or-local-wrapper-return');
});

test('wrapper chains, renamed imports and conditional aliases remain discoverable', () => {
  const aliases = discoverTestAliases(
    parse(`
    import ava from 'ava';
    import { makeTestFunction as createTest } from './helpers';
    const wrapped = () => createTest({});
    function second() { return wrapped(); }
    const eventTests = second();
    const maybe = enabled ? eventTests : ava.skip;
    maybe('variant', t => {});
  `)
  );
  assert(aliases.has('eventTests'));
  assert(aliases.has('maybe'));
});

test('opaque conventional factories are accounted for as unresolved, never silently omitted', () => {
  assert.equal(
    discoverTestAliases(
      parse(`
    const test = opaqueFixture();
    test('requires runtime discovery', t => {});
  `)
    ).get('test'),
    'conventional-name-unresolved-factory'
  );
});

test('nonconventional aliases from opaque fixture factories are retained when they have registration shape', () => {
  assert.equal(
    discoverTestAliases(
      parse(`
    const eventGroupCases = customImportedFixture();
    eventGroupCases('actual source site', async t => {});
  `)
    ).get('eventGroupCases'),
    'conventional-name-unresolved-factory'
  );
});
