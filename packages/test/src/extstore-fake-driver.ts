/**
 * Shared test double for {@link StorageDriver}. By default it stores and retrieves
 * payloads via an in-memory `Map`, so a store→retrieve round-trip yields the original
 * bytes. Tests that need failure or unusual-shape responses can override individual
 * operations via `onStore` / `onRetrieve`, or fail just the first store/retrieve (then recover) via
 * `failFirstStore` / `failFirstRetrieve`.
 *
 * Every call is recorded on `storeCalls` / `retrieveCalls` (the recording happens
 * before the override runs, so an override can introspect its own call).
 */
import {
  type Payload,
  type StorageDriver,
  StorageDriverClaim,
  type StorageDriverRetrieveContext,
  type StorageDriverStoreContext,
} from '@temporalio/common';
import { limit, type ConcurrencyLimit } from '@temporalio/common/internal/internal-non-workflow';

export interface FakeDriver extends StorageDriver {
  storeCalls: { context: StorageDriverStoreContext; payloads: Payload[] }[];
  retrieveCalls: { context: StorageDriverRetrieveContext; claims: StorageDriverClaim[] }[];
}

export interface FakeDriverOptions {
  /** Driver name. Defaults to `'mem'`. */
  name?: string;
  /** Override default in-memory store. Receives the context so a fake can take permits. */
  onStore?: (
    payloads: Payload[],
    context: StorageDriverStoreContext
  ) => StorageDriverClaim[] | Promise<StorageDriverClaim[]>;
  /** Override default in-memory retrieve. Receives the context so a fake can take permits. */
  onRetrieve?: (claims: StorageDriverClaim[], context: StorageDriverRetrieveContext) => Payload[] | Promise<Payload[]>;
  /** Throw on the first `store` call (before storing), then behave normally. */
  failFirstStore?: boolean;
  /** Throw on the first `retrieve` call (before retrieving), then behave normally. */
  failFirstRetrieve?: boolean;
}

interface HistoryDriverState {
  unsupported: string[];
  read: (claim: Record<string, string>) => Payload | undefined;
  restore: (entries: { claim: Record<string, string>; payload: Payload }[]) => void;
}
const historyDriverKey = Symbol.for('temporal.test.default-memory-history-drivers');
function historyDriverRegistry(create = false): WeakMap<StorageDriver, HistoryDriverState> | undefined {
  const host = globalThis as typeof globalThis & { [historyDriverKey]?: WeakMap<StorageDriver, HistoryDriverState> };
  if (!host[historyDriverKey] && create) host[historyDriverKey] = new WeakMap();
  return host[historyDriverKey];
}

/** Only the original test-owned default memory backend is eligible for archiving. */
export function historyDriverState(driver: StorageDriver): HistoryDriverState | undefined {
  return historyDriverRegistry()?.get(driver);
}

export function makeFakeDriver(opts: FakeDriverOptions = {}): FakeDriver {
  const name = opts.name ?? 'mem';
  const memory = new Map<string, Payload>();
  let nextId = 0;
  const driver: FakeDriver = {
    name,
    type: name,
    storeCalls: [],
    retrieveCalls: [],
    async store(context, payloads) {
      driver.storeCalls.push({ context, payloads });
      if (opts.failFirstStore && driver.storeCalls.length === 1) throw new Error('transient store failure');
      if (opts.onStore) return opts.onStore(payloads, context);
      return payloads.map((p) => {
        const id = `${name}-${nextId++}`;
        memory.set(id, p);
        return new StorageDriverClaim({ id });
      });
    },
    async retrieve(context, claims) {
      driver.retrieveCalls.push({ context, claims });
      if (opts.failFirstRetrieve && driver.retrieveCalls.length === 1) throw new Error('transient retrieve failure');
      if (opts.onRetrieve) return opts.onRetrieve(claims, context);
      return claims.map((c) => memory.get(c.claimData.id!)!);
    },
  };
  if (process.env.TEMPORAL_HISTORY_STAGE || process.env.TEMPORAL_HISTORY_REPLAY_PLAN) {
    historyDriverRegistry(true)!.set(driver, {
      unsupported: [
        ...(opts.onStore ? ['onStore'] : []),
        ...(opts.onRetrieve ? ['onRetrieve'] : []),
        ...(opts.failFirstStore ? ['failFirstStore'] : []),
        ...(opts.failFirstRetrieve ? ['failFirstRetrieve'] : []),
      ],
      read(claim) {
        if (Object.keys(claim).length !== 1 || typeof claim.id !== 'string') return undefined;
        return memory.get(claim.id);
      },
      restore(entries) {
        memory.clear();
        nextId = 0;
        driver.storeCalls.length = 0;
        driver.retrieveCalls.length = 0;
        for (const { claim, payload } of entries) {
          if (Object.keys(claim).length !== 1 || typeof claim.id !== 'string' || !claim.id.startsWith(`${name}-`)) {
            throw new Error(`Invalid archived claim for test driver ${name}`);
          }
          const suffix = Number(claim.id.slice(name.length + 1));
          if (!Number.isSafeInteger(suffix) || suffix < 0 || memory.has(claim.id))
            throw new Error(`Conflicting archived claim ${claim.id}`);
          memory.set(claim.id, payload);
          nextId = Math.max(nextId, suffix + 1);
        }
      },
    });
  }
  return driver;
}

/** A fresh driver operation limit for tests that do not exercise `maxDriverOperations`. */
export function testDriverOperationLimit(): ConcurrencyLimit {
  return limit(64);
}
