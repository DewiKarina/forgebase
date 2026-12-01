import * as crypto from "crypto";
import * as jwt from "jsonwebtoken";
import { WebSocketServer, WebSocket } from "ws";
import type { Server } from "http";
import { startListener } from "./db";
import { config } from "./env";
import { getProjectByRef, getProjectByApiKey, getConsoleProjectAccess, type ProjectRole } from "./auth";
import { checkPolicy } from "./routes/policies";
import { ApiError } from "./util";

/**
 * Realtime: Postgres Changes + Broadcast + Presence, over one WebSocket.
 *
 * Protocol (all messages are JSON):
 *
 * Postgres Changes (the original feature, unchanged):
 *   -> {"type":"subscribe","project","table","token?"} — token is optional;
 *      without one the socket is role "anon". A deny RLS policy for that
 *      role+table blocks the subscription with a 403-style error.
 *   <- {"type":"subscribed","project","table"}
 *   <- {"type":"change","event":"INSERT|UPDATE|DELETE","project","table","row","old_row"}
 *   -> {"type":"unsubscribe","project","table"}
 *
 * Broadcast (low-latency room messages, Supabase-style):
 *   -> {"type":"join","project","channel","token?","client_id?"} — joins a
 *      room. Channels named "private:*" require a non-anon token (end-user
 *      JWT, project API key, or console JWT); anyone with a token valid for
 *      the project may join any other channel.
 *   <- {"type":"joined","project","channel","client_id"}
 *   -> {"type":"broadcast","project","channel","event","payload"} — relayed
 *      to every OTHER member of the channel as
 *      {"type":"broadcast","channel","event","payload","from":"<client_id>"}.
 *   -> {"type":"leave","project","channel"}
 *
 * Presence (who is online in a room, and their state):
 *   -> {"type":"track","project","channel","state":{...}} — publish your
 *      state (e.g. {"user":"ana","typing":true}); untrack with state null.
 *   <- {"type":"presence","channel","event":"sync","state":{"<client_id>":{...}}}
 *      sent to every member whenever presence changes, plus discrete
 *      {"type":"presence","channel","event":"join"|"leave","client_id","state"}
 *      events.
 *
 * Broadcast from database (4.5): every table change is also delivered as
 * a broadcast message to channel "db:<table>" in the same project:
 *   {"type":"broadcast","channel":"db:<table>","event":"INSERT","payload":{"table","row","old_row"}}
 *
 * Limits (documented, enforced): 1 MiB max message, 60 broadcast
 * messages per socket per minute, channel names [A-Za-z0-9_:.-]{1,64}.
 * Table subscriptions stay open by default (no policy = open), exactly
 * like the REST API; a deny policy is what closes them.
 */

interface Sub {
  ws: WebSocket;
  project: string;
  table: string;
  role: ProjectRole;
}

interface ChannelMember {
  ws: WebSocket;
  project: string;
  channel: string;
  role: ProjectRole;
  clientId: string;
  presence: Record<string, unknown> | null;
}

const subs: Sub[] = [];
const members: ChannelMember[] = [];
let listenStarted = false;

// Per-socket broadcast rate limit: 60 messages / 60 s window.
const broadcastBudget = new Map<WebSocket, { count: number; windowStart: number }>();

export interface ChangeEvent {
  project: string;
  table: string;
  event: string;
  row: Record<string, unknown> | null;
  old_row?: Record<string, unknown> | null;
}

function send(ws: WebSocket, obj: unknown): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function isValidChannel(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length >= 1 &&
    name.length <= 64 &&
    /^[A-Za-z0-9_:.-]+$/.test(name)
  );
}

function isValidTable(name: unknown): name is string {
  return typeof name === "string" && /^[a-z0-9_]+$/.test(name);
}

/**
 * Resolve a WebSocket token to a project role, mirroring
 * requireProjectAccess in auth.ts (api key, anon key, console JWT,
 * end-user JWT). Returns "anon" when no token is given. Throws ApiError
 * (401) for an invalid token or a token for another project.
 */
async function verifyProjectToken(
  ref: string,
  token: unknown,
): Promise<{ role: ProjectRole; userId?: string }> {
  const project = await getProjectByRef(ref);
  if (token === undefined || token === null || token === "") return { role: "anon" };
  if (typeof token !== "string") throw new ApiError(401, "invalid token");
  if (token === project.apiKey) return { role: "service" };
  const byKey = await getProjectByApiKey(token);
  if (byKey && byKey.ref === ref) {
    return { role: byKey.apiKey === token ? "service" : "anon" };
  }
  try {
    const consolePayload = jwt.verify(token, config.forgeJwtSecret) as jwt.JwtPayload;
    if (consolePayload.sub) {
      const access = await getConsoleProjectAccess(String(consolePayload.sub), ref);
      if (access) return { role: "service" };
    }
  } catch {
    // fall through to end-user JWT
  }
  try {
    const payload = jwt.verify(token, project.jwtSecret) as jwt.JwtPayload;
    if (payload.sub && payload.project === ref) {
      return { role: "authenticated", userId: String(payload.sub) };
    }
  } catch {
    // fall through to 401
  }
  throw new ApiError(401, "invalid token for this project");
}

/** Broadcast a change to every socket subscribed to that project+table. */
export function broadcast(change: ChangeEvent): void {
  const msg = JSON.stringify({
    type: "change",
    event: change.event,
    project: change.project,
    table: change.table,
    row: change.row,
    old_row: change.old_row ?? null,
  });
  for (const s of subs) {
    if (s.project === change.project && s.table === change.table && s.ws.readyState === WebSocket.OPEN) {
      s.ws.send(msg);
    }
  }
  // Broadcast-from-database: the same change also goes to channel
  // "db:<table>" as a broadcast message (4.5).
  const dbChannel = `db:${change.table}`;
  const bc = JSON.stringify({
    type: "broadcast",
    channel: dbChannel,
    event: change.event,
    payload: { table: change.table, row: change.row, old_row: change.old_row ?? null },
    from: "database",
  });
  for (const m of members) {
    if (m.project === change.project && m.channel === dbChannel && m.ws.readyState === WebSocket.OPEN) {
      m.ws.send(bc);
    }
  }
}

/** Full presence state of a channel: {clientId: state} for tracked members. */
function presenceState(project: string, channel: string): Record<string, Record<string, unknown>> {
  const state: Record<string, Record<string, unknown>> = {};
  for (const m of members) {
    if (m.project === project && m.channel === channel && m.presence) {
      state[m.clientId] = m.presence;
    }
  }
  return state;
}

function broadcastPresence(
  project: string,
  channel: string,
  event: "sync" | "join" | "leave",
  clientId?: string,
  state?: Record<string, unknown> | null,
): void {
  const sync = { type: "presence", channel, event: "sync", state: presenceState(project, channel) };
  for (const m of members) {
    if (m.project !== project || m.channel !== channel) continue;
    if (event === "sync") {
      send(m.ws, sync);
    } else {
      send(m.ws, { type: "presence", channel, event, client_id: clientId, state: state ?? null });
      send(m.ws, sync);
    }
  }
}

function removeMember(ws: WebSocket, project: string, channel: string): void {
  for (let i = members.length - 1; i >= 0; i--) {
    const m = members[i];
    if (m.ws === ws && m.project === project && m.channel === channel) {
      members.splice(i, 1);
      if (m.presence) broadcastPresence(project, channel, "leave", m.clientId, m.presence);
      else broadcastPresence(project, channel, "sync");
    }
  }
}

function checkBroadcastBudget(ws: WebSocket): boolean {
  const now = Date.now();
  const entry = broadcastBudget.get(ws);
  if (!entry || now - entry.windowStart >= 60_000) {
    broadcastBudget.set(ws, { count: 1, windowStart: now });
    return true;
  }
  entry.count += 1;
  return entry.count <= 60;
}

export function attachRealtime(server: Server): void {
  const wss = new WebSocketServer({ server, path: "/realtime/v1", maxPayload: 1024 * 1024 });

  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      void (async () => {
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(raw.toString()) as Record<string, unknown>;
        } catch {
          send(ws, { type: "error", error: "invalid JSON" });
          return;
        }
        try {
          if (data.type === "ping") {
            send(ws, { type: "pong" });
            return;
          }

          if (data.type === "subscribe") {
            const project = String(data.project || "");
            const table = String(data.table || "");
            if (!project || !isValidTable(table)) {
              send(ws, { type: "error", error: "subscribe requires project and a valid table name" });
              return;
            }
            const { role } = await verifyProjectToken(project, data.token);
            // RLS authorization: a deny policy for this role blocks the
            // subscription, exactly like a denied REST read.
            await checkPolicy(project, table, role, "select");
            subs.push({ ws, project, table, role });
            send(ws, { type: "subscribed", project, table });
            return;
          }

          if (data.type === "unsubscribe") {
            const project = String(data.project || "");
            const table = String(data.table || "");
            for (let i = subs.length - 1; i >= 0; i--) {
              if (subs[i].ws === ws && subs[i].project === project && subs[i].table === table) {
                subs.splice(i, 1);
              }
            }
            return;
          }

          if (data.type === "join") {
            const project = String(data.project || "");
            const channel = data.channel;
            if (!project || !isValidChannel(channel)) {
              send(ws, { type: "error", error: "join requires project and a valid channel name" });
              return;
            }
            const { role } = await verifyProjectToken(project, data.token);
            if ((channel as string).startsWith("private:") && role === "anon") {
              send(ws, {
                type: "error",
                error: "channel is private: join requires an authenticated token (end-user JWT, project API key, or console JWT)",
              });
              return;
            }
            const clientId =
              typeof data.client_id === "string" && data.client_id
                ? String(data.client_id).slice(0, 64)
                : crypto.randomBytes(8).toString("hex");
            // Re-joining the same channel replaces the old membership.
            removeMember(ws, project, channel as string);
            members.push({ ws, project, channel: channel as string, role, clientId, presence: null });
            send(ws, { type: "joined", project, channel, client_id: clientId });
            send(ws, {
              type: "presence",
              channel,
              event: "sync",
              state: presenceState(project, channel as string),
            });
            return;
          }

          if (data.type === "leave") {
            const project = String(data.project || "");
            const channel = String(data.channel || "");
            if (project && channel) removeMember(ws, project, channel);
            return;
          }

          if (data.type === "broadcast") {
            const project = String(data.project || "");
            const channel = String(data.channel || "");
            const member = members.find(
              (m) => m.ws === ws && m.project === project && m.channel === channel,
            );
            if (!member) {
              send(ws, { type: "error", error: "broadcast requires joining the channel first" });
              return;
            }
            if (!checkBroadcastBudget(ws)) {
              send(ws, { type: "error", error: "broadcast rate limit exceeded (60/minute)" });
              return;
            }
            const event = typeof data.event === "string" ? data.event.slice(0, 64) : "message";
            const out = JSON.stringify({
              type: "broadcast",
              channel,
              event,
              payload: data.payload ?? null,
              from: member.clientId,
            });
            for (const m of members) {
              if (m.project === project && m.channel === channel && m.ws !== ws && m.ws.readyState === WebSocket.OPEN) {
                m.ws.send(out);
              }
            }
            return;
          }

          if (data.type === "track") {
            const project = String(data.project || "");
            const channel = String(data.channel || "");
            const member = members.find(
              (m) => m.ws === ws && m.project === project && m.channel === channel,
            );
            if (!member) {
              send(ws, { type: "error", error: "track requires joining the channel first" });
              return;
            }
            const state =
              data.state && typeof data.state === "object" && !Array.isArray(data.state)
                ? (data.state as Record<string, unknown>)
                : null;
            const isNew = member.presence === null && state !== null;
            member.presence = state;
            broadcastPresence(project, channel, isNew ? "join" : "sync", member.clientId, state);
            return;
          }

          send(ws, { type: "error", error: "unknown message type" });
        } catch (err) {
          // RLS denials (403) and bad tokens (401) arrive here as
          // ApiError — surface the real reason, not a bare 500.
          if (err instanceof ApiError) {
            send(ws, { type: "error", error: err.message, status: err.status });
            return;
          }
          send(ws, { type: "error", error: (err as Error).message || "internal error" });
        }
      })();
    });

    ws.on("close", () => {
      broadcastBudget.delete(ws);
      for (let i = subs.length - 1; i >= 0; i--) {
        if (subs[i].ws === ws) subs.splice(i, 1);
      }
      // Leaving a channel with tracked presence notifies the rest.
      const left: Array<{ project: string; channel: string }> = [];
      for (let i = members.length - 1; i >= 0; i--) {
        const m = members[i];
        if (m.ws === ws) {
          left.push({ project: m.project, channel: m.channel });
          members.splice(i, 1);
        }
      }
      for (const { project, channel } of left) {
        broadcastPresence(project, channel, "sync");
      }
    });
  });

  // Postgres LISTEN/NOTIFY feed. If it fails, writes still broadcast
  // directly from the write path (fallback), so events still arrive.
  if (!listenStarted) {
    listenStarted = true;
    startListener((change) => broadcast(change)).catch((err) => {
      // eslint-disable-next-line no-console
      console.error("[realtime] LISTEN failed, using write-path fallback only:", err.message);
    });
  }
}
