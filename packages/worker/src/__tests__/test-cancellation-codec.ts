import test from 'ava';
import {
  defaultPayloadConverter,
  type SerializationContext,
  type WorkflowSerializationContext,
} from '@temporalio/common';
import { WorkflowCodecRunner } from '../workflow-codec-runner';

for (const useNexusContext of [false, true]) {
  test(`cancellation details pass through codecs with ${useNexusContext ? 'Nexus' : 'Workflow'} context`, async (t) => {
    const workflowContext: WorkflowSerializationContext = {
      type: 'workflow',
      namespace: 'default',
      workflowId: 'workflow',
    };
    const nexusContext = { endpoint: 'endpoint', service: 'service', operation: 'operation' };
    const contexts: Array<SerializationContext | undefined> = [];
    const runner = new WorkflowCodecRunner(
      [
        {
          async encode(payloads, context) {
            contexts.push(context);
            return payloads.map((payload) => ({
              ...payload,
              metadata: { ...payload.metadata, encoded: new Uint8Array([1]) },
            }));
          },
          async decode(payloads) {
            return payloads;
          },
        },
      ],
      workflowContext
    );
    await runner.decodeActivation({
      jobs: [
        {
          initializeWorkflow: {
            propagatedNexusSerializationContext: useNexusContext ? nexusContext : undefined,
          },
        },
      ],
    });
    const completion = await runner.encodeCompletion({
      successful: {
        commands: [
          {
            cancelWorkflowExecution: {
              details: { payloads: [defaultPayloadConverter.toPayload('cancellation detail')] },
            },
          },
        ],
      },
    });
    const payload = completion.successful?.commands?.[0]?.cancelWorkflowExecution?.details?.payloads?.[0];
    t.truthy(payload);
    t.deepEqual(payload?.metadata?.encoded, new Uint8Array([1]));
    t.is(defaultPayloadConverter.fromPayload(payload!), 'cancellation detail');
    t.deepEqual(contexts, [useNexusContext ? { type: 'nexus', ...nexusContext } : workflowContext]);
  });
}
