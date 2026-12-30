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
For release capture, pass the package version instead. That mode checks the SDK
source and lockfile against its published tag; only test/capture plumbing may
differ. Capture always uses committed sources in its own SDK checkout.

The capture launcher invokes the repository's AVA command with TAP output.
Candidates remain in a capture-specific staging directory until **the entire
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

- `captures/<version>-<timestamp>/`: provenance, original AVA output, staged
  histories, omission records, and finalization counts.
- `cases/<version>/<identity>/<history-sha256>/`: immutable `manifest.json` and
  unmodified Temporal `history.json`.
- `replay/<timestamp>/`: historical source snapshots, a per-case replay plan,
  AVA output, and runtime/load-error report.
- `release-export/`: raw captures, sanitized candidates, comparison reports and
  validated publication updates produced by the release job.

Manifests distinguish the **test-source commit** from the **producing SDK
revision/version/tag**, and record the factory, test file/title, registration title
(separate from a macro's final parametrized title), namespace,
workflow type/ID, concrete run ID, closed state, and history checksum. Source commits
must remain available through documented durable SDK refs. No Git bundles are used.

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
already-built SDK workspace without rebuilding or changing dependencies:

```sh
pnpm history:replay /path/to/cases --runtime-root /path/to/built/sdk --role producing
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

One existing integration lane (Linux x64 / Node 22) also captures opted-in SDK
tests during its normal suite run. It does not run the suite a second time or
enable capture-only selection: ordinary tests still execute. After the complete
SDK test invocation passes, including teardown, the same `captureTests` path used
by release capture finalizes candidates and checks source/SDK/environment
identities and storage checksums. Then `ci.mjs test`
strictly replays every fresh case with the PR's SDK. Failed test invocations
finalize no cases; explicit no-completed-task omissions are reported. Fresh
artifacts remain under ignored `build/history-corpus/pr`. Raw histories are not
uploaded or published, and this gate never changes the pinned corpus or runs
deduplication. The complete PR lane must produce at least one replayable history.
Capture skips no enrolled tests beyond AVA's existing runtime conditions; it does
not infer which conditional registrations should run or introduce per-test
non-producer declarations.

The pull-request `history-replay` job builds the SDK under test, checks out
`temporalio/sdk-history-corpus` at `main`, and records the commit in the job
summary. It fetches the SDK refs documented by `typescript/sources.json` and
strictly replays only `history-corpus/typescript`.
It starts no Temporal server, exports no histories, and supplies no skip policy.
Publication path hygiene is checked read-only before replay. CI never sanitizes
or repairs the checked-out corpus in place.
The source index names the fixed SDK repository, full source commit IDs, and
durable branch/tag refs. A fetched ref resolving to another commit fails.

To reproduce a run, check out the corpus commit recorded in the job summary.

### Release artifacts and reviewed corpus updates

The existing `release-publish.yml` runs history validation alongside npm staging,
after the release-tag check. It does not publish packages. It uses the checked-out
corpus snapshot and requires an SDK Core submodule revision that
includes `core-history`. It builds the comparator from that checkout using
Cargo's lockfile; no binary release or extra source pin is required.

The job creates a deterministic `/sdk-typescript` checkout of the release commit
and installs frozen dependencies there. This public path matters: stack-query
tests return source paths as application payloads, which must not be edited after
capture. The original test drivers are compiled without rebuilding native code.
The release's own `.tgz` assets then replace generated runtime outputs, including
the native bridge. Tracked SDK sources, entry points and lockfiles must remain
identical. Missing packages, mismatched versions or source-build fallback fail;
capture verifies an output-file attestation and records tarball identities.

Release capture runs the ordinary `@temporalio/test` suite once with export
enabled. It uses the same shared local dev-server setup as PR integration tests;
tests that normally start their own servers still do so. Only `test.history`
registrations export. Any test, teardown, or capture failure fails the release
job and finalizes no cases from that suite invocation.

To check capture without baseline replay or publication, start the shared server
with `bash scripts/start-test-server.sh "$TEST_SERVER_DIR"` in a disposable
directory, using the release job's Temporal CLI version. In the committed SDK
checkout with compiled drivers and restored, attested release tarballs, run:

```sh
TESTS_CLI_VERSION=v1.9.3-nexus-serialization-context \
  TEMPORAL_HISTORY_RUNTIME_ATTESTATION=build/history-corpus/release-runtime.json \
  pnpm history:capture VERSION
```

Validation order is:

1. Fetch the corpus snapshot's documented sources and strictly replay its baseline
   with the release artifact.
2. Require at least one replayable fresh capture. Preserve the raw bytes and
   strictly replay them on the verified release runtime.
3. Write a separate publication-safe copy. If any cases changed, strictly replay
   the new corpus before comparison. The verified release runtime fills both
   producing and current roles in this job only; both receipts refer to the same
   execution and exact bytes.
4. Compare the reviewed baseline and the new batch using the verified shared
   comparator. Baseline cases require exact Git-pinned bytes and current-runtime
   receipts; their producing validation belongs to the already-reviewed corpus.
   Fresh cases still require matching producing/current receipts.
5. Copy only new representatives and replay the complete append-only result with
   the release artifact. Bind the outgoing receipts to the staged cases only
   after checking the manifest, history and payload sidecar bytes against the
   fresh replay evidence.

All raw histories, failed attempts, plans and logs remain under ignored
`build/history-corpus/`. Only validated publication files and a bounded update
manifest are uploaded for the separate publisher job. A fully deduplicated
batch records a no-additions no-op.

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

## Publication comparison

The release runner's publication planner requires matching producing/current
replay receipts for every fresh case's exact bytes **before** executing the
reviewed prebuilt Core CLI. It also verifies each reviewed
baseline manifest/history/sidecar against the immutable Git pin and requires
strict current-runtime evidence, rather than fabricating historical producing
receipts. Baseline representatives take precedence over equivalent fresh cases.
It calls `core-history fingerprint HISTORY.json ...` and consumes JSONL results.
The workflow builds the comparator from the SDK's Core submodule; the planner never builds
or downloads a substitute, changes the SDK pin, or uses an alternate comparator.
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
