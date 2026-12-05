/**
 * Service errors with an HTTP-ish status and a stable code. The API maps them onto its uniform error body
 * (`{ error: { code, message, requestId } }`); workers record `code: message` as the failure reason.
 */
export class ServiceError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ServiceError";
  }
}

export const forbidden = (message = "Not allowed") => new ServiceError(403, "FORBIDDEN", message);
export const notFound = (what: string) => new ServiceError(404, "NOT_FOUND", `${what} not found`);
export const conflict = (code: string, message: string, details?: unknown) =>
  new ServiceError(409, code, message, details);
export const unavailable = (code: string, message: string) => new ServiceError(503, code, message);
