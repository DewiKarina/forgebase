// SDK realtime test against a LOCAL MOCK WebSocket server.
//
// What is MOCK vs LIVE — be honest about this:
//   * MOCK: the WebSocket server in this file. It re-implements ONLY the
//     wire protocol documented in backend/src/realtime.ts (subscribe /
//     join / broadcast / track / presence / ping-pong / private-channel
//     auth), so the SDK is exercised against the exact message shapes the
//     real backend speaks. It does NOT run Postgres, RLS, or the real
//     backend — no live ForgeBase backend was available (port 3000 down,
//     no Postgres in this VM), so nothing here proves the live server.
//   * LIVE: the SDK code itself (clients/forgebase-js/dist/index.js, built
//     from src with `npx -p typescript@5.7.2 tsc`), Node's real global
//     WebSocket client, real timers, and a real socket close (terminate)
//     to force a reconnect.
//
// Usage (from clients/forgebase-js/):
//   npm run build   # or: npx -p typescript@5.7.2 tsc -p tsconfig.json
//   node test-realtime-sdk.mjs
//
// The `ws` package is resolved from ../../backend/node_modules (the
// backend's dependency) with a plain `require("ws")` fallback.
import { createRequire } from "node:module";
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";

const require = createRequire(import.meta.url);
let WebSocketServer;
try {
  ({ WebSocketServer } = require("ws"));
} catch {
  ({ WebSocketServer } = require("../../backend/node_modules/ws"));
}

if (!existsSync(new URL("./dist/index.js", import.meta.url))) {
  execSync("npx -y -p typescript@5.7.2 tsc -p tsconfig.json", { stdio: "inherit" });
}
const { createClient } = await import("./dist/index.js");

let failures = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
  if (!cond) failures++;
}
function waitFor(cond, timeoutMs = 5000, pollMs = 50) {
  return new Promise((resolve) => {
    const start = Date.now();
    const iv = setInterval(() => {
      let ok = false;
      try {
        ok = cond();
      } catch {
        ok = false;
      }
      if (ok || Date.now() - start > timeoutMs) {
        clearInterval(iv);
        resolve(ok);
      }
    }, pollMs);
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Mock realtime server — mirrors backend/src/realtime.ts protocol only.
// ---------------------------------------------------------------------------
const seen = {
  joins: [], // { clientId, channel, token }
  subscribes: [], // { table, token }
  pings: 0,
  joinCountByClient: new Map(), // clientId -> number of joins
  trackCountByClient: new Map(), // clientId -> number of tracks
};
const members = []; // { ws, project, channel, clientId, presence }
const socketsByClient = new Map(); // clientId -> ws

function presenceState(project, channel) {
  const state = {};
  for (const m of members) {
    if (m.project === project && m.channel === channel && m.presence) state[m.clientId] = m.presence;
  }
  return state;
}
function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}
function broadcastPresence(project, channel, event, clientId, state) {
  for (const m of members) {
    if (m.project !== project || m.channel !== channel) continue;
    if (event !== "sync") {
      send(m.ws, { type: "presence", channel, event, client_id: clientId, state: state ?? null });
    }
    send(m.ws, { type: "presence", channel, event: "sync", state: presenceState(project, channel) });
  }
}
function removeMember(ws) {
  for (let i = members.length - 1; i >= 0; i--) {
    if (members[i].ws === ws) {
      const m = members.splice(i, 1)[0];
      broadcastPresence(m.project, m.channel, "sync");
    }
  }
}

const wss = new WebSocketServer({ port: 0 });
await new Promise((r) => wss.on("listening", r));
const PORT = wss.address().port;
const BASE = `http://127.0.0.1:${PORT}`;
const API_KEY = "fbk_test_api_key";

wss.on("connection", (ws) => {
  ws.on("message", (raw) => {
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch {
      send(ws, { type: "error", error: "invalid JSON" });
      return;
    }
    if (data.type === "ping") {
      seen.pings++;
      send(ws, { type: "pong" });
      return;
    }
    if (data.type === "subscribe") {
      seen.subscribes.push({ table: data.table, token: data.token ?? null });
      if (!/^[a-z0-9_]+$/.test(String(data.table || ""))) {
        send(ws, { type: "error", error: "subscribe requires project and a valid table name" });
        return;
      }
      send(ws, { type: "subscribed", project: data.project, table: data.table });
      // Fake Postgres change feed (no DB behind this mock).
      setTimeout(
        () =>
          send(ws, {
            type: "change",
            event: "INSERT",
            project: data.project,
            table: data.table,
            row: { id: 1, title: "Realtime row" },
            old_row: null,
          }),
        100,
      );
      setTimeout(
        () =>
          send(ws, {
            type: "change",
            event: "UPDATE",
            project: data.project,
            table: data.table,
            row: { id: 1, title: "Realtime row v2" },
            old_row: { id: 1, title: "Realtime row" },
          }),
        200,
      );
      return;
    }
    if (data.type === "join") {
      const channel = String(data.channel || "");
      if (!/^[A-Za-z0-9_:.-]{1,64}$/.test(channel)) {
        send(ws, { type: "error", error: "join requires project and a valid channel name" });
        return;
      }
      if (channel.startsWith("private:") && !data.token) {
        send(ws, { type: "error", error: "channel is private: join requires an authenticated token" });
        return;
      }
      const clientId = String(data.client_id || "anon");
      seen.joins.push({ clientId, channel, token: data.token ?? null });
      seen.joinCountByClient.set(clientId, (seen.joinCountByClient.get(clientId) || 0) + 1);
      socketsByClient.set(clientId, ws);
      removeMember(ws);
      members.push({ ws, project: data.project, channel, clientId, presence: null });
      send(ws, { type: "joined", project: data.project, channel, client_id: clientId });
      send(ws, { type: "presence", channel, event: "sync", state: presenceState(data.project, channel) });
      return;
    }
    if (data.type === "leave") {
      removeMember(ws);
      return;
    }
    if (data.type === "broadcast") {
      const member = members.find(
        (m) => m.ws === ws && m.project === data.project && m.channel === data.channel,
      );
      if (!member) {
        send(ws, { type: "error", error: "broadcast requires joining the channel first" });
        return;
      }
      const out = JSON.stringify({
        type: "broadcast",
        channel: data.channel,
        event: typeof data.event === "string" ? data.event : "message",
        payload: data.payload ?? null,
        from: member.clientId,
      });
      for (const m of members) {
        if (m.project === data.project && m.channel === data.channel && m.ws !== ws) {
          if (m.ws.readyState === 1) m.ws.send(out);
        }
      }
      return;
    }
    if (data.type === "track") {
      const member = members.find(
        (m) => m.ws === ws && m.project === data.project && m.channel === data.channel,
      );
      if (!member) {
        send(ws, { type: "error", error: "track requires joining the channel first" });
        return;
      }
      seen.trackCountByClient.set(member.clientId, (seen.trackCountByClient.get(member.clientId) || 0) + 1);
      const isNew = member.presence === null && data.state !== null;
      member.presence =
        data.state && typeof data.state === "object" && !Array.isArray(data.state) ? data.state : null;
      broadcastPresence(
        data.project,
        data.channel,
        isNew ? "join" : "sync",
        member.clientId,
        member.presence,
      );
      return;
    }
    send(ws, { type: "error", error: "unknown message type" });
  });
  ws.on("close", () => removeMember(ws));
});

// ---------------------------------------------------------------------------
// SDK clients under test.
// ---------------------------------------------------------------------------
const opts = { reconnectBaseDelayMs: 100, reconnectMaxDelayMs: 1000, pingIntervalMs: 200 };
const fbA = createClient(BASE, "test-ref", API_KEY);
const fbB = createClient(BASE, "test-ref", API_KEY);

const gotA = { broadcasts: [], presence: [], status: [], errors: [] };
const gotB = { broadcasts: [], presence: [], status: [], errors: [] };

const chA = fbA
  .channel("chat:lobby", opts)
  .onBroadcast("message", (p) => gotA.broadcasts.push(p))
  .onBroadcast("*", (p) => {
    if (p.event !== "message") gotA.broadcasts.push(p);
  })
  .onPresence("*", (p) => gotA.presence.push(p))
  .onStatus((s) => gotA.status.push(s))
  .onError((e) => gotA.errors.push(e));
const chB = fbB
  .channel("chat:lobby", opts)
  .onBroadcast("message", (p) => gotB.broadcasts.push(p))
  .onPresence("*", (p) => gotB.presence.push(p))
  .onStatus((s) => gotB.status.push(s))
  .onError((e) => gotB.errors.push(e));

chA.subscribe();
chB.subscribe();

check(
  "both channels SUBSCRIBED",
  await waitFor(() => gotA.status.includes("SUBSCRIBED") && gotB.status.includes("SUBSCRIBED")),
);

// 1. Token is sent on join (not always anon).
const joinA = seen.joins.find((j) => j.clientId === chA.clientId && j.channel === "chat:lobby");
check("join sends apiKey token (not anon)", joinA?.token === API_KEY, `token=${joinA?.token}`);

// 2. Keepalive ping reaches the server.
check("ping keepalive sent", await waitFor(() => seen.pings >= 1, 3000), `pings=${seen.pings}`);

// 3. Chat: A sends, B receives, A does NOT get its own message back.
await chA.send("message", { text: "halo dari ana" });
check(
  "B receives A's chat broadcast",
  await waitFor(() =>
    gotB.broadcasts.some((m) => m.event === "message" && m.payload?.text === "halo dari ana" && m.from === chA.clientId),
  ),
);
await sleep(300);
check(
  "broadcast NOT echoed to sender",
  !gotA.broadcasts.some((m) => m.event === "message" && m.payload?.text === "halo dari ana"),
);

// 4. broadcast() alias: B sends, A receives.
await chB.broadcast("message", { text: "balasan budi" });
check(
  "A receives B's broadcast() message",
  await waitFor(() =>
    gotA.broadcasts.some((m) => m.event === "message" && m.payload?.text === "balasan budi" && m.from === chB.clientId),
  ),
);

// 5. Presence: both track, both see each other in the sync snapshot.
await chA.track({ user: "ana" });
await chB.track({ user: "budi" });
check(
  "B presence sync contains A",
  await waitFor(() =>
    gotB.presence.some((p) => p.event === "sync" && p.state[chA.clientId]?.user === "ana"),
  ),
);
check(
  "A presence sync contains B",
  await waitFor(() =>
    gotA.presence.some((p) => p.event === "sync" && p.state[chB.clientId]?.user === "budi"),
  ),
);
check(
  "presence() snapshot has both users",
  chA.presence()[chA.clientId]?.user === "ana" && chA.presence()[chB.clientId]?.user === "budi",
  JSON.stringify(chA.presence()),
);

// 6. Postgres changes incl. old_row on UPDATE (mock emits INSERT then UPDATE).
const changes = [];
const fbC = createClient(BASE, "test-ref", API_KEY);
const chC = fbC
  .channel("todos", opts)
  .on("INSERT", (p) => changes.push(p))
  .on("UPDATE", (p) => changes.push(p))
  .subscribe();
check(
  "table INSERT change received",
  await waitFor(() => changes.some((p) => p.event === "INSERT" && p.row?.title === "Realtime row")),
);
check(
  "table UPDATE change carries old_row",
  await waitFor(() =>
    changes.some((p) => p.event === "UPDATE" && p.row?.title === "Realtime row v2" && p.old_row?.title === "Realtime row"),
  ),
);
check(
  "table subscribe sends token",
  seen.subscribes.some((s) => s.table === "todos" && s.token === API_KEY),
  JSON.stringify(seen.subscribes),
);
chC.unsubscribe();

// 7. Private channel: anon rejected, apiKey accepted.
const anonErrors = [];
const fbAnon = createClient(BASE, "test-ref"); // no apiKey -> no token
const chAnon = fbAnon
  .channel("private:room", opts)
  .onError((e) => anonErrors.push(e))
  .subscribe();
check(
  "private channel rejects anon",
  await waitFor(() => anonErrors.some((e) => /private/.test(e.message))),
  JSON.stringify(anonErrors),
);
chAnon.unsubscribe();
const privJoined = [];
const fbPriv = createClient(BASE, "test-ref", API_KEY);
const chPriv = fbPriv
  .channel("private:room", opts)
  .onStatus((s) => {
    if (s === "SUBSCRIBED") privJoined.push(s);
  })
  .subscribe();
check("private channel accepts apiKey", await waitFor(() => privJoined.length === 1));
chPriv.unsubscribe();

// 8. Reconnect: kill A's socket server-side; A must rejoin, re-track, and
//    a message sent while down must be delivered after reconnect.
const joinsBefore = seen.joinCountByClient.get(chA.clientId) || 0;
const tracksBefore = seen.trackCountByClient.get(chA.clientId) || 0;
const bGotBefore = gotB.broadcasts.length;
socketsByClient.get(chA.clientId)?.terminate();
// Wait until the CLIENT has observed the drop (CHANNEL_ERROR) — only
// then is send() guaranteed to take the queue-and-reconnect path instead
// of writing into a socket that is already dead but not yet noticed.
check(
  "client reports CHANNEL_ERROR on drop",
  await waitFor(() => gotA.status.includes("CHANNEL_ERROR"), 8000),
);
const queuedSend = chA.send("message", { text: "pesan saat putus" });
check(
  "client rejoins after server-side close",
  await waitFor(() => (seen.joinCountByClient.get(chA.clientId) || 0) > joinsBefore, 8000),
  `joins=${seen.joinCountByClient.get(chA.clientId)}`,
);
check(
  "presence re-tracked after reconnect",
  await waitFor(() => (seen.trackCountByClient.get(chA.clientId) || 0) > tracksBefore, 8000),
  `tracks=${seen.trackCountByClient.get(chA.clientId)}`,
);
check(
  "B sees A back in presence after reconnect",
  await waitFor(() =>
    gotB.presence.some(
      (p) => p.event === "sync" && p.state[chA.clientId]?.user === "ana",
    ),
  ),
);
await queuedSend; // resolves once the queued message is actually sent
check(
  "queued message sent while down is delivered after reconnect",
  await waitFor(() => gotB.broadcasts.slice(bGotBefore).some((m) => m.payload?.text === "pesan saat putus")),
);
await chB.send("message", { text: "masih nyambung?" });
check(
  "chat still works after reconnect",
  await waitFor(() => gotA.broadcasts.some((m) => m.payload?.text === "masih nyambung?")),
);

// 9. Unsubscribe stops reconnecting (no more joins after a kill).
const joinsAtUnsub = seen.joinCountByClient.get(chA.clientId) || 0;
chA.unsubscribe();
chB.unsubscribe();
await sleep(1500);
check(
  "unsubscribe stops reconnects",
  (seen.joinCountByClient.get(chA.clientId) || 0) === joinsAtUnsub,
  `joins=${seen.joinCountByClient.get(chA.clientId)} vs ${joinsAtUnsub}`,
);
check("no unexpected channel errors", gotA.errors.length === 0 && gotB.errors.length === 0, JSON.stringify([...gotA.errors, ...gotB.errors]));

wss.close();
console.log(failures === 0 ? "REALTIME SDK TEST: ALL PASS" : `REALTIME SDK TEST: ${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
