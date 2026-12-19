/**
 * Typed errors for the shared AI model router.
 * Spec: specs/features/100-model-router-ai-gateway.md (AC4, AC5, AC6, AC15)
 *
 * Callers branch on the class, never on message text:
 * - `AiQuotaError`    — 429 / gateway quota / budget cap on every model in the
 *                       chain. Public routes answer 503; enrichment leaves the
 *                       offer `pending`.
 * - `AiTimeoutError`  — the task's `timeoutMs` elapsed and the call was aborted.
 * - `AiProviderError` — any other provider, gateway or network failure.
 * - `AiConfigError`   — no gateway credentials, or the gateway rejected them (401).
 * - `AiOperationNotAllowedError` — the task's `operations` do not include the
 *                       requested operation; thrown before any network call.
 */

export type AiErrorType = "quota" | "timeout" | "provider" | "config" | "operation_not_allowed";

export abstract class AiError extends Error {
  abstract readonly errorType: AiErrorType;
  readonly task: string;

  constructor(task: string, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.task = task;
  }
}

export class AiQuotaError extends AiError {
  readonly errorType = "quota" as const;
  constructor(task: string, message: string, cause?: unknown) {
    super(task, message, cause);
    this.name = "AiQuotaError";
  }
}

export class AiTimeoutError extends AiError {
  readonly errorType = "timeout" as const;
  constructor(task: string, message: string, cause?: unknown) {
    super(task, message, cause);
    this.name = "AiTimeoutError";
  }
}

export class AiProviderError extends AiError {
  readonly errorType = "provider" as const;
  constructor(task: string, message: string, cause?: unknown) {
    super(task, message, cause);
    this.name = "AiProviderError";
  }
}

export class AiConfigError extends AiError {
  readonly errorType = "config" as const;
  constructor(task: string, message: string, cause?: unknown) {
    super(task, message, cause);
    this.name = "AiConfigError";
  }
}

export class AiOperationNotAllowedError extends AiError {
  readonly errorType = "operation_not_allowed" as const;
  constructor(task: string, operation: string) {
    super(task, `Task "${task}" does not allow the "${operation}" operation`);
    this.name = "AiOperationNotAllowedError";
  }
}
