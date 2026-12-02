// Realtime test: Postgres Changes + Broadcast + Presence + channel auth.
// Usage (from backend/): NODE_PATH=$PWD/node_modules node test-realtime.js
//   [RT_GROUP=changes|broadcast|presence|auth|dbcast]
// Without RT_GROUP runs all groups in one process. Merged into test-e2e.sh
// as steps 90-94 (one RT_GROUP per step). Requires: backend running on
// :3000 + Postgres up. Each group creates its own console user, project and table,
// then deletes the project at the end.
const WebSocket = require("ws");

const BASE = process.env.FORGEBASE_URL || "http://localhost:3000";
let failures = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
  if (!cond) failures++;
}
function waitFor(cond, timeoutMs) {
  return new Promise((resolve) => {
    const start = Date.now();
    const iv = setInterval(() => {
      if (cond() || Date.now() - start > timeoutMs) {
        clearInterval(iv);
        resolve(cond());
      }
    }, 50);
  });
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function connectWs() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket("ws://localhost:3000/realtime/v1");
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });
}
function collect(ws) {
  const msgs = [];
  ws.on("message", (raw) => {
    try {
      msgs.push(JSON.parse(raw.toString()));
    } catch {
      /* ignore */
    }
  });
  return msgs;
}
async function api(path, { method = "GET", token, apiKey, body } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (apiKey) headers.apikey = apiKey;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

async function setup() {
  const email = `rt-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@forgebase.local`;
  const { data: signup } = await api("/auth/signup", {
    method: "POST",
    body: { email, password: "RtTest123456" },
  });
  if (!signup || !signup.token) throw new Error("console signup failed: " + JSON.stringify(signup));
  const consoleToken = signup.token;
  const { data: proj } = await api("/projects", {
    method: "POST",
    token: consoleToken,
    body: { name: "Realtime Test" },
  });
  const ref = proj.ref;
  const apiKey = proj.apiKey;
  const anonKey = proj.anonKey;
  const { status: tableStatus } = await api(`/api/v1/${ref}/tables`, {
    method: "POST",
    token: consoleToken,
    body: {
      name: "todos",
      columns: [
        { name: "title", type: "text", nullable: false },
        { name: "done", type: "boolean", nullable: true },
      ],
    },
  });
  check("setup table", tableStatus === 201, `HTTP ${tableStatus}`);
  return { consoleToken, ref, apiKey, anonKey };
}

async function cleanup(ctx, sockets) {
  for (const ws of sockets || []) {
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  }
  const { status: delStatus } = await api(`/projects/${ctx.ref}`, { method: "DELETE", token: ctx.consoleToken });
  check("cleanup delete project", delStatus === 204, `HTTP ${delStatus}`);
}

// 90 — Postgres Changes: subscribe (no token) + insert -> change event.
// Default-deny 015: subscribe anon ke tabel butuh policy anon-select
// ALLOW (tanpa policy, subscribe ditolak) — dibuat di setup grup ini.
async function groupChanges() {
  const ctx = await setup();
  const { status: polStatus } = await api(`/api/v1/${ctx.ref}/tables/todos/policies`, {
    method: "POST",
    token: ctx.consoleToken,
    body: { role: "anon", operation: "select", allowed: true },
  });
  check("setup anon-select allow policy", polStatus === 201, `HTTP ${polStatus}`);
  const wsA = await connectWs();
  const msgsA = collect(wsA);
  try {
    wsA.send(JSON.stringify({ type: "subscribe", project: ctx.ref, table: "todos" }));
    check("subscribe ack", await waitFor(() => msgsA.some((m) => m.type === "subscribed"), 3000));
    await api(`/api/v1/${ctx.ref}/tables/todos`, {
      method: "POST",
      apiKey: ctx.apiKey,
      body: { title: "Change row", done: false },
    });
    check(
      "change INSERT received",
      await waitFor(
        () => msgsA.some((m) => m.type === "change" && m.event === "INSERT" && m.row?.title === "Change row"),
        3000,
      ),
    );
  } finally {
    await cleanup(ctx, [wsA]);
  }
}

// 91 — Broadcast: two sockets in "lobby"; A sends, B receives, A does not.
async function groupBroadcast() {
  const ctx = await setup();
  const wsA = await connectWs();
  const wsB = await connectWs();
  const msgsA = collect(wsA);
  const msgsB = collect(wsB);
  try {
    wsA.send(JSON.stringify({ type: "join", project: ctx.ref, channel: "lobby", client_id: "alice" }));
    wsB.send(JSON.stringify({ type: "join", project: ctx.ref, channel: "lobby", client_id: "bob" }));
    check(
      "both joined",
      await waitFor(
        () => msgsA.some((m) => m.type === "joined") && msgsB.some((m) => m.type === "joined"),
        3000,
      ),
    );
    wsA.send(
      JSON.stringify({
        type: "broadcast",
        project: ctx.ref,
        channel: "lobby",
        event: "shout",
        payload: { text: "hello room" },
      }),
    );
    check(
      "broadcast received by other member",
      await waitFor(
        () =>
          msgsB.some(
            (m) =>
              m.type === "broadcast" && m.event === "shout" && m.payload?.text === "hello room" && m.from === "alice",
          ),
        3000,
      ),
    );
    await sleep(300);
    check(
      "broadcast NOT echoed to sender",
      !msgsA.some((m) => m.type === "broadcast" && m.event === "shout"),
    );
  } finally {
    await cleanup(ctx, [wsA, wsB]);
  }
}

// 92 — Presence: A tracks, B sees her; A closes, B sees her leave.
async function groupPresence() {
  const ctx = await setup();
  const wsA = await connectWs();
  const wsB = await connectWs();
  const msgsB = collect(wsB);
  try {
    wsA.send(JSON.stringify({ type: "join", project: ctx.ref, channel: "lobby", client_id: "alice" }));
    wsB.send(JSON.stringify({ type: "join", project: ctx.ref, channel: "lobby", client_id: "bob" }));
    await waitFor(
      () => msgsB.some((m) => m.type === "joined" && m.channel === "lobby"),
      3000,
    );
    wsA.send(JSON.stringify({ type: "track", project: ctx.ref, channel: "lobby", state: { user: "ana" } }));
    check(
      "presence sync contains tracked user",
      await waitFor(
        () =>
          msgsB.some(
            (m) => m.type === "presence" && m.event === "sync" && m.state?.alice?.user === "ana",
          ),
        3000,
      ),
    );
    wsA.close();
    check(
      "presence sync drops user after close",
      await waitFor(
        () =>
          msgsB.some(
            (m) => m.type === "presence" && m.event === "sync" && !("alice" in (m.state || {})),
          ),
        3000,
      ),
    );
  } finally {
    await cleanup(ctx, [wsA, wsB]);
  }
}

// 93 — Authorization: private channel rejects anon / accepts api key;
// RLS deny-anon policy blocks the table subscription. Default-deny 015:
// menghapus policy DENY TIDAK memulihkan subscribe (tanpa policy =
// tolak) — yang memulihkan adalah policy ALLOW.
async function groupAuth() {
  const ctx = await setup();
  const wsC = await connectWs();
  const msgsC = collect(wsC);
  const wsD = await connectWs();
  const msgsD = collect(wsD);
  try {
    wsC.send(JSON.stringify({ type: "join", project: ctx.ref, channel: "private:room" }));
    check(
      "private channel rejects anon",
      await waitFor(() => msgsC.some((m) => m.type === "error" && /private/.test(m.error || "")), 3000),
    );
    wsC.send(JSON.stringify({ type: "join", project: ctx.ref, channel: "private:room", token: ctx.apiKey }));
    check(
      "private channel accepts api key",
      await waitFor(() => msgsC.some((m) => m.type === "joined" && m.channel === "private:room"), 3000),
    );
    await api(`/api/v1/${ctx.ref}/tables/todos/policies`, {
      method: "POST",
      token: ctx.consoleToken,
      body: { role: "anon", operation: "select", allowed: false },
    });
    wsD.send(JSON.stringify({ type: "subscribe", project: ctx.ref, table: "todos" }));
    check(
      "deny-anon policy blocks WS subscribe",
      await waitFor(
        () => msgsD.some((m) => m.type === "error" && m.status === 403),
        3000,
      ),
    );
    const { data: policies } = await api(`/api/v1/${ctx.ref}/tables/todos/policies`, { token: ctx.consoleToken });
    const policyId = policies.find((p) => p.role === "anon" && p.operation === "select")?.id;
    await api(`/api/v1/${ctx.ref}/tables/todos/policies/${policyId}`, { method: "DELETE", token: ctx.consoleToken });
    msgsD.length = 0;
    wsD.send(JSON.stringify({ type: "subscribe", project: ctx.ref, table: "todos" }));
    check(
      "subscribe still blocked after deny removed (default-deny, no policy)",
      await waitFor(
        () => msgsD.some((m) => m.type === "error" && m.status === 403),
        3000,
      ),
    );
    const { status: allowStatus } = await api(`/api/v1/${ctx.ref}/tables/todos/policies`, {
      method: "POST",
      token: ctx.consoleToken,
      body: { role: "anon", operation: "select", allowed: true },
    });
    check("allow policy created", allowStatus === 201, `HTTP ${allowStatus}`);
    msgsD.length = 0;
    wsD.send(JSON.stringify({ type: "subscribe", project: ctx.ref, table: "todos" }));
    check(
      "subscribe works after allow policy created",
      await waitFor(() => msgsD.some((m) => m.type === "subscribed"), 3000),
    );
  } finally {
    await cleanup(ctx, [wsC, wsD]);
  }
}

// 94 — Broadcast from database + ping/pong keepalive.
async function groupDbcast() {
  const ctx = await setup();
  const wsB = await connectWs();
  const msgsB = collect(wsB);
  try {
    wsB.send(JSON.stringify({ type: "join", project: ctx.ref, channel: "db:todos", client_id: "bob" }));
    await waitFor(() => msgsB.some((m) => m.type === "joined" && m.channel === "db:todos"), 3000);
    await api(`/api/v1/${ctx.ref}/tables/todos`, {
      method: "POST",
      apiKey: ctx.apiKey,
      body: { title: "DB broadcast row", done: true },
    });
    check(
      "db change arrives as broadcast on db:todos",
      await waitFor(
        () =>
          msgsB.some(
            (m) =>
              m.type === "broadcast" &&
              m.channel === "db:todos" &&
              m.event === "INSERT" &&
              m.payload?.row?.title === "DB broadcast row",
          ),
        3000,
      ),
    );
    wsB.send(JSON.stringify({ type: "ping" }));
    check("ping -> pong", await waitFor(() => msgsB.some((m) => m.type === "pong"), 3000));
  } finally {
    await cleanup(ctx, [wsB]);
  }
}

const GROUPS = {
  changes: groupChanges,
  broadcast: groupBroadcast,
  presence: groupPresence,
  auth: groupAuth,
  dbcast: groupDbcast,
};

(async () => {
  const only = process.env.RT_GROUP;
  const names = only ? [only] : Object.keys(GROUPS);
  for (const name of names) {
    if (!GROUPS[name]) {
      console.error("unknown RT_GROUP: " + name);
      process.exit(2);
    }
    console.log(`--- realtime group: ${name} ---`);
    await GROUPS[name]();
  }
  console.log(failures === 0 ? "REALTIME TEST: ALL PASS" : `REALTIME TEST: ${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
  console.error("REALTIME TEST CRASH:", err);
  process.exit(1);
});
