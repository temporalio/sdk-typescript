# NexGen prototype patch

Apply `nexgen-0.2.15-single-variant.patch` to NexGen 0.2.15 before regenerating the CompletionSource binding. Build NexGen with its `advanced` feature and set `NEXGEN_BIN` to that binary for `pnpm --filter @temporalio/workflow run gen:system-nexus`. The TypeScript generator then handles the single-variant oneof without a `satisfies never` error.
