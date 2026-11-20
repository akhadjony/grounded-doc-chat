/**
 * Application errors carry a stable machine-readable `code` (part of the public API contract,
 * listed in docs/INTEGRATION.md), an HTTP status and an optional `retryable` hint.
 */
export class AppError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details: unknown;
  readonly retryable: boolean;

  constructor(
    code: string,
    message: string,
    options: { statusCode?: number; details?: unknown; retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'AppError';
    this.code = code;
    this.statusCode = options.statusCode ?? 500;
    this.details = options.details;
    this.retryable = options.retryable ?? false;
  }
}

export const Errors = {
  notFound: (resource: 'document' | 'chat' | 'message'): AppError =>
    new AppError(`${resource.toUpperCase()}_NOT_FOUND`, `${capitalize(resource)} not found`, {
      statusCode: 404,
    }),
  validation: (message: string, details?: unknown): AppError =>
    new AppError('VALIDATION_ERROR', message, { statusCode: 400, details }),
  conflict: (code: string, message: string, details?: unknown): AppError =>
    new AppError(code, message, { statusCode: 409, details }),
};

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** Narrow an unknown thrown value to a readable message without leaking objects into logs. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : 'Unknown error';
}
