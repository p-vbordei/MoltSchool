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
