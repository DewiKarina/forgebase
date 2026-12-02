import { Pool, Client } from "pg";
import { config } from "./env";

/**
 * Render's free Postgres requires TLS, but node-postgres does not honour
 * `sslmode=require` in the connection string — SSL must be enabled in
 * code. Enable it when the URL asks for it, the host is a Render host,
 * or DATABASE_SSL=true. Local Postgres keeps working without SSL.
 */
function needsSsl(url: string): boolean {
  if (process.env.DATABASE_SSL === "true") return true;
  try {
    const u = new URL(url);
    if (u.searchParams.get("sslmode") === "require") return true;
    if (u.hostname.endsWith(".render.com") || u.hostname.endsWith(".onrender.com")) return true;
  } catch {
    /* ignore malformed URL; pool will surface the real error */
  }
  return false;
}

const sslOptions = needsSsl(config.databaseUrl)
  ? { ssl: { rejectUnauthorized: false } }
  : {};

export const pool = new Pool({ connectionString: config.databaseUrl, max: 10, ...sslOptions });

/** Dedicated LISTEN connection for realtime (pg_notify on `forge_changes`). */
let listenClient: Client | null = null;
export type ChangeHandler = (change: {
  project: string;
  table: string;
  event: string;
  row: Record<string, unknown> | null;
  old_row: Record<string, unknown> | null;
  /** True when forge.notify_change() truncated the payload (row over
   * pg_notify's 8 KiB cap): row/old_row then carry only the row id. */
  truncated?: boolean;
}) => void;

export async function startListener(onChange: ChangeHandler): Promise<void> {
  const client = new Client({ connectionString: config.databaseUrl, ...sslOptions });
  client.on("error", (err) => {
    // eslint-disable-next-line no-console
    console.error("[realtime] LISTEN connection error:", err.message);
    listenClient = null;
    // Reconnect after a delay; write-path fallback keeps events flowing.
    setTimeout(() => startListener(onChange).catch(() => undefined), 5000);
  });
  await client.connect();
  client.on("notification", (msg) => {
    if (msg.channel !== "forge_changes" || !msg.payload) return;
    try {
      const data = JSON.parse(msg.payload) as {
        project: string;
        table: string;
        event: string;
        row: Record<string, unknown> | null;
        old_row: Record<string, unknown> | null;
        truncated?: boolean;
      };
      // TG_TABLE_SCHEMA is `p_<ref>`; strip the prefix for clients.
      if (data.project.startsWith("p_")) data.project = data.project.slice(2);
      onChange(data);
    } catch {
      // ignore malformed payloads
    }
  });
  await client.query("LISTEN forge_changes");
  listenClient = client;
  // eslint-disable-next-line no-console
  console.log("[realtime] LISTEN forge_changes active");
}

export async function closeDb(): Promise<void> {
  if (listenClient) {
    try {
      await listenClient.end();
    } catch {
      /* ignore */
    }
    listenClient = null;
  }
  await pool.end();
}
