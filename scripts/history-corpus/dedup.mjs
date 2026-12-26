import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { publicationPlan } from './publication.mjs';

const [corpus, output, ...options] = process.argv.slice(2);
const evidence = [];
let executable;
for (let index = 0; index < options.length; index += 2) {
  const option = options[index];
  const value = options[index + 1];
  assert(value, `Missing value: ${option}`);
  if (option === '--core-history') executable = value;
  else if (option === '--evidence') evidence.push(value);
  else throw new Error(`Unknown option: ${option}`);
}
assert(
  corpus && output && executable && evidence.length,
  'Usage: pnpm history:dedup CORPUS OUTPUT.json --core-history /absolute/prebuilt/core-history --evidence REPLAY.json ...'
);
const plan = await publicationPlan({ corpus, executable, evidence });
await writeFile(output, JSON.stringify(plan, null, 2));
console.log(JSON.stringify(plan.summary, null, 2));
