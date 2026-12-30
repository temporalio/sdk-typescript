import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { files, sha256, verifiedStorageFiles } from './protocol.mjs';

const machinePath = /(?:\/(?:Users|home|private\/var|tmp|var\/folders)\/|[A-Za-z]:[\\/]+(?:Users|Temp)[\\/]+)/;

export function assertPublicPaths(bytes, label) {
  assert(
    !machinePath.test(bytes.toString()),
    `${label}: machine-local path remains; preserve the raw case, configure its exact checkout prefix for stack-trace sanitation, then replay the transformed bytes`
  );
  // Payload bytes are never rewritten. Detect ordinary base64 payload leaks too.
  function inspect(value, key) {
    if (
      key === 'data' &&
      typeof value === 'string' &&
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
    )
      assert(
        !machinePath.test(Buffer.from(value, 'base64').toString()),
        `${label}: encoded payload contains a machine-local path; recapture from a public checkout path instead of editing payload bytes`
      );
    if (value && typeof value === 'object') for (const [name, child] of Object.entries(value)) inspect(child, name);
  }
  let parsed;
  try {
    parsed = JSON.parse(bytes);
  } catch {
    return;
  }
  inspect(parsed);
}

/** Only failure stackTrace fields may change, and only exact known checkout prefixes. */
export function sanitizeHistory(bytes, prefixes) {
  const roots = [...new Set(prefixes)].sort((a, b) => b.length - a.length);
  for (const root of roots) {
    assert(
      path.isAbsolute(root) && root.length > 10 && root !== path.parse(root).root,
      'An exact checkout prefix is required'
    );
  }
  let replacements = 0;
  function visit(value, failure = false) {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (failure && key === 'stackTrace' && typeof child === 'string') {
        let next = child;
        for (const root of roots.filter((root) => root !== '/sdk-typescript')) {
          // A path boundary prevents rewriting similarly named sibling checkouts.
          next = next
            .split(root)
            .map((part, index) => {
              if (index === 0) return part;
              if (!/^[\\/]/.test(part)) return root + part;
              replacements++;
              return '/sdk-typescript' + part;
            })
            .join('');
        }
        value[key] = next;
      } else if (child && typeof child === 'object') {
        visit(child, /(?:^failure$|Failure$)/.test(key) || (key === 'cause' && failure));
      }
    }
  }
  const history = JSON.parse(bytes);
  visit(history);
  const transformed = replacements ? Buffer.from(JSON.stringify(history, null, 2)) : bytes;
  assertPublicPaths(transformed, 'History');
  return { bytes: transformed, replacements };
}

export async function assertCorpusPaths(corpus) {
  for (const file of await files(corpus, 'manifest.json')) {
    assertPublicPaths(await readFile(file), file);
    assertPublicPaths(await readFile(path.join(path.dirname(file), 'history.json')), file);
    const manifest = JSON.parse(await readFile(file));
    for (const sidecar of await verifiedStorageFiles(path.dirname(file), manifest.in_memory_storage))
      assertPublicPaths(sidecar.bytes, `${file}: sidecar ${sidecar.file}`);
  }
}

export async function sanitizeCorpus(source, destination, prefixes) {
  assert.notEqual(path.resolve(source), path.resolve(destination), 'Never mutate original capture bytes');
  const result = [];
  for (const file of await files(source, 'manifest.json')) {
    const original = await readFile(file),
      manifest = JSON.parse(original);
    const history = await readFile(path.join(path.dirname(file), 'history.json'));
    assert.equal(sha256(history), manifest.history_sha256, 'Original capture checksum mismatch');
    const transformed = sanitizeHistory(history, prefixes);
    const sidecars = await verifiedStorageFiles(path.dirname(file), manifest.in_memory_storage);
    for (const sidecar of sidecars) assertPublicPaths(sidecar.bytes, 'Payload sidecar');
    manifest.history_sha256 = sha256(transformed.bytes);
    if (transformed.replacements)
      manifest.publication_transform = {
        kind: 'sdk-checkout-failure-stack-traces-v1',
        original_history_sha256: sha256(history),
        original_manifest_sha256: sha256(original),
      };
    const metadata = transformed.replacements ? Buffer.from(JSON.stringify(manifest, null, 2)) : original;
    assertPublicPaths(metadata, 'Manifest');
    const directory = path.join(destination, manifest.producing_sdk_version, sha256(metadata), manifest.history_sha256);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'manifest.json'), metadata, { flag: 'wx' });
    await writeFile(path.join(directory, 'history.json'), transformed.bytes, { flag: 'wx' });
    const written = new Set();
    for (const sidecar of sidecars) {
      if (written.has(sidecar.file)) continue;
      written.add(sidecar.file);
      await mkdir(path.dirname(path.join(directory, sidecar.file)), { recursive: true });
      await writeFile(path.join(directory, sidecar.file), sidecar.bytes, { flag: 'wx' });
    }
    result.push({ case: path.relative(destination, directory), replacements: transformed.replacements });
  }
  await assertCorpusPaths(destination);
  return result;
}
