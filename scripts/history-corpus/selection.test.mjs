import assert from 'node:assert/strict';
import test from 'node:test';
import { historyRegistrations } from './selection.mjs';
test('full selection includes serial, macros and loop registrations without interpreting their titles', () => {
  assert.equal(
    historyRegistrations(
      'test.ts',
      `
    test('ordinary', body);
    for (const mode of modes) test.history(factory, \`mode-\${mode}\`, macro, mode);
    test.serial.history(profiles, 'serial', body);
  `
    ),
    2
  );
  assert.throws(() => historyRegistrations('test.ts', `test.history(factory, 'missing body')`), /Incomplete/);
});
