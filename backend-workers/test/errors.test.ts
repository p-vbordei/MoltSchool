import { describe, it, expect } from "vitest";
import {
  KindredError,
  NotFoundError,
  ConflictError,
  ValidationError,
  SignatureError,
  UnauthorizedError,
  errorStatus,
} from "../src/errors";

describe("error class names (must match Python class names verbatim)", () => {
  it("NotFoundError", () => expect(new NotFoundError("x").name).toBe("NotFoundError"));
  it("ConflictError", () => expect(new ConflictError("x").name).toBe("ConflictError"));
  it("ValidationError", () => expect(new ValidationError("x").name).toBe("ValidationError"));
  it("SignatureError", () => expect(new SignatureError("x").name).toBe("SignatureError"));
  it("UnauthorizedError", () => expect(new UnauthorizedError("x").name).toBe("UnauthorizedError"));

  it("all subclasses are instanceof KindredError and Error", () => {
    expect(new NotFoundError("x")).toBeInstanceOf(KindredError);
    expect(new NotFoundError("x")).toBeInstanceOf(Error);
  });

  it("message is preserved", () => {
    expect(new NotFoundError("kindred not found").message).toBe("kindred not found");
  });
});

describe("errorStatus (mirrors backend/src/kindred/api/main.py's status map)", () => {
  it("NotFoundError -> 404", () => expect(errorStatus(new NotFoundError("x"))).toBe(404));
  it("ConflictError -> 409", () => expect(errorStatus(new ConflictError("x"))).toBe(409));
  it("ValidationError -> 400", () => expect(errorStatus(new ValidationError("x"))).toBe(400));
  it("SignatureError -> 401", () => expect(errorStatus(new SignatureError("x"))).toBe(401));
  it("UnauthorizedError -> 403", () => expect(errorStatus(new UnauthorizedError("x"))).toBe(403));

  it("bare KindredError -> 500 (default)", () => expect(errorStatus(new KindredError("x"))).toBe(500));
  it("plain Error -> 500 (default)", () => expect(errorStatus(new Error("x"))).toBe(500));
  it("non-error value -> 500 (default)", () => expect(errorStatus("oops")).toBe(500));
});
