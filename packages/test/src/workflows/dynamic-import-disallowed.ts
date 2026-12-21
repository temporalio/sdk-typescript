export async function dynamicImportDisallowed(): Promise<void> {
  await import('fs');
}
