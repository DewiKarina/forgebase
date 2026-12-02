// ForgeBase Base Server item 1 — celah ban Realtime (WS).
// Celah A: JWT konsol akun yang di-ban tetap bisa subscribe/join WS
// (verifyProjectToken cabang konsol tanpa cek banned; WS melewati hook
// Fastify). Celah B: JWT end-user akun yang di-ban tetap bisa WS
// (tanpa assertSessionLive).
//
// Dipanggil dari test-p4-console-ban.sh dalam 3 fase:
//   before  — sebelum ban: A subscribe+join (konsol) lolos, end-user
//             signup + subscribe lolos, REST /me 200. Tulis state
//             end-user ke STATE_FILE untuk fase after.
//   after-a — sesudah ban A: WS baru token konsol A ditolak 401
//             "account is disabled" (subscribe + join private:);
//             WS end-user A ditolak 401; REST /me end-user A 401.
//   after-b — akun B (tidak di-ban) tetap subscribe+join lolos.
// Env: BASE, WS_URL, REF_A, TOKEN_A, REF_B, TOKEN_B, STATE_FILE.
// Keluar 0 bila semua cek lolos, 1 bila ada yang gagal.
import WebSocket from "ws";
import fs from "fs";

const BASE = process.env.BASE || "http://127.0.0.1:3013";
const WS_URL = process.env.WS_URL || "ws://127.0.0.1:3013/realtime/v1";
const REF_A = process.env.REF_A;
const TOKEN_A = process.env.TOKEN_A;
const REF_B = process.env.REF_B;
const TOKEN_B = process.env.TOKEN_B;
const STATE_FILE = process.env.STATE_FILE || "/tmp/p4-ws-ban-state.json";
const PHASE = process.argv[2];
if (!["before", "after-a", "after-b"].includes(PHASE)) {
  console.error("usage: node test-p4-ws-ban.mjs <before|after-a|after-b>");
  process.exit(1);
}
if (!REF_A || !TOKEN_A) {
  console.error("REF_A dan TOKEN_A wajib diisi");
  process.exit(1);
}

let failures = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
  if (!cond) failures++;
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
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
function connectWs() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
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
async function api(path, { method = "GET", token, body } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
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
// Kirim satu pesan lalu tunggu error 401 — kembalikan error pertama.
async function expectWs401(ws, msgs, sendObj) {
  ws.send(JSON.stringify(sendObj));
  const ok = await waitFor(
    () => msgs.some((m) => m.type === "error" && m.status === 401),
    3000,
  );
  const err = msgs.find((m) => m.type === "error" && m.status === 401);
  return { ok, err };
}

async function main() {
  if (PHASE === "before") {
    // ---- A1: konsol A subscribe + join private: sebelum ban ----
    {
      const ws = await connectWs();
      const msgs = collect(ws);
      ws.send(JSON.stringify({ type: "subscribe", project: REF_A, table: "todos", token: TOKEN_A }));
      check(
        "WS-A1 subscribe todos (konsol A) sebelum ban",
        await waitFor(() => msgs.some((m) => m.type === "subscribed" && m.table === "todos"), 3000),
        JSON.stringify(msgs),
      );
      ws.send(JSON.stringify({ type: "join", project: REF_A, channel: "private:p4ban", token: TOKEN_A }));
      check(
        "WS-A1 join private:p4ban (konsol A) sebelum ban",
        await waitFor(() => msgs.some((m) => m.type === "joined" && m.channel === "private:p4ban"), 3000),
        JSON.stringify(msgs),
      );
      ws.close();
    }
    // ---- B0: end-user di proyek A, signup + subscribe + REST /me ----
    const ts = Date.now();
    const euEmail = `p4ws-eu-${ts}@forgebase.local`;
    const r = await api(`/auth/${REF_A}/signup`, {
      method: "POST",
      body: { email: euEmail, password: "P4WsEuPass123456" },
    });
    check("WS-B0 signup end-user A 201", r.status === 201, `HTTP ${r.status} ${JSON.stringify(r.data)}`);
    const euToken = r.data?.token;
    const euId = r.data?.user?.id;
    check("WS-B0 token end-user tertangkap", typeof euToken === "string" && euToken.length > 0);
    check("WS-B0 id end-user tertangkap", typeof euId === "string" && euId.length > 0);
    if (euToken && euId) {
      fs.writeFileSync(STATE_FILE, JSON.stringify({ euToken, euId, euEmail }));
      const ws = await connectWs();
      const msgs = collect(ws);
      ws.send(JSON.stringify({ type: "subscribe", project: REF_A, table: "todos", token: euToken }));
      check(
        "WS-B0 subscribe todos (end-user A) sebelum ban",
        await waitFor(() => msgs.some((m) => m.type === "subscribed" && m.table === "todos"), 3000),
        JSON.stringify(msgs),
      );
      ws.close();
      const me = await api(`/auth/${REF_A}/me`, { token: euToken });
      check("WS-B0 REST /me end-user A sebelum ban 200", me.status === 200, `HTTP ${me.status}`);
    }
  }

  if (PHASE === "after-a") {
    // ---- A2: konsol A sesudah ban — WS baru harus 401 ----
    {
      const ws = await connectWs();
      const msgs = collect(ws);
      const sub = await expectWs401(ws, msgs, {
        type: "subscribe",
        project: REF_A,
        table: "todos",
        token: TOKEN_A,
      });
      check(
        "WS-A2 subscribe todos (konsol A) sesudah ban 401",
        sub.ok,
        JSON.stringify(msgs),
      );
      check(
        "WS-A2 pesan subscribe 'account is disabled'",
        sub.err?.error === "account is disabled",
        JSON.stringify(sub.err),
      );
      check(
        "WS-A2 tidak ada ack subscribed sesudah ban",
        !msgs.some((m) => m.type === "subscribed"),
      );
      const join = await expectWs401(ws, msgs, {
        type: "join",
        project: REF_A,
        channel: "private:p4ban",
        token: TOKEN_A,
      });
      check(
        "WS-A2 join private:p4ban (konsol A) sesudah ban 401",
        join.ok,
        JSON.stringify(msgs),
      );
      check(
        "WS-A2 pesan join 'account is disabled'",
        join.err?.error === "account is disabled",
        JSON.stringify(join.err),
      );
      check(
        "WS-A2 tidak ada ack joined sesudah ban",
        !msgs.some((m) => m.type === "joined"),
      );
      ws.close();
    }
    // ---- B1: end-user A sesudah ban (flag DB saja, sesi tidak dicabut) ----
    const state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    {
      const ws = await connectWs();
      const msgs = collect(ws);
      const sub = await expectWs401(ws, msgs, {
        type: "subscribe",
        project: REF_A,
        table: "todos",
        token: state.euToken,
      });
      check(
        "WS-B1 subscribe todos (end-user A) sesudah ban 401",
        sub.ok,
        JSON.stringify(msgs),
      );
      check(
        "WS-B1 pesan subscribe menyebut banned",
        typeof sub.err?.error === "string" && /banned/i.test(sub.err.error),
        JSON.stringify(sub.err),
      );
      check(
        "WS-B1 tidak ada ack subscribed sesudah ban",
        !msgs.some((m) => m.type === "subscribed"),
      );
      ws.close();
      const me = await api(`/auth/${REF_A}/me`, { token: state.euToken });
      check(
        "WS-B1 REST /me end-user A sesudah ban 401 (pembanding)",
        me.status === 401,
        `HTTP ${me.status}`,
      );
    }
  }

  if (PHASE === "after-b") {
    if (!REF_B || !TOKEN_B) {
      console.error("REF_B dan TOKEN_B wajib diisi untuk after-b");
      process.exit(1);
    }
    const ws = await connectWs();
    const msgs = collect(ws);
    ws.send(JSON.stringify({ type: "subscribe", project: REF_B, table: "todos", token: TOKEN_B }));
    check(
      "WS-C subscribe todos (konsol B, tidak di-ban)",
      await waitFor(() => msgs.some((m) => m.type === "subscribed" && m.table === "todos"), 3000),
      JSON.stringify(msgs),
    );
    ws.send(JSON.stringify({ type: "join", project: REF_B, channel: "private:p4ban", token: TOKEN_B }));
    check(
      "WS-C join private:p4ban (konsol B, tidak di-ban)",
      await waitFor(() => msgs.some((m) => m.type === "joined" && m.channel === "private:p4ban"), 3000),
      JSON.stringify(msgs),
    );
    ws.close();
  }

  console.log(`\nWS-BAN [${PHASE}]: ${failures === 0 ? "SEMUA LOLOS" : failures + " GAGAL"}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("WS-BAN FATAL:", err);
  process.exit(1);
});
