# `@temporalio/interceptors-opentelemetry`

[![NPM](https://img.shields.io/npm/v/@temporalio/interceptors-opentelemetry?style=for-the-badge)](https://www.npmjs.com/package/@temporalio/interceptors-opentelemetry)

[Temporal](https://temporal.io)'s [TypeScript SDK](https://docs.temporal.io/typescript/introduction) interceptors for tracing Workflow and Activity executions with [OpenTelemetry](https://opentelemetry.io/).

- [Interceptors docs](https://docs.temporal.io/typescript/interceptors)
- [OpenTelemetry Interceptor example setup](https://github.com/temporalio/samples-typescript/tree/main/interceptors-opentelemetry)

Import Workflow interceptors from `@temporalio/interceptors-opentelemetry/workflow`. Use the package
root for the plugin, Client interceptors, and Worker interceptors. Existing root exports and
`lib/*` imports remain available for compatibility.

## Pre-bundling Workflows

When using `WorkflowCodeBundler`, register `OpenTelemetryPlugin` while creating the bundle so the
Workflow interceptor module is included. The plugin's `resource` and `spanProcessor` options are
used when configuring the Worker, not during bundling. Until a separate bundling-only plugin is
available, pass an empty options object with a type assertion at bundle time:

```ts
import { WorkflowCodeBundler } from '@temporalio/worker';
import {
  OpenTelemetryPlugin,
  type OpenTelemetryPluginOptions,
} from '@temporalio/interceptors-opentelemetry';

const bundler = new WorkflowCodeBundler({
  workflowsPath: require.resolve('./workflows'),
  plugins: [new OpenTelemetryPlugin({} as OpenTelemetryPluginOptions)],
});

const workflowBundle = await bundler.createBundle();
```

Then pass `workflowBundle` to `Worker.create` and register the plugin again with the real
`resource` and `spanProcessor` in the Worker's `plugins` array. Do not create the `Resource` or
`SpanProcessor` solely for the bundler.
