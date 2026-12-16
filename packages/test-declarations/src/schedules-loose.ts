import type { Client, ScheduleOptionsStartWorkflowAction, Workflow, WorkflowStartOptions } from '@temporalio/client';

declare function noArgs(): Promise<void>;
declare function optional(name?: string): Promise<void>;

const s = { scheduleId: 'schedule', spec: {} };
const start = { type: 'startWorkflow', taskQueue: 'queue' } as const;

// Without exactOptionalPropertyTypes, optional fields accept an explicit undefined.
export async function create(client: Client): Promise<void> {
  await client.schedule.create({ ...s, action: { ...start, workflowType: noArgs, args: undefined } });
  await client.schedule.create({ ...s, action: { ...start, workflowType: optional, args: undefined } });
  await client.schedule.create({ ...s, action: { ...start, workflowType: noArgs, memo: undefined } });
  await client.schedule.create({ ...s, action: { ...start, workflowType: noArgs }, memo: undefined });
}

// Without exactOptionalPropertyTypes, generic code can spread options picked from WorkflowStartOptions into an action.
export function fromStartOptions<W extends Workflow>(
  workflowType: W,
  action: ScheduleOptionsStartWorkflowAction<W>,
  startOptions: Pick<WorkflowStartOptions<W>, 'taskQueue' | 'args'>,
  moreOptions: Pick<WorkflowStartOptions<W>, 'retry' | 'memo'>
): ScheduleOptionsStartWorkflowAction<W>[] {
  return [
    { type: 'startWorkflow', workflowType, ...startOptions },
    { ...action, ...moreOptions },
  ];
}
