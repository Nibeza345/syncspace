import { describe, expect, it } from "vitest";
import { can, SELF_SERVICE_PERMISSIONS } from "../src/index.js";

const ME = "0193a5b2-7c1e-7a10-9f6b-2f1d3c4b5a69";
const OTHER = "0193a5b2-7c1e-7a10-9f6b-2f1d3c4b5a70";

// Table-driven: every self-service permission of PERMISSIONS.md §4.4 that
// exists today, for the owner and for anyone else.
const MATRIX = SELF_SERVICE_PERMISSIONS.flatMap((permission) => [
  { permission, owner: ME, expected: true },
  { permission, owner: OTHER, expected: false },
]);

describe("self-service policy (PERMISSIONS.md §4.4)", () => {
  it("covers exactly the documented M1b permissions", () => {
    expect([...SELF_SERVICE_PERMISSIONS].sort()).toEqual([
      "account.read",
      "account.update",
      "session.list",
      "session.revoke",
    ]);
  });

  it.each(MATRIX)("$permission on a resource owned by $owner → $expected", (row) => {
    const decision = can({ userId: ME }, row.permission, { ownerId: row.owner });
    expect(decision.allowed).toBe(row.expected);
    if (!decision.allowed) expect(decision.reason).toBe("not_owner");
  });

  it("denies permissions it does not know (default deny)", () => {
    for (const permission of ["org.create", "message.create", "", "account.delete"]) {
      expect(can({ userId: ME }, permission, { ownerId: ME })).toEqual({
        allowed: false,
        reason: "unknown_permission",
      });
    }
  });
});
