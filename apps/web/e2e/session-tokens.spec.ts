import { type APIRequestContext, type APIResponse, expect, test } from "@playwright/test";
import { apiClient, newAccount, newPassword, sessionTokenOf } from "./support/clients";

/**
 * Session credentials never reach browser code (API.md §3): no successful
 * `/api/auth` response body contains a property named `token` at any depth,
 * or any string that contains a live session credential.
 */

type Finding = string;

function inspect(value: unknown, tokens: string[], path: string, findings: Finding[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => inspect(item, tokens, `${path}[${index}]`, findings));
    return;
  }
  if (typeof value === "string") {
    if (tokens.some((token) => token !== "" && value.includes(token))) {
      findings.push(`${path}: a live session credential`);
    }
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [key, inner] of Object.entries(value)) {
    if (key === "token") findings.push(`${path}.${key}: property named token`);
    inspect(inner, tokens, `${path}.${key}`, findings);
  }
}

test("no successful auth response body contains a session credential", async () => {
  const account = newAccount("tokens");
  const first = await apiClient();
  const second = await apiClient();
  const third = await apiClient();
  const responses: { label: string; response: APIResponse; holders: APIRequestContext[] }[] = [];
  const record = async (
    label: string,
    request: Promise<APIResponse>,
    holders: APIRequestContext[],
  ) => {
    const response = await request;
    expect(response.status(), label).toBe(200);
    responses.push({ label, response, holders });
  };

  await record("sign-up", first.post("/api/auth/sign-up/email", { data: account }), [first]);
  const signIn = { data: { email: account.email, password: account.password } };
  await record("sign-in (second)", second.post("/api/auth/sign-in/email", signIn), [second]);
  await record("sign-in (third)", third.post("/api/auth/sign-in/email", signIn), [third]);
  await record("get-session", first.get("/api/auth/get-session"), [first]);
  await record("list-sessions", first.get("/api/auth/list-sessions"), [first, second, third]);

  const sessions = (await responses.at(-1)?.response.json()) as { id: string }[];
  expect(sessions).toHaveLength(3);
  const own = (await responses.at(-2)?.response.json()) as { session: { id: string } };
  const thirdId = (await (await third.get("/api/auth/get-session")).json()).session.id as string;

  // Credentials of every live session, read from the cookie jars only.
  const tokens = await Promise.all([first, second, third].map(sessionTokenOf));
  await record(
    "revoke-session",
    first.post("/api/auth/revoke-session", { data: { sessionId: thirdId } }),
    [first],
  );
  await record("revoke-other-sessions", first.post("/api/auth/revoke-other-sessions"), [first]);
  await record(
    "change-password",
    first.post("/api/auth/change-password", {
      data: { currentPassword: account.password, newPassword: newPassword() },
    }),
    [first],
  );
  tokens.push(await sessionTokenOf(first)); // the new session after the change
  expect(sessions.map((s) => s.id)).toContain(own.session.id);
  await record("sign-out", first.post("/api/auth/sign-out"), [first]);

  const findings: Finding[] = [];
  for (const { label, response } of responses) {
    inspect(await response.json(), tokens, label, findings);
  }
  expect(findings).toEqual([]);
  expect(tokens.every((token) => token.length >= 16)).toBe(true);
});

test("the inspection finds a token property and a credential value (not vacuous)", () => {
  const findings: Finding[] = [];
  inspect({ a: [{ token: "x" }] }, [], "body", findings);
  inspect(
    { note: "prefix-fake-credential-0123456789-suffix" },
    ["fake-credential-0123456789"],
    "body",
    findings,
  );
  expect(findings).toHaveLength(2);
});
