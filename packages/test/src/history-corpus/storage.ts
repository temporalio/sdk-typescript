import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporal } from '@temporalio/proto';
import type { Payload, StorageDriver } from '@temporalio/common';
import {
  decodeReferencePayload,
  isReferencePayload,
} from '@temporalio/common/lib/internal-non-workflow/extstore-helpers';
import type { ReplayWorkerOptions } from '@temporalio/worker';
import { historyDriverState } from '../extstore-fake-driver';

interface Entry {
  claim: Record<string, string>;
  file: string;
  sha256: string;
}
export interface InMemoryStorageIndex {
  schema_version: 1;
  drivers: { name: string; entries: Entry[] }[];
}
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export async function snapshotStorage(
  history: unknown,
  drivers: StorageDriver[],
  directory: string
): Promise<InMemoryStorageIndex | undefined> {
  const references: { driverName: string; claimData: Record<string, string> }[] = [];
  function visit(value: any): void {
    if (!value || typeof value !== 'object' || value instanceof Uint8Array) return;
    if (value.metadata && (value.data || value.externalPayloads)) {
      if (isReferencePayload(value)) references.push(decodeReferencePayload(value));
      else
        assert(
          !value.externalPayloads?.length,
          'Encoded/unknown external references require an explicit supported codec binding'
        );
    }
    for (const child of Object.values(value)) {
      if (Array.isArray(child)) child.forEach(visit);
      else visit(child);
    }
  }
  visit(history);
  if (!references.length) return undefined;
  const grouped = new Map<string, Map<string, Entry>>();
  for (const reference of references) {
    const candidates = [...new Set(drivers.filter((driver) => driver.name === reference.driverName))];
    assert.equal(candidates.length, 1, `Missing/ambiguous original driver ${reference.driverName}`);
    const state = historyDriverState(candidates[0]);
    assert(state, `External/sensitive or unregistered driver ${reference.driverName} is not archived`);
    assert.deepEqual(
      state.unsupported,
      [],
      `Driver ${reference.driverName} has non-default semantics: ${state.unsupported.join(',')}`
    );
    const payload = state.read(reference.claimData);
    assert(payload, `Missing original claim ${reference.driverName}:${JSON.stringify(reference.claimData)}`);
    const bytes = temporal.api.common.v1.Payload.encode(payload).finish();
    const digest = hash(bytes);
    const filename = `payloads/${digest}.payload`;
    await mkdir(path.join(directory, 'payloads'), { recursive: true });
    await writeFile(path.join(directory, filename), bytes);
    const entries = grouped.get(reference.driverName) ?? new Map();
    const key = JSON.stringify(reference.claimData);
    const existing = entries.get(key);
    assert(!existing || existing.sha256 === digest, `Claim changed during snapshot: ${key}`);
    entries.set(key, { claim: reference.claimData, file: filename, sha256: digest });
    grouped.set(reference.driverName, entries);
  }
  return {
    schema_version: 1,
    drivers: [...grouped].map(([name, entries]) => ({ name, entries: [...entries.values()] })),
  };
}

export async function restoreStorage(
  index: InMemoryStorageIndex | undefined,
  directory: string,
  options: ReplayWorkerOptions
): Promise<void> {
  const drivers = options.dataConverter?.externalStorage?.drivers ?? [];
  // Shared factory instances must never retain claims/writes from the prior run.
  for (const driver of drivers) {
    const state = historyDriverState(driver);
    if (state) {
      assert.deepEqual(
        state.unsupported,
        [],
        `Replay driver ${driver.name} has unsupported callback/failure semantics`
      );
      state.restore([]);
    }
  }
  if (!index) return;
  assert.equal(index.schema_version, 1);
  for (const archived of index.drivers) {
    const matches = drivers.filter((driver) => driver.name === archived.name);
    assert.equal(matches.length, 1, `Missing/ambiguous replay driver ${archived.name}`);
    const state = historyDriverState(matches[0]);
    assert(state, `Replay factory did not construct the original default test driver ${archived.name}`);
    assert.deepEqual(state.unsupported, [], `Replay driver ${archived.name} has unsupported semantics`);
    const entries: { claim: Record<string, string>; payload: Payload }[] = [];
    for (const entry of archived.entries) {
      assert.match(entry.file, /^payloads\/[a-f0-9]{64}\.payload$/);
      const bytes = await readFile(path.join(directory, entry.file));
      assert.equal(hash(bytes), entry.sha256, `Tampered archived payload ${entry.file}`);
      entries.push({ claim: entry.claim, payload: temporal.api.common.v1.Payload.decode(bytes) });
    }
    state.restore(entries);
  }
}
