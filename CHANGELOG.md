# Changelog

## [1.28.0] - 2026-12-09

### Added

- **Experimental**: Workers and clients can now read External Storage reference payloads that are encoded with the configured payload codecs and marked with `__temporal_external_storage_reference` metadata, including references in headers whether or not `codecHeaders` is set.

### Changed

- **Experimental**: `ExternalStorage.concurrency.maxDriverOperations` now applies to each client and each worker separately, instead of being shared by every client and worker that uses the same `ExternalStorage` instance.

- Core: TLS now uses AWS-LC and prefers `X25519MLKEM768` hybrid post-quantum key exchange, with classical fallback for compatibility. Building an SDK's native bridge from source requires a native C/C++ toolchain; prebuilt SDK packages do not require these build tools.
- Core: The error logged when worker shutdown times out waiting for slots to be released now names the task queue and how many workflow, activity, and local activity slots were still held.
- Core: New Core workflow compatibility flags become eligible for automatic adoption at their target Core release, normally the next minor release after introduction. Patch releases do not advance eligibility. New flags are recorded only when a workflow adopts the behavior they control. Build-time opt-ins still apply, and replay honors flags already recorded in history.

- **Experimental**: Workflow and Activity tasks that fail because of an external storage error now report the `EXTERNAL_STORAGE_FAILURE` task failure cause and are counted with `failure_reason="ExternalStorageError"`, instead of `WorkflowError` or `ActivityError`.
- **Experimental**: An error thrown by an `ExternalStorage` `driverSelector` is now wrapped in the new `ExternalStorageDriverSelectorError`, so it is reported as an external storage failure.

### :boom: Breaking Changes

- The deprecated `@temporalio/ai-sdk` and `@temporalio/google-adk-agents` compatibility packages are no longer shipped with the TypeScript SDK. Replace them in your dependencies and imports with `@temporalio/vercel-ai-sdk` and `@temporalio/google-adk`, respectively, from [temporalio/ai-integrations](https://github.com/temporalio/ai-integrations/tree/main/typescript).

### Fixed

- Core: Task polls now measure the 60-second grace for non-retryable errors from the first such error, not from the start of the poll. An error ending a long poll no longer stops the worker at once.
- Core: A failed History fetch for an uncached legacy query no longer sends its token to the Workflow Task failure RPC, which the server rejects.
- Core: Avoid an extra task poll when shutdown races with a task slot becoming available.
- Core: Replayed Local Activity timeouts now report an Activity failure with the timeout as its cause, matching live execution.
- Core: A cancellation request for an already terminated Child Workflow no longer fails the parent Workflow Task.
- Core: Canceling an external Workflow Signal whose delivery has already failed no longer fails the sending Workflow Task.
- Core: With `WorkflowErrorType::Nondeterminism` in `workflow_failure_errors`, a workflow that lang fails for nondeterminism during replay now fails once, with lang's failure, and the completion has only that `FailWorkflowExecution` command. Previously, the next event in history could replace that failure with a nondeterminism error from Core, or add a second terminal command after it, which the server refused, so the workflow task timed out and later attempts failed it without failing the workflow. A nondeterminism error that Core finds during replay no longer sends lang's commands of the replayed task, such as its `CompleteWorkflowExecution`, next to Core's fail command.
- Core: When configured to fail workflows on nondeterminism, report the failure even if replay still needs more history pages.
- Core: Calling into a worker after its shutdown has been finalized, such as completing or heartbeating an activity that finishes late, now returns an error instead of aborting the process.
- Core: Workflow task heartbeats sent while a Local Activity runs now report the Workflow's versioning behavior instead of the worker's default. Previously, a Pinned Workflow on a worker defaulting to Auto-Upgrade could be moved to a new Worker Deployment Version and fail with a nondeterminism error.
- Core: Cancelling a child workflow after it has continued-as-new now requests cancellation of the child's latest run rather than the original run, so the cancellation takes effect.

- **Experimental**: Standalone Nexus operations started with `USE_EXISTING` now attach `completionCallbacks` to an already-running operation instead of silently dropping them.

## [1.27.0] - 2026-11-25

### Added

- Core: Cloud API bindings support v0.27.0, including user group memberships, projects, project-scoped custom roles, and caller rate limit operations.
- Core: Low-level Operator Service calls support namespace soft deletion, restoration, and restore progress queries.

- Connection and native connection plugins can now wrap connecting with the experimental `connect` and `connectNative` hooks, which run in `Connection.connect` and `NativeConnection.connect` and may modify the options asynchronously before connecting.

- Core: SDK bridges can opt in at build time to preserving workflow task boundaries during replay, for new workflows only. The mode is recorded on the first successful task completion and defaults to off. Core handles tasks with no activation jobs internally, without polling workflow routines; see [Disabling chunking](../../arch_docs/workflow_task_chunking.md#disabling-chunking).

- **Experimental**: Added Nexus Handler Callbacks for standalone Nexus operations.

- Added `TLSConfig.verificationServerNames` for `Connection` and `NativeConnection` to accept a server certificate that is valid for any one of several names, for targets whose servers present different certificate names (for example, regional servers behind one global address). Requires `serverRootCACertificate`.

- New experimental `@temporalio/aws-secrets-manager` package: an `@temporalio/envconfig` extension that loads the client API key and mTLS material from AWS Secrets Manager secret IDs.
- `@temporalio/lambda-worker` now loads Temporal client credentials from AWS Secrets Manager when secret IDs are configured with `TEMPORAL_EXT_AWS_SECRETS_MANAGER_*` env vars or in the TOML config.

### Changed

- Core: Workflow task completions and failures set `resource_id` to `workflow:<workflow_id>`, on every page of a paginated completion. Activity task completions, failures, cancellations, and heartbeats set it to `workflow:<workflow_id>`, or `activity:<activity_id>` for a standalone activity. Worker heartbeats set it to `worker:<worker_grouping_key>`, the grouping key each heartbeat already reports in its host info. Proxies can identify the workflow, activity, or worker without decoding task tokens or heartbeat contents.

- **Experimental**: `signalWithStartWorkflow` now defaults an omitted task queue to the caller's task queue.

- Nexus handlers now pass the handler operation's serialization context to payload codecs and converters when decoding payloads nested in System Nexus requests, instead of no context.

### :boom: Breaking Changes

- Bun versions older than 1.4.0 are no longer supported.

- **Experimental**: Remove the generic `WorkflowOutboundCallsInterceptor.startSystemNexusOperation` hook. System Nexus operations use only their operation-specific interceptor chain before scheduling.

- The final planned release of `@temporalio/google-adk-agents` forwards to `@temporalio/google-adk` 1.x and raises the minimum Node.js version to 22.17.0.

### Fixed

- Core: Nexus operations cancelled or timed out before starting retain their cancellation or timeout failure type even when the corresponding history event omits its failure.
- Core: A Nexus operation cancelled with the `ABANDON` cancellation type that later completes, fails, or times out no longer fails workflow tasks with a nondeterminism error.
- Core: Cancelling a Nexus operation with `ABANDON` or `TRY_CANCEL` before it starts now resolves it with a failed `ResolveNexusOperationStart` carrying a cancelled failure, instead of a `ResolveNexusOperation`. Core no longer sends a second resolution when the server later records the operation's start or outcome, which lang SDKs rejected as an unknown sequence number.
- Core: With `WAIT_CANCELLATION_REQUESTED`, an operation whose cancel request fails is no longer resolved a second time when it later finishes.
- Core: Workflows no longer get stuck failing workflow tasks when an activity cancelled with the `ABANDON` cancellation type later fails or times out. Those late outcomes are now ignored, as late completions of abandoned activities already were.
- Core: Draining a metrics buffer after it has overflowed no longer panics with "You must initialize the reference before using it" (Python: `MetricBuffer.retrieve_updates`). Core already drops an instrument or attribute set when the buffer cannot accept its creation, and now also drops later recordings that depend on that dropped creation, so the next drain keeps working.
- Core: Slot gauges now reflect the current number of used and available slots after concurrent worker updates.

- Apply `maxConcurrentWorkflowTaskPolls`, `maxConcurrentActivityTaskPolls` and `maxConcurrentNexusTaskPolls`: each was accepted but ignored, so the worker polled with `min(10, maxConcurrent*Executions)` pollers whatever value was set.

- Core: Core and lang SDK flags sent with a workflow task completion that the server discards, such as an update rejected on the first task of a workflow started with a start delay, are no longer treated as recorded. Core keeps sending them with later completions until history records them. On a cached run, live and query activations still list lang flags that lang already reported in `available_internal_flags`, even before history records them, while activations that replay history list only the lang flags history has recorded, as a fresh replay would. Previously, a later `patched` call could fail replay with a nondeterminism error, and lang flags used afterward could be missing from history so that replay selected different flag-dependent behavior.
- Core: Downloading an ephemeral dev or test server binary retries a transfer that breaks while the archive streams in, such as a reset connection, instead of failing the server start.
- Core: A workflow whose first workflow task completion only rejects updates, such as an update rejected during a start delay, is now evicted from the cache afterward (reason `UNSPECIFIED`), because the server may discard that completion without recording it. Previously the cached workflow kept state from initialization that history never recorded, so it could fail a later task with a nondeterminism error when another worker had handled the first recorded task.
- Core: A local activity that finishes while the SDK answers a query attached to a workflow task now records its result on the task that delivers it. This prevents replay nondeterminism when a signal or other event arrives before that task. Command-free task coalescing remains subject to [#1737](https://github.com/temporalio/sdk-rust/issues/1737).

- Native connections now support the Operator Service RPCs for soft-deleting namespaces, restoring namespaces, and describing namespace restores.

## [1.26.0] - 2026-11-16

### Added

- **Experimental**: `StorageDriverStoreContext` and `StorageDriverSelectContext` now have an optional `namespace` field holding the namespace of the client or worker performing the operation.

- **Experimental**: Added Nexus completion notification bindings in `@temporalio/nexus/notifications`.

- Add `LocalActivityOptions.includeArgumentsInMarker` to optionally record serialized local Activity arguments in Workflow history. Defaults to `false`.

- Add opt-in `WorkerOptions.codecHeaders` to decode incoming Workflow and Activity headers and encode headers emitted by Workflows, including tracing headers. User-provided Payload headers supplied through client APIs are not automatically encoded.
- Both OpenTelemetry plugins can opt into encoding their own client tracing headers with `encodeClientHeaders: true`, using the configured client codecs without encoding other user-supplied headers.

- Workers that don't configure poller behavior now auto-enroll in poller autoscaling when the server enables it (`frontend.pollerAutoscalingAutoEnroll`); otherwise they keep using a fixed 5-poller maximum.

- `@temporalio/envconfig` adds experimental client config extensions: `loadClientConnectConfig` accepts `extensions` that read their own config from `profile.<profile>.ext.<name>` TOML tables (never rejected by strict mode) and env vars, and contribute plugins to `connectionOptions.plugins`.

- **Experimental**: `@temporalio/core-bridge` can be built from source with `--fips` or `TEMPORALIO_FIPS=1` to use FIPS-approved TLS algorithms from AWS-LC's FIPS module. See the package README.

- Nexus operation handlers now propagate their `NexusSerializationContext` to the Workflows and standalone Activities they start, which encode their results and failures (and a standalone Activity's heartbeat details) with it because these are returned to the Nexus caller. Clients decode them with the context the server returns, including handles obtained by ID and standalone Nexus operation handles. Requires a server that propagates the context.
- Added `ActivityInfo.nexusSerializationContext`. To complete a Nexus-started standalone Activity asynchronously, pass it as the `serializationContext` option of the task-token `complete`, `fail`, `reportCancellation` and `heartbeat` calls.

- Worker plugins can report a version in worker heartbeats, with the new optional `version` property on `WorkerPlugin` or the `version` option of `SimplePlugin`.

- Added `NativeConnectionOptions.keepAlive` to configure the HTTP/2 keepalive interval and response timeout, or disable keepalive with `false`. Defaults remain a 30-second interval and a 15-second timeout.

- Core: A local activity's `ActivityTask.Start` has `workflow_task` (field 21), with the started event id, attempt and start time of the workflow task in which Core dispatched it. `workflow_task` also has `previous_started_event_id`, `previous_attempt` and `previous_started_time`, which name the run's last completed workflow task, and `failed_tasks`, the started event ids of the run's last 100 failed or timed out workflow tasks. Retries that Core runs locally keep the value. Core leaves it unset for other activities.
- Core: Client environment config profiles include the raw TOML tables under `profile.<name>.ext`, keyed by extension name, for SDK envconfig extensions. Strict mode accepts any content under `ext`. The C bridge's profile JSON includes them as an `ext` object, with TOML datetimes as strings.

- Added support for an optional synchronous `flush()` hook on worker runtime loggers through the public `FlushableLogger` interface. The SDK flushes these loggers without closing them and isolates synchronous logger failures, with a stderr fallback for WARN/ERROR messages and flush-failure diagnostics.

- `@temporalio/testing` adds `DevServerConfig.startupTimeout` and `TimeSkippingServerConfig.startupTimeout`
-   to configure how long to wait for dev and time-skipping test servers to become ready.

- Nexus operation handlers now propagate their `NexusSerializationContext` to the Workflow Updates they send, which encode their result, failure and rejection with it. Update handles decode them with the context the server returns. Requires a server that propagates the context.

### Changed

- Workers that set no poller options and aren't auto-enrolled now default to a 5-poller maximum instead of `min(10, maxConcurrent*Executions)`, matching the other SDKs.

- **Experimental**: The S3 and GCS storage drivers now key payloads stored without a target under `v0/ns/{namespace}/d/sha256/...`, using the namespace of the storing client or worker (or the string `"null"` when it is unknown). Previously these payloads used `v0/d/sha256/...`.

- `@temporalio/worker` now loads the Workflow bundler, including webpack, only when Workflow code is first bundled. Workers using a prebuilt `workflowBundle` no longer load the bundler on import (#1718).

- Core: Poller pools now report their poller target to the server on each poll and in the worker heartbeat: the current target for autoscaling pools, the configured maximum for fixed-size pools. (We'll use this count on the server side for now for load balancing pollers between workers, and for creating a per-worker poller count metric.)

- Document TypeScript 5.7 as the minimum supported consumer compiler

### :boom: Breaking Changes

- `Runtime.logger` and `Runtime.options.logger` now return an SDK wrapper around the logger passed to `Runtime.install()` rather than that logger itself. The SDK no longer calls a `close()` method on runtime loggers at shutdown, and `isFlushableLogger()` is no longer exported from `@temporalio/worker/lib/logger`.

- Core: Core now rejects activation responses with a nondeterminism error if the activation contained only updates and the response rejects every update but also includes another workflow command. SDKs must return only update rejections when all validators reject an update-only activation.

- **Experimental**: A Temporal operation handler can now send only one signal per invocation through `TemporalNexusClient.signalWithStartWorkflow` and `TemporalNexusClient.getWorkflowHandle().signal`; a second one throws a `BAD_REQUEST` handler error unless the first failed. Use `TemporalNexusClient.client` for additional signals, which are not deduplicated.

- `@temporalio/nyc-test-coverage` now declares `ts-loader` as an optional peer dependency instead of installing it automatically. Coverage users running tests with ts-node must install a version of `ts-loader` compatible with their Node.js and TypeScript versions.

- `MockActivityEnvironment.run` now accepts one generic type parameter for the Activity function instead of three; callers supplying explicit type arguments must update their calls.

### Fixed

- `defaultGrpcRetryOptions` now respects a custom `maxIntervalMs` callback instead of always using the default 5-second maximum backoff interval.

- Fix `OpenTelemetryPlugin` (`@temporalio/interceptors-opentelemetry-v2`) dropping OpenTelemetry baggage across the client-to-Workflow and Workflow-to-Activity boundaries: the Workflow sandbox's propagator was hardcoded to trace-context-only, silently discarding the `baggage` header the client already sent. Trace ID and span parenting were unaffected.

- Make native `Temporal.Now` date/time methods use deterministic Workflow time and reject unsupported clock methods.

- **Experimental**: Signals sent through `TemporalNexusClient.signalWithStartWorkflow` and `TemporalNexusClient.getWorkflowHandle().signal` in a Temporal operation handler now reuse the operation's request ID, so a retried Nexus task no longer delivers the same signal twice.

- Loading a Workflow bundle no longer makes `source-map-support` retain the bundle's source map in the main thread's heap, which raised memory use and slowed `Worker.create()` when `source-map-support/register` was loaded.

- Cancel the Activity when storing heartbeat details in external storage fails, allowing it to report the failure instead of hanging.

- `@temporalio/envconfig` now converts every underscore in gRPC metadata keys to a hyphen, so keys such as `TEMPORAL_GRPC_META_X_MY_HEADER` map to `x-my-header` instead of `x-my_header`.

- Core: Preserve queued queries across workflow eviction so requests for the same run are answered instead of silently dropped.
- Core: Rejection-only update tasks no longer dispatch local activities resumed from replay before validation, allowing those tasks to remain unrecorded in workflow history.
- Core: Preparing a legacy query now remains in replay mode, preventing unrecorded local activity attempts that could execute twice or leave the workflow stuck.

- Fix Workflow Streams incorrectly treating application objects with empty `metadata` as prebuilt payloads.

- Workflow stack traces no longer percent-encode source paths that contain spaces or non-ASCII characters. `source-map` 0.7.5 and later encode the paths they return, so the Worker now escapes `%` in source names and decodes what comes back.

- Core: A workflow task failure reported with the cause `WORKFLOW_TASK_FAILED_CAUSE_EXTERNAL_STORAGE_FAILURE` is now counted on `workflow_task_execution_failed` with `failure_reason="ExternalStorageError"`, matching activity failures with the storage cause. It was previously counted as `WorkflowError`.
- Core: Ephemeral dev and test servers now complete the automatic port reservation handshake on Linux and macOS before starting, preventing intermittent address-in-use errors during TCP teardown.
- Core: Downloading an ephemeral dev or test server binary now retries transient HTTP failures, such as a `503` returned while a release is rolling out, with backoff instead of failing on the first attempt.
- Core: Resource-based worker tuners now read CPU usage and quotas from standard cgroup v1 mounts. Workers on cgroup v1 systems no longer fall back to host CPU usage and admit work based on understated container load.

- Preserve the primary error that terminated `Worker.run()` when shutdown finalization fails, logging the cleanup error instead of masking the root cause with `IllegalStateError`.

- `@temporalio/core-bridge` now loads its prebuilt native module through a literal path for each supported platform, so bundlers that embed native modules (such as `bun build --compile`) include it, and a compiled worker no longer fails at startup with `PrebuildError: No prebuilt module found at /$bunfs/...`.

- Preserve and append Activity and Nexus client interceptors when SimplePlugin merges client or worker client configuration.

- Fix a regression introduced in 1.24.0 where Workflow payload codecs received empty protobuf defaults instead of `undefined` for absent payload data, while preserving explicitly empty byte arrays.

- Fix return type inference for `MockActivityEnvironment.run`.

### Security

- Bump `rustls` in the core bridge to 0.23.46 to address [GHSA-2mjx-qc3c-rqvc](https://github.com/advisories/GHSA-2mjx-qc3c-rqvc), [GHSA-c8m5-c952-6cm4](https://github.com/advisories/GHSA-c8m5-c952-6cm4), [GHSA-h2v8-394m-p7vv](https://github.com/advisories/GHSA-h2v8-394m-p7vv), and [GHSA-w44r-93j7-qv28](https://github.com/advisories/GHSA-w44r-93j7-qv28).

## [1.25.0] - 2026-10-27

### Added

- Nexus links of type `Link.Callback` are converted to and from their Nexus wire form, so they are carried through Nexus requests and responses instead of being dropped.
- `@temporalio/interceptors-opentelemetry` and `@temporalio/interceptors-opentelemetry-v2` now expose Workflow-only `/workflow` entrypoints. Existing root exports and `lib/*` imports remain available.
- **Experimental**: External storage failures now surface as dedicated error types exported from `@temporalio/common`: `ExternalStorageDriverError`, `ExternalStorageUnregisteredDriverError`, and `ExternalStorageReferenceError`, all extending the new `ExternalStorageError` base type.
- **Experimental**: `WorkflowClient.getHandle`, `ActivityClient.getHandleWithOptions`, and `NexusClient.getHandle` can infer detached handle result types and read output `TypeInfo` from supplied Workflow, Activity, and Nexus Operation definitions. Explicit output `TypeInfo` is checked against the declared handle result type.
- **Experimental**: `ExternalStorage` now accepts cooperative concurrency limits: `maxDriverOperations` caps operations across its registered drivers, and `maxOperationsPerMessage` caps operations per top-level input or output. Drivers must acquire permits through `context.limiter`; the bundled S3 and GCS drivers use it.
- **Experimental**: `ChildWorkflowOptions.versioningOverride` can pin, auto-upgrade, or one-time route a Child Workflow independently of its parent. One-time routing is also available for client-started Workflows through `{ oneTimeTo: WorkerDeploymentVersion }`. Both require Temporal Server 1.32.0 or later. Invalid child overrides reject with `InvalidVersioningOverrideError`.
- **Experimental**: Added `list` and `fetchHistory` interception to `WorkflowClientInterceptor`. `list` interception spans one lazy iterable consumption across pagination and early termination.
- **Experimental**: `NexusSerializationContext` is now passed to payload converters, payload codecs, and failure converters for Nexus operation payloads, identifying the operation's endpoint, service, and operation name. Callers use it for inputs, summaries, results, and failures; handlers use it for inputs, synchronous results, and failures. A standalone handle obtained from `NexusClient.getHandle` has none of that information and therefore decodes without Nexus context, so contextual encodings must be self-describing and decoders must keep accepting payloads encoded without context. `GetNexusOperationResultInput` now carries the operation's `endpoint`, `service`, and `operation` when known.
- The Workflow sandbox now exposes `URLPattern`, both as a global and from the `url` module, when the Worker runs on Node.js 23.8 or later. On older Node.js versions, `URLPattern` remains undefined inside Workflows.
- **Experimental**: Nexus workers decode Temporal System Nexus inputs sent by the server with the System Nexus converter.
- `SearchAttributeKey` is now exported from the `@temporalio/common` package root.
- **Experimental**: Added opt-in payload caching for External Storage. Pass a `PayloadCache`, such as `InMemoryPayloadCache`, as the `payloadCache` option of a Client or Worker to cache External Storage payloads.
- **Experimental**: Workflows can signal another Workflow and start it when absent with `signalWithStartWorkflow`.
- **Experimental**: Workflow outbound interceptors can intercept Temporal System Nexus calls generically with `startSystemNexusOperation` or specifically with `signalWithStartWorkflow`.
- The Workflow sandbox now exposes `atob` and `btoa`.

### Changed

- **Experimental**: `createEventGroup(...)` now takes the Event Group's ID as its first and only required argument; user-provided IDs are used verbatim and should not contain sensitive information. The optional label is a codec-encoded Payload on the second argument, the type is now `EventGroup` (previously `EventGroupMarker`), and direct Event Group attachment is supported on more APIs.
- `RetryPolicy.maximumAttempts` accepts `0` as another way to specify unlimited attempts, alongside `Infinity`.
- Updated `unionfs` from 4.5.1 to 4.6.0, `@grpc/grpc-js` from 1.12.4 to 1.12.7, `smol-toml` from 1.6.1 to 1.7.1, and `tar` from 7.5.11 to 7.5.21.
- Updated `ms`, adding month units and fixing duration type declarations under modern Node.js module resolution.
- `@temporalio/create` checks for updates in the background and displays cached notifications on subsequent interactive runs.
- AI integrations are now maintained and released independently in [temporalio/ai-integrations](https://github.com/temporalio/ai-integrations/tree/main/typescript). `@temporalio/ai-sdk` and `@temporalio/google-adk-agents` remain as compatibility wrappers forwarding their public entrypoints to `@temporalio/vercel-ai-sdk` and `@temporalio/google-adk`. Existing import paths can be retained; new applications should use the standalone names. `@temporalio/langsmith`, `@temporalio/openai-agents`, and `@temporalio/strands-agents` retain their package names. The integrations' implementations, tests, and API documentation are no longer built in this repository; the two wrappers have separate forwarding tests.
- Workers now refuse to load and execute Workflow bundles produced with a different SDK version. This unsupported practice previously resulted in subtle, hard-to-diagnose issues.

### Deprecated

- Undocumented imports through `@temporalio/*/lib/*` are deprecated. Where present, the wildcard remains temporarily as a compatibility fallback. `@temporalio/common` explicitly supports `@temporalio/common/encoding`, `@temporalio/common/protobufs`, `@temporalio/common/proto-utils`, and `@temporalio/common/time`

### :boom: Breaking Changes

- **Experimental**: Nexus Workflow Updates now require `waitForStage` to be explicitly set to `ACCEPTED`.
- The `@temporalio/google-adk-agents` compatibility wrapper now requires Node.js 22.12.0 or later and Google ADK 2.0, matching `@temporalio/google-adk`. The wrapper preserves import paths, but the ADK upgrade and renamed workflow random stream still require draining affected in-flight Workflows or using separate task queues for the cutover.
- Undocumented package subpaths that are not covered by a package's explicit export map no longer resolve.
- SDK and contrib packages now declare `protobufjs` (`^8.7.1`) and `long` (`^5.3.2`) as peer dependencies rather than relying on separately installed copies. Package managers that do not automatically install peers require applications to add these dependencies explicitly. `@temporalio/proto` retains its regular runtime dependencies.

### Fixed

- Workflow code that blocks the sandbox past its time limit now fails with the `[TMPRL1101]` deadlock diagnostic (#2426).
- Corrected the Schedule `catchupWindow` documentation to state that omitted values use the Temporal Server's configured default.
- **Experimental**: A Standalone Activity started from a Nexus operation handler directly through `ActivityClient`, rather than through `TemporalNexusClient.startActivity()`'s guarded call, now inherits the handler's Nexus request ID and inbound links.
- A workflow task that arrives while a Workflow waits on a Local Activity, such as a legacy query, now waits until the current workflow task is reported. Previously it replaced that workflow task, which then timed out on the server and could leave the Workflow stuck on a nondeterminism error (temporalio/sdk-rust#1640).
- `WorkflowExecutionAlreadyStartedError` now exposes the `runId` of the already-running Workflow Execution when the server provides it in the error details (#1838).
- Corrected the protobufjs dependency declarations to prevent `historyFromJSON` failing with `type must be a Type` when npm installs separate protobufjs copies alongside a dependency on an older protobufjs major (#2514).
- Fixed a race where finishing a Worker could shut down the shared Runtime while another Worker or replay was being prepared, causing replay creation to fail with a native handle type error.
- Core: Replay now preserves which local activity results were delivered together for newly recorded histories. This prevents local activity scheduling which was conditional on local activity resolution order from assigning recorded results to different handles. Older markers keep their existing behavior.
- Core: Workflow poll balancing now lets non-sticky pollers use capacity after sticky pollers reach their configured or autoscaled polling limit.
- Core: Every path that fails a workflow task now only reports the failure to server on the task's first attempt, and later attempts are left to time out. Previously `PayloadsTooLarge` failures and history fetch failures were re-reported on every attempt.
- Core: The `workflow_task_execution_failed` metric is now recorded for every failed workflow task attempt, including attempts whose failure was not sent to the server.
- Core: Worker shutdown now drains activity completions that are still flushing their result to the server before finishing.
- Workflow conditions are no longer evaluated in a workflow task that only delivers updates and rejects all of them.
- `JsonPayloadConverter` no longer produces a payload with undefined data for values with no JSON representation, such as functions, symbols, and objects whose `toJSON` returns `undefined`. The default payload converter now throws a `ValueError` for these values, including symbols, which previously caused a `TypeError` while building the error message.
- Update-with-Start gRPC errors now include the decoded operation error code and message in the first line of the stack trace.
- `@temporalio/create` now supports comments and trailing commas in `tsconfig.json` files when creating projects.
- Fixed Worker crashes when running with `node --watch` by ignoring unrecognized messages from Workflow Worker threads.

### Security

- Updated `rustls-webpki` to 0.103.16 ([RUSTSEC-2026-0382](https://rustsec.org/advisories/RUSTSEC-2026-0382)).

## [1.24.0] - 2026-09-14

### Breaking Changes

- `@temporalio/openai-agents` now requires `@openai/agents-core` and `@openai/agents-openai` `~0.14.3`. A project
  pinned to `0.13.x` or earlier hits a peer dependency conflict until it upgrades.
- **Experimental**: External storage `StorageDriverSelector` now receives a
  `StorageDriverSelectContext` instead of a `StorageDriverStoreContext`. Update the parameter
  type; the new type carries the same `abortSignal` and `target` fields.

### Added

- **Experimental**: New methods for `ActivityHandle`: `pause`, `unpause`, `updateOptions` and `restoreOriginalOptions`.
- `ActivityHandle.describe` now accepts options that can be used to include additional data associated
  with activity execution, such as input and result.
- **Experimental**: `@temporalio/openai-agents` can run OpenAI Agents `SandboxAgent`s as Temporal Workflows. SandboxAgent
  operations are Activities; hosted tool credentials and sandbox environment values that reference allowlisted Worker
  environment variables are resolved on Worker so their values are not recorded in Workflow history.
- **Experimental**: Added `rawValueTypeInfo`, which allows `RawValue` inputs and results to be preserved across
  serialization boundaries when explicitly configured on TypeInfo-aware APIs.
- **Experimental**: External Storage download and upload metrics are now reported to Core on Workflow Activation
  completions and included in its workflow-task duration log.

### Changed

- Standalone Activities APIs are stable.
- `ActivityClient` now passes serialization context to data converter when interacting with standalone activities.
- A workflow query issued from inside a Nexus operation handler now propagates the link the server
  returns for the workflow that processed it, so the caller's Nexus operation event points back at
  the queried workflow.
- A `common.v1.Link.Workflow` now serializes to `temporal:///namespaces/{ns}/workflows/{wid}/{rid}`
  with the optional `reason` as a query param, matching the other SDKs; previously it reused the
  workflow event path and dropped `reason`. Inbound Workflow links are now parsed as well.

### Fixed

- Activity errors converted to `ApplicationFailure` now preserve native `Error.cause` chains in serialized failures.
- Nexus handlers now report uncaught Workflow and standalone Activity already-started errors as
  non-retryable `INTERNAL` Handler Errors, preventing retries when ID reuse or conflict
  policies reject duplicate execution IDs.
- Workflow activation failures now retain Workflow state until Core eviction, preventing premature
  execution-context disposal after converter or codec errors.
- Fixed non-sticky Workflow Task poller starvation on Workers configured with a small Workflow cache
  (`maxCachedWorkflows`). Sticky pollers could consume every Workflow-cache permit and starve the
  non-sticky poller, so a Worker could stop accepting new Workflows until a poll timed out (up to
  ~60s). (Core fix: temporalio/sdk-rust#1534.)
- Bumped the core-bridge HTTP/2 client stack (h2 0.4.13 → 0.4.19, hyper 1.8.1 → 1.11.0), picking up
  upstream fixes for stream-cancel flow-control leaks and missed wakeups on reset/trailers that can
  affect cancellation-heavy long-poll workloads.

## [1.23.0] - 2026-08-25

### Breaking Changes

- Major upgrade of `protobufjs` to v8 and `protobufjs-cli` to v2.

  Temporal's protobuf messages types generated by `protobufjs` are exposed as part of our public
  API surface (mostly through `@temporalio/proto` and `Client`'s raw gRPC interfaces). This
  upgrade introduces some minor changes in the `protobuf` types that are generated for them. The
  large majority of applications either don't reference those types directly or do not use those
  types in way that would be affected by these changes.

  You may however want to consider the following user-facing and potentially breaking changes:

  - Applications that use the Protobuf Payload Converters with their own `.proto` files will need
    to upgrade their own `protobufjs` dependency to v8. A root built with v7 still works for binary
    payloads, but JSON-encoded payloads will fail at runtime with `TypeError: type must be a Type`.

  - The constructor on generated message types is no longer publicly accessible, which means that
    `new SomeMessage()` no longer compiles. Use `SomeMessage.create({ ... })` instead. Use of the
    constructor was never officially supported, and would have previously resulted in a runtime error.

  - The `getTypeUrl` method on generated message types is no longer declared.

  - A field holding its default value is no longer materialized as an own property on decoded
    messages. This applies both to JSON-encoded payloads, which are now spec-compliant and _omit_
    such fields rather than writing them out, and to binary ones, since `protobufjs` v8 no longer
    sets them when decoding. Reading the field still yields its default (`msg.someEnum` is still
    `0`), but it no longer shows up in `Object.keys`, object spreads, or a deep equality comparison
    against a message built with `create({ someEnum: 0 })`. Unknown fields are still ignored when
    parsing JSON.

  - `protobufjs` renamed the generated "properties" interfaces from `IFoo` to `Foo.$Properties`,
    and added a companion `Foo.$Shape` that narrows `oneof` fields. We still expose `IFoo` as an
    alias of `Foo.$Properties` preserving backward compatibility with type definitions that rely
    on the legacy spelling. Note that we may choose to deprecate the legacy spelling at some point
    in the future to encourage adoption of protobufjs' roadmap.

### Added

- `createPayloadValidationError` in `@temporalio/common` creates a non-retryable
  `ApplicationFailure` with structured Payload validation details when provided. Passing `null` or
  `undefined` produces a failure without details.
- **Experimental**: Nexus operation definitions can provide `TypeInfo` for Workflow callers and operation handlers.
  Workflow-backed asynchronous handlers must configure matching TypeInfo on the backing Workflow.
- **Experimental**: Standalone Nexus Clients can use operation `TypeInfo`, including output conversion on detached
  operation handles.
- **Experimental**: Workflow and standalone Activities can use `TypeInfo` to convert inputs and results, including
  Local Activities, retained and detached Client handles, and asynchronous completion.
- Core logs written directly to the console can now use compact, pretty, or newline-delimited JSON
  output via `telemetryOptions.logging.console.format`.
- **Experimental**: Workflow Clients can now use `TypeInfo` to encode Workflow inputs and decode Workflow results.
- **Experimental**: Query definitions and string-named Client Queries can now provide `TypeInfo` for converting Query
  arguments and results.
- **Experimental**: Update definitions and named Update calls can use `TypeInfo` to convert Update arguments and
  results.
- **Experimental**: `@temporalio/google-adk-agents` package for running Google ADK agents as durable Temporal Workflows,
  requiring `@google/adk@>=1.5.0 <1.6.0` as a peer dependency.
  ADK's OpenTelemetry agent-loop spans can be exported replay-safely from the Workflow sandbox by composing with
  `OpenTelemetryPlugin` from `@temporalio/interceptors-opentelemetry`; see the package README's telemetry section.
- **Experimental**: `TemporalOperationHandler` can now use Standalone Activities as asynchronous
  Nexus Operation backing executions through `TemporalNexusClient.startActivity` and
  `typedActivity`.
- **Experimental**: Signal definitions can now provide `TypeInfo` for converting Signal arguments on Client and
  Workflow callers and in Workflow handlers.
- **Experimental**: Workflows can now use `TypeInfo` for Child Workflow inputs and results and continue-as-new inputs.
- **Experimental**: String-named Signal calls can now provide `TypeInfo` through explicit options on Client and
  Workflow handles and in signal-with-start requests.
- **Experimental**: Experimental support for _Event Groups_. **Event Groups**
  is a new form of Workflow-level metadata that allows for improved
  visibility into a Workflow execution's history by grouping logically
  related Events together based on user-defined or system-inferred criteria.

### Changed

- Nexus is now generally available (GA) for calling Nexus Operations from Workflows and handling
  Workflow-backed Operations with `WorkflowRunOperationHandler`.
- `@temporalio/ai-sdk` now requires `ai@>=7.0.59` as a peer dependency, up from `7.0.0`, since
  earlier releases threw a `TypeError` on import in runtimes without a global `fetch`.
- A Payload Converter or Payload Codec that fails to decode a Nexus Operation's input with a
  non-retryable `ApplicationFailure` of type `PayloadValidationError` now results in a `BAD_REQUEST`
  Nexus Handler Error instead of `INTERNAL`, so the caller is not retried on invalid input. The
  original `ApplicationFailure` is retained as the Handler Error's cause. Any other failure from the
  data converter is unchanged.
- `SimplePlugin` no longer appends its `workerInterceptors.workflowModules` to worker options when
  the worker uses a prebuilt `workflowBundle`, as module paths cannot be resolved in that case;
  they are instead applied at bundling time, through the plugin's `configureBundler` method.

### Fixed

- Local Activities now fall back to a registered `default` activity when the requested type is not
  registered, matching non-local Activity dispatch. Previously the Workflow Task failed immediately
  with `ReferenceError` even if `default` was registered.
- **Experimental**: Fixed compatibility with Bun 1.4, including reusable VM context switching,
  microtask handling, and Worker thread shutdown.
- **Experimental**: The external storage S3 and GCS drivers now use `hash_algorithm` and `hash_value` instead of
  `hashAlgorithm` and `hashValue` in their claims. The GCS driver additionally uses `object_name` instead of
  `object`. Retrieval still accepts the old key names.
- Fixed issue where replaying a workflow with Local Activities scheduled from a nested Promise could
  trigger a nondeterminism error.
- `msOptionalToTs()` was incorrectly converting durations of `0` to `undefined`, resulting in incorrect behaviors
  in various places that takes optional durations where `0` is a legitimate value, e.g. `ApplicationFailure.nextRetryDelay()`. Durations of `0` are now properly preserved.

## [1.22.0] - 2026-08-05

### Added

- **Experimental**: Added `TypeInfo` and `TransferTypeConverter` to `@temporalio/common` for converting
  application values to and from serialization-friendly transfer types and supplying converter-specific hints.
- Workers can now configure the number of activity slots reserved for eager execution per
  workflow task with `maxEagerActivityReservationsPerWorkflowTask`. Setting it to zero disables
  eager activity execution.
- UpdateWorkflow-backed Nexus operations. A Temporal Nexus operation can now be backed by a Workflow
  Update via `TemporalNexusClient.getWorkflowHandle(...).update(...)`, in addition to a Workflow run.
  The Update request carries the Nexus request ID (for deduplication), the request links, and a
  completion callback bearing the operation token, so the Update's completion is delivered back to the
  Nexus caller. Only asynchronous, `ACCEPTED`-stage updates are supported (a callback URL is
  required); an update that has already completed is returned synchronously, and a completed-with-error
  update (e.g. a validation rejection) surfaces as a failed Nexus operation. Cancellation is
  customizable via the `cancelWorkflowUpdate` handler option; the default rejects with a
  `NOT_IMPLEMENTED` handler error.
- `@temporalio/ai-sdk`: `listToolsActivity`/`callToolActivity` now reuse a single MCP client connection
  across repeated invocations for the same server instead of creating and closing one on every call.
  Configure the idle window via the new `mcpConnectionIdleTimeout` option on `createActivities` and
  `AiSdkPluginOptions` (defaults to 5 minutes); pass `mcpConnectionIdleTimeout: 0` to opt out and restore
  the original behavior for MCP servers/transports that don't tolerate a reused or concurrent session.

### Changed

- Updated Core to `65b25ada` (`temporal-core` 0.6.0)

### Deprecated

- **Experimental**: Bun versions older than 1.4.0 are deprecated and will not be supported in a future release. Please
  upgrade to Bun 1.4.0 or later.

### Fixed

- strands: Declare `zod` as a peer dependency.
- strands: MCP connections are no longer disconnected while being used by a `callTool` or `listTools` activity.
- workflow-streams: `WorkflowStream.onPoll` no longer serves a stale log index for a poll that
  was parked across a `truncate()` call, which could silently skip events.
- Workflows no longer retain completion state when a child Workflow fails or is cancelled before starting.
- Local Activity tests now use `makeTestFunction` to manage their test environment.

### Security

- Bumped the vendored `quinn-proto` in `@temporalio/core-bridge`'s `Cargo.lock` from 0.11.14 to
  0.11.15, clearing GHSA-4w2j-m93h-cj5j / RUSTSEC-2026-0185 (unbounded out-of-order stream
  reassembly DoS) for downstream image scanners.

## [1.21.1] - 2026-07-23

### Fixed

- strands: Add `@aws-sdk/client-s3` to the workflow bundler ignore list, fixing bundler errors when
  using the S3-backed `context-offloader` vended plugin. The package is dynamically imported
  worker-side and is never reached from workflow code.

## [1.21.0] - 2026-07-23

### Added

- **Prerelease, Experimental**: You can now configure external storage on your `DataConverter` via the new
  `externalStorage` option to offload large payloads out of Temporal Server. When set, payloads larger
  than the configured `payloadSizeThreshold` are stored via your `StorageDriver`(s) and retrieved
  transparently, keeping large arguments, return values, and heartbeat details out of the Temporal Server
  database. `ExternalStorage` and the `StorageDriver` types are exported from `@temporalio/common`.
- **Prerelease, Experimental**: AWS S3 external storage driver: This release introduces a
  [package](https://github.com/temporalio/sdk-typescript/tree/main/contrib/external-storage-s3) which
  can be used with external storage to offload large payloads to S3 buckets in AWS instead of inlining them
  into workflow history.
- **Prerelease, Experimental**: GCP GCS external storage driver: This release introduces a
  [package](https://github.com/temporalio/sdk-typescript/tree/main/contrib/external-storage-gcs) which
  can be used with external storage to offload large payloads to GCS buckets in GCP instead of inlining them
  into workflow history.
- `ResourceBasedController` can now be shared by resource-based tuners across multiple Workers in the same process.
- **Experimental** New `@temporalio/strands-agents` package for building workflows with Strand Agents.
- **Experimental**: `@temporalio/openai-agents` now supports streaming model events from Workflows.

- Added opt-in `envconfig` support to the test workflow environment. This enables testing against arbitrary
  Temporal server environments (i.e. local, staging, prod)

### Breaking Changes

- By default, workers now proactively validate outbound payload/memo sizes before sending: a field
  over the warn threshold is logged
  (`[TMPRL1103]` at `WARN`) but still sent, while a task completion over the error limit is failed
  retryably (`[TMPRL1103]` at `ERROR`) instead of sent. Previously these reached the server, which
  terminated the workflow or failed the activity non-retryably; failing retryably instead lets a
  corrected workflow or activity be redeployed and recover. Tune warn thresholds via
  `NativeConnectionOptions.payloadLimits`. If you use a proxy between the worker and server that
  alters the size of payloads (e.g. compression, encryption, external storage), it is advised that
  you disable size enforcement by setting `disablePayloadErrorLimit: true` on the worker.
- `@temporalio/ai-sdk` now targets Vercel AI SDK v7, requiring Node 22.12.0+.

### Changed

- User metadata fields (staticSummary, staticDetails, currentDetails, activity summary, timer
  summary) are no longer marked as experimental.

### Fixed

- Nexus operation handlers now preserve `nexus.HandlerError` values thrown by payload codecs and converters.
- `temporal_worker_task_slots_used` no longer counts reserved but unused task slots as in use.
- When worker heartbeats are enabled, host CPU and memory are sampled at the configured heartbeat interval rather than every 100ms.

### Fixed

- strands: add `@aws-sdk/client-s3` to the workflow bundler ignore list, fixing bundler errors when
  using the S3-backed `context-offloader` vended plugin. The package is dynamically imported
  worker-side and is never reached from workflow code.

- `TEMPORAL_TLS` existing behavior when enabled was to _disable_ TLS configuration. This has been corrected,
  setting `TEMPORAL_TLS` now _enables_ TLS configuration

## [1.20.3] - 2026-07-13

### Fixed

- Workflow Bundler: further strengthening of the `__webpack_module_cache__` replacement logic, addressing regressions introduced by the fix in 1.20.1.

## [1.20.2] - 2026-07-08

### Fixed

- langsmith: resolve workflow interceptor module by absolute path

## [1.20.1] - 2026-07-07

### Fixed

- Workflow Bundler: fix a bug in our replacement of `__webpack_module_cache__` logic introduced by webpack 5.108.0, resulting in breaking workflow context isolation (fix #2170).

## [1.20.0] - 2026-07-07

### Added

- New `@temporalio/langsmith` package for tracing Temporal apps to [LangSmith](https://smith.langchain.com/).
  It hooks the client, Workflow, and Activity interceptors so a Workflow and the Activities it runs show up
  as a single LangSmith run tree.

### Changed

- protobufjs bumped to ^7.6.4
- Updated Core to `5df57f6d`. Package-visible changes from this update include:
  - `NativeConnection` initialization now retries without gRPC gzip compression if the server
    cannot decompress the eager `GetSystemInfo` call.
  - Workflow replay now honors SDK flags already recorded in history even when the server does not
    advertise SDK metadata support.
  - OTLP metric export failures from Core's periodic metric reader are now logged through Core
    telemetry.
- `@temporalio/openai-agents`: Query handlers and update validators now derive trace span IDs from the SDK's
  replay-safe random source instead of a private seeded PRNG. This removes the old seed-collision workaround
  and gives read-only handlers distinct, well-formed span IDs.

## [1.19.2] - 2026-07-13

### Fixed

- Workflow Bundler: further strengthening of the `__webpack_module_cache__` replacement logic, addressing regressions introduced by the fix in 1.19.1.

## [1.19.1] - 2026-07-07

### Fixed

- Workflow Bundler: fix a bug in our replacement of `__webpack_module_cache__` logic introduced by webpack 5.108.0, resulting in breaking workflow context isolation (fix #2170).

## [1.19.0] - 2026-07-01

### Added

- Added experimental `WorkerOptions.patchActivationCallback` to control whether newly encountered Workflow patches
  activate and write a patch marker.
- Nexus operation link propagation for signals. When a Nexus operation handler signals a workflow
  (including signal-with-start), the inbound Nexus request links are now forwarded onto the signaled
  workflow so its history events link back to the caller, and the link the server returns for the
  signaled event is attached to the caller workflow's Nexus operation history event. This makes the
  caller and callee mutually navigable in the UI for signal-based Nexus operations.
- Added `@temporalio/interceptors-opentelemetry-v2` to support OpenTelemetry JS SDK 2.
- Expose continue-as-new backoff start interval.
- add nondeterministic `unsafe.random` for read-only contexts.

### Breaking Changes

- `WorkflowHandle.runId` in `@temporalio/nexus` is now an optional property to support creating a handle using only a workflow ID.
- Enable gRPC gzip compression by default. Can be disabled by passing `grpcCompression: { codec: none }` when constructing a `NativeConnection`.
- bump required Node version to 20.3.0.

### Changed

- Standalone Nexus operation links are now formatted to align with server side support.
- Standalone Nexus operation links are now forwarded on start workflow and signal requests.
- `protobufjs` bumped to 7.6.2
- Rename @temporalio/openai-agents tracing sink to the reserved \__temporal_ prefix

### Fixed

- fix(openai-agents): correct misleading legacy-query comment in resolveQueryKey
- avoid logging `NativeConnection` on worker startup
