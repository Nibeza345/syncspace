import { describe, expect, it } from "vitest";
import {
  changePasswordRequestSchema,
  signInRequestSchema,
  signUpRequestSchema,
  updateMeRequestSchema,
} from "../src/index.js";

const valid = { name: "Mei Tanaka", email: "Mei@Example.test", password: "correct horse" };

describe("identity contracts", () => {
  it("accepts a valid sign-up and trims the name", () => {
    const parsed = signUpRequestSchema.parse({ ...valid, name: "  Mei  " });
    expect(parsed.name).toBe("Mei");
  });

  it("enforces password length 10 to 128 with no composition rules", () => {
    expect(signUpRequestSchema.safeParse({ ...valid, password: "x".repeat(9) }).success).toBe(
      false,
    );
    expect(signUpRequestSchema.safeParse({ ...valid, password: "x".repeat(10) }).success).toBe(
      true,
    );
    expect(signUpRequestSchema.safeParse({ ...valid, password: "x".repeat(128) }).success).toBe(
      true,
    );
    expect(signUpRequestSchema.safeParse({ ...valid, password: "x".repeat(129) }).success).toBe(
      false,
    );
  });

  it("enforces name length 1 to 80", () => {
    expect(signUpRequestSchema.safeParse({ ...valid, name: "   " }).success).toBe(false);
    expect(signUpRequestSchema.safeParse({ ...valid, name: "n".repeat(81) }).success).toBe(false);
    expect(updateMeRequestSchema.safeParse({ name: "n".repeat(80) }).success).toBe(true);
  });

  it("rejects unknown properties", () => {
    expect(signUpRequestSchema.safeParse({ ...valid, image: "x" }).success).toBe(false);
    expect(
      signInRequestSchema.safeParse({ email: valid.email, password: "p", rememberMe: false })
        .success,
    ).toBe(false);
    expect(updateMeRequestSchema.safeParse({ name: "x", email: "y@z.test" }).success).toBe(false);
  });

  it("only allows revokeOtherSessions to be true", () => {
    const body = { currentPassword: "a", newPassword: "b".repeat(10) };
    expect(changePasswordRequestSchema.safeParse(body).success).toBe(true);
    expect(
      changePasswordRequestSchema.safeParse({ ...body, revokeOtherSessions: true }).success,
    ).toBe(true);
    expect(
      changePasswordRequestSchema.safeParse({ ...body, revokeOtherSessions: false }).success,
    ).toBe(false);
  });

  it("rejects malformed and overlong email addresses", () => {
    expect(signInRequestSchema.safeParse({ email: "nope", password: "p" }).success).toBe(false);
    expect(
      signInRequestSchema.safeParse({ email: `${"a".repeat(250)}@x.test`, password: "p" }).success,
    ).toBe(false);
  });
});
