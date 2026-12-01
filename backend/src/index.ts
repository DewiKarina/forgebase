import Fastify from "fastify";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import * as fs from "fs";
import * as path from "path";
import { loadEnv, config } from "./env";
import { pool, closeDb } from "./db";
import { ApiError } from "./util";
import { attachRealtime } from "./realtime";
import { registerConsoleRoutes, registerProjectRoutes } from "./routes/console";
import { registerTableRoutes } from "./routes/tables";
import { registerProjectAuthRoutes } from "./routes/projectAuth";
import { registerStorageRoutes } from "./routes/storage";
import { registerStorageExtrasRoutes } from "./routes/storageExtras";
import { registerFunctionRoutes, startFunctionCronTicker } from "./routes/functions";
import { registerPolicyRoutes } from "./routes/policies";
import { registerSqlRoutes } from "./routes/sql";
import { registerGoogleAuthRoutes } from "./routes/googleAuth";
import { registerGithubAuthRoutes } from "./routes/githubAuth";
import { registerAuthExtrasRoutes } from "./routes/authExtras";
import { registerSecretRoutes } from "./routes/secrets";
import { registerAuditRoutes } from "./routes/audit";
import { registerBatchRoutes } from "./routes/batch";
import { registerDbExtrasRoutes } from "./routes/dbExtras";
import { registerPlatformExtrasRoutes, recordUsageRequest } from "./routes/platformExtras";
import { registerProjectSettingsRoutes, enforceStorageSettings } from "./routes/projectSettings";
import { registerLogRoutes } from "./routes/logs";
import {
  registerPlatformBRoutes,
  registerMcpRoutes,
  enforceProjectGuards,
  registerHttpsEnforcement,
} from "./routes/platformB";
import { mimeFor } from "./routes/storage";

loadEnv();

async function main(): Promise<void> {
  // trustProxy so req.ip (used by the rate limiter) is the real client
  // IP when ForgeBase runs behind Railway/Render/nginx.
  // bodyLimit 10 MiB so long edge-function code, large SQL and big JSON
  // rows fit (the default Fastify limit is 1 MiB). Multipart file
  // uploads keep their own 50 MiB limit below.
  const app = Fastify({ logger: false, trustProxy: true, bodyLimit: 10 * 1024 * 1024 });

  app.register(cors, { origin: true });
  app.register(multipart, { limits: { fileSize: 50 * 1024 * 1024 } });

  // Rate limiting: RATE_LIMIT_GLOBAL req/min per IP everywhere,
  // RATE_LIMIT_AUTH req/min on the auth routes (route-level config in
  // console.ts / projectAuth.ts / googleAuth.ts). 0 disables a bucket.
  await app.register(rateLimit, {
    global: true,
    max: config.rateLimitGlobal || 1000000,
    timeWindow: "1 minute",
    errorResponseBuilder: (_req, context) => ({
      statusCode: 429,
      error: "Too Many Requests",
      message: `rate limit exceeded, retry in ${context.ttl} ms`,
    }),
  });

  // Uniform error shape: {error: "<message>"}
  // Body parser: treat an empty JSON body as `{}` instead of failing.
  // Many HTTP clients send `Content-Type: application/json` on every
  // request, including GET/DELETE with no body; Fastify's default parser
  // rejects those with a 400, which then surfaced as a 500. Malformed
  // JSON still fails with a clear 400.
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (_req, body, done) => {
      if (!body || !String(body).trim()) return done(null, {});
      try {
        done(null, JSON.parse(String(body)));
      } catch {
        const err = new Error("invalid JSON body") as Error & { statusCode?: number };
        err.statusCode = 400;
        done(err, undefined);
      }
    },
  );

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ApiError) {
      return reply.code(err.status).send({ error: err.message });
    }
    if ((err as { statusCode?: number }).statusCode === 429) {
      // @fastify/rate-limit error (already shaped by errorResponseBuilder).
      const body = (err as unknown as { error?: string; message?: string });
      return reply.code(429).send({ error: body.message || body.error || "rate limit exceeded" });
    }
    if ((err as { validation?: unknown }).validation) {
      return reply.code(400).send({ error: "invalid request body" });
    }
    // Fastify client errors (e.g. an empty JSON body sent with a
    // Content-Type: application/json header) carry their own 4xx status.
    // Return that status instead of turning every client mistake into a
    // 500 "internal server error".
    const statusCode = (err as { statusCode?: number }).statusCode;
    if (typeof statusCode === "number" && statusCode >= 400 && statusCode < 500) {
      return reply
        .code(statusCode)
        .send({ error: (err as Error).message || "bad request" });
    }
    // eslint-disable-next-line no-console
    console.error(err);
    return reply.code(500).send({ error: "internal server error" });
  });

  app.get("/health", async () => ({
    ok: true,
    service: "forgebase",
    version: "0.1.0",
    // 6.2: the instance's custom domain (DOMAIN env), null when unset.
    domain: config.domain || null,
  }));

  // 6.4 SSL enforcement (only when FORCE_HTTPS=true): redirect plain
  // HTTP to HTTPS + HSTS header. 6.3 + 6.11: IP allowlist and org-role
  // enforcement for project-scoped console-JWT routes. Both hooks are
  // registered before any route, so they apply to every route.
  registerHttpsEnforcement(app);
  app.addHook("preHandler", enforceProjectGuards);
  // 8.7: storage-settings enforcement (max upload size, default bucket
  // visibility) — same "hook before routes" pattern as the guards above.
  app.addHook("preHandler", enforceStorageSettings);

  registerConsoleRoutes(app);
  registerProjectRoutes(app);
  registerTableRoutes(app);
  registerProjectAuthRoutes(app);
  registerStorageRoutes(app);
  registerStorageExtrasRoutes(app);
  registerFunctionRoutes(app);
  registerPolicyRoutes(app);
  registerSqlRoutes(app);
  registerGoogleAuthRoutes(app);
  registerGithubAuthRoutes(app);
  registerAuthExtrasRoutes(app);
  registerSecretRoutes(app);
  registerAuditRoutes(app);
  registerBatchRoutes(app);
  registerDbExtrasRoutes(app);
  registerPlatformExtrasRoutes(app);
  registerPlatformBRoutes(app);
  registerMcpRoutes(app);
  registerProjectSettingsRoutes(app);
  registerLogRoutes(app);

  // 6.10 Usage: count finished project-scoped requests per day per
  // route group (forge.usage_daily). Runs after the response is sent
  // and can never fail the request itself (see platformExtras.ts).
  app.addHook("onResponse", (req, _reply, done) => {
    void recordUsageRequest(req).catch(() => undefined);
    done();
  });

  // Serve the dashboard static build (if the dashboard team built it).
  const distDir = path.resolve(__dirname, "..", "..", "dashboard", "dist");
  if (fs.existsSync(distDir) && fs.existsSync(path.join(distDir, "index.html"))) {
    // eslint-disable-next-line no-console
    console.log(`[dashboard] serving static build from ${distDir}`);
    app.get("/*", async (req, reply) => {
      const urlPath = decodeURIComponent(req.url.split("?")[0]);
      if (
        urlPath.startsWith("/api/") ||
        urlPath.startsWith("/auth/") ||
        urlPath.startsWith("/storage/") ||
        urlPath.startsWith("/functions/") ||
        urlPath.startsWith("/realtime/")
      ) {
        return reply.code(404).send({ error: "not found" });
      }
      const rel = urlPath.replace(/^\/+/, "");
      const candidate = path.join(distDir, rel);
      const safe = candidate.startsWith(distDir) ? candidate : path.join(distDir, "index.html");
      let file = safe;
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        file = path.join(distDir, "index.html");
      }
      reply.header("Content-Type", mimeFor(file));
      return reply.send(fs.createReadStream(file));
    });
  } else {
    // eslint-disable-next-line no-console
    console.log("[dashboard] no static build found at dashboard/dist — API only");
  }

  // DB sanity check before listening.
  await pool.query("SELECT 1");

  await app.listen({ port: config.port, host: config.host });
  // eslint-disable-next-line no-console
  console.log(`[forgebase] listening on http://${config.host}:${config.port}`);

  attachRealtime(app.server);

  // Edge-function cron ticker: every 10 s it invokes due scheduled
  // functions (see routes/functions.ts). Survives restarts because
  // schedules live in forge.function_schedules.
  startFunctionCronTicker();

  const shutdown = async (): Promise<void> => {
    await app.close();
    await closeDb();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error("[forgebase] fatal:", err);
  process.exit(1);
});
