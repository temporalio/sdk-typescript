import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { compileFunction } from 'node:vm';
import test from 'ava';
import { mapAsyncIterable } from '../iterators-utils';

test(`mapAsyncIterable (with no concurrency) returns mapped values`, async (t) => {
  async function* source(): AsyncIterable<number> {
    yield 1;
    yield new Promise((resolve) => setTimeout(resolve, 50)).then(() => 2);
    yield Promise.resolve(3);
  }
  const iterable = mapAsyncIterable(source(), multBy10);

  const results: number[] = [];
  for await (const res of iterable) {
    results.push(res);
  }
  t.deepEqual(results, [10, 20, 30]);
});

test(`mapAsyncIterable's (with no concurrency) source function not executed until the mapped iterator actually get invoked`, async (t) => {
  let invoked = false;

  async function* name(): AsyncIterable<number> {
    invoked = true;
    yield 1;
  }

  const iterable = mapAsyncIterable(name(), multBy10);
  const iterator = iterable[Symbol.asyncIterator]();

  await Promise.resolve();

  t.false(invoked);
  t.is(await (await iterator.next()).value, 10);
  t.true(invoked);
});

test(`mapAsyncIterable (with no concurrency) doesn't consume more input that required`, async (t) => {
  let counter = 0;

  async function* name(): AsyncIterable<number> {
    for (;;) {
      yield counter++;
    }
  }

  const iterable = mapAsyncIterable(name(), multBy10);
  const iterator = iterable[Symbol.asyncIterator]();

  t.is(await (await iterator.next()).value, 0);
  t.is(await (await iterator.next()).value, 10);
  await Promise.resolve();
  t.is(counter, 2);
});

test(`mapAsyncIterable (with concurrency) run tasks concurrently`, async (t) => {
  const itemCount = 3;
  const concurrency = 2;
  const unblockMappers: (() => void)[] = [];
  const gates = Array.from({ length: itemCount }, () => new Promise<void>((resolve) => unblockMappers.push(resolve)));
  let active = 0;
  async function* source(): AsyncIterable<number> {
    for (let value = 1; value <= itemCount; value++) {
      yield value;
    }
  }

  const iterable = mapAsyncIterable(
    source(),
    async (value) => {
      active++;
      await gates[value - 1];
      const result = { value, active };
      active--;
      return result;
    },
    { concurrency }
  );
  const values: { value: number; active: number }[] = [];
  const consuming = (async () => {
    for await (const value of iterable) {
      values.push(value);
    }
  })();

  async function unblockMapper(value: number): Promise<void> {
    unblockMappers[value - 1]!();
    await setImmediate();
  }

  await setImmediate();
  t.is(active, concurrency);

  // Keep item 1 blocked while every other item takes a turn in the second slot.
  await unblockMapper(2);
  t.is(active, 2);
  await unblockMapper(3);
  t.is(active, 1);

  await unblockMapper(1);
  await consuming;
  t.deepEqual(values, [
    { value: 2, active: 2 },
    { value: 3, active: 2 },
    { value: 1, active: 1 },
  ]);
  t.is(active, 0);
});

test(`mapAsyncIterable (with concurrency) source function not executed until the mapped iterator actually get invoked`, async (t) => {
  let invoked = false;

  async function* name(): AsyncIterable<number> {
    invoked = true;
    yield 1;
  }

  const iterable = mapAsyncIterable(name(), multBy10, { concurrency: 4 });
  const iterator = iterable[Symbol.asyncIterator]();

  await Promise.resolve();

  t.false(invoked);
  t.is(await (await iterator.next()).value, 10);
  t.true(invoked);
});

test(`mapAsyncIterable (with concurrency) doesn't consume more input than required`, async (t) => {
  let counter = 0;

  async function* name(): AsyncIterable<number> {
    for (;;) {
      yield ++counter;
    }
  }

  const iterable = mapAsyncIterable(name(), sleepThatTime, { concurrency: 5, bufferLimit: 8 });
  const iterator = iterable[Symbol.asyncIterator]();

  t.is(counter, 0);
  await iterator.next();

  // One already read + 5 pending
  t.is(counter, 6);
  await iterator.next();
  t.is(counter, 7);

  // Give time for buffer to get filled
  await new Promise((resolve) => setTimeout(resolve, 100));

  // Two already read + 8 buffered results + 5 concurrent results
  t.is(counter, 15);
});

test(`mapAsyncIterable releases error waiters as operations settle`, async (t) => {
  const sets: Set<unknown>[] = [];
  let maxWaiters = 0;
  class TrackingSet<T> extends Set<T> {
    constructor() {
      super();
      sets.push(this);
    }
    override add(value: T): this {
      super.add(value);
      maxWaiters = Math.max(maxWaiters, this.size);
      return this;
    }
  }
  const raceCounts = new WeakMap<object, number>();
  let maxRaces = 0;
  class TrackingPromise<T> extends Promise<T> {
    static override race<T>(values: Iterable<T | PromiseLike<T>>): Promise<Awaited<T>> {
      const entries = Array.from(values);
      for (const entry of entries) {
        if (typeof entry === 'object' && entry !== null) {
          const count = (raceCounts.get(entry) ?? 0) + 1;
          raceCounts.set(entry, count);
          maxRaces = Math.max(maxRaces, count);
        }
      }
      return super.race(entries);
    }
  }

  // Instrument only the iterator module, leaving the process-wide constructors untouched.
  const filename = require.resolve('../iterators-utils');
  const module = { exports: {} as { mapAsyncIterable: typeof mapAsyncIterable } };
  const load = compileFunction(
    readFileSync(filename, 'utf8'),
    ['exports', 'require', 'module', '__filename', '__dirname'],
    {
      filename,
      contextExtensions: [{ Set: TrackingSet, Promise: TrackingPromise }],
    }
  );
  load(module.exports, createRequire(filename), module, filename, dirname(filename));
  const instrumentedMap = module.exports.mapAsyncIterable;

  async function* source(): AsyncIterable<number> {
    for (let i = 0; i < 200; i++) yield i;
  }
  let count = 0;
  for await (const _ of instrumentedMap(source(), multBy10, { concurrency: 4, bufferLimit: 4 })) count++;
  t.is(count, 200);
  t.true(maxRaces <= 4, `A promise was reused in ${maxRaces} races`);
  t.is(sets.length, 1);
  t.true(maxWaiters <= 4, `There were ${maxWaiters} active error waiters`);
  t.is(sets[0]?.size, 0);

  let reads = 0;
  let unblockFailure!: () => void;
  const readyToFail = new Promise<void>((resolve) => (unblockFailure = resolve));
  const mapError = new Error('mapper failed');
  const pending = new Promise<IteratorResult<number>>(() => undefined);
  const blockedSource: AsyncIterable<number> = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (++reads === 4) unblockFailure();
          return reads === 1 ? Promise.resolve({ value: 1, done: false }) : pending;
        },
        async return() {
          return { value: undefined, done: true };
        },
      };
    },
  };
  await t.throwsAsync(
    async () => {
      for await (const _ of instrumentedMap(
        blockedSource,
        async () => {
          await readyToFail;
          throw mapError;
        },
        { concurrency: 4 }
      )) {
        t.fail('Unexpected result');
      }
    },
    { is: mapError }
  );
  t.true(
    sets.every((set) => set.size === 0),
    'Error waiters are released after failure'
  );
});

test(`mapAsyncIterable (with concurrency) closes the source iterable on early termination`, async (t) => {
  let sourceExited = 0;
  let produced = 0;

  async function* source(): AsyncIterable<number> {
    try {
      for (;;) {
        yield ++produced;
      }
    } finally {
      sourceExited += 1;
    }
  }

  const iterable = mapAsyncIterable(source(), sleepThatTime, { concurrency: 3, bufferLimit: 0 });
  const seen: number[] = [];
  for await (const value of iterable) {
    seen.push(value);
    if (seen.length === 4) {
      break;
    }
  }

  t.is(seen.length, 4);
  t.is(sourceExited, 1);
  // Producers may have pulled a few extra source items for in-flight work, but must stop after close.
  t.true(produced < 20);
});

test(`mapAsyncIterable (with concurrency) propagates source return errors on early termination`, async (t) => {
  const cleanupError = new Error('cleanup failed');
  let returnCalls = 0;
  const source: AsyncIterable<number> = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          return { done: false as const, value: 1 };
        },
        async return() {
          returnCalls += 1;
          throw cleanupError;
        },
      };
    },
  };

  await t.throwsAsync(
    async () => {
      for await (const _ of mapAsyncIterable(source, sleepThatTime, { concurrency: 2 })) {
        break;
      }
    },
    { is: cleanupError }
  );
  t.is(returnCalls, 1);
});

test(`mapAsyncIterable (with concurrency) does not close a naturally exhausted source`, async (t) => {
  let nextCalls = 0;
  let returnCalls = 0;
  const source: AsyncIterable<number> = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          nextCalls += 1;
          return nextCalls <= 2
            ? { done: false as const, value: nextCalls }
            : { done: true as const, value: undefined };
        },
        async return() {
          returnCalls += 1;
          return { done: true as const, value: undefined };
        },
      };
    },
  };

  const values: number[] = [];
  for await (const value of mapAsyncIterable(source, multBy10, { concurrency: 2 })) {
    values.push(value);
  }

  t.deepEqual(values.sort(), [10, 20]);
  t.is(returnCalls, 0);
});

test(`mapAsyncIterable (with concurrency) doesn't hang on source exceptions`, async (t) => {
  async function* name(): AsyncIterable<number> {
    for (;;) {
      yield 1;
      yield 2;
      yield 3;
      yield 4;
      throw new Error('Test Exception');
    }
  }

  const iterable = mapAsyncIterable(name(), sleepThatTime, { concurrency: 2, bufferLimit: 8 });
  const iterator = iterable[Symbol.asyncIterator]();

  // Get the iterator started
  await iterator.next();

  // Give time for buffer to get filled
  await new Promise((resolve) => setTimeout(resolve, 100));

  await iterator.next();
  await iterator.next();

  await t.throwsAsync(iterator.next(), {
    instanceOf: Error,
    message: 'Test Exception',
  });
});

test(`mapAsyncIterable (with concurrency) propagates mapper errors while another mapper is pending`, async (t) => {
  const mapError = new Error('Map Exception');
  let unblockMapper!: () => void;
  const blockedMapper = new Promise<void>((resolve) => {
    unblockMapper = resolve;
  });
  let sourceClosed = false;
  async function* source(): AsyncIterable<number> {
    try {
      yield 1;
      yield 2;
    } finally {
      sourceClosed = true;
    }
  }

  const iterable = mapAsyncIterable(
    source(),
    async (value) => {
      if (value === 1) {
        await blockedMapper;
        return value;
      }
      throw mapError;
    },
    { concurrency: 2 }
  );
  const iterator = iterable[Symbol.asyncIterator]();
  const result = iterator.next().catch((err: unknown) => err);

  try {
    // Let the ready promise callbacks finish without unblocking the other mapper.
    t.is(
      await Promise.race([result, setImmediate()]),
      mapError,
      'The error must propagate before the other mapper settles'
    );
    t.true(sourceClosed);
  } finally {
    unblockMapper();
    await result;
  }
});

test(`mapAsyncIterable (with concurrency) awaits source cleanup and preserves the mapper error`, async (t) => {
  const mapError = new Error('Map Exception');
  const cleanupError = new Error('cleanup failed');
  let unblockCleanup!: () => void;
  const blockedCleanup = new Promise<void>((resolve) => {
    unblockCleanup = resolve;
  });
  let cleanupStarted!: () => void;
  const startedCleanup = new Promise<void>((resolve) => {
    cleanupStarted = resolve;
  });
  let returnCalls = 0;
  const source: AsyncIterable<number> = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          return { done: false as const, value: 1 };
        },
        async return() {
          returnCalls += 1;
          cleanupStarted();
          await blockedCleanup;
          throw cleanupError;
        },
      };
    },
  };
  const iterator = mapAsyncIterable(
    source,
    async () => {
      throw mapError;
    },
    { concurrency: 2 }
  )[Symbol.asyncIterator]();
  const result = iterator.next().catch((err: unknown) => err);

  try {
    await startedCleanup;
    const pending = Symbol('pending');
    t.is(
      await Promise.race([result, setImmediate().then(() => pending)]),
      pending,
      'The iterator must await source cleanup'
    );
    unblockCleanup();
    t.is(await result, mapError);
    t.is(returnCalls, 1);
  } finally {
    unblockCleanup();
    await result;
  }
});

test(`mapAsyncIterable (with concurrency) doesn't hang when a backpressured mapper fails`, async (t) => {
  const mapError = new Error('Map Exception');
  let failMapper!: () => void;
  const mapperFailure = new Promise<void>((resolve) => {
    failMapper = resolve;
  });
  let thirdMapped!: () => void;
  const mappedThird = new Promise<void>((resolve) => {
    thirdMapped = resolve;
  });
  async function* source(): AsyncIterable<number> {
    for (let value = 1; ; value++) {
      yield value;
    }
  }

  const iterable = mapAsyncIterable(
    source(),
    async (value) => {
      if (value === 2) {
        await mapperFailure;
        throw mapError;
      }
      if (value === 3) thirdMapped();
      return value;
    },
    { concurrency: 2, bufferLimit: 0 }
  );
  const iterator = iterable[Symbol.asyncIterator]();

  try {
    t.is((await iterator.next()).value, 1);
    await mappedThird;
    // Let the producer reach the full-buffer wait before failing the other mapper.
    await setImmediate();
    failMapper();
    await setImmediate();
    t.is((await iterator.next()).value, 3);
    await t.throwsAsync(iterator.next(), { is: mapError });
  } finally {
    failMapper();
    await iterator.return?.();
  }
});

// FIXME: This test is producing rare flakes
test(`mapAsyncIterable (with concurrency) doesn't hang mapFn exceptions`, async (t) => {
  async function* name(): AsyncIterable<number> {
    for (let i = 0; i < 1000; i++) {
      yield i;
    }
  }

  const iterable = mapAsyncIterable(
    name(),
    async (x: number) => {
      await sleepThatTime(x * 10);
      if (x === 4) throw new Error('Test Exception');
      return x;
    },
    { concurrency: 2, bufferLimit: 8 }
  );
  const iterator = iterable[Symbol.asyncIterator]();

  // Start the iterator
  await iterator.next();

  // Give time for buffer to get filled
  await new Promise((resolve) => setTimeout(resolve, 100));

  const values: (number | string | boolean)[] = [];
  for (let i = 0; i < 6; i++) {
    try {
      const res = await iterator.next();
      values.push(res.value ?? res.done);
    } catch (_error) {
      values.push('error');
    }
  }

  t.deepEqual(values.sort(), [1, 2, 3, 'error', true, true]);
});

async function multBy10(x: number): Promise<number> {
  return Promise.resolve(x * 10);
}

async function sleepThatTime(x: number): Promise<number> {
  return new Promise((resolve) => setTimeout(() => resolve(x), x));
}
