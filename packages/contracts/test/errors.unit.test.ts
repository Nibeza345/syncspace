import { describe, expect, it } from "vitest";
import {
  ERROR_CODES,
  ERROR_STATUS,
  errorEnvelopeSchema,
  httpStatusForError,
  makeErrorEnvelope,
  readinessSchema,
} from "../src/index.js";

describe("error contract", () => {
  it("lists the 21 codes of API.md §1.3", () => {
    expect(ERROR_CODES).toHaveLength(21);
    expect(ERROR_STATUS.LAST_MEMBER).toBe(409);
    expect(httpStatusForError("INVITATION_INVALID")).toBe(410);
  });

  it("builds an envelope that satisfies the schema", () => {
    const envelope = makeErrorEnvelope({
      code: "VALIDATION_FAILED",
      message: "Request body is invalid.",
      requestId: "req-00000001",
      details: { fields: { name: "Required" } },
    });
    expect(errorEnvelopeSchema.parse(envelope)).toEqual(envelope);
  });

  it("rejects unknown codes and unknown properties", () => {
    expect(
      errorEnvelopeSchema.safeParse({ error: { code: "NOPE", message: "x", requestId: "r" } })
        .success,
    ).toBe(false);
    expect(
      errorEnvelopeSchema.safeParse({
        error: { code: "INTERNAL", message: "x", requestId: "r", stack: "leak" },
      }).success,
    ).toBe(false);
  });

  it("readiness carries status words only", () => {
    expect(readinessSchema.safeParse({ status: "ok", checks: { postgres: "ok" } }).success).toBe(
      true,
    );
    expect(
      readinessSchema.safeParse({ status: "ok", checks: { postgres: "ECONNREFUSED 10.0.0.5" } })
        .success,
    ).toBe(false);
  });
});
