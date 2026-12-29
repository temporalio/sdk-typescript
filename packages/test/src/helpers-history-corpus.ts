import type { ExecutionContext, Implementation, TestFn } from 'ava';
import { inWorkflowContext } from '@temporalio/workflow';

export interface ReplayFactoryReference {
  /** Repository-relative committed TypeScript module, not compiled output. */
  module: string;
  export: string;
}

export interface ReplayFactoryProfiles {
  profiles: Record<string, ReplayFactoryReference>;
}
export type ReplayFactorySelection = ReplayFactoryReference | ReplayFactoryProfiles;

export const defaultHistoryReplay: ReplayFactoryReference = {
  module: 'packages/test/src/history-corpus/factories.ts',
  export: 'makeDefaultReplay',
};

type RegisterHistory<C> = <Args extends unknown[]>(
  factory: ReplayFactorySelection,
  title: string,
  implementation: Implementation<Args, C>,
  ...args: Args
) => void;

export function withHistoryWorkerProfile<W>(
  profile: string,
  overrides: object | undefined,
  create: () => Promise<W>
): Promise<W> {
  if (inWorkflowContext() || !process.env.TEMPORAL_HISTORY_STAGE) return create();
  // oxlint-disable-next-line typescript/no-require-imports
  const observer = require('./history-corpus/observer') as typeof import('./history-corpus/observer');
  observer.assertProfileOverrides(overrides);
  return create().then((worker) => {
    observer.bindWorkerProfile(worker as any, profile);
    return worker;
  });
}

export type HistoryTestFn<C> = TestFn<C> & {
  history: RegisterHistory<C>;
  serial: TestFn<C>['serial'] & { history: RegisterHistory<C> };
};

/**
 * Test modules may also be workflow entrypoints. Ordinary runs must not load
 * capture infrastructure, including when the bundler visits their registrations.
 */
export function withHistoryCapture<C>(test: TestFn<C>): HistoryTestFn<C> {
  let collector: typeof import('./history-corpus/observer') | undefined;
  if (!inWorkflowContext() && process.env.TEMPORAL_HISTORY_STAGE) {
    // oxlint-disable-next-line typescript/no-require-imports
    collector = require('./history-corpus/observer') as typeof import('./history-corpus/observer');
    collector.installObserver();
    test.beforeEach((t) => collector!.beginScope(t.context));
  }
  const wrapHook = (hook: any): any =>
    new Proxy(hook, {
      apply(target, thisArg, args) {
        const index = args.findIndex((arg) => typeof arg === 'function' || typeof arg?.exec === 'function');
        if (index >= 0) {
          const implementation = args[index];
          const exec = typeof implementation === 'function' ? implementation : implementation.exec;
          const wrapped = (t: ExecutionContext<C>, ...rest: unknown[]) =>
            collector!.runInScope(t.context, () => exec(t, ...rest));
          args[index] = typeof implementation === 'function' ? wrapped : { ...implementation, exec: wrapped };
        }
        return Reflect.apply(target, thisArg, args);
      },
      get(target, property) {
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? wrapHook(value) : value;
      },
    });
  const register =
    (serial: boolean): RegisterHistory<C> =>
    (factory, title, implementation, ...args) => {
      if (inWorkflowContext()) return;
      const registerTest = serial ? test.serial : test;
      if (!process.env.TEMPORAL_HISTORY_STAGE) {
        registerTest(title, implementation, ...args);
        return;
      }
      const exec = typeof implementation === 'function' ? implementation : implementation.exec;
      registerTest(
        title,
        {
          title: typeof implementation === 'function' ? undefined : implementation.title,
          async exec(t: ExecutionContext<C>, ...parameters: typeof args) {
            const teardown = t.teardown.bind(t);
            Object.defineProperty(t, 'teardown', {
              value: (callback: () => void | Promise<void>) =>
                teardown(() => collector!.runInScope(t.context, callback)),
            });
            await collector!.observeTest(
              t.context,
              factory,
              t.title,
              () => exec(t, ...parameters),
              title,
              test.meta.file
            );
          },
        },
        ...args
      );
    };
  const serial = new Proxy(test.serial, {
    apply(target, thisArg, args) {
      if (collector && process.env.TEMPORAL_HISTORY_ONLY === '1') return;
      return Reflect.apply(target, thisArg, args);
    },
    get(target, property) {
      if (
        collector &&
        process.env.TEMPORAL_HISTORY_ONLY === '1' &&
        ['only', 'failing', 'skip', 'todo'].includes(String(property))
      )
        return () => {};
      return property === 'history' ? register(true) : Reflect.get(target, property);
    },
  });
  return new Proxy(test, {
    apply(target, thisArg, args) {
      if (collector && process.env.TEMPORAL_HISTORY_ONLY === '1') return;
      return Reflect.apply(target, thisArg, args);
    },
    get(target, property) {
      if (property === 'history') return register(false);
      if (property === 'serial') return serial;
      if (collector && (property === 'beforeEach' || property === 'afterEach')) return wrapHook(target[property]);
      if (
        collector &&
        process.env.TEMPORAL_HISTORY_ONLY === '1' &&
        ['only', 'failing', 'skip', 'todo'].includes(String(property))
      )
        return () => {};
      return Reflect.get(target, property);
    },
  }) as HistoryTestFn<C>;
}
