Cache each realm's `globalThis` in a `WeakMap` inside Workflow promise hooks to prevent generated script accumulation under V8 coverage.
