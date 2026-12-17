export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "email_verification_required"
  | "permission_restricted"
  | "account_suspended"
  | "account_banned"
  | "not_found"
  | "conflict"
  /** The account has no active subscription for this feature. */
  | "subscription_required"
  | "rate_limited"
  | "validation_failed"
  | "service_unavailable"
  | "provider_error"
  | "internal";

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  email_verification_required: 403,
  permission_restricted: 403,
  account_suspended: 403,
  account_banned: 403,
  not_found: 404,
  conflict: 409,
  /** Still forbidden, with details that name the feature and the state. */
  subscription_required: 403,
  rate_limited: 429,
  validation_failed: 422,
  service_unavailable: 503,
  /** An upstream provider (for example Paystack) refused or failed a request. */
  provider_error: 502,
  internal: 500,
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.status = STATUS[code];
    this.details = details;
  }
}

export function badRequest(message: string, details?: unknown): AppError {
  return new AppError("bad_request", message, details);
}
export function unauthorized(message = "Authentication required"): AppError {
  return new AppError("unauthorized", message);
}
export function forbidden(message = "You do not have access to this resource"): AppError {
  return new AppError("forbidden", message);
}
export function notFound(message = "Not found"): AppError {
  return new AppError("not_found", message);
}
export function conflict(message: string, details?: unknown): AppError {
  return new AppError("conflict", message, details);
}
export function validationFailed(message: string, details?: unknown): AppError {
  return new AppError("validation_failed", message, details);
}
export function serviceUnavailable(message: string, details?: unknown): AppError {
  return new AppError("service_unavailable", message, details);
}
export function providerError(message: string, details?: unknown): AppError {
  return new AppError("provider_error", message, details);
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
