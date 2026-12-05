import { ServiceError } from "@arb/execution";

/** Uniform error (`{ error: { code, message, requestId, details? } }`, BUILD_PLAN §16). Same class as the services'. */
export { ServiceError as AppError };
const AppError = ServiceError;

export const unauthorized = (message = "Authentication required") => new AppError(401, "UNAUTHORIZED", message);
export const forbidden = (message = "Not allowed") => new AppError(403, "FORBIDDEN", message);
export const notFound = (what: string) => new AppError(404, "NOT_FOUND", `${what} not found`);
export const conflict = (code: string, message: string, details?: unknown) => new AppError(409, code, message, details);
export const unavailable = (code: string, message: string) => new AppError(503, code, message);

/** The wire shape of T: bigint and Date become strings, recursively. */
export type Jsonify<T> = T extends bigint
  ? string
  : T extends Date
    ? string
    : T extends readonly (infer U)[]
      ? Jsonify<U>[]
      : T extends object
        ? { [K in keyof T]: Jsonify<T[K]> }
        : T;

function walk(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((v) => walk(v));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = walk(v);
    return out;
  }
  return value;
}

/** bigint → decimal string, Date → ISO string, recursively: what goes on the wire (golden rule 1). */
export function jsonSafe<T>(value: T): Jsonify<T> {
  // walk() performs exactly the conversion Jsonify<T> describes.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return walk(value) as Jsonify<T>;
}
