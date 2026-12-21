import type { EventEmitter } from 'node:events';
import { Worker } from '@temporalio/worker';

export class EvictionCountingWorker extends Worker {
  evictionListeners(): number {
    const emitter: EventEmitter = this.evictionsEmitter;
    emitter.on('eviction', () => undefined);
    return this.evictionsEmitter.listenerCount('eviction');
  }
}
