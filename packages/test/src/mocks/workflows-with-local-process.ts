const process = { pid: 1 };

export async function localProcess(): Promise<number> {
  return process.pid;
}
