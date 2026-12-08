import test from 'ava';
import * as nexus from 'nexus-rpc';
import { serviceHandler } from '../service-handler';
import { TemporalOperationHandler, TemporalOperationResult, type TemporalNexusClient } from '../workflow-helpers';

test('serviceHandler checks function types against the service contract', (t) => {
  const definition = nexus.service('languages', {
    count: nexus.operation<{ languages: string[] }, number>(),
    notify: nexus.operation<void, void>(),
  });
  const notify = new TemporalOperationHandler<void, void>({ async start() {} });

  function _assertions() {
    const _registered: nexus.ServiceHandler<typeof definition.operations> = serviceHandler(definition, {
      count: async (client, input) => {
        const _client: TemporalNexusClient = client;
        // @ts-expect-error - The operation input has only a languages field.
        void input.userId;
        return input.languages.length;
      },
      notify: async () => {},
    });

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
  }

  // This test checks callback types during compilation.
  t.pass();
});
