import vm from 'node:vm';
import type { ExecutionContext } from 'ava';
import test from 'ava';
import { TypedSearchAttributes } from '@temporalio/common';
import type { Activator } from '@temporalio/workflow/internal';
import { createUnsafeRandomSource } from '@temporalio/workflow/internal';
import type { WorkflowInfo } from '@temporalio/workflow';
import { bundleWorkflowCode } from '../workflow/bundler';
import { isBun } from '../workflow/bun';
import { parseWorkflowCode } from '../worker';
import type { WorkflowBundleWithSourceMapAndFilename } from '../workflow/workflow-worker-thread/input';
import { VMWorkflowCreator } from '../workflow/vm';
import { ReusableVMWorkflowCreator } from '../workflow/reusable-vm';
import type { BaseVMWorkflow } from '../workflow/vm-shared';
import { globalHandlers } from '../workflow/vm-shared';

let bundle: WorkflowBundleWithSourceMapAndFilename;

test.before(async () => {
  bundle = parseWorkflowCode(
    (await bundleWorkflowCode({ workflowsPath: require.resolve('./fixtures/promise-stack-fixture') })).code
  );
});

test.after.always(() => globalHandlers.uninstall());

const mappedWaiting = /waiting.*promise-stack-fixture\.ts:\d+:\d+/;
const mappedError = /errorStack.*promise-stack-fixture\.ts:\d+:\d+/;

// V8 hooks and Error.prepareStackTrace are isolate-global, so these tests must be serial.
const testWithPromiseHooks = isBun ? test.serial.skip : test.serial;

for (const Creator of [VMWorkflowCreator, ReusableVMWorkflowCreator]) {
  const name = Creator.name;

  for (const firstRead of ['formatted', 'structured'] as const) {
    testWithPromiseHooks(`${name}: defer mapping until ${firstRead}, then cache both diagnostics`, async (t) => {
      const sandbox = await createSandbox(t, Creator);
      const lookups = countSourceMapLookups(t);

      const pending = sandbox.evaluate<Promise<void>>('return __TEMPORAL__.importWorkflows().waiting()');
      sandbox.evaluate('Promise.resolve()');

      t.is(sandbox.store.promiseToStack.size, 1);
      t.is(lookups(), 0);

      const stack = sandbox.store.promiseToStack.get(pending)!;
      t.truthy(stack[firstRead]);

      const mapped = lookups();
      t.true(mapped > 0);
      t.regex(stack.formatted, mappedWaiting);

      const location = stack.structured.find((location) => location.file_path?.endsWith('promise-stack-fixture.ts'));
      t.like(location, { function_name: 'Object.waiting', line: 7, internal_code: false });

      t.false(stack.formatted.includes('node:internal/promise_hooks'));
      t.false(stack.structured.some((location) => location.file_path === 'node:internal/promise_hooks'));
      t.is(lookups(), mapped);
    });
  }

  for (const aggregator of ['race', 'all', 'allSettled', 'any']) {
    testWithPromiseHooks(`${name}: Promise.${aggregator} keeps both parents without mapping`, async (t) => {
      const sandbox = await createSandbox(t, Creator);
      const lookups = countSourceMapLookups(t);

      const { first, second, aggregate } = sandbox.evaluate<Record<'first' | 'second' | 'aggregate', Promise<unknown>>>(
        `const first = new Promise(() => {});
         const second = new Promise(() => {});
         const aggregate = Promise.${aggregator}([first, second]);
         return { first, second, aggregate };`
      );

      t.deepEqual(sandbox.store.childToParent.get(aggregate), new Set([first, second]));
      t.deepEqual(new Set(sandbox.store.promiseToStack.keys()), new Set([first, second, aggregate]));
      t.is(lookups(), 0);
    });
  }

  testWithPromiseHooks(`${name}: source paths preserve Unicode, spaces, and literal percent escapes`, async (t) => {
    const source = 'workflow é %41.ts';
    const sandbox = await createSandbox(t, Creator);

    const pending = sandbox.evaluate<Promise<void>>('return __TEMPORAL__.importWorkflows().unicodeWaiting()');
    const stack = sandbox.store.promiseToStack.get(pending)!;

    t.true(stack.formatted.includes(source));
    t.true(stack.structured.some((location) => location.file_path?.endsWith(source)));
  });

  testWithPromiseHooks(`${name}: a user-defined Promise.all is not a native aggregator`, async (t) => {
    const sandbox = await createSandbox(t, Creator);
    const lookups = countSourceMapLookups(t);

    const aggregate = sandbox.evaluate<Promise<unknown>>(
      `const NativePromise = globalThis.Promise;
       class Promise {
         static async all(first, second) {
           first.then(() => {});
           second.then(() => {});
           await new NativePromise(() => {});
         }
       }
       return Promise.all(new NativePromise(() => {}), new NativePromise(() => {}));`
    );

    t.deepEqual(sandbox.store.childToParent.get(aggregate), new Set());
    t.is(lookups(), 0);
  });

  testWithPromiseHooks(`${name}: settlement releases stacks without mapping`, async (t) => {
    const sandbox = await createSandbox(t, Creator);
    const lookups = countSourceMapLookups(t);

    sandbox.evaluate('new Promise((resolve) => { globalThis.resolve = resolve; })');
    t.is(sandbox.store.promiseToStack.size, 1);

    sandbox.evaluate('resolve()');

    t.is(sandbox.store.promiseToStack.size, 0);
    t.is(sandbox.store.childToParent.size, 0);
    t.is(lookups(), 0);
  });

  testWithPromiseHooks(`${name}: calls drain sandbox microtasks before returning to the host`, async (t) => {
    const sandbox = await createSandbox(t, Creator);

    t.false(
      sandbox.evaluate<boolean>(
        `globalThis.completed = false;
         Promise.resolve().then(() => { globalThis.completed = true; });
         return completed;`
      )
    );

    t.true(sandbox.evaluate<boolean>('return completed'));
    t.is(sandbox.store.promiseToStack.size, 0);
  });

  testWithPromiseHooks(`${name}: Workflow errors and subclasses use real Workflow source maps`, async (t) => {
    const sandbox = await createSandbox(t, Creator);
    const lookups = countSourceMapLookups(t);
    const delegated = spyOnHostFormatter(t);

    for (const kind of ['Error', 'TypeError', 'Subclass']) {
      const stack = sandbox.evaluate<string>('return __TEMPORAL__.importWorkflows().errorStack(args[0])', kind);
      t.regex(stack, /^(Error|TypeError): workflow error\n/);
      t.regex(stack, mappedError);
    }

    t.is(delegated.length, 0);
    t.true(lookups() > 0);
  });

  testWithPromiseHooks(`${name}: host errors delegate regardless of subclass or constructor property`, async (t) => {
    await createSandbox(t, Creator);
    const lookups = countSourceMapLookups(t);
    const delegated = spyOnHostFormatter(t);

    class HostError extends Error {}

    const spoofed = new Error('overridden constructor');
    Object.defineProperty(spoofed, 'constructor', { value: class NotAnError {} });
    const errors = [new Error('host error'), new TypeError('host type error'), new HostError('host subclass'), spoofed];

    for (const error of errors) t.is(error.stack, `custom host stack: ${error.message}`);

    t.deepEqual(delegated, errors);
    t.is(lookups(), 0);
  });

  testWithPromiseHooks(`${name}: marked host Error captures bypass delegation`, async (t) => {
    const sandbox = await createSandbox(t, Creator);
    const lookups = countSourceMapLookups(t);
    const delegated = spyOnHostFormatter(t);

    const pending = sandbox.evaluate<Promise<void>>(
      'globalThis.Error = args[0]; return __TEMPORAL__.importWorkflows().waiting()',
      Error
    );
    t.is(lookups(), 0);

    const stack = sandbox.store.promiseToStack.get(pending)!;
    t.regex(stack.formatted, mappedWaiting);
    t.true(stack.structured.some((location) => location.file_path?.endsWith('promise-stack-fixture.ts')));
    t.is(delegated.length, 0);
    t.true(lookups() > 0);
  });

  testWithPromiseHooks(`${name}: a capture timeout does not corrupt subsequent errors or captures`, async (t) => {
    const sandbox = await createSandbox(t, Creator);

    const error = t.throws(() =>
      sandbox.evaluate(
        `globalThis.OriginalError = Error;
         globalThis.Error = class extends OriginalError {
           constructor() {
             super();
             Object.defineProperty(this, 'stack', { get() { while (true) {} } });
           }
         };
         new Promise(() => {});`
      )
    );

    t.is(error!.name, 'Error');
    t.regex(error!.message, /deadlock|timed out/i);
    t.regex(new Error('after timeout').stack!, /^Error: after timeout\n/);

    const stack = sandbox.evaluate<string>(
      'globalThis.Error = OriginalError; return __TEMPORAL__.importWorkflows().errorStack("Error")'
    );
    t.regex(stack, mappedError);

    const pending = sandbox.evaluate<Promise<void>>('return __TEMPORAL__.importWorkflows().waiting()');
    t.regex(sandbox.store.promiseToStack.get(pending)!.formatted, mappedWaiting);
  });
}

testWithPromiseHooks('reusable VM alternates real Activators without mixing Promise ownership', async (t) => {
  const first = await createSandbox(t, ReusableVMWorkflowCreator);

  const secondWorkflow = (await first.creator.createWorkflow({
    info: makeWorkflowInfo(`promise-stack-test-${++nextRunId}`),
    now: Date.now(),
    randomnessSeed: [4, 5, 6],
    showStackTraceSources: true,
  })) as BaseVMWorkflow;
  t.teardown(() => secondWorkflow.dispose());
  const secondStore = (secondWorkflow.workflowModule.evaluate('return __TEMPORAL_ACTIVATOR__') as Activator)
    .promiseStackStore;

  const firstPromise = first.evaluate<Promise<void>>('return __TEMPORAL__.importWorkflows().waiting()');
  const secondPromise = secondWorkflow.workflowModule.evaluate('return __TEMPORAL__.importWorkflows().waiting()');
  first.evaluate('Promise.resolve()');

  t.deepEqual([...first.store.promiseToStack.keys()], [firstPromise]);
  t.deepEqual([...secondStore.promiseToStack.keys()], [secondPromise]);
});

testWithPromiseHooks('reusable VM does not run aborted workflow microtasks in another workflow', async (t) => {
  const first = await createSandbox(t, ReusableVMWorkflowCreator);

  const error = t.throws(() =>
    first.evaluate(
      `Promise.resolve().then(() => {
        __TEMPORAL_ACTIVATOR__.mutateWorkflowInfo((info) => ({
          ...info,
          memo: { ...info.memo, progress: { writtenBy: 'aborted' } },
        }));
      });
      while (true) {}`
    )
  );
  t.regex(error!.message, /TMPRL1101/);

  const second = (await first.creator.createWorkflow({
    info: makeWorkflowInfo('victim'),
    now: Date.now(),
    randomnessSeed: [4, 5, 6],
    showStackTraceSources: true,
  })) as BaseVMWorkflow;
  t.teardown(() => second.dispose());
  const activator = second.workflowModule.evaluate('return __TEMPORAL_ACTIVATOR__') as Activator;
  t.is(activator.info.memo, undefined);
});

testWithPromiseHooks(
  'reusable VM drains timed-out microtasks before an already cached workflow activates',
  async (t) => {
    const first = await createSandbox(t, ReusableVMWorkflowCreator);
    const victim = (await first.creator.createWorkflow({
      info: makeWorkflowInfo('cached-victim'),
      now: Date.now(),
      randomnessSeed: [4, 5, 6],
      showStackTraceSources: true,
    })) as BaseVMWorkflow;
    t.teardown(() => victim.dispose());

    const error = t.throws(() =>
      first.evaluate(
        `Promise.resolve().then(() => {
        __TEMPORAL_ACTIVATOR__.mutateWorkflowInfo((info) => ({
          ...info,
          memo: { ...info.memo, progress: { writtenBy: 'aborted' } },
        }));
      });
      while (true) {}`
      )
    );
    t.regex(error!.message, /TMPRL1101/);

    victim.workflowModule.evaluate('');
    const activator = victim.workflowModule.evaluate('return __TEMPORAL_ACTIVATOR__') as Activator;
    t.is(activator.info.memo, undefined);
  }
);

testWithPromiseHooks('reusable VM blocks a retired context when its microtask drain fails', async (t) => {
  const first = await createSandbox(t, ReusableVMWorkflowCreator);
  const victim = (await first.creator.createWorkflow({
    info: makeWorkflowInfo('undrained-victim'),
    now: Date.now(),
    randomnessSeed: [4, 5, 6],
    showStackTraceSources: true,
  })) as BaseVMWorkflow;
  t.teardown(() => victim.dispose());
  const victimActivator = victim.workflowModule.evaluate('return __TEMPORAL_ACTIVATOR__') as Activator;

  const error = t.throws(() =>
    first.evaluate(
      `Promise.resolve().then(() => {
        __TEMPORAL_ACTIVATOR__.mutateWorkflowInfo((info) => ({
          ...info,
          memo: { ...info.memo, progress: { writtenBy: 'aborted' } },
        }));
        while (true) {}
      });
      while (true) {}`
    )
  );
  t.regex(error!.message, /TMPRL1101/);

  const retiredError = t.throws(() => victim.workflowModule.evaluate(''));
  t.regex(retiredError!.message, /retired V8 context/);
  t.is(victimActivator.info.memo, undefined);
});

testWithPromiseHooks('reusable VM keeps module caches bound to their original context after a timeout', async (t) => {
  const first = await createSandbox(t, ReusableVMWorkflowCreator);
  const second = (await first.creator.createWorkflow({
    info: makeWorkflowInfo('cache-second'),
    now: Date.now(),
    randomnessSeed: [4, 5, 6],
    showStackTraceSources: true,
  })) as BaseVMWorkflow;
  t.teardown(() => second.dispose());
  second.workflowModule.evaluate(`__TEMPORAL_ACTIVATOR__.moduleCache.set('owner', 'second')`);

  const error = t.throws(() => first.evaluate('while (true) {}'));
  t.regex(error!.message, /TMPRL1101/);

  const third = (await first.creator.createWorkflow({
    info: makeWorkflowInfo('cache-third'),
    now: Date.now(),
    randomnessSeed: [4, 5, 6],
    showStackTraceSources: true,
  })) as BaseVMWorkflow;
  t.teardown(() => third.dispose());
  third.workflowModule.evaluate(`__TEMPORAL_ACTIVATOR__.moduleCache.set('owner', 'third')`);

  t.is(second.workflowModule.evaluate('return __webpack_module_cache__.owner'), 'second');
  second.workflowModule.evaluate(`__webpack_module_cache__.written = 'second'`);
  t.is(second.workflowModule.evaluate(`return __TEMPORAL_ACTIVATOR__.moduleCache.get('written')`), 'second');
  t.is(third.workflowModule.evaluate(`return __TEMPORAL_ACTIVATOR__.moduleCache.get('written')`), undefined);
});

testWithPromiseHooks('reusable VM destroys retired contexts after their workflows are disposed', async (t) => {
  const creator = await ReusableVMWorkflowCreator.create(bundle, 1000, new Set());
  t.teardown(() => creator.destroy());
  const context = (creator as unknown as { context: vm.Context & typeof globalThis }).context;
  const initialDestructorCount = context.__temporal_globalSandboxDestructors?.length ?? 0;
  vm.runInContext('new AsyncLocalStorage()', context);
  const retiredDestructorCount = initialDestructorCount + 1;
  t.is(context.__temporal_globalSandboxDestructors!.length, retiredDestructorCount);

  const first = (await creator.createWorkflow({
    info: makeWorkflowInfo('destructor-first'),
    now: Date.now(),
    randomnessSeed: [1, 2, 3],
    showStackTraceSources: true,
  })) as BaseVMWorkflow;
  let firstDisposed = false;
  t.teardown(async () => {
    if (!firstDisposed) await first.dispose();
  });
  const second = (await creator.createWorkflow({
    info: makeWorkflowInfo('destructor-second'),
    now: Date.now(),
    randomnessSeed: [4, 5, 6],
    showStackTraceSources: true,
  })) as BaseVMWorkflow;
  let secondDisposed = false;
  t.teardown(async () => {
    if (!secondDisposed) await second.dispose();
  });

  const error = t.throws(() => first.workflowModule.evaluate('while (true) {}'));
  t.regex(error!.message, /TMPRL1101/);

  const replacement = (await creator.createWorkflow({
    info: makeWorkflowInfo('destructor-replacement'),
    now: Date.now(),
    randomnessSeed: [4, 5, 6],
    showStackTraceSources: true,
  })) as BaseVMWorkflow;
  t.teardown(() => replacement.dispose());

  await first.dispose();
  firstDisposed = true;
  t.is(context.__temporal_globalSandboxDestructors!.length, retiredDestructorCount);

  await second.dispose();
  secondDisposed = true;
  t.is(context.__temporal_globalSandboxDestructors!.length, 0);
});

// -------------------------------------------------------------------------------------------------
// Test helpers
// -------------------------------------------------------------------------------------------------

interface Creator {
  name: string;
  create(
    bundle: WorkflowBundleWithSourceMapAndFilename,
    timeout: number,
    activityNames: Set<string>
  ): Promise<VMWorkflowCreator | ReusableVMWorkflowCreator>;
}

interface TestSandbox {
  workflow: BaseVMWorkflow;
  creator: VMWorkflowCreator | ReusableVMWorkflowCreator;
  store: Activator['promiseStackStore'];
  evaluate<T = unknown>(code: string, ...args: unknown[]): T;
}

function makeWorkflowInfo(runId: string): WorkflowInfo {
  return {
    workflowType: 'unusedWorkflow',
    runId,
    workflowId: runId,
    namespace: 'default',
    firstExecutionRunId: runId,
    originalExecutionRunId: runId,
    attempt: 1,
    taskTimeoutMs: 1000,
    taskQueue: 'test',
    searchAttributes: {},
    typedSearchAttributes: new TypedSearchAttributes(),
    historyLength: 0,
    historySize: 0,
    continueAsNewSuggested: false,
    targetWorkerDeploymentVersionChanged: false,
    unsafe: {
      isReplaying: false,
      isReplayingHistoryEvents: false,
      now: Date.now,
      random: createUnsafeRandomSource(Math.random),
    },
    startTime: new Date(),
    runStartTime: new Date(),
  };
}

let nextRunId = 0;

async function createSandbox(t: ExecutionContext, Creator: Creator): Promise<TestSandbox> {
  const creator = await Creator.create(bundle, 1000, new Set());
  t.teardown(() => creator.destroy());

  const workflow = (await creator.createWorkflow({
    info: makeWorkflowInfo(`promise-stack-test-${++nextRunId}`),
    now: Date.now(),
    randomnessSeed: [1, 2, 3],
    showStackTraceSources: true,
  })) as BaseVMWorkflow;
  t.teardown(() => workflow.dispose());

  const evaluate = <T = unknown>(code: string, ...args: unknown[]): T =>
    workflow.workflowModule.evaluate(code, ...args) as T;

  return { workflow, creator, evaluate, store: evaluate<Activator>('return __TEMPORAL_ACTIVATOR__').promiseStackStore };
}

function countSourceMapLookups(t: ExecutionContext, filename = bundle.filename): () => number {
  const consumer = globalHandlers.bundleFilenameToSourceMapConsumer.get(filename)!;
  const original = consumer.originalPositionFor;
  let count = 0;

  consumer.originalPositionFor = function (position) {
    count++;
    return original.call(this, position);
  };

  t.teardown(() => {
    consumer.originalPositionFor = original;
  });

  return () => count;
}

// This spies only on the host formatter. Sandbox creation and error handling remain real.
function spyOnHostFormatter(t: ExecutionContext): Error[] {
  const original = globalHandlers.origPrepareStackTrace;
  const delegated: Error[] = [];

  globalHandlers.origPrepareStackTrace = (error) => {
    delegated.push(error);
    return `custom host stack: ${error.message}`;
  };

  t.teardown(() => {
    globalHandlers.origPrepareStackTrace = original;
  });

  return delegated;
}
