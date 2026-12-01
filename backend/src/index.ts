import Fastify from "fastify";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import * as fs from "fs";
import * as path from "path";
import { loadEnv, config } from "./env";
import { pool, closeDb } from "./db";
import { ApiError } from "./util";
import { attachRealtime } from "./realtime";
import { registerAdminRoutes, registerProjectRoutes } from "./routes/admin";
import { registerTableRoutes } from "./routes/tables";
import { registerProjectAuthRoutes } from "./routes/projectAuth";
import { registerStorageRoutes } from "./routes/storage";
import { registerFunctionRoutes } from "./routes/functions";
import { mimeFor } from "./routes/storage";

loadEnv();

async function main(): Promise<void> {
  const app = Fastify({ logger: false });

  app.register(cors, { origin: true });
  app.register(multipart, { limits: { fileSize: 50 * 1024 * 1024 } });

  // Uniform error shape: {error: "<message>"}
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ApiError) {
      return reply.code(err.status).send({ error: err.message });
    }
    if ((err as { validation?: unknown }).validation) {
      return reply.code(400).send({ error: "invalid request body" });
    }
    // eslint-disable-next-line no-console
    console.error(err);
    return reply.code(500).send({ error: "internal server error" });
  });

  app.get("/health", async () => ({ ok: true, service: "forgebase", version: "0.1.0" }));

  registerAdminRoutes(app);
  registerProjectRoutes(app);
  registerTableRoutes(app);
  registerProjectAuthRoutes(app);
  registerStorageRoutes(app);
  registerFunctionRoutes(app);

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
