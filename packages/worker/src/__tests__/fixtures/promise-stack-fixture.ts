// Runtime initialization requires a workflow export, but these tests never execute it.
export async function unusedWorkflow(): Promise<void> {
  throw new Error('The Promise stack tests must not start a workflow');
}

export function waiting(): Promise<void> {
  return new Promise(() => {});
}

export function errorStack(kind: string): string | undefined {
  if (kind === 'TypeError') return new TypeError('workflow error').stack;
  if (kind === 'Subclass') return new (class WorkflowError extends Error {})('workflow error').stack;
  return new Error('workflow error').stack;
}

export { unicodeWaiting } from './workflow é %41';
