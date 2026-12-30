# `@temporalio/core-bridge`

[![NPM](https://img.shields.io/npm/v/@temporalio/core-bridge?style=for-the-badge)](https://www.npmjs.com/package/@temporalio/core-bridge)

Part of [Temporal](https://temporal.io)'s [TypeScript SDK](https://docs.temporal.io/typescript/introduction/).

> [!CAUTION]
> This package is not intended to be used directly. Any API provided
> by this package is internal and subject to change without notice.

## Native binaries

The bridge installs the binary for the target operating system and CPU through an optional dependency.
Keep optional dependencies enabled when installing a Worker, and install dependencies for the deployment
platform when building a container or cross-compiling. A locally compiled binary in
`releases/<target>/index.node` takes precedence over the installed package.

## FIPS (experimental)

Prebuilt binaries use the standard [AWS-LC](https://github.com/aws/aws-lc-rs) module, which is
not FIPS-validated. To use AWS-LC's FIPS 140-3 module for bridge TLS, build from source with
`--fips` or `TEMPORALIO_FIPS=1`:

```sh
pnpm --filter @temporalio/core-bridge run build-rust-release --fips
```

Requires Rust, `protoc`, Go, CMake, Perl, and a C compiler. This does not affect
`Connection` from `@temporalio/client`, which uses Node's TLS.
