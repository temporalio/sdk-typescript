import {
  ScheduleClient,
  type Client,
  type ScheduleHandle,
  type ScheduleOptions,
  type ScheduleOptionsAction,
  type ScheduleOptionsStartWorkflowAction,
  type Workflow,
} from '@temporalio/client';

// A module augmentation of ScheduleOptions with members typed by its action type parameter, and one that is not.
// create types the former by the workflow of the action, as it types the action. Each expected error is on the line of
// the member it is about.
declare module '@temporalio/client' {
  interface ScheduleOptions<A extends ScheduleOptionsAction = ScheduleOptionsAction> {
    fallbackAction?: A;
    checkAction?: (action: A) => boolean;
    note?: string;
  }
}

declare function greet(name: string): Promise<string>;
declare function greetTimes(name: string, times?: number): Promise<string>;
declare function noArgs(): Promise<void>;
declare const client: Client;

const s = { scheduleId: 'schedule', spec: {} };
const action = { type: 'startWorkflow', taskQueue: 'queue', workflowType: greet, args: ['a'] } as const;
const checkGreet = (a: ScheduleOptionsStartWorkflowAction<typeof greet>): boolean => a.args[0] === 'a';
const checkNoArgs = (a: ScheduleOptionsStartWorkflowAction<typeof noArgs>): boolean => a.args === undefined;

export async function augmented(): Promise<void> {
  await client.schedule.create({ ...s, action, fallbackAction: action });
  await client.schedule.create({ ...s, action, fallbackAction: { ...action, args: ['b'] } });
  await client.schedule.create({
    ...s,
    action,
    // @ts-expect-error fallbackAction takes the args of the workflow of the action
    fallbackAction: { ...action, args: [1] },
  });
  await client.schedule.create({
    ...s,
    action,
    // @ts-expect-error fallbackAction starts the workflow of the action
    fallbackAction: { ...action, workflowType: noArgs, args: [] },
  });
  // The workflow is inferred from both actions, whichever comes first.
  await client.schedule.create({
    ...s,
    action,
    fallbackAction: { ...action, workflowType: greetTimes, args: ['b', 2] },
  });
  await client.schedule.create({
    ...s,
    fallbackAction: { ...action, workflowType: greetTimes, args: ['b', 2] },
    action,
  });
  await client.schedule.create({ ...s, action, checkAction: (a) => a.args[0].length > 0 });
  await client.schedule.create({
    ...s,
    action,
    // @ts-expect-error checkAction gets the action of the workflow, whose arg is a string
    checkAction: (a) => a.args[0] > 0,
  });
  await client.schedule.create({ ...s, action, checkAction: checkGreet });
  // The workflow of an action started by name is inferred from checkAction.
  await client.schedule.create({ ...s, action: { ...action, workflowType: 'greet' }, checkAction: checkGreet });
  await client.schedule.create({ ...s, action, note: 'note' });
  // @ts-expect-error note is a string
  await client.schedule.create({ ...s, action, note: 1 });
  await client.schedule.create<typeof greet>({
    ...s,
    action,
    // @ts-expect-error checkAction for another workflow
    checkAction: checkNoArgs,
  });
}

type CreateOptions<W extends Workflow> = Parameters<typeof client.schedule.create<W>>[0];
type Fallback<W extends Workflow> = NonNullable<CreateOptions<W>['fallbackAction']>;
type Same<X, Y> = [X] extends [Y] ? ([Y] extends [X] ? true : false) : false;
export const fallbackOfGreet: Same<Fallback<typeof greet>, ScheduleOptionsStartWorkflowAction<typeof greet>> = true;
// @ts-expect-error not the default action type
export const fallbackDefault: Same<Fallback<typeof greet>, ScheduleOptionsAction> = true;

// Generic code that builds the augmented members from the action of its workflow type.
export function withFallback<W extends Workflow>(
  action: ScheduleOptionsStartWorkflowAction<W>
): Promise<ScheduleHandle> {
  return client.schedule.create<W>({ ...s, action, fallbackAction: action });
}

export function withInferredFallback<W extends Workflow>(
  action: ScheduleOptionsStartWorkflowAction<W>
): Promise<ScheduleHandle> {
  return client.schedule.create({ ...s, action, fallbackAction: action });
}

export function withCheck<W extends Workflow>(
  action: ScheduleOptionsStartWorkflowAction<W>,
  check: (action: ScheduleOptionsStartWorkflowAction<W>) => boolean
): Promise<ScheduleHandle> {
  return client.schedule.create<W>({ ...s, action, checkAction: check });
}

export function createWith<W extends Workflow>(
  options: ScheduleOptions<ScheduleOptionsStartWorkflowAction<W>>
): Promise<ScheduleHandle> {
  return client.schedule.create<W>(options);
}

export class CheckingScheduleClient extends ScheduleClient {
  override async create<W extends Workflow = Workflow>(
    options: ScheduleOptions<ScheduleOptionsStartWorkflowAction<W>>
  ): Promise<ScheduleHandle> {
    if (options.fallbackAction && options.checkAction?.(options.fallbackAction) === false) {
      throw new Error('fallbackAction does not pass checkAction');
    }
    return super.create(options);
  }
}
