import {
  ScheduleClient,
  type Client,
  type ScheduleDescription,
  type ScheduleHandle,
  type ScheduleOptions,
  type ScheduleOptionsAction,
  type ScheduleOptionsStartWorkflowAction,
  type ScheduleUpdateOptions,
  type Workflow,
} from '@temporalio/client';

declare function noArgs(): Promise<void>;
declare function required(name: string, count: number): Promise<string>;
declare function optional(name?: string): Promise<void>;
declare function rest(...names: string[]): Promise<void>;
declare function list(names: readonly string[]): Promise<void>;

const s = { scheduleId: 'schedule', spec: {} };
const start = { type: 'startWorkflow', taskQueue: 'queue' } as const;

export async function create(client: Client): Promise<void> {
  await client.schedule.create({ ...s, action: { ...start, workflowType: noArgs } });
  await client.schedule.create({ ...s, action: { ...start, workflowType: noArgs, args: [] } });
  await client.schedule.create({ ...s, action: { ...start, workflowType: required, args: ['a', 1] } });
  await client.schedule.create({ ...s, action: { ...start, workflowType: required, args: ['a', 1] as const } });
  await client.schedule.create({ ...s, action: { ...start, workflowType: optional } });
  await client.schedule.create({ ...s, action: { ...start, workflowType: optional, args: ['a'] } });
  await client.schedule.create({ ...s, action: { ...start, workflowType: rest, args: ['a', 'b'] } });
  await client.schedule.create({ ...s, action: { ...start, workflowType: list, args: [['a']] } });
  await client.schedule.create({ ...s, action: { ...start, workflowType: 'byName', args: [1, 'a'] } });
  await client.schedule.create<typeof required>({
    ...s,
    action: { ...start, workflowType: 'required', args: ['a', 1] },
  });
  await client.schedule.create({
    ...s,
    action: {
      ...start,
      workflowType: required,
      args: ['a', 1],
      workflowId: 'workflow',
      memo: { key: 'value' },
      searchAttributes: { key: ['value'] },
      typedSearchAttributes: [],
      retry: { maximumAttempts: 1 },
      workflowExecutionTimeout: '1d',
      workflowRunTimeout: '1h',
      workflowTaskTimeout: '10s',
      staticSummary: 'summary',
      staticDetails: 'details',
    },
  });
  // @ts-expect-error required args are missing
  await client.schedule.create({ ...s, action: { ...start, workflowType: required } });
  // @ts-expect-error args of the wrong types
  await client.schedule.create({ ...s, action: { ...start, workflowType: required, args: [1, 'a'] } });
  // @ts-expect-error too many args
  await client.schedule.create({ ...s, action: { ...start, workflowType: required, args: ['a', 1, true] } });
  // @ts-expect-error args for a workflow without parameters
  await client.schedule.create({ ...s, action: { ...start, workflowType: noArgs, args: ['a'] } });
  // @ts-expect-error required args must not be undefined
  await client.schedule.create({ ...s, action: { ...start, workflowType: required, args: undefined } });
  // @ts-expect-error the explicit workflow type checks the args of a workflow started by name
  await client.schedule.create<typeof required>({ ...s, action: { ...start, workflowType: 'required', args: ['a'] } });
  // @ts-expect-error taskQueue is required
  await client.schedule.create({ ...s, action: { type: 'startWorkflow', workflowType: noArgs } });
  // @ts-expect-error unknown action field
  await client.schedule.create({ ...s, action: { ...start, workflowType: noArgs, unknown: 1 } });
  // followRuns is a start option of a workflow that a schedule action does not take
  await client.workflow.start(noArgs, { taskQueue: 'queue', workflowId: 'workflow', followRuns: true });
  // @ts-expect-error a schedule action does not take followRuns
  await client.schedule.create({ ...s, action: { ...start, workflowType: noArgs, followRuns: true } });
}

// The options other than the action keep their types, optionality and excess property checks.
export async function options(client: Client): Promise<void> {
  const action = { ...start, workflowType: noArgs };
  await client.schedule.create({ ...s, action, memo: { key: 'value' }, state: { paused: true, note: 'note' } });
  await client.schedule.create({ ...s, action, policies: { catchupWindow: '1m', pauseOnFailure: true } });
  // @ts-expect-error scheduleId is required
  await client.schedule.create({ spec: {}, action });
  // @ts-expect-error spec is required
  await client.schedule.create({ scheduleId: 'schedule', action });
  // @ts-expect-error unknown option
  await client.schedule.create({ ...s, action, unknown: 1 });
  // @ts-expect-error memo is a record
  await client.schedule.create({ ...s, action, memo: 'memo' });
  // @ts-expect-error paused is a boolean
  await client.schedule.create({ ...s, action, state: { paused: 'yes' } });
}

export async function update(handle: ScheduleHandle): Promise<void> {
  await handle.update((previous) => ({ ...previous, action: { ...start, workflowType: required, args: ['a', 1] } }));
  await handle.update<typeof required>((previous) => ({
    ...previous,
    action: { ...start, workflowType: 'required', args: ['a', 1] },
  }));
  await handle.update((previous) => ({ ...previous, state: { ...previous.state, paused: !previous.state.paused } }));
  await handle.update((previous) => ({ spec: previous.spec, action: { ...start, workflowType: noArgs }, state: {} }));
  // @ts-expect-error update checks the args like create
  await handle.update((previous) => ({ ...previous, action: { ...start, workflowType: required, args: [1, 'a'] } }));
  // @ts-expect-error previous is a ScheduleDescription
  await handle.update((previous) => ({ ...previous, note: previous.nonexistent }));
  // @ts-expect-error spec is required
  await handle.update(() => ({ action: { ...start, workflowType: noArgs }, state: {} }));
}

export function createWith<W extends Workflow>(
  client: Client,
  action: ScheduleOptionsStartWorkflowAction<W>
): Promise<ScheduleHandle> {
  return client.schedule.create<W>({ ...s, action });
}

export function updateWith<W extends Workflow>(
  handle: ScheduleHandle,
  action: ScheduleOptionsStartWorkflowAction<W>
): Promise<void> {
  return handle.update<W>((previous) => ({ ...previous, action }));
}

export function generic<W extends Workflow>(
  workflowType: W,
  action: ScheduleOptionsStartWorkflowAction<W>,
  args: Parameters<W>,
  startOptions: Pick<ScheduleOptionsStartWorkflowAction<W>, 'taskQueue' | 'args'>,
  moreOptions: Pick<ScheduleOptionsStartWorkflowAction<W>, 'retry' | 'memo'>
): unknown[] {
  const withArgs: ScheduleOptionsStartWorkflowAction<W> = { ...action, args };
  const fromStart: ScheduleOptionsStartWorkflowAction<W> = { type: 'startWorkflow', workflowType, ...startOptions };
  const withMore: ScheduleOptionsStartWorkflowAction<W> = { ...action, ...moreOptions };
  const argsOnly: ScheduleOptionsStartWorkflowAction<W>['args'] = args;
  const anyAction: ScheduleOptionsAction = action;
  return [withArgs, fromStart, withMore, argsOnly, anyAction];
}

// Code that names the option types of create and update, as the SDK declares them.
export class LoggingScheduleClient extends ScheduleClient {
  override async create<W extends Workflow = Workflow>(
    options: ScheduleOptions<ScheduleOptionsStartWorkflowAction<W>>
  ): Promise<ScheduleHandle> {
    return super.create(options);
  }
}

export type CreateOptions<W extends Workflow> = ScheduleOptions<ScheduleOptionsStartWorkflowAction<W>>;

export interface TeamScheduleOptions<W extends Workflow> extends ScheduleOptions<
  ScheduleOptionsStartWorkflowAction<W>
> {
  team: string;
}

export function createFor<W extends Workflow>(
  client: Client,
  options: TeamScheduleOptions<W>
): Promise<ScheduleHandle> {
  const { team, ...rest } = options;
  return client.schedule.create<W>({ ...rest, memo: { team } });
}

export function updateBy<W extends Workflow>(
  handle: ScheduleHandle,
  updateFn: (previous: ScheduleDescription) => ScheduleUpdateOptions<ScheduleOptionsStartWorkflowAction<W>>
): Promise<void> {
  return handle.update<W>(updateFn);
}

declare const handle: ScheduleHandle;
export const createMock: Pick<ScheduleClient, 'create'> = { create: async (_options: ScheduleOptions) => handle };
export const updateMock: Pick<ScheduleHandle, 'update'> = {
  update: async (_updateFn: (previous: ScheduleDescription) => ScheduleUpdateOptions) => undefined,
};

// The types derived from create and from the action type.
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false;
type ActionOf<T> = T extends ScheduleOptions<infer A> ? A : never;
type RequiredAction = ScheduleOptionsStartWorkflowAction<typeof required>;
export const createParameter: Equal<Parameters<ScheduleClient['create']>[0], ScheduleOptions> = true;
export const createResult: Equal<ReturnType<ScheduleClient['create']>, Promise<ScheduleHandle>> = true;
export const inferredAction: Equal<ActionOf<ScheduleOptions<RequiredAction>>, RequiredAction> = true;
// The action keeps these fields; it may gain others.
export const actionKeys: Equal<
  Exclude<
    | 'type'
    | 'workflowType'
    | 'workflowId'
    | 'taskQueue'
    | 'args'
    | 'memo'
    | 'searchAttributes'
    | 'typedSearchAttributes'
    | 'retry'
    | 'workflowExecutionTimeout'
    | 'workflowRunTimeout'
    | 'workflowTaskTimeout'
    | 'staticDetails'
    | 'staticSummary',
    keyof RequiredAction
  >,
  never
> = true;
export const requiredArgs: Equal<
  RequiredAction['args'],
  [name: string, count: number] | readonly [name: string, count: number]
> = true;
export const optionalArgs: Equal<
  ScheduleOptionsStartWorkflowAction<typeof optional>['args'],
  Parameters<typeof optional> | Readonly<Parameters<typeof optional>> | undefined
> = true;
export const memo: Equal<RequiredAction['memo'], Record<string, unknown> | undefined> = true;
export const pickedTaskQueue: Equal<Pick<RequiredAction, 'taskQueue'>, { taskQueue: string }> = true;
// @ts-expect-error the args of another workflow
export const otherArgs: Equal<RequiredAction['args'], [name: string] | readonly [name: string]> = true;

export type Valid = ScheduleOptions<{ type: 'startWorkflow'; workflowType: string; taskQueue: string }>;
// @ts-expect-error taskQueue must be a string
export type NoTaskQueue = ScheduleOptions<{ type: 'startWorkflow'; workflowType: string; taskQueue: undefined }>;
export type ValidUpdate = ScheduleUpdateOptions<{ type: 'startWorkflow'; workflowType: string; taskQueue: string }>;
// @ts-expect-error the action must start a workflow
export type OtherUpdate = ScheduleUpdateOptions<{ type: 'other'; workflowType: string; taskQueue: string }>;
