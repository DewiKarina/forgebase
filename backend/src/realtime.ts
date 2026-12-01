import { WebSocketServer, WebSocket } from "ws";
import type { Server } from "http";
import { startListener } from "./db";

interface Sub {
  ws: WebSocket;
  project: string;
  table: string;
}

const subs: Sub[] = [];
let listenStarted = false;

export interface ChangeEvent {
  project: string;
  table: string;
  event: string;
  row: Record<string, unknown> | null;
  old_row?: Record<string, unknown> | null;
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
}

export function attachRealtime(server: Server): void {
  const wss = new WebSocketServer({ server, path: "/realtime/v1" });

  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        ws.send(JSON.stringify({ type: "error", error: "invalid JSON" }));
        return;
      }
      if (data.type === "subscribe") {
        const project = String(data.project || "");
        const table = String(data.table || "");
        if (!project || !table) {
          ws.send(JSON.stringify({ type: "error", error: "subscribe requires project and table" }));
          return;
        }
        subs.push({ ws, project, table });
        ws.send(JSON.stringify({ type: "subscribed", project, table }));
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
      ws.send(JSON.stringify({ type: "error", error: "unknown message type" }));
    });

    ws.on("close", () => {
      for (let i = subs.length - 1; i >= 0; i--) {
        if (subs[i].ws === ws) subs.splice(i, 1);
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
