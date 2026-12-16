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
    const payload = defaultPayloadConverter.toPayload('cancellation detail');
    const contexts: Array<SerializationContext | undefined> = [];
    const runner = new WorkflowCodecRunner(
      [
        {
          async encode(payloads, context) {
            t.deepEqual(payloads, [payload]);
            contexts.push(context);
            return payloads;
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
    await runner.encodeCompletion({
      successful: {
        commands: [
          {
            cancelWorkflowExecution: {
              details: { payloads: [payload] },
            },
          },
        ],
      },
    });
    t.deepEqual(contexts, [useNexusContext ? { type: 'nexus', ...nexusContext } : workflowContext]);
  });
}
