import test from 'ava';

import Long from 'long';
import type { Duration } from '../time';
import { msOptionalToTs, msToNumber, msToTs, optionalDateToTs, tsToDate } from '../time';

test('msToTs converts to Timestamp', (t) => {
  t.deepEqual({ seconds: Long.fromInt(600), nanos: 0 }, msToTs('10 minutes'));
});

test('msToTs converts number to Timestamp', (t) => {
  t.deepEqual({ seconds: Long.fromInt(42), nanos: 0 }, msToTs(42000));
});

test('msOptionalToTs converts zero duration to Timestamp', (t) => {
  t.deepEqual({ seconds: Long.fromInt(0), nanos: 0 }, msOptionalToTs(0));
});

test('msToNumber rejects invalid duration strings', (t) => {
  t.throws(() => msToNumber('1 fortnight' as Duration), {
    instanceOf: TypeError,
    message: "Invalid duration string: '1 fortnight'",
  });
});

test('msToTs keeps nanos non-negative for times before the epoch', (t) => {
  t.deepEqual({ seconds: Long.fromInt(-2), nanos: 500000000 }, msToTs(-1500));
  t.deepEqual({ seconds: Long.fromInt(-1), nanos: 0 }, msToTs(-1000));
  t.deepEqual({ seconds: Long.fromInt(0), nanos: 0 }, msToTs(0));
});

test('optionalDateToTs and tsToDate round-trip a date before the epoch', (t) => {
  const date = new Date('1969-12-31T23:59:58.500Z');
  const ts = optionalDateToTs(date);
  t.deepEqual({ seconds: Long.fromInt(-2), nanos: 500000000 }, ts);
  t.deepEqual(date, tsToDate(ts!));
});
