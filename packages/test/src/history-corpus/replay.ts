import { readFileSync } from 'node:fs';
import test from 'ava';
import { Worker } from '@temporalio/worker';
import type { ReplayWorkerOptions } from '@temporalio/worker';

interface ReplayCase {
  case: string;
  history: string;
  factory: string;
  export: string;
  source_revision: string;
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
    await Worker.runReplayHistory(await factory, JSON.parse(readFileSync(item.history, 'utf8')));
    t.pass();
  });
}
