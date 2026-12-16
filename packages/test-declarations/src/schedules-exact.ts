import type { Client } from '@temporalio/client';

declare function noArgs(): Promise<void>;
declare function optional(name?: string): Promise<void>;

const s = { scheduleId: 'schedule', spec: {} };
const start = { type: 'startWorkflow', taskQueue: 'queue' } as const;

// exactOptionalPropertyTypes is in effect in this program.
interface Optional {
  value?: string;
}
export const omitted: Optional = {};
// @ts-expect-error explicit undefined
export const explicitUndefined: Optional = { value: undefined };

export async function create(client: Client): Promise<void> {
  await client.schedule.create({ ...s, action: { ...start, workflowType: noArgs, args: [] } });
  await client.schedule.create({ ...s, action: { ...start, workflowType: optional, args: [] } });
  await client.schedule.create({ ...s, action: { ...start, workflowType: optional, args: ['a'] } });
  await client.schedule.create({ ...s, action: { ...start, workflowType: noArgs, memo: {} } });
  await client.schedule.create({ ...s, action: { ...start, workflowType: noArgs }, memo: {} });
}
