/**
 * Loads a module through a dynamic `import()`.
 *
 * Regression fixture for https://github.com/temporalio/sdk-typescript/issues/2810.
 */
export async function dynamicImport(): Promise<string | undefined> {
  const { lazyValue } = await import('./dynamic-import-lazy.js');
  return lazyValue;
}
