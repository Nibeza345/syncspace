// Smoke test against a running production container (CI, images job).
//
//   node scripts/container-smoke.mjs ready <readiness-url>
//       waits until the readiness endpoint answers 200
//   node scripts/container-smoke.mjs web <origin>
//       waits for /api/health/ready, then signs up, reads /api/v1/me, signs
//       out and checks that the session is gone, asserting status codes and
//       the security headers on a page and on API responses
//
// Exits non-zero with a message on the first failed assertion. Uses only
// Node's built-in fetch, and only fake test data.
import { randomBytes } from "node:crypto";

const [mode, target] = process.argv.slice(2);
const TIMEOUT_MS = 90_000;

function fail(message) {
  console.error(`container-smoke: FAIL ${message}`);
  process.exit(1);
}

function check(condition, message) {
  if (!condition) fail(message);
  console.log(`container-smoke: ok   ${message}`);
}

async function waitForReady(url) {
  const deadline = Date.now() + TIMEOUT_MS;
  let last = "no response";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.status === 200) {
        console.log(`container-smoke: ok   ${url} is ready`);
        return;
      }
      last = `status ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  fail(`${url} not ready after ${TIMEOUT_MS / 1000}s (${last})`);
}

function checkSecurityHeaders(response, label) {
  const headers = response.headers;
  const csp = headers.get("content-security-policy") ?? "";
  check(/script-src[^;]*'nonce-[^']+'/.test(csp), `${label}: CSP with a script nonce`);
  check(!/script-src[^;]*'unsafe-inline'/.test(csp), `${label}: no unsafe-inline scripts`);
  check(csp.includes("frame-ancestors 'none'"), `${label}: frame-ancestors 'none'`);
  check(headers.get("x-content-type-options") === "nosniff", `${label}: nosniff`);
  check(
    headers.get("referrer-policy") === "strict-origin-when-cross-origin",
    `${label}: Referrer-Policy`,
  );
  check(
    (headers.get("permissions-policy") ?? "").includes("camera=()"),
    `${label}: Permissions-Policy`,
  );
  check(/^[0-9a-f-]{36}$/.test(headers.get("x-request-id") ?? ""), `${label}: X-Request-Id`);
}

async function smokeWeb(origin) {
  await waitForReady(`${origin}/api/health/ready`);

  const page = await fetch(`${origin}/sign-in`);
  check(page.status === 200, "GET /sign-in is 200");
  checkSecurityHeaders(page, "page");

  const email = `smoke-${randomBytes(6).toString("hex")}@example.test`;
  const password = `fake-pass-${randomBytes(8).toString("hex")}`;
  const json = { "Content-Type": "application/json", Origin: origin };

  const signUp = await fetch(`${origin}/api/auth/sign-up/email`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ name: "Container Smoke", email, password }),
  });
  check(signUp.status === 200, "POST /api/auth/sign-up/email is 200");
  checkSecurityHeaders(signUp, "sign-up");
  check(signUp.headers.get("cache-control") === "private, no-store", "sign-up: private, no-store");
  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .find((value) => value?.startsWith("syncspace.session_token="));
  check(cookie !== undefined, "sign-up sets the session cookie");
  const signUpBody = await signUp.json();
  check(!JSON.stringify(signUpBody).includes('"token"'), "sign-up body carries no token");

  const me = await fetch(`${origin}/api/v1/me`, { headers: { Cookie: cookie } });
  check(me.status === 200, "GET /api/v1/me is 200 with the cookie");
  checkSecurityHeaders(me, "me");
  check(me.headers.get("cache-control") === "private, no-store", "me: private, no-store");
  const meBody = await me.json();
  check(meBody?.data?.user?.email === email, "me returns the new user");

  const signOut = await fetch(`${origin}/api/auth/sign-out`, {
    method: "POST",
    headers: { Cookie: cookie, Origin: origin },
  });
  check(signOut.status === 200, "POST /api/auth/sign-out is 200");

  const after = await fetch(`${origin}/api/v1/me`, { headers: { Cookie: cookie } });
  check(after.status === 401, "GET /api/v1/me is 401 after sign-out");

  const csrf = await fetch(`${origin}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
    body: JSON.stringify({ email, password }),
  });
  check(csrf.status === 403, "a foreign Origin is 403");
}

if (mode === "ready" && target) {
  await waitForReady(target);
} else if (mode === "web" && target) {
  await smokeWeb(target.replace(/\/$/, ""));
} else {
  fail("usage: container-smoke.mjs ready <url> | web <origin>");
}
console.log("container-smoke: all checks passed");
