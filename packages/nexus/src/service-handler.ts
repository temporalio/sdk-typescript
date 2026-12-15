import * as nexus from 'nexus-rpc';
import { TemporalOperationHandler, type TemporalOperationStartHandler } from './workflow-helpers';

/** @internal */
export const temporalServiceHandlerBrand: unique symbol = Symbol.for('__temporal_nexus_service_handler__');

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
  readonly [temporalServiceHandlerBrand]: true;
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
  return { [temporalServiceHandlerBrand]: true, definition: service, handlers };
}

/** @internal */
export function createNexusServiceHandler<Ops extends nexus.OperationMap>(
  registration: TemporalServiceHandler<Ops>
): nexus.ServiceHandler<Ops> {
  const definition = registration.definition;
  const handlers = registration.handlers;

  function wrapTemporalOperationHandler<I, O>(
    handler: TemporalOperationStartHandler<I, O> | TemporalOperationHandler<I, O>
  ): nexus.OperationHandler<I, O> {
    return typeof handler === 'function' ? new TemporalOperationHandler({ start: handler.bind(handlers) }) : handler;
  }

  const wrapped: {
    [K in keyof Ops & string]?: nexus.OperationHandler<nexus.OperationInput<Ops[K]>, nexus.OperationOutput<Ops[K]>>;
  } = Object.create(null);
  for (const name in definition.operations) {
    if (Object.hasOwn(definition.operations, name)) {
      wrapped[name] = wrapTemporalOperationHandler(handlers[name]);
    }
  }
  return nexus.serviceHandler(definition, wrapped as nexus.ServiceHandlerFor<Ops>);
}
