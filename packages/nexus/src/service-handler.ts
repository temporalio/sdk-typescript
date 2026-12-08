import * as nexus from 'nexus-rpc';
import { TemporalOperationHandler, type TemporalOperationStartHandler } from './workflow-helpers';

type TemporalServiceHandlerFor<Ops extends nexus.OperationMap> = {
  [K in keyof Ops & string]:
    | TemporalOperationStartHandler<nexus.OperationInput<Ops[K]>, nexus.OperationOutput<Ops[K]>>
    | nexus.OperationHandler<nexus.OperationInput<Ops[K]>, nexus.OperationOutput<Ops[K]>>;
};

/**
 * Creates a service handler to register in `WorkerOptions.nexusServices`.
 * An async function receives the Temporal Nexus client and the operation input. Return the output
 * directly or return a `TemporalOperationResult`. Use an explicit {@link TemporalOperationHandler}
 * when customizing cancellation. Functions use the same default cancellation behavior.
 *
 * @experimental Temporal Operation handlers are experimental.
 */
export function serviceHandler<Ops extends nexus.OperationMap>(
  service: nexus.ServiceDefinition<Ops>,
  handlers: TemporalServiceHandlerFor<NoInfer<Ops>>
): nexus.ServiceHandler<Ops> {
  const names = Object.keys(handlers) as (keyof Ops & string)[];
  const wrapped = Object.fromEntries(
    names.map((name) => {
      const handler = handlers[name];
      return [name, typeof handler === 'function' ? new TemporalOperationHandler({ start: handler }) : handler];
    })
  ) as nexus.ServiceHandlerFor<Ops>;
  return nexus.serviceHandler(service, wrapped);
}
