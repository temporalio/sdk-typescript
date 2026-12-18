import { condition, defineSignal, setHandler } from '@temporalio/workflow';

export async function timeoutIsolation(followUpTimer = false): Promise<string> {
  let decided = false;
  let timedOut = false;
  setHandler(defineSignal('decide'), () => {
    decided = true;
  });
  const timer = setTimeout(() => {
    timedOut = true;
  }, 5000);
  await condition(() => decided || timedOut);
  clearTimeout(timer);
  if (followUpTimer) {
    // Preserve timer sequence allocation after both pending and already-fired clearTimeout calls.
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  return decided ? 'decided' : 'timed out';
}
