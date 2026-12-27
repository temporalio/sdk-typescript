# Replay corpus from ordinary tests

The corpus collector is an opt-in companion to the explicit
[`testWorkflowHistory` fixture workflow](workflow-history-generation.md). The
fixture helper still captures one selected history or replays a checked-in fixture.
Corpus collection instead observes an ordinary test's executions without copying
its body into a capture callback.

## Opt in

`makeTestFunction` returns the usual AVA test function with `.history` registration:

```ts
import { defaultHistoryReplay } from './helpers-history-corpus';

test.history(defaultHistoryReplay, 'my existing test', async (t) => {
  // Keep the existing test body.
});
```

Use `test.serial.history(factory, title, implementation, ...parameters)` for serial
tests. AVA macros, their title functions, explicit parameter arguments, and loops
registering named instances are supported. Each instance retains its final AVA
title. Other AVA test functions can use `withHistoryCapture(existingTest)`; register
per-test hooks through the returned function so observation includes their RPCs.
Do not wrap the same AVA function more than once in a file.

`defaultHistoryReplay` is for the default `./workflows` bundle and converter. Other
bundles/configurations declare a reusable reference:

```ts
const replay = {
  module: 'packages/test/src/history-corpus/factories.ts',
  export: 'makeRecordedLogsReplay',
};
```

The reference names a repository-relative **source** module and exported
zero-argument function returning `ReplayWorkerOptions`, or a promise of them.
Factories and their workflow/helper sources must be committed. Factories configure
the bundle, converters/codecs, workflow interceptors, and other replay options
explicitly. They cannot depend on live fixtures or closures. See
`packages/test/src/history-corpus/factories.ts` for examples.

One factory must support every execution collected from a test. Do not opt in
tests that switch between incompatible bundles or converters for the same workflow
type. In particular, the existing multi-codec helper drives multiple incompatible
configurations inside one AVA instance; it needs separate named test instances and
factories before collection. Observable-returning bodies need an explicit async
adapter. Capture reports unsupported setups as errors, not approved exclusions.

Without `TEMPORAL_HISTORY_STAGE`, registrations delegate to ordinary AVA execution:
no observers, factory imports, environment changes, or history writes. This is an
internal launcher variable; use the command below rather than setting it manually.

## Capture and validate

After the repository build, commit the test/factory/plumbing changes, then run:

```sh
pnpm history:capture current lib/test-default-activity.js
pnpm history:replay build/history-corpus/cases
```

`current` records the actual committed source/runtime revision, not a release tag.
For an old-version experiment, pass its version instead, e.g. `1.24.0`. That mode
checks the SDK source and lockfile against `v1.24.0`; only test/capture plumbing may
differ. Never use current build output to produce an old-version case.

The capture launcher invokes the repository's AVA command with TAP output.
Candidates remain in an experiment-specific staging directory until **the entire
AVA invocation exits successfully**, including assertions, per-test teardown,
per-test hooks, shared teardown, and worker exit. Any failure finalizes no cases
from that invocation, including otherwise passing tests. Staged candidates and
logs remain for diagnosis. Split independent files into separate invocations to
avoid unnecessarily losing passing coverage.

Only SDK-created local Temporal dev-server environments are eligible. The existing
local environment helper and its server/search-attribute configuration remain in
use. Opted-in time-skipping and external-server environments are rejected;
unopted tests retain their original environment behavior. Never opt in
secret-bearing or S3/GCS cases. No payload storage driver is substituted.

The service-boundary observer records successful start, signal-with-start,
update-with-start (multi-operation), and reset responses with concrete run IDs.
It attributes RPCs using per-test asynchronous scopes, including adapted
`beforeEach`, `afterEach`, and `t.teardown` callbacks. Shared clients/workers remain
caller-owned. File-level setup executions, subprocesses, native-only starts,
server-side schedules, and hooks registered through the unadapted AVA function
are outside collection scope. Keep `t.context` as an object and mutate it rather
than replacing it during capture.

Before a local environment is torn down, collection refreshes all tracked
histories. It follows recorded child runs and continue-as-new/retry/cron successors,
fetching each complete paginated history with a run-pinned handle. Each run is a
separate case. Executions without a completed workflow task are omitted and
reported; open prefixes with a completed task are retained. Collection does not
wait for background workflows, terminate them, or change their execution.
A passing invocation containing only explicitly reported no-completed-task
omissions succeeds with zero retained cases. An empty capture with neither cases
nor omission records is an error.

## Artifacts and source identity

All generated output is ignored under `build/history-corpus/`:

- `experiments/<version>-<timestamp>/`: provenance, original AVA output, staged
  histories, omission records, and finalization counts.
- `cases/<version>/<identity>/<history-sha256>/`: immutable `manifest.json` and
  unmodified Temporal `history.json`.
- `replay/<timestamp>/`: historical source snapshots, a per-case replay plan,
  AVA output, and runtime/load-error report.
- `releases/<version>/`: optional historical plain-source build archives,
  metadata-only backport patches, inventories, and source commit references.

Manifests distinguish the **test-source commit** from the **producing SDK
revision/version/tag**, and record the factory, test file/title, registration title
(separate from a macro's final parametrized title), namespace,
workflow type/ID, concrete run ID, closed state, and history checksum. Source commits
must remain available in the attached SDK repository. No Git bundles are used.

Replay reads original committed test/workflow/helper sources, transpiles them, and
rebuilds their bundles against the SDK under test. Historical test-helper packages
resolve from those snapshots; SDK packages/native code and third-party modules
resolve from the current replay environment. The historical lockfile documents
producing dependencies; replay may expose separate source/dependency compatibility
failures. Only run trusted factories.

Replay attempts every loadable case as a separate AVA test and reports load errors
with immutable case IDs. No failures are automatically whitelisted. A producing-SDK
replay and a current-SDK replay are both required before central integration.

Use `--role producing` or `--role current` to emit publication evidence bound to
each exact manifest/history checksum. `--runtime-root PATH` explicitly selects an
already-built SDK workspace/archive without rebuilding or changing dependencies.
For example, run the current launcher with an old runtime:

```sh
pnpm history:replay build/history-corpus/releases/1.24.0/build/history-corpus/cases \
  --runtime-root build/history-corpus/releases/1.24.0 --role producing
pnpm history:replay build/history-corpus/validated-cases --role current
```

Only an entirely successful replay emits validated-case receipts. A protobuf
factory can prepare its test-schema assets using the committed snapshot's original
`build:protos` command; no current schema or workflow implementation is substituted.

The launcher groups cases by producing `source_revision`, then divides each
revision into batches of at most 100 cases in separate ordinary AVA processes.
This isolates historical factories' process-global state, including
`protobufjs.roots`, and bounds retained source-map WASM memory without changing
pinned dependencies or module caches. Every loadable case runs exactly once; a
failed batch does not skip later batches. Any batch failure or case-load error
fails the command and withholds aggregate validation receipts.

`plan.json` lists the complete invocation. When multiple batches are needed,
each `groups/<source_revision>-<batch>/` directory contains its exact plan and
AVA log; `ava.log` combines diagnostics and `report.json` records outcomes and
the original per-case checksums. A single batch retains the top-level plan/log
paths. Runtime selection and replay role apply unchanged to every batch.

### Pinned downstream CI

The pull-request `history-replay` job builds the SDK under test, checks out
`temporalio/sdk-history-corpus` at the full reviewed commit in
`packages/test/history-corpus-ref`, fetches the SDK refs documented by
`typescript/sources.json`, and strictly replays only `history-corpus/typescript`.
It starts no Temporal server, exports no histories, and supplies no skip policy.
Publication path hygiene is checked read-only before replay. CI never sanitizes
or repairs the pinned corpus in place.
The source index names the fixed SDK repository, full source commit IDs, and
durable branch/tag refs. A fetched ref resolving to another commit fails.

The initial downstream CI patch is intentionally **not landable** while the pin
is `REQUIRED_REVIEWED_CORPUS_SHA`. Publish the exact reviewed SDK source refs
first, verify their accessibility, import/review the separate corpus PR, then
replace the placeholder with that central corpus commit in the SDK pin-update
PR. Never use a moving branch or an artifact-local candidate SHA as the pin.
Local validation can substitute a temporary local commit and local source remote
without putting either stand-in into the downstream patch.

### Release artifacts and reviewed corpus updates

The existing `release-publish.yml` runs history validation alongside npm staging,
after the release-tag check. It does not publish packages or update the SDK corpus
pin. Before doing work it requires the reviewed corpus SHA and
`packages/test/history-corpus-comparator.json`: a full reviewed SDK Core source
revision, canonical shared `core-history` release-asset URL, and exact executable
SHA-256. Required placeholders fail closed; moving refs, alternate providers and
unverified binaries are not accepted.

The job creates a deterministic `/sdk-typescript` checkout of the release commit
and installs frozen dependencies there. This public path matters: stack-query
tests return source paths as application payloads, which must not be edited after
capture. The original test drivers are compiled without rebuilding native code.
The release's own `.tgz` assets then replace generated runtime outputs, including
the native bridge. Tracked SDK sources, entry points and lockfiles must remain
identical. Missing packages, mismatched versions or source-build fallback fail;
capture verifies an output-file attestation and records tarball identities.

Every SDK test file containing explicit `.history` registrations runs with
`TEMPORAL_HISTORY_ONLY=1`. This capture-only mode suppresses ordinary registrations
while retaining original hooks, macros, runtime branches and parameter loops.
No title sample, automatic exclusion or expected-failure policy is used. All
selected files are attempted; any capture failure fails the release-history job.
The flag has no effect in ordinary runs without a capture collector.

Validation order is:

1. Fetch the pinned corpus's documented sources and strictly replay its baseline
   with the release artifact.
2. Preserve fresh captures, then strictly replay them with both explicit evidence
   roles. The release artifact is the SDK under test for this release job.
3. Write a separate publication-safe copy, then replay those exact transformed
   bytes in both roles before comparison.
4. Compare the reviewed baseline and the new batch using the verified shared
   comparator. Baseline cases require exact Git-pinned bytes and current-runtime
   receipts; their producing validation belongs to the already-reviewed corpus.
   Fresh cases still require matching producing/current receipts.
5. Copy only new representatives, replay their exact staged bytes in both roles,
   and replay the complete append-only result with the release artifact.

All raw histories, failed attempts, plans and logs remain under ignored
`build/history-corpus/`. Only validated publication files and a bounded update
manifest are uploaded for the separate publisher job. An empty or fully
deduplicated batch records a no-additions no-op.

The publisher installs no dependencies and runs no SDK/workflow code. A GitHub App
restricted to `temporalio/sdk-history-corpus` needs **Contents: write** and
**Pull requests: write**, supplied through repository variable
`HISTORY_CORPUS_APP_ID` and secret `HISTORY_CORPUS_APP_PRIVATE_KEY`. Without that
configuration, the safe update artifact remains available for manual review.
The publisher revalidates checksums, payload claims, both staged replay receipts,
path hygiene and unchanged baseline cases, then appends cases, a source-index
entry and batch provenance to latest corpus `main`. It verifies indexed bytes
before a non-force push and opens a draft corpus PR. Retries reuse an existing PR
or identical branch; divergent branches are never overwritten. It never merges,
rewrites existing cases, or changes the SDK's reviewed pin.

### Publication path hygiene

`path-hygiene.mjs` replaces only exact known checkout prefixes in failure
`stackTrace` strings, including nested causes, with `/sdk-typescript`. It writes
new history/manifest identities with original-byte digests and preserves raw
captures separately. SDK flags, event order, payloads, claims and storage
representation are not rewritten. Unchanged histories retain their original
bytes. Every transformed case must pass strict producing/current replay before
it can be considered for publication.

Unknown machine-local paths fail closed. Paths inside ordinary base64 Payload
data and payload sidecars also fail rather than being silently edited. The
actionable remediation is to recapture from the public checkout path, or review
a narrowly specified additional transformation and replay its exact output;
never skip a case or weaken replay to publish it. A pinned baseline that fails
this check requires a separate reviewed corpus correction and manual pin update.

## Worker profiles and memory-backed payloads

A test with multiple replay configurations can register
`{ profiles: { plain: plainFactory, byteSkewer: codecFactory } }` instead of a
single factory reference. The multi-codec fixture binds each original worker to
its literal profile without changing connections, queues or options. Capture
checks every observed worker on the original queue and all workflow-task
identities. Unknown workers, conflicting recipes, changed connections and
replay-affecting overrides fail capture. Children and successors resolve their
own bindings; capture never silently selects a default profile.

The default `makeFakeDriver` memory backend archives only payloads referenced by
that exact run. Sidecars retain original claim keys and protobuf Payload bytes,
with hashes checked during finalization, replay and publication planning.
Factories instantiate the same named original driver/configuration; its memory
is cleared before every replay case. Custom callbacks, failure injection, missing
claims and ambiguous drivers fail closed. External providers are not fetched or
approximated.

`node scripts/history-corpus/inventory.mjs` writes the repo-wide source-site
inventory under `build/history-corpus`. Static IDs, unresolved dynamic variants
and actual replay receipts are distinct. Discovery-only registration probes
belong in ignored experiment artifacts with an audited file allowlist; they are
not part of the supported AVA capture path.

## Historical releases

The audited preparation script creates local durable backport commits and plain
source archives inside this workspace, without switching the current checkout:

```sh
node scripts/history-corpus/prepare-release.mjs 1.24.0
```

It retains the release's original tests, workflows, manifests, and dependency
lockfile. Changes are restricted to capture plumbing, factory declarations, opt-in
metadata, helper integration, and package script entries. Inspect `backport.patch`
and `experiment.json`. Follow that tag's contributor instructions to initialize
its exact Core and build with `pnpm install --frozen-lockfile` and `pnpm build`.
Coordinate native builds before starting them.
First check the bridge's lockfile with `cargo metadata --locked --format-version 1`
from `packages/core-bridge`. If the release's pinned Core and lockfile disagree,
report the release as blocked; do not update dependencies or accept a build that
rewrites its lockfile. The capture input checks reject such changes.

After committing a capture-plumbing compatibility fix, use
`node scripts/history-corpus/refresh-release.mjs VERSION` to refresh only the
collector/runner files in an existing generated archive. It verifies their previous
contents and appends a new durable source commit; it does not change release SDK
sources, dependency pins, factories, or original test bodies.

For capture from an archive, set `TEMPORAL_HISTORY_REPOSITORY` to the attached
repository and `TEMPORAL_HISTORY_SOURCE_REVISION` to its recorded backport commit.
The launcher validates archive inputs against Git objects before running.
Use that archive's SDK/build for producing replay, then replay its cases from the
current checkout. Preserve failed histories and case-scoped errors.

## Publication comparison

Fresh cases survive capture and replay unchanged. Publication comparison is a
separate, non-mutating operation:

```sh
pnpm history:dedup build/history-corpus/validated-cases build/history-corpus/deduplication.json \
  --core-history /absolute/path/to/prebuilt/core-history \
  --evidence /path/to/producing-report.json --evidence /path/to/current-report.json
```

The planner requires matching producing/current replay receipts for every case's
unchanged bytes **before** executing the explicitly supplied prebuilt Core CLI.
The release runner additionally supports a reviewed baseline: it verifies each
baseline manifest/history/sidecar against the immutable Git pin and requires
strict current-runtime evidence, rather than fabricating historical producing
receipts. Baseline representatives take precedence over equivalent fresh cases.
It calls `core-history fingerprint HISTORY.json ...` and consumes JSONL results.
There is no automatic build, download, SDK-pin change, or alternate comparator.
Comparator errors retain the affected cases and report why.

Shared history fingerprints only form candidate groups. Eligible aliases additionally
require identical committed source revision, named replay factory, workflow type,
namespace, and workflow environment. Different revisions/factories remain unproven
and are retained; unrecognized configuration/storage metadata also prevents aliases. No
TypeScript semantic interpreter or cross-source equivalence is implied. Reports
separate history-only grouping counts from authorized source/configuration aliases,
and record the comparator binary checksum and replay evidence.

The plan never rewrites or deletes histories, manifests, or payloads. Central
integration/publication remains a separate reviewed operation.

## Breadth audit

`node scripts/history-corpus/breadth.mjs` writes a syntactic inventory of test files,
registration sites and opt-ins under `build/history-corpus/`. It does not infer
semantic eligibility or runtime loop/macro expansion. The current opt-ins cover
local activity markers/timeouts/retries, update-with-start and validators,
memo/query/RawValue/retry successors, parametrized workflow cancellation, SDK flags,
protobuf conversion, and a local Nexus operation scenario in addition to the initial
activity/cancellation/child/continue-as-new cases. Historical expansion uses
`node scripts/history-corpus/expand-release.mjs VERSION` for the audited compatible
archives, preserving original bodies and reporting absent scenarios/topology exclusions.
