import test from 'ava';
import * as nexus from 'nexus-rpc';
import { serviceHandler, type TemporalServiceHandler } from '../service-handler';
import { TemporalOperationHandler, TemporalOperationResult, type TemporalNexusClient } from '../workflow-helpers';

test('serviceHandler checks function types against the service contract', (t) => {
  const definition = nexus.service('languages', {
    count: nexus.operation<{ languages: string[] }, number>(),
    notify: nexus.operation<void, void>(),
  });
  const notify = new TemporalOperationHandler<void, void>({ async start() {} });

  function _assertions() {
    const registered = serviceHandler(definition, {
      count: async (client, input) => {
        const _client: TemporalNexusClient = client;
        // @ts-expect-error - The operation input has only a languages field.
        const _userId = input.userId;
        return input.languages.length;
      },
      notify: async () => {},
    });
    const _registration: TemporalServiceHandler<typeof definition.operations> = registered;
    // @ts-expect-error - The Worker creates the Nexus RPC service handler from the Temporal registration.
    const _rpcHandler: nexus.ServiceHandler<typeof definition.operations> = registered;

    serviceHandler(definition, {
      // @ts-expect-error - The service operation takes an object, not a string.
      count: async (_client, input: string) => input.length,
      notify,
    });
    serviceHandler(definition, {
      // @ts-expect-error - The service operation returns a number, not a string.
      count: async (_client, input) => input.languages.join(','),
      notify,
    });
    serviceHandler(definition, {
      // @ts-expect-error - An explicit result must also use the declared output type.
      count: async () => TemporalOperationResult.sync('wrong output type'),
      notify,
    });
    serviceHandler(definition, {
      // @ts-expect-error - Raw Nexus RPC handlers are registered through nexus-rpc's serviceHandler.
      count: { start: async () => nexus.HandlerStartOperationResult.sync(1), cancel: async () => {} },
      notify,
    });
  }

  // This test checks callback types during compilation.
  t.pass();
});
