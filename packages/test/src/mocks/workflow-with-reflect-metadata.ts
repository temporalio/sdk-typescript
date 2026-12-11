// oxlint-disable-next-line import/no-unassigned-import
import 'reflect-metadata';

export async function workflowWithReflectMetadata(): Promise<unknown[]> {
  const previous = Reflect.getMetadata('test', Reflect);
  Reflect.defineMetadata('test', 'workflow metadata', Reflect);
  return [previous ?? null, Reflect.getMetadata('test', Reflect)];
}
