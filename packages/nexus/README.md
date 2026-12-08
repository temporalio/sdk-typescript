# `@temporalio/nexus`

[![NPM](https://img.shields.io/npm/v/@temporalio/nexus?style=for-the-badge)](https://www.npmjs.com/package/@temporalio/nexus)

Part of [Temporal](https://temporal.io)'s [TypeScript SDK](https://docs.temporal.io/typescript/introduction/).

- [API reference](https://typescript.temporal.io/api/namespaces/nexus)
- [Sample projects](https://github.com/temporalio/samples-typescript)

## Register a Temporal operation as a function

Use `serviceHandler` from `@temporalio/nexus` with a Nexus service definition. Each async function
receives the Temporal Nexus client and the operation input. Return the output to complete the
operation in the start response, or return a `TemporalOperationResult` to supply an explicit
result. For example, the result from `client.startWorkflow(...)` contains the operation token for
the backing Workflow.

```ts
import * as nexus from 'nexus-rpc';
import * as temporalNexus from '@temporalio/nexus';
import { Worker } from '@temporalio/worker';

const greetings = nexus.service('greetings', {
  greet: nexus.operation<string, string>(),
});

const handlers = temporalNexus.serviceHandler(greetings, {
  async greet(_client, name) {
    return `Hello, ${name}`;
  },
});

const worker = await Worker.create({ taskQueue: 'greetings', nexusServices: [handlers] });
await worker.run();
```

Functions use the default cancellation behavior of `TemporalOperationHandler`. An explicit
`TemporalOperationHandler` can be registered alongside functions to customize cancellation.
