import test from 'ava';
import { temporal } from '@temporalio/proto';
import { Connection } from '../connection';
import { ScheduleClient } from '../schedule-client';
import { ScheduleOverlapPolicy } from '../schedule-types';

const policies = [
  [ScheduleOverlapPolicy.SKIP, 1],
  [ScheduleOverlapPolicy.BUFFER_ONE, 2],
  [ScheduleOverlapPolicy.BUFFER_ALL, 3],
  [ScheduleOverlapPolicy.CANCEL_OTHER, 4],
  [ScheduleOverlapPolicy.TERMINATE_OTHER, 5],
  [ScheduleOverlapPolicy.ALLOW_ALL, 6],
  [undefined, undefined],
] as const;

for (const [overlap, expected] of policies) {
  test(`initial schedule trigger respects overlap policy ${overlap ?? 'default'}`, async (t) => {
    const connection = Connection.lazy();
    t.teardown(() => connection.close());
    t.plan(2);
    connection.workflowService.createSchedule = Object.assign(
      async (request: temporal.api.workflowservice.v1.ICreateScheduleRequest) => {
        t.is(request.initialPatch?.triggerImmediately?.overlapPolicy, expected);
        t.is(request.schedule?.policies?.overlapPolicy, expected);
        return temporal.api.workflowservice.v1.CreateScheduleResponse.create();
      },
      connection.workflowService.createSchedule
    );

    const client = new ScheduleClient({ connection });
    await client.create({
      scheduleId: 'initial-trigger-overlap',
      spec: { intervals: [{ every: '1h' }] },
      action: { type: 'startWorkflow', workflowType: 'example', taskQueue: 'test' },
      policies: { overlap },
      state: { triggerImmediately: true },
    });
  });
}

for (const [method, expected] of [
  ['pause', 'Paused via TypeScript SDK'],
  ['unpause', 'Unpaused via TypeScript SDK'],
] as const) {
  test(`${method} uses the documented default note`, async (t) => {
    const connection = Connection.lazy();
    t.teardown(() => connection.close());
    t.plan(1);
    connection.workflowService.patchSchedule = Object.assign(
      async (request: temporal.api.workflowservice.v1.IPatchScheduleRequest) => {
        t.is(request.patch?.[method], expected);
        return temporal.api.workflowservice.v1.PatchScheduleResponse.create();
      },
      connection.workflowService.patchSchedule
    );

    const client = new ScheduleClient({ connection });
    await client.getHandle('default-note')[method]();
  });
}
