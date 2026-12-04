# `@temporalio/core-bridge`

[![NPM](https://img.shields.io/npm/v/@temporalio/core-bridge?style=for-the-badge)](https://www.npmjs.com/package/@temporalio/core-bridge)

Part of [Temporal](https://temporal.io)'s [TypeScript SDK](https://docs.temporal.io/typescript/introduction/).

> [!CAUTION]
> This package is not intended to be used directly. Any API provided
> by this package is internal and subject to change without notice.

## FIPS (experimental)

Prebuilt binaries are not FIPS-validated. To use [AWS-LC's FIPS module](https://github.com/aws/aws-lc-rs#fips)
for bridge TLS, build from source with `--fips` or `TEMPORALIO_FIPS=1`:

```sh
pnpm --filter @temporalio/core-bridge run build-rust-release --fips
```

Requires Rust, `protoc`, Go, CMake, Perl, and a C compiler. This does not affect
`Connection` from `@temporalio/client`, which uses Node's TLS.

## Internal lifecycle diagnostics

Set `TEMPORAL_TRACE_NATIVE_CALLS=true` before starting the process to trace bridge
calls, object identities, pending calls at runtime shutdown, and native future
phases to stderr. Dropped native promises also carry their initiating JavaScript
call site in `nativeCall`. Object arguments are identified, not serialized.

Rust `UNSETTLED` entries identify the future's operation type, Core runtime address,
last phase, and whether its task was unwinding a panic. The guard exists before
spawning, so tasks cancelled before their first poll are visible. A
`settlement-enqueued` event means settlement was queued to the JS thread, not that
the JS callback has run. Runtime addresses may be reused after destruction.

Combine with `TEST_LOG_LEVEL=DEBUG` in SDK tests and `RUST_BACKTRACE=1` for panic
backtraces. Search for `UNSETTLED`, `dropped promise created at`, and
`runtime shutdown; pending calls`. Native diagnostics bypass buffered Core logging
so they can survive log-exporter teardown. These diagnostics are intentionally
verbose and can change race timing; they do not change lifecycle ordering or
catch/suppress native panics.
