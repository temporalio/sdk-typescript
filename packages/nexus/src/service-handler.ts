import * as nexus from 'nexus-rpc';
import { TemporalOperationHandler, type TemporalOperationStartHandler } from './workflow-helpers';

/**
 * The Nexus service contract passed to {@link serviceHandler}. Create it with `service` from `nexus-rpc`.
 *
 * @experimental
 */
export type TemporalServiceDef<Ops extends nexus.OperationMap = nexus.OperationMap> = nexus.ServiceDefinition<Ops>;

type TemporalServiceHandlerFor<Ops extends nexus.OperationMap> = {
  [K in keyof Ops & string]:
    | TemporalOperationStartHandler<nexus.OperationInput<Ops[K]>, nexus.OperationOutput<Ops[K]>>
    | TemporalOperationHandler<nexus.OperationInput<Ops[K]>, nexus.OperationOutput<Ops[K]>>;
};

/**
 * A Temporal Nexus service implementation to register in `WorkerOptions.nexusServices`.
 *
 * @experimental
 */
export interface TemporalServiceHandler<Ops extends nexus.OperationMap = nexus.OperationMap> {
  readonly definition: TemporalServiceDef<Ops>;
  readonly handlers: TemporalServiceHandlerFor<Ops>;
}

/**
 * Creates a service handler to register in `WorkerOptions.nexusServices`.
 * An async function receives the Temporal Nexus client and the operation input. Return the output
 * directly or return a `TemporalOperationResult`. Use an explicit {@link TemporalOperationHandler}
 * when customizing cancellation. Functions use the same default cancellation behavior.
 *
 * @experimental Temporal Operation handlers are experimental.
 */
export function serviceHandler<Ops extends nexus.OperationMap>(
  service: TemporalServiceDef<Ops>,
  handlers: TemporalServiceHandlerFor<NoInfer<Ops>>
): TemporalServiceHandler<Ops> {
  return { definition: service, handlers };
}

/** @internal */
export function compileTemporalServiceHandler<Ops extends nexus.OperationMap>({
  definition,
  handlers,
}: TemporalServiceHandler<Ops>): nexus.ServiceHandler<Ops> {
  const names = Object.keys(definition.operations) as (keyof Ops & string)[];
  type Operation = Ops[keyof Ops & string];
  const wrapped = Object.fromEntries(
    names.map((name) => {
      const handler = handlers[name];
      const operationHandler: nexus.OperationHandler<
        nexus.OperationInput<Operation>,
        nexus.OperationOutput<Operation>
      > = typeof handler === 'function' ? new TemporalOperationHandler({ start: handler.bind(handlers) }) : handler;
      return [name, operationHandler] as const;
    })
  ) as nexus.ServiceHandlerFor<Ops>;
  return nexus.serviceHandler(definition, wrapped);
}
