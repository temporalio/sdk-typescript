import { randomUUID } from 'node:crypto';
import { bundleWorkflowCode } from '@temporalio/worker';
import { QueryNotRegisteredError } from '@temporalio/client';
import { configMacro, makeTestFn } from './helpers-integration-multi-codec';
import { isBun } from './helpers';
import { unblockOrCancel } from './workflows/unblock-or-cancel';
import { unblockSignal } from './workflows/definitions';

const test = makeTestFn(() => bundleWorkflowCode({ workflowsPath: require.resolve('./workflows/unblock-or-cancel') }));
test.macro(configMacro);

for (const reuseV8Context of [false, true]) {
  for (const debugMode of [false, true]) {
    for (const enableStackTraceQueries of [undefined, false, true]) {
      test(
        `stack query option ${enableStackTraceQueries}, reuse ${reuseV8Context}, debug ${debugMode}`,
        configMacro,
        async (t, { env, createWorkerWithDefaults }) => {
          const taskQueue = `stack-option-${randomUUID()}`;
          const worker = await createWorkerWithDefaults(t, {
            taskQueue,
            reuseV8Context,
            debugMode,
            enableStackTraceQueries,
          });
          await worker.runUntil(async () => {
            const handle = await env.client.workflow.start(unblockOrCancel, {
              taskQueue,
              workflowId: randomUUID(),
            });
            for (const query of ['__stack_trace', '__enhanced_stack_trace']) {
              if (enableStackTraceQueries !== false && !isBun) {
                const result = await handle.query(query);
                t.regex(JSON.stringify(result), /unblockOrCancel/);
              } else {
                await t.throwsAsync(handle.query(query), {
                  instanceOf: QueryNotRegisteredError,
                  message: /Workflow stack traces are not enabled on this worker/,
                });
              }
            }
            t.true(await handle.query<boolean>('isBlocked'));
            await handle.signal(unblockSignal);
            await handle.result();
          });
        }
      );
    }
  }
}

for (const reuseV8Context of [false, true]) {
  (isBun ? test.skip : test)(
    `mixed debug Workers keep stack capture isolated, reuse ${reuseV8Context}`,
    configMacro,
    async (t, { env, createWorkerWithDefaults }) => {
      const enabledQueue = `stack-enabled-${randomUUID()}`;
      const disabledQueue = `stack-disabled-${randomUUID()}`;
      const enabled = await createWorkerWithDefaults(t, {
        taskQueue: enabledQueue,
        reuseV8Context,
        debugMode: true,
        enableStackTraceQueries: true,
      });
      const disabled = await createWorkerWithDefaults(t, {
        taskQueue: disabledQueue,
        reuseV8Context,
        debugMode: true,
        enableStackTraceQueries: false,
      });
      await disabled.runUntil(async () => {
        const disabledHandle = await env.client.workflow.start(unblockOrCancel, {
          taskQueue: disabledQueue,
          workflowId: randomUUID(),
        });
        await enabled.runUntil(async () => {
          const enabledHandle = await env.client.workflow.start(unblockOrCancel, {
            taskQueue: enabledQueue,
            workflowId: randomUUID(),
          });
          for (const query of ['__stack_trace', '__enhanced_stack_trace']) {
            t.regex(JSON.stringify(await enabledHandle.query(query)), /unblockOrCancel/);
            await t.throwsAsync(disabledHandle.query(query), {
              message: /Workflow stack traces are not enabled on this worker/,
            });
          }
          await enabledHandle.signal(unblockSignal);
          await enabledHandle.result();
        });
        await t.throwsAsync(disabledHandle.query('__stack_trace'), {
          message: /Workflow stack traces are not enabled on this worker/,
        });
        await disabledHandle.signal(unblockSignal);
        await disabledHandle.result();
      });
    }
  );
}
