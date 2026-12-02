// End-to-end test for per-project Google sign-in (Fase 1 item 3).
// What is MOCK vs REAL here, stated honestly:
//   MOCK: Google itself — mock-google-oauth.mjs mints RS256 id_tokens with
//     a local keypair and serves the matching JWKS. No real Google client
//     exists for this test, so the Google side is simulated.
//   REAL: everything else — real Postgres (migrations applied), the real
//     backend (tsx src/index.ts), the real JWKS verification path
//     (signature + issuer + audience + expiry), real forge.users rows,
//     real end-user JWTs (forge.user_sessions + `sid` claim), real
//     /auth/:ref/me check with the issued token.
// Prerequisites (done by the runner before invoking this):
//   - Postgres up, migrations applied, seeded console user + projects
//     testproj (Google off) and plainproj (Google never enabled).
//   - Backend running on BACKEND_URL with GOOGLE_TOKEN_URL /
//     GOOGLE_JWKS_URL / GOOGLE_USERINFO_URL pointed at the mock.
//   - Env: FORGE_JWT_SECRET (same as backend), CONSOLE_USER_ID.
// Usage: node test-project-google-oauth.mjs
import jwt from "jsonwebtoken";
import { Client } from "pg";

const BACKEND = process.env.BACKEND_URL || "http://127.0.0.1:3101";
const FORGE_SECRET = process.env.FORGE_JWT_SECRET;
const CONSOLE_USER_ID = process.env.CONSOLE_USER_ID;
const DATABASE_URL = process.env.DATABASE_URL;
const PROJECT_JWT_SECRET = "test-project-jwt-secret-0123456789abcdef";

if (!FORGE_SECRET || !CONSOLE_USER_ID || !DATABASE_URL) {
  console.error("FORGE_JWT_SECRET, CONSOLE_USER_ID and DATABASE_URL are required");
  process.exit(2);
}

const consoleToken = jwt.sign(
  { sub: CONSOLE_USER_ID, email: "owner@test.local" },
  FORGE_SECRET,
  { expiresIn: "15m" },
);

let passed = 0;
let failed = 0;
function check(name, ok, extra = "") {
  if (ok) {
    passed++;
    console.log(`PASS ${name}`);
  } else {
    failed++;
    console.log(`FAIL ${name} ${extra}`);
  }
}

async function req(path, opts = {}) {
  const res = await fetch(`${BACKEND}${path}`, {
    ...opts,
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* empty body (204 etc.) */
  }
  return { status: res.status, body };
}

const pg = new Client({ connectionString: DATABASE_URL });
await pg.connect();

async function freshState(ref) {
  const r = await req(`/auth/${ref}/google/url`);
  if (r.status !== 200) throw new Error(`url endpoint ${r.status}: ${JSON.stringify(r.body)}`);
  const u = new URL(r.body.url);
  return { url: r.body.url, redirectUri: r.body.redirect_uri, state: u.searchParams.get("state") };
}

// 1. Console Google flow untouched: no server GOOGLE_CLIENT_ID -> 501.
{
  const r = await req("/auth/google/url");
  check("console /auth/google/url is 501 without server client", r.status === 501, JSON.stringify(r.body));
}

// 2. Per-project url before configuration -> 501; unknown project -> 404.
{
  const r = await req("/auth/testproj/google/url");
  check("project url is 501 when Google not configured", r.status === 501, JSON.stringify(r.body));
  const r2 = await req("/auth/nope/google/url");
  check("project url is 404 for unknown project", r2.status === 404, JSON.stringify(r2.body));
}

// 3. Configure Google for testproj via the settings API.
{
  const r = await req("/api/v1/testproj/settings", {
    method: "PUT",
    headers: { Authorization: `Bearer ${consoleToken}` },
    body: JSON.stringify({
      google_oauth_enabled: true,
      google_client_id: "test-google-client-id",
      google_client_secret: "test-google-client-secret",
    }),
  });
  check("PUT settings enables project Google", r.status === 200, JSON.stringify(r.body));
  const g = await req("/api/v1/testproj/settings", {
    headers: { Authorization: `Bearer ${consoleToken}` },
  });
  check(
    "GET settings masks the secret and reports secret_set",
    g.status === 200 && g.body.google_client_secret === null && g.body.google_client_secret_set === true,
    JSON.stringify(g.body),
  );
  const bad = await req("/api/v1/testproj/settings", {
    method: "PUT",
    headers: { Authorization: `Bearer ${consoleToken}` },
    body: JSON.stringify({ google_client_id: 123 }),
  });
  check("PUT settings rejects non-string client id", bad.status === 400, JSON.stringify(bad.body));
}

// 4. The url endpoint now returns a Google auth URL with state.
let firstUserId = null;
let firstToken = null;
{
  const { url, redirectUri, state } = await freshState("testproj");
  const u = new URL(url);
  check(
    "project url points at Google with project client + callback",
    u.origin === "https://accounts.google.com" &&
      u.searchParams.get("client_id") === "test-google-client-id" &&
      u.searchParams.get("redirect_uri") === `${BACKEND}/auth/testproj/google/callback` &&
      redirectUri === `${BACKEND}/auth/testproj/google/callback` &&
      typeof state === "string" &&
      state.length > 10,
    url,
  );
}

// 5. Callback guards: missing state -> 400, forged state -> 401.
{
  const r = await req("/auth/testproj/google/callback?code=ok");
  check("callback without state is 400", r.status === 400, JSON.stringify(r.body));
  const r2 = await req("/auth/testproj/google/callback?code=ok&state=forged");
  check("callback with forged state is 401", r2.status === 401, JSON.stringify(r2.body));
}

// 6. Full login: code=ok -> end-user JWT; /me works; user row linked.
{
  const { state } = await freshState("testproj");
  const r = await req(`/auth/testproj/google/callback?code=ok&state=${encodeURIComponent(state)}`);
  check(
    "callback code=ok returns user + token",
    r.status === 200 && r.body.user?.email === "test@example.com" && typeof r.body.token === "string",
    JSON.stringify(r.body),
  );
  firstUserId = r.body.user?.id;
  firstToken = r.body.token;
  const decoded = jwt.verify(firstToken, PROJECT_JWT_SECRET);
  check(
    "issued JWT is a project end-user token (project + sid)",
    decoded.project === "testproj" && decoded.sub === firstUserId && typeof decoded.sid === "string",
    JSON.stringify(decoded),
  );
  const me = await req("/auth/testproj/me", { headers: { Authorization: `Bearer ${firstToken}` } });
  check("GET /auth/testproj/me works with the issued token", me.status === 200 && me.body.user?.id === firstUserId, JSON.stringify(me.body));
  const { rows } = await pg.query("SELECT metadata FROM forge.users WHERE id = $1", [firstUserId]);
  check(
    "forge.users row links google_sub in metadata",
    rows.length === 1 && rows[0].metadata?.google_sub === "google-sub-123",
    JSON.stringify(rows[0]),
  );
}

// 7. Second login links the same user (no duplicate row).
{
  const { state } = await freshState("testproj");
  const r = await req(`/auth/testproj/google/callback?code=ok&state=${encodeURIComponent(state)}`);
  check("second Google login returns the same user", r.status === 200 && r.body.user?.id === firstUserId, JSON.stringify(r.body));
  const { rows } = await pg.query("SELECT count(*)::int AS c FROM forge.users WHERE project_ref = 'testproj'");
  check("no duplicate user row after second login", rows[0].c === 1, JSON.stringify(rows[0]));
}

// 8. userinfo fallback (no id_token) works for the same user.
{
  const { state } = await freshState("testproj");
  const r = await req(`/auth/testproj/google/callback?code=userinfo-only&state=${encodeURIComponent(state)}`);
  check("userinfo fallback login works", r.status === 200 && r.body.user?.id === firstUserId, JSON.stringify(r.body));
}

// 9. Bad Google identities are rejected.
for (const [code, label] of [
  ["wrong-aud", "wrong audience"],
  ["tampered", "unpublished signing key"],
  ["unverified", "unverified email"],
  ["bad-code", "bad authorization code"],
]) {
  const { state } = await freshState("testproj");
  const r = await req(`/auth/testproj/google/callback?code=${code}&state=${encodeURIComponent(state)}`);
  check(`callback ${label} is 401`, r.status === 401, JSON.stringify(r.body));
}

// 10. Banned user cannot log in with Google.
{
  await pg.query("UPDATE forge.users SET banned = true WHERE id = $1", [firstUserId]);
  const { state } = await freshState("testproj");
  const r = await req(`/auth/testproj/google/callback?code=ok&state=${encodeURIComponent(state)}`);
  check("banned user Google login is 401", r.status === 401, JSON.stringify(r.body));
  await pg.query("UPDATE forge.users SET banned = false WHERE id = $1", [firstUserId]);
}

// 11. allow_signup=false blocks NEW Google users but not existing ones.
{
  await req("/api/v1/testproj/settings", {
    method: "PUT",
    headers: { Authorization: `Bearer ${consoleToken}` },
    body: JSON.stringify({ allow_signup: false }),
  });
  const { state } = await freshState("testproj");
  const r = await req(`/auth/testproj/google/callback?code=ok-other&state=${encodeURIComponent(state)}`);
  check("new Google user is 403 when signups disabled", r.status === 403, JSON.stringify(r.body));
  const { state: state2 } = await freshState("testproj");
  const r2 = await req(`/auth/testproj/google/callback?code=ok&state=${encodeURIComponent(state2)}`);
  check("existing Google user still logs in when signups disabled", r2.status === 200, JSON.stringify(r2.body));
  await req("/api/v1/testproj/settings", {
    method: "PUT",
    headers: { Authorization: `Bearer ${consoleToken}` },
    body: JSON.stringify({ allow_signup: true }),
  });
  // New user now succeeds (proves the 403 above was the signup gate).
  const { state: state3 } = await freshState("testproj");
  const r3 = await req(`/auth/testproj/google/callback?code=ok-other&state=${encodeURIComponent(state3)}`);
  check("new Google user succeeds once signups re-enabled", r3.status === 200 && r3.body.user?.email === "other@test.local", JSON.stringify(r3.body));
}

// 12. Clearing the secret disables the flow again (501).
{
  const r = await req("/api/v1/testproj/settings", {
    method: "PUT",
    headers: { Authorization: `Bearer ${consoleToken}` },
    body: JSON.stringify({ google_client_secret: "" }),
  });
  check("PUT secret '' clears it", r.status === 200 && r.body.google_client_secret_set === false, JSON.stringify(r.body));
  const u = await req("/auth/testproj/google/url");
  check("project url is 501 again after secret cleared", u.status === 501, JSON.stringify(u.body));
  // plainproj never had Google configured at all.
  const p = await req("/auth/plainproj/google/url");
  check("never-configured project url is 501", p.status === 501, JSON.stringify(p.body));
}

await pg.end();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
