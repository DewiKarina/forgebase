// Mock Google OAuth server for testing per-project Google sign-in.
// NOT real Google: it mints RS256 id_tokens with a local keypair and
// serves the matching JWKS, so the backend's real verification path
// (signature + issuer + audience + expiry via JWKS) is exercised.
// The `code` the backend forwards selects the scenario:
//   ok            -> valid id_token (aud=test-google-client-id)
//   ok-other      -> valid id_token for other@test.local
//   wrong-aud     -> id_token with a different audience -> backend must 401
//   tampered      -> id_token signed with an unpublished key -> 401
//   unverified    -> id_token with email_verified=false -> 401
//   userinfo-only -> no id_token; backend must fall back to /userinfo
//   bad-code      -> token endpoint answers 400 -> backend must 401
// Anything else -> 400 invalid_grant.
// Usage: node mock-google-oauth.mjs  (PORT env, default 3201)
import * as http from "node:http";
import * as crypto from "node:crypto";
import jwt from "jsonwebtoken";

const PORT = Number(process.env.MOCK_GOOGLE_PORT || 3201);
const CLIENT_ID = "test-google-client-id";

function makeKey(kid) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const jwk = publicKey.export({ format: "jwk" });
  jwk.kid = kid;
  jwk.alg = "RS256";
  jwk.use = "sig";
  return { kid, publicKey, privateKey, jwk };
}

const good = makeKey("mock-kid-1");
const unpublished = makeKey("mock-kid-2"); // never published in JWKS

function mint({ key, aud, email, sub, verified }) {
  return jwt.sign(
    {
      iss: "https://accounts.google.com",
      aud,
      sub,
      email,
      email_verified: verified,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    key.privateKey,
    { algorithm: "RS256", keyid: key.kid },
  );
}

function json(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (req.method === "GET" && url.pathname === "/certs") {
    return json(res, 200, { keys: [good.jwk] });
  }
  if (req.method === "GET" && url.pathname === "/userinfo") {
    if (req.headers.authorization !== "Bearer mock-access") {
      return json(res, 401, { error: "invalid_token" });
    }
    return json(res, 200, {
      sub: "google-sub-123",
      email: "test@example.com",
      email_verified: true,
      name: "Test User",
    });
  }
  if (req.method === "POST" && url.pathname === "/token") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const params = new URLSearchParams(body);
      const code = params.get("code") || "";
      // The backend must send the project's own client credentials.
      if (
        params.get("client_id") !== CLIENT_ID ||
        params.get("client_secret") !== "test-google-client-secret"
      ) {
        return json(res, 401, { error: "invalid_client" });
      }
      switch (code) {
        case "ok":
          return json(res, 200, {
            access_token: "mock-access",
            id_token: mint({
              key: good,
              aud: CLIENT_ID,
              email: "test@example.com",
              sub: "google-sub-123",
              verified: true,
            }),
            token_type: "Bearer",
            expires_in: 3600,
          });
        case "ok-other":
          return json(res, 200, {
            access_token: "mock-access-other",
            id_token: mint({
              key: good,
              aud: CLIENT_ID,
              email: "other@test.local",
              sub: "google-sub-999",
              verified: true,
            }),
            token_type: "Bearer",
            expires_in: 3600,
          });
        case "wrong-aud":
          return json(res, 200, {
            access_token: "mock-access",
            id_token: mint({
              key: good,
              aud: "someone-elses-client",
              email: "test@example.com",
              sub: "google-sub-123",
              verified: true,
            }),
            token_type: "Bearer",
            expires_in: 3600,
          });
        case "tampered":
          return json(res, 200, {
            access_token: "mock-access",
            id_token: mint({
              key: unpublished,
              aud: CLIENT_ID,
              email: "test@example.com",
              sub: "google-sub-123",
              verified: true,
            }),
            token_type: "Bearer",
            expires_in: 3600,
          });
        case "unverified":
          return json(res, 200, {
            access_token: "mock-access",
            id_token: mint({
              key: good,
              aud: CLIENT_ID,
              email: "test@example.com",
              sub: "google-sub-123",
              verified: false,
            }),
            token_type: "Bearer",
            expires_in: 3600,
          });
        case "userinfo-only":
          return json(res, 200, {
            access_token: "mock-access",
            token_type: "Bearer",
            expires_in: 3600,
          });
        default:
          return json(res, 400, { error: "invalid_grant" });
      }
    });
    return;
  }
  return json(res, 404, { error: "not_found" });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[mock-google] listening on 127.0.0.1:${PORT}`);
});
