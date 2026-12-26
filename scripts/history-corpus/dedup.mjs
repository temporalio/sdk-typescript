import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { files, sha256 } from './protocol.mjs';

const [corpus, output] = process.argv.slice(2);
if (!corpus || !output) throw new Error('Usage: pnpm history:dedup CORPUS OUTPUT.json');
const representatives = new Map();
const decisions = [];
for (const file of await files(corpus, 'manifest.json')) {
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  const history = await readFile(path.join(path.dirname(file), 'history.json'));
  if (sha256(history) !== manifest.history_sha256) throw new Error(`History checksum mismatch: ${file}`);
  // Deliberately exact: no TS dependency interpretation or payload/control-marker
  // normalization is implied. Publication can refine uncertain comparisons later.
  const fingerprint = sha256(
    JSON.stringify([
      manifest.source_revision,
      manifest.replay_factory,
      manifest.workflow_environment,
      manifest.history_sha256,
    ])
  );
  const baseline = representatives.get(fingerprint);
  decisions.push({
    case: path.relative(corpus, path.dirname(file)),
    decision: baseline ? 'exact-repeat' : 'keep',
    representative: baseline,
    reason: baseline
      ? 'Identical source, factory and history bytes'
      : 'Structural source/configuration equivalence is unresolved; retain conservatively',
    history_sha256: manifest.history_sha256,
  });
  if (!baseline) representatives.set(fingerprint, path.relative(corpus, path.dirname(file)));
}
await writeFile(output, JSON.stringify({ schema_version: 1, decisions }, null, 2));
