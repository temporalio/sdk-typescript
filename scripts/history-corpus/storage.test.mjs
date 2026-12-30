import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { verifiedStorageFiles } from './protocol.mjs';

const require = createRequire(path.resolve('packages/test/package.json'));
const { makeFakeDriver } = require('./lib/extstore-fake-driver.js');
const { snapshotStorage, restoreStorage } = require('./lib/history-corpus/storage.js');
const { ExternalStorage } = require('@temporalio/common');
const { temporal } = require('@temporalio/proto');
const { encodeReferencePayload } = require('@temporalio/common/lib/internal-non-workflow/extstore-helpers');
const context = { limiter: { permit: async (_item, fn) => fn() } };
const data = (value) => ({ metadata: { encoding: Buffer.from('binary/plain') }, data: Buffer.from(value) });

test('default original memory driver archives only referenced bytes/keys and restores per-run isolation', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ts-memory-storage-'));
  process.env.TEMPORAL_HISTORY_STAGE = directory;
  const driver = makeFakeDriver();
  const originals = [data('unrelated-first'), data('needed'), data('unrelated-last')];
  const claims = await driver.store(context, originals);
  const reference = encodeReferencePayload({ driverName: 'mem', claim: claims[1], sizeBytes: 6 });
  const history = { events: [{ workflowExecutionStartedEventAttributes: { input: { payloads: [reference] } } }] };
  const index = await snapshotStorage(history, [driver], directory);
  assert.equal(index.drivers.length, 1);
  assert.equal(index.drivers[0].entries.length, 1);
  assert.deepEqual(index.drivers[0].entries[0].claim, { id: 'mem-1' });
  const entry = index.drivers[0].entries[0];
  const bytes = await readFile(path.join(directory, entry.file));
  assert.deepEqual(bytes, Buffer.from(temporal.api.common.v1.Payload.encode(originals[1]).finish()));
  assert.equal((await verifiedStorageFiles(directory, index)).length, 1);
  const restored = makeFakeDriver();
  const options = { dataConverter: { externalStorage: new ExternalStorage({ drivers: [restored] }) } };
  await restoreStorage(index, directory, options);
  const payloads = await restored.retrieve(context, [claims[1]]);
  assert.deepEqual(Buffer.from(payloads[0].data), Buffer.from('needed'));
  await restored.store(context, [data('replay-write')]);
  await restoreStorage(index, directory, options);
  assert.equal((await restored.retrieve(context, [{ claimData: { id: 'mem-2' } }]))[0], undefined);
  assert.equal((await restored.retrieve(context, [claims[0]]))[0], undefined);
  await restoreStorage(undefined, directory, options);
  assert.equal((await restored.retrieve(context, [claims[1]]))[0], undefined);
  delete process.env.TEMPORAL_HISTORY_STAGE;
});

test('missing/tampered sidecars, claims, ambiguous drivers and failure/callback semantics fail closed', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ts-memory-storage-negative-'));
  process.env.TEMPORAL_HISTORY_STAGE = directory;
  const driver = makeFakeDriver();
  const [claim] = await driver.store(context, [data('original')]);
  const history = { payloads: [encodeReferencePayload({ driverName: 'mem', claim, sizeBytes: 8 })] };
  await assert.rejects(snapshotStorage(history, [], directory), /Missing\/ambiguous/);
  await assert.rejects(snapshotStorage(history, [driver, makeFakeDriver()], directory), /Missing\/ambiguous/);
  await assert.rejects(snapshotStorage(history, [makeFakeDriver()], directory), /Missing original claim/);
  for (const opts of [
    { failFirstStore: true },
    { failFirstRetrieve: true },
    { onStore: async () => [] },
    { onRetrieve: async () => [] },
  ]) {
    await assert.rejects(snapshotStorage(history, [makeFakeDriver(opts)], directory), /non-default semantics/);
  }
  const index = await snapshotStorage(history, [driver], directory);
  const file = path.join(directory, index.drivers[0].entries[0].file);
  const bytes = await readFile(file);
  await writeFile(file, 'tampered');
  await assert.rejects(verifiedStorageFiles(directory, index), /tampered/);
  await assert.rejects(
    restoreStorage(index, directory, {
      dataConverter: { externalStorage: new ExternalStorage({ drivers: [makeFakeDriver()] }) },
    }),
    /Tampered/
  );
  await writeFile(file, bytes);
  await rm(file);
  await assert.rejects(verifiedStorageFiles(directory, index), { code: 'ENOENT' });
  delete process.env.TEMPORAL_HISTORY_STAGE;
});
