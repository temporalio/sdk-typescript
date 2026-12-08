import { SymbolBasedInstanceOfError } from './type-helpers';

/**
 * Thrown from code that receives a value that is unexpected or that it's unable to handle.
 */
@SymbolBasedInstanceOfError('ValueError')
export class ValueError extends Error {
  constructor(
    message: string | undefined,
    public readonly cause?: unknown
  ) {
    super(message ?? undefined);
  }
}

/**
 * Thrown when a Payload Converter is misconfigured.
 */
@SymbolBasedInstanceOfError('PayloadConverterError')
export class PayloadConverterError extends ValueError {}

/**
 * Signals that a requested operation can't be completed because it is illegal given the
 * current state of the object; e.g. trying to use a resource after it has been closed.
 */
@SymbolBasedInstanceOfError('IllegalStateError')
export class IllegalStateError extends Error {}

/**
 * Thrown when a Workflow with the given Id is not known to Temporal Server.
 * It could be because:
 * - Id passed is incorrect
 * - Workflow is closed (for some calls, e.g. `terminate`)
 * - Workflow was deleted from the Server after reaching its retention limit
 */
@SymbolBasedInstanceOfError('WorkflowNotFoundError')
export class WorkflowNotFoundError extends Error {
  constructor(
    message: string,
    public readonly workflowId: string,
    public readonly runId: string | undefined
  ) {
    super(message);
  }
}

/**
 * Thrown when the specified namespace is not known to Temporal Server.
 */
@SymbolBasedInstanceOfError('NamespaceNotFoundError')
export class NamespaceNotFoundError extends Error {
  constructor(public readonly namespace: string) {
    super(`Namespace not found: '${namespace}'`);
  }
}

/**
 * Throw this error from an Activity in order to make the Worker forget about this Activity.
 *
 * The Activity can then be completed asynchronously (from anywhere—usually outside the Worker) using
 * the Client's activity handle.
 *
 * @example
 *
 * ```ts
 *import { CompleteAsyncError } from '@temporalio/activity';
 *
 *export async function myActivity(): Promise<never> {
 *  // ...
 *  throw new CompleteAsyncError();
 *}
 * ```
 */
@SymbolBasedInstanceOfError('CompleteAsyncError')
export class CompleteAsyncError extends Error {}

/**
 * Base type for all external storage errors.
 *
 * @experimental
 */
@SymbolBasedInstanceOfError('ExternalStorageError')
export abstract class ExternalStorageError extends Error {}

/**
 * [TMPRL1105] Thrown when an inbound payload is detected as an external-storage reference
 * but no `ExternalStorage` is configured to resolve it.
 *
 * @experimental
 */
@SymbolBasedInstanceOfError('ExternalStorageNotConfiguredError')
export class ExternalStorageNotConfiguredError extends ExternalStorageError {
  constructor(message = 'Detected externally stored payload(s) but external storage is not configured.') {
    super(`[TMPRL1105] ${message}`);
  }
}

/**
 * Thrown when a storage driver's `store` or `retrieve` operation fails.
 *
 * @experimental
 */
@SymbolBasedInstanceOfError('ExternalStorageDriverError')
export class ExternalStorageDriverError extends ExternalStorageError {
  public readonly cause?: unknown;

  constructor(message: string, opts?: { cause?: unknown }) {
    super(message);
    this.cause = opts?.cause;
  }
}

/**
 * Thrown when the `driverSelector` of an `ExternalStorage` throws. The selector's error is the `cause`.
 *
 * @experimental
 */
@SymbolBasedInstanceOfError('ExternalStorageDriverSelectorError')
export class ExternalStorageDriverSelectorError extends ExternalStorageError {
  public readonly cause?: unknown;

  constructor(message: string, opts?: { cause?: unknown }) {
    super(message);
    this.cause = opts?.cause;
  }
}

/**
 * Thrown when external storage is asked to use a driver that is not registered
 * on the configured `ExternalStorage`.
 *
 * @experimental
 */
@SymbolBasedInstanceOfError('ExternalStorageUnregisteredDriverError')
export class ExternalStorageUnregisteredDriverError extends ExternalStorageError {}

/**
 * Thrown when an external-storage reference is malformed, or a driver returns a result inconsistent
 * with its input.
 *
 * @experimental
 */
@SymbolBasedInstanceOfError('ExternalStorageReferenceError')
export class ExternalStorageReferenceError extends ExternalStorageError {}
