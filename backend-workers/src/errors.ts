// Error classes + HTTP status map.
//
// Mirrors `backend/src/kindred/errors.py` (class names, verbatim) and the
// status map in `backend/src/kindred/api/main.py`'s KindredError exception
// handler. Names appear as `error` in the JSON error envelope wired in
// routes: `{ error: e.name, message: e.message }`.

export class KindredError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class NotFoundError extends KindredError {}
export class ConflictError extends KindredError {}
export class ValidationError extends KindredError {}
export class SignatureError extends KindredError {}
export class UnauthorizedError extends KindredError {}

export function errorStatus(e: unknown): number {
  if (e instanceof NotFoundError) return 404;
  if (e instanceof ConflictError) return 409;
  if (e instanceof ValidationError) return 400;
  if (e instanceof SignatureError) return 401;
  if (e instanceof UnauthorizedError) return 403;
  return 500;
}

/** task-SEC2 fix: FastAPI enforces `Field(ge=.., le=..)` int constraints via
 * pydantic (kindreds.py's bless_threshold, ask.py's k) — the Workers routes
 * previously took these straight off the body (`body.k ?? 5`) with no bound
 * check at all, so a forged out-of-range value (e.g. `bless_threshold: 0`)
 * would 201 here and 422 on FastAPI, and worse, silently corrupt a trust
 * signal once persisted to the SHARED db (see routes/artifacts.ts's
 * `tierFor`/routes/health.ts's `blessingRows[threshold-1]`).
 *
 * Reproduces pydantic v2's lax-mode int coercion + bounds check for exactly
 * this shape of field, ground-truthed field-by-field against a live FastAPI
 * instance (see task-SEC2's report): plain JSON integers/booleans/clean
 * integer strings coerce the same way pydantic does; anything else
 * (fractional number, fractional/non-numeric string, array/object/null,
 * out-of-range) reproduces FastAPI's exact `{"detail": [...]}` 422 body
 * (type/loc/msg/input/ctx) byte-for-byte. Returns the coerced integer, or a
 * ready-to-return Response on failure — same `T | Response` pattern as
 * ownerPubkeyOrUnauthorized/agentPubkeyOrUnauthorized.
 *
 * ponytail: pydantic's lax string grammar also tolerates surrounding
 * whitespace and a leading "+" — narrower here since no real client (this
 * codebase's own included) ever sends those. Extend the string regex below
 * if that ever changes. */
export function boundedIntOrValidationError(
  value: unknown,
  field: string,
  bounds: { ge: number; le: number },
): number | Response {
  const respond = (item: Record<string, unknown>): Response =>
    new Response(JSON.stringify({ detail: [{ ...item, loc: ["body", field] }] }), {
      status: 422,
      headers: { "content-type": "application/json" },
    });

  let n: number;
  if (typeof value === "boolean") {
    n = value ? 1 : 0; // pydantic: bool is an int subclass in Python, coerces the same way.
  } else if (typeof value === "number") {
    if (!Number.isInteger(value)) {
      return respond({
        type: "int_from_float",
        msg: "Input should be a valid integer, got a number with a fractional part",
        input: value,
      });
    }
    n = value;
  } else if (typeof value === "string" && /^-?\d+$/.test(value)) {
    n = parseInt(value, 10);
  } else if (typeof value === "string") {
    return respond({
      type: "int_parsing",
      msg: "Input should be a valid integer, unable to parse string as an integer",
      input: value,
    });
  } else {
    return respond({ type: "int_type", msg: "Input should be a valid integer", input: value ?? null });
  }

  if (n < bounds.ge) {
    return respond({
      type: "greater_than_equal",
      msg: `Input should be greater than or equal to ${bounds.ge}`,
      input: value,
      ctx: { ge: bounds.ge },
    });
  }
  if (n > bounds.le) {
    return respond({
      type: "less_than_equal",
      msg: `Input should be less than or equal to ${bounds.le}`,
      input: value,
      ctx: { le: bounds.le },
    });
  }
  return n;
}
