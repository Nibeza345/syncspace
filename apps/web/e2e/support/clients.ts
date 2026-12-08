import { randomBytes, randomInt } from "node:crypto";
import {
  type APIRequestContext,
  type APIResponse,
  type Browser,
  type BrowserContext,
  request as playwrightRequest,
} from "@playwright/test";
import { MAIN_URL } from "./server";

/** A client IP of its own (TEST-NET-2/3 and 198.18/15 benchmark space). */
export function uniqueIp(): string {
  return `198.${18 + randomInt(2)}.${randomInt(256)}.${1 + randomInt(254)}`;
}

export function uniqueEmail(label = "user"): string {
  return `${label}-${randomBytes(5).toString("hex")}@example.test`;
}

/** Fake passwords; each run makes new ones. */
export function newPassword(): string {
  return `fake-pass-${randomBytes(6).toString("hex")}`;
}

export interface ClientOptions {
  baseURL?: string;
  ip?: string;
  /** `null` sends no Origin header; default is the app's origin. */
  origin?: string | null;
}

/** An API client with its own cookie jar and client IP. */
export async function apiClient(options: ClientOptions = {}): Promise<APIRequestContext> {
  const baseURL = options.baseURL ?? MAIN_URL;
  const origin = options.origin === undefined ? baseURL : options.origin;
  return playwrightRequest.newContext({
    baseURL,
    extraHTTPHeaders: {
      "X-Forwarded-For": options.ip ?? uniqueIp(),
      ...(origin === null ? {} : { Origin: origin }),
    },
  });
}

/** A browser context with its own cookies and client IP. */
export async function browserContext(browser: Browser, ip = uniqueIp()): Promise<BrowserContext> {
  return browser.newContext({ baseURL: MAIN_URL, extraHTTPHeaders: { "X-Forwarded-For": ip } });
}

export interface Account {
  name: string;
  email: string;
  password: string;
}

export function newAccount(label = "user"): Account {
  return { name: `E2E ${label}`, email: uniqueEmail(label), password: newPassword() };
}

export function signUp(client: APIRequestContext, account: Account): Promise<APIResponse> {
  return client.post("/api/auth/sign-up/email", { data: account });
}

export function signIn(
  client: APIRequestContext,
  account: Pick<Account, "email" | "password">,
): Promise<APIResponse> {
  return client.post("/api/auth/sign-in/email", {
    data: { email: account.email, password: account.password },
  });
}

/** Strips the per-request ID so two error bodies can be compared. */
export async function errorWithoutRequestId(response: APIResponse): Promise<unknown> {
  const body = (await response.json()) as { error: Record<string, unknown> };
  const { requestId: _requestId, ...rest } = body.error;
  return rest;
}

export const SESSION_COOKIE = "syncspace.session_token";

/**
 * The raw session credential held by a client's cookie jar. The cookie value
 * is `<token>.<signature>`; the token is what the database stores. Tests use
 * it to prove it never appears in a response body or a log.
 */
export async function sessionTokenOf(client: APIRequestContext | BrowserContext): Promise<string> {
  const { cookies } = await client.storageState();
  const cookie = cookies.find((c) => c.name === SESSION_COOKIE);
  if (cookie === undefined) throw new Error("no session cookie");
  return decodeURIComponent(cookie.value).split(".")[0] ?? "";
}

export function uniqueSlug(label = "org"): string {
  return `${label}-${randomBytes(5).toString("hex")}`;
}

export interface Tenant {
  organizationId: string;
  workspaceId: string;
  slug: string;
}

/** `POST /organizations` as the client's user: a new organization and first workspace. */
export async function createTenant(
  client: APIRequestContext,
  names: { name?: string; workspaceName?: string } = {},
): Promise<Tenant> {
  const slug = uniqueSlug();
  const response = await client.post("/api/v1/organizations", {
    data: {
      name: names.name ?? "Acme",
      slug,
      workspaceName: names.workspaceName ?? "General",
    },
  });
  if (response.status() !== 201) {
    throw new Error(`create organization: ${response.status()} ${await response.text()}`);
  }
  const { data } = (await response.json()) as {
    data: { organization: { id: string }; workspace: { id: string } };
  };
  return { organizationId: data.organization.id, workspaceId: data.workspace.id, slug };
}

/** A signed-in API client for a brand-new account, with its user ID. */
export async function signedInUser(label = "user") {
  const client = await apiClient();
  const account = newAccount(label);
  const response = await signUp(client, account);
  if (response.status() !== 200) throw new Error(`sign-up: ${response.status()}`);
  const body = (await response.json()) as { user: { id: string } };
  return { client, account, userId: body.user.id };
}
