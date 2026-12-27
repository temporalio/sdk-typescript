import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'ava';
import { Worker } from '@temporalio/worker';
import type { ReplayWorkerOptions } from '@temporalio/worker';
import { restoreStorage, type InMemoryStorageIndex } from './storage';

interface ReplayCase {
  case: string;
  history: string;
  factory: string;
  export: string;
  source_revision: string;
  in_memory_storage?: InMemoryStorageIndex;
}
const cases: ReplayCase[] = JSON.parse(readFileSync(process.env.TEMPORAL_HISTORY_REPLAY_PLAN!, 'utf8'));
const factories = new Map<string, Promise<ReplayWorkerOptions>>();
for (const item of cases) {
  test.serial(item.case, async (t) => {
    const key = JSON.stringify([item.source_revision, item.factory, item.export]);
    let factory = factories.get(key);
    if (!factory) {
      factory = Promise.resolve().then(async () => {
        // Factories are trusted historical source code, loaded inside AVA because
        // existing test helpers import AVA even when they register no tests.
        // oxlint-disable-next-line typescript/no-require-imports
        const module = require(item.factory);
        if (typeof module[item.export] !== 'function') throw new Error(`Missing factory export: ${item.export}`);
        return await module[item.export]();
      });
      factories.set(key, factory);
    }
    const options = await factory;
    await restoreStorage(item.in_memory_storage, path.dirname(item.history), options);
    await Worker.runReplayHistory(options, JSON.parse(readFileSync(item.history, 'utf8')));
    t.pass();
  });
}
