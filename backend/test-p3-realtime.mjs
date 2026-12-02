// ForgeBase Fase 3 item 17 — realtime multi-instance + reconnect/history.
// Dua instance backend bersamaan (port berbeda, DB sama):
//   M1  broadcast room lintas instance (A->B, B->A, termasuk payload >8 KiB)
//   M2  Postgres Changes lintas instance (REST di A -> subscriber di B)
//   M3  matikan instance A -> pesan tetap sampai lewat B
//   M4  SDK JS: disconnect (instance B mati) -> reconnect -> replay history
//       tanpa duplikat (R2/R3 ditulis saat B mati, lewat A)
//   M5  presence lintas instance (track di A terlihat di B)
//   M6  endpoint `replay` mentah (since eksklusif, tanpa subscribe -> error)
//   M7  dedup realtime pada tabel numeric/bigint (regresi bug live
//       2026-12-02: insert/update diterima 2x karena jalur REST membawa
//       numeric/bigint sebagai string sedangkan trigger to_jsonb sebagai
//       number — canonical() harus menyamakan keduanya di dedupKey)
//   R   regresi realtime Fase 2 (test-p2-rest-ws.mjs melawan instance B)
//
// Dijalankan oleh test-p3-realtime.sh (DB + migrasi + build SDK sudah
// disiapkan di sana). Server A/B di-spawn dari sini supaya M3/M4 bisa
// mematikan + menyalakan ulang. Keluar 0 bila semua cek lolos.
import { spawn, execFileSync, execSync } from "child_process";
import { writeFileSync } from "fs";

const BACKEND = new URL(".", import.meta.url).pathname;
const DB_URL = process.env.DATABASE_URL;
const SDK_DIST = process.env.SDK_DIST;
const PORT_A = Number(process.env.PORT_A || 3117);
const PORT_B = Number(process.env.PORT_B || 3118);
const BASE_A = `http://127.0.0.1:${PORT_A}`;
const BASE_B = `http://127.0.0.1:${PORT_B}`;
const WS_A = `ws://127.0.0.1:${PORT_A}/realtime/v1`;
const WS_B = `ws://127.0.0.1:${PORT_B}/realtime/v1`;
const JWT_SECRET = process.env.FORGE_JWT_SECRET || "p3-17-test-secret-0123456789abcdef";
if (!DB_URL || !SDK_DIST) {
  console.error("DATABASE_URL dan SDK_DIST wajib diisi (lihat test-p3-realtime.sh)");
  process.exit(1);
}

let failures = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
  if (!cond) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function waitFor(cond, timeoutMs, pollMs = 50) {
  return new Promise((resolve) => {
    const start = Date.now();
    const iv = setInterval(async () => {
      let ok = false;
      try {
        ok = await cond();
      } catch {
        ok = false;
      }
      if (ok || Date.now() - start > timeoutMs) {
        clearInterval(iv);
        resolve(!!ok);
      }
    }, pollMs);
  });
}
function psql(sql) {
  return execFileSync("psql", [DB_URL, "-tA", "-c", sql], { encoding: "utf8" }).trim();
}

// --- server lifecycle ----------------------------------------------------
const servers = new Map(); // "A"|"B" -> ChildProcess
async function startServer(which) {
  const port = which === "A" ? PORT_A : PORT_B;
  const log = `/tmp/forgebase-p3-17-server-${which.toLowerCase()}.log`;
  const fd = { A: "a", B: "b" }[which];
  const base = which === "A" ? BASE_A : BASE_B;
  // Port harus bebas dulu (restart setelah kill yang gagal akan
  // menabrak server lama yang masih hidup).
  const portFree = await waitFor(async () => {
    try {
      await fetch(`${base}/health`);
      return false;
    } catch {
      return true;
    }
  }, 10000, 500);
  check(`server ${which}: port :${port} bebas sebelum start`, portFree);
  if (!portFree) throw new Error(`port ${port} masih dipakai server lama`);
  // Spawn node LANGSUNG dengan loader tsx (bukan `tsx` CLI): CLI itu
  // men-spawn child node, sehingga SIGTERM/SIGKILL ke CLI tidak
  // membunuh servernya dan meninggalkan orfan yang menguasai port.
  const proc = spawn(
    process.execPath,
    [
      "--require",
      `${BACKEND}node_modules/tsx/dist/preflight.cjs`,
      "--import",
      `file://${BACKEND}node_modules/tsx/dist/loader.mjs`,
      "src/index.ts",
    ],
    {
      cwd: BACKEND,
      env: {
        ...process.env,
        PORT: String(port),
        DATABASE_URL: DB_URL,
        FORGE_JWT_SECRET: JWT_SECRET,
        RATE_LIMIT_GLOBAL: "10000",
        // M8 menyiram 250 + 150 insert REST ke satu proyek dalam
        // sekejap — jauh di atas default 300/menit per proyek.
        // Limit default itu sendiri diuji di test-p2-limits.sh
        // seksi 6; di sini server tes dilonggarkan seperti ember
        // global di atas, supaya tes menguji replay, bukan limiter.
        RATE_LIMIT_PROJECT_PER_MINUTE: "10000",
        STORAGE_DIR: `/tmp/forgebase-p3-17-storage-${fd}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  writeFileSync(log, "");
  const logOffset = 0;
  proc.on("error", (err) => writeFileSync(log, `SPAWN ERROR: ${err.message}\n`, { flag: "a" }));
  proc.on("exit", (code, signal) =>
    writeFileSync(log, `EXIT code=${code} signal=${signal}\n`, { flag: "a" }),
  );
  proc.stdout.on("data", (d) => writeFileSync(log, d, { flag: "a" }));
  proc.stderr.on("data", (d) => writeFileSync(log, d, { flag: "a" }));
  servers.set(which, proc);
  const up = await waitFor(async () => {
    try {
      const r = await fetch(`${base}/health`);
      return r.ok;
    } catch {
      return false;
    }
  }, 30000, 500);
  check(`server ${which} (:${port}) hidup`, up);
  if (!up) {
    console.log(`--- log ${which} ---`);
    try {
      console.log(execSync(`tail -40 ${log}`, { encoding: "utf8" }));
    } catch {}
    throw new Error(`server ${which} tidak naik`);
  }
  // Bukti ini proses BARU (bukan server lama yang masih menjawab
  // health): ada baris "listening" di log sejak spawn ini.
  // Baris LISTEN bus ditulis secara asinkron SETELAH HTTP naik
  // (attachRealtime jalan setelah app.listen), jadi tunggu sampai
  // muncul — sekali baca tepat setelah /health OK bisa terlalu dini
  // (race ini pernah menggagalkan 1 dari 91 cek padahal bus jalan:
  // broadcast lintas instance A<->B lolos di M1).
  const logHas = (needle) => {
    try {
      return execSync(`cat ${log}`, { encoding: "utf8" }).includes(needle);
    } catch {
      return false;
    }
  };
  const busUp = await waitFor(() => logHas("LISTEN forge_realtime_bus active"), 10000, 200);
  check(`server ${which}: LISTEN forge_realtime_bus aktif`, busUp);
  const logText = execSync(`cat ${log}`, { encoding: "utf8" }).slice(logOffset);
  check(`server ${which}: proses baru (baris listening di log ini)`, logText.includes(`listening on http://0.0.0.0:${port}`));
}
async function stopServer(which) {
  const proc = servers.get(which);
  if (!proc) return;
  servers.delete(which);
  const base = which === "A" ? BASE_A : BASE_B;
  proc.kill("SIGTERM");
  // CATATAN: SIGTERM saja TIDAK cukup bila ada socket WS terbuka —
  // shutdown index.ts menunggu app.close() yang menunggu koneksi WS
  // (bug shutdown, hook untuk koordinator). Jadi selalu lanjut ke
  // SIGKILL, lalu buktikan portnya benar-benar mati via /health.
  // Proses yang mati karena sinyal punya exitCode null — yang terisi
  // signalCode — jadi "keluar" = salah satu dari keduanya terisi.
  const isOut = () => proc.exitCode !== null || proc.signalCode !== null;
  const exitedTerm = await waitFor(isOut, 5000, 100);
  if (!exitedTerm) proc.kill("SIGKILL");
  const exited = await waitFor(isOut, 5000, 100);
  check(`server ${which} mati (proses keluar)`, exited);
  const dead = await waitFor(async () => {
    try {
      await fetch(`${base}/health`);
      return false;
    } catch {
      return true;
    }
  }, 5000, 250);
  check(`server ${which} mati (port :${which === "A" ? PORT_A : PORT_B} tidak menjawab)`, dead);
  await sleep(300);
}

// --- HTTP + WS helpers -----------------------------------------------------
async function api(base, path, { method = "GET", token, apiKey, body } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (apiKey) headers.apikey = apiKey;
  const res = await fetch(`${base}${path}`, {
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
async function connectWs(url) {
  const { default: WebSocket } = await import("ws");
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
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
const changesFor = (msgs, table, id) =>
  msgs.filter(
    (m) => m.type === "change" && m.table === table && (!id || m.row?.id === id || m.old_row?.id === id),
  );
const broadcastsFor = (msgs, channel, event) =>
  msgs.filter((m) => m.type === "broadcast" && m.channel === channel && (!event || m.event === event));

// --- main ------------------------------------------------------------------
let ctx;
async function main() {
  await startServer("A");
  await startServer("B");

  // ---- Setup: console user + project + tabel notes/books ----
  const email = `p3-17-${Date.now()}@forgebase.local`;
  const signup = await api(BASE_A, "/auth/signup", {
    method: "POST",
    body: { email, password: "P3Realtime12345" },
  });
  check("setup console signup", signup.status === 201 && !!signup.data?.token, `HTTP ${signup.status}`);
  const consoleToken = signup.data.token;
  const proj = await api(BASE_A, "/projects", {
    method: "POST",
    token: consoleToken,
    body: { name: "P3 Realtime" },
  });
  check("setup project dibuat", !!proj.data?.ref, JSON.stringify(proj.data));
  const REF = proj.data.ref;
  const APIKEY = proj.data.apiKey;
  ctx = { consoleToken, ref: REF, apiKey: APIKEY };
  const notes = await api(BASE_A, `/api/v1/${REF}/tables`, {
    method: "POST",
    token: consoleToken,
    body: {
      name: "notes",
      columns: [
        { name: "title", type: "text", nullable: false },
        { name: "done", type: "boolean", nullable: true },
      ],
    },
  });
  check("setup tabel notes", notes.status === 201, `HTTP ${notes.status}`);
  const books = await api(BASE_A, `/api/v1/${REF}/tables`, {
    method: "POST",
    token: consoleToken,
    body: {
      name: "books",
      columns: [
        { name: "title", type: "text", nullable: false },
        { name: "word_count", type: "integer", nullable: false },
        { name: "note", type: "text" },
        { name: "author_id", type: "uuid" },
      ],
    },
  });
  check("setup tabel books (untuk regresi Fase 2)", books.status === 201, `HTTP ${books.status}`);
  check(
    "migrasi 023: forge.realtime_history ada",
    psql("SELECT count(*) FROM pg_tables WHERE schemaname='forge' AND tablename='realtime_history'") === "1",
  );

  // ==== M1: broadcast lintas instance ====
  console.log("\n== M1. Broadcast room lintas instance ==");
  const wsA = await connectWs(WS_A);
  const msgsA = collect(wsA);
  const wsB = await connectWs(WS_B);
  const msgsB = collect(wsB);
  wsA.send(JSON.stringify({ type: "join", project: REF, channel: "room1", token: APIKEY, client_id: "cli-a" }));
  wsB.send(JSON.stringify({ type: "join", project: REF, channel: "room1", token: APIKEY, client_id: "cli-b" }));
  check(
    "M1 kedua socket joined",
    await waitFor(
      () => msgsA.some((m) => m.type === "joined") && msgsB.some((m) => m.type === "joined"),
      5000,
    ),
  );
  wsA.send(JSON.stringify({ type: "broadcast", project: REF, channel: "room1", event: "hello", payload: { n: 1 } }));
  check(
    "M1 A->B: 1 broadcast, from cli-a, ada seq",
    await waitFor(() => broadcastsFor(msgsB, "room1", "hello").length === 1, 5000),
    `diterima ${broadcastsFor(msgsB, "room1", "hello").length}x`,
  );
  const bcAB = broadcastsFor(msgsB, "room1", "hello")[0];
  check("M1 A->B: payload + from benar", bcAB?.payload?.n === 1 && bcAB?.from === "cli-a", JSON.stringify(bcAB));
  check("M1 A->B: seq numerik", typeof bcAB?.seq === "number" && bcAB.seq > 0, `seq=${bcAB?.seq}`);
  check("M1 pengirim tidak menerima echo sendiri", broadcastsFor(msgsA, "room1", "hello").length === 0);
  wsB.send(JSON.stringify({ type: "broadcast", project: REF, channel: "room1", event: "balas", payload: { n: 2 } }));
  check(
    "M1 B->A: 1 broadcast, from cli-b",
    await waitFor(() => broadcastsFor(msgsA, "room1", "balas").length === 1, 5000),
    `diterima ${broadcastsFor(msgsA, "room1", "balas").length}x`,
  );
  // Payload >8 KiB: tidak muat di pg_notify — harus tetap sampai utuh
  // (bus kirim seq saja, penerima ambil payload dari history).
  const big = "y".repeat(9000);
  wsA.send(JSON.stringify({ type: "broadcast", project: REF, channel: "room1", event: "big", payload: big }));
  check(
    "M1 A->B: broadcast 9 KiB sampai utuh 1x",
    await waitFor(() => {
      const got = broadcastsFor(msgsB, "room1", "big");
      return got.length === 1 && got[0].payload?.length === 9000;
    }, 5000),
    `diterima ${broadcastsFor(msgsB, "room1", "big").length}x len=${broadcastsFor(msgsB, "room1", "big")[0]?.payload?.length}`,
  );

  // ==== M2: Postgres Changes lintas instance ====
  console.log("\n== M2. Postgres Changes lintas instance ==");
  const wsB2 = await connectWs(WS_B);
  const msgsB2 = collect(wsB2);
  wsB2.send(JSON.stringify({ type: "subscribe", project: REF, table: "notes", token: APIKEY }));
  check("M2 subscribe ack di B", await waitFor(() => msgsB2.some((m) => m.type === "subscribed"), 5000));
  const ins1 = await api(BASE_A, `/api/v1/${REF}/tables/notes`, {
    method: "POST",
    apiKey: APIKEY,
    body: { title: "Ditulis di A", done: false },
  });
  check("M2 insert via A 201", ins1.status === 201, `HTTP ${ins1.status}`);
  const id1 = ins1.data?.id;
  check(
    "M2 subscriber di B terima tepat 1 INSERT dari A",
    await waitFor(() => changesFor(msgsB2, "notes", id1).filter((m) => m.event === "INSERT").length === 1, 5000),
    `diterima ${changesFor(msgsB2, "notes", id1).length}x`,
  );
  const ch1 = changesFor(msgsB2, "notes", id1)[0];
  check("M2 change ada seq numerik", typeof ch1?.seq === "number" && ch1.seq > 0, `seq=${ch1?.seq}`);
  const ins2 = await api(BASE_B, `/api/v1/${REF}/tables/notes`, {
    method: "POST",
    apiKey: APIKEY,
    body: { title: "Ditulis di B", done: false },
  });
  check(
    "M2 insert via B juga tepat 1 (tanpa duplikat lintas jalur)",
    await waitFor(
      () => changesFor(msgsB2, "notes", ins2.data?.id).filter((m) => m.event === "INSERT").length === 1,
      5000,
    ),
  );
  await sleep(1500);
  check(
    "M2 tidak ada duplikat setelah jeda (dedup lintas instance)",
    changesFor(msgsB2, "notes").length === 2,
    `total change diterima ${changesFor(msgsB2, "notes").length}`,
  );
  const histChanges = Number(psql(`SELECT count(*) FROM forge.realtime_history WHERE project='${REF}' AND kind='change' AND scope='notes'`));
  check("M2 history: 1 baris per change (bukan per instance)", histChanges === 2, `baris=${histChanges}`);

  // ==== M3: matikan instance A, pesan tetap sampai lewat B ====
  console.log("\n== M3. Instance A mati -> B tetap melayani ==");
  try {
    wsA.close();
  } catch {}
  await stopServer("A");
  const ins3 = await api(BASE_B, `/api/v1/${REF}/tables/notes`, {
    method: "POST",
    apiKey: APIKEY,
    body: { title: "Saat A mati", done: false },
  });
  check("M3 insert via B saat A mati 201", ins3.status === 201, `HTTP ${ins3.status}`);
  check(
    "M3 subscriber di B tetap terima 1 INSERT",
    await waitFor(
      () => changesFor(msgsB2, "notes", ins3.data?.id).filter((m) => m.event === "INSERT").length === 1,
      5000,
    ),
  );
  await startServer("A");

  // ==== M5: presence lintas instance (sebelum M4 mematikan B) ====
  console.log("\n== M5. Presence lintas instance ==");
  const wsA2 = await connectWs(WS_A);
  const msgsA2 = collect(wsA2);
  wsA2.send(JSON.stringify({ type: "join", project: REF, channel: "room1", token: APIKEY, client_id: "cli-a2" }));
  check("M5 A join room1 lagi", await waitFor(() => msgsA2.some((m) => m.type === "joined"), 5000));
  wsA2.send(JSON.stringify({ type: "track", project: REF, channel: "room1", state: { user: "ana" } }));
  check(
    "M5 B terima presence sync berisi cli-a2 (dari instance A)",
    await waitFor(
      () =>
        msgsB.some(
          (m) => m.type === "presence" && m.event === "sync" && m.state && m.state["cli-a2"]?.user === "ana",
        ),
      5000,
    ),
    JSON.stringify(msgsB.filter((m) => m.type === "presence").slice(-2)),
  );

  // ==== M4: SDK reconnect + replay ====
  console.log("\n== M4. SDK JS reconnect + replay history ==");
  const { createClient } = await import(`${SDK_DIST}/index.js`);
  const fb = createClient(BASE_B, REF, APIKEY);
  const sdkSeen = []; // {id, event, seq}
  let sdkStatus = null;
  const ch = fb
    .channel("notes", { reconnectBaseDelayMs: 200, reconnectMaxDelayMs: 2000 })
    .on("*", (p) => sdkSeen.push({ id: p.row?.id ?? p.old_row?.id, event: p.event, seq: undefined }))
    .onStatus((s) => {
      sdkStatus = s;
    });
  // Tangkap seq mentah juga: on() tidak membawa seq — bungkus lewat
  // pengamatan perubahan: seq dicatat dari pesan change via handler di
  // atas? Tidak — jadi M4 memakai hitungan per id (duplikat = id sama
  // muncul 2x), yang justru menguji "tanpa duplikat" secara langsung.
  ch.subscribe();
  check("M4 SDK SUBSCRIBED", await waitFor(() => sdkStatus === "SUBSCRIBED", 10000), `status=${sdkStatus}`);
  const r1 = await api(BASE_B, `/api/v1/${REF}/tables/notes`, {
    method: "POST",
    apiKey: APIKEY,
    body: { title: "R1 sebelum putus", done: false },
  });
  const r1id = r1.data?.id;
  check("M4 SDK terima R1 live", await waitFor(() => sdkSeen.some((s) => s.id === r1id), 5000));
  // Matikan B: socket SDK putus, reconnect gagal selama B mati.
  try {
    wsB.close();
    wsB2.close();
    wsA2.close();
  } catch {}
  await stopServer("B");
  await sleep(1000);
  // Tulis R2 + R3 lewat A selagi B mati (dan SDK offline).
  const r2 = await api(BASE_A, `/api/v1/${REF}/tables/notes`, {
    method: "POST",
    apiKey: APIKEY,
    body: { title: "R2 saat B mati", done: false },
  });
  const r3 = await api(BASE_A, `/api/v1/${REF}/tables/notes`, {
    method: "POST",
    apiKey: APIKEY,
    body: { title: "R3 saat B mati", done: false },
  });
  check("M4 R2+R3 ditulis via A saat B mati", r2.status === 201 && r3.status === 201);
  await startServer("B");
  const gotReplay = await waitFor(
    () => sdkSeen.some((s) => s.id === r2.data?.id) && sdkSeen.some((s) => s.id === r3.data?.id),
    30000,
  );
  check("M4 SDK terima R2+R3 setelah reconnect (replay)", gotReplay, `dilihat: ${JSON.stringify(sdkSeen)}`);
  const countId = (id) => sdkSeen.filter((s) => s.id === id).length;
  check(
    "M4 tanpa duplikat: R1/R2/R3 masing-masing tepat 1x",
    countId(r1id) === 1 && countId(r2.data?.id) === 1 && countId(r3.data?.id) === 1,
    `R1=${countId(r1id)} R2=${countId(r2.data?.id)} R3=${countId(r3.data?.id)}`,
  );
  check("M4 SDK status kembali SUBSCRIBED", sdkStatus === "SUBSCRIBED", `status=${sdkStatus}`);
  ch.unsubscribe();

  // ==== M6: endpoint replay mentah ====
  console.log("\n== M6. Endpoint replay mentah ==");
  const wsC = await connectWs(WS_B);
  const msgsC = collect(wsC);
  wsC.send(JSON.stringify({ type: "subscribe", project: REF, table: "notes", token: APIKEY }));
  check("M6 subscribe ack", await waitFor(() => msgsC.some((m) => m.type === "subscribed"), 5000));
  const r4 = await api(BASE_B, `/api/v1/${REF}/tables/notes`, {
    method: "POST",
    apiKey: APIKEY,
    body: { title: "R4 replay", done: false },
  });
  const r4id = r4.data?.id;
  check(
    "M6 R4 live diterima",
    await waitFor(() => changesFor(msgsC, "notes", r4id).length === 1, 5000),
  );
  const seqR4 = changesFor(msgsC, "notes", r4id)[0]?.seq;
  check("M6 R4 punya seq", typeof seqR4 === "number", `seq=${seqR4}`);
  wsC.send(JSON.stringify({ type: "replay", project: REF, table: "notes", since: seqR4 }));
  check(
    "M6 replay since=seqR4 -> messages kosong",
    await waitFor(
      () => msgsC.some((m) => m.type === "replay" && m.since === seqR4 && m.messages.length === 0),
      5000,
    ),
  );
  const r5 = await api(BASE_A, `/api/v1/${REF}/tables/notes`, {
    method: "POST",
    apiKey: APIKEY,
    body: { title: "R5 replay", done: false },
  });
  check(
    "M6 R5 live diterima (via A)",
    await waitFor(() => changesFor(msgsC, "notes", r5.data?.id).length === 1, 5000),
  );
  wsC.send(JSON.stringify({ type: "replay", project: REF, table: "notes", since: seqR4 }));
  check(
    "M6 replay since=seqR4 -> berisi R5, bukan R4",
    await waitFor(() => {
      const reps = msgsC.filter((m) => m.type === "replay" && m.since === seqR4);
      const last = reps[reps.length - 1];
      return !!last && last.messages.some((m) => m.row?.id === r5.data?.id) && !last.messages.some((m) => m.row?.id === r4id);
    }, 5000),
  );
  const wsD = await connectWs(WS_B);
  const msgsD = collect(wsD);
  wsD.send(JSON.stringify({ type: "replay", project: REF, table: "notes", since: 0 }));
  check(
    "M6 replay tanpa subscribe -> error",
    await waitFor(() => msgsD.some((m) => m.type === "error" && /subscribing/.test(m.error)), 5000),
    JSON.stringify(msgsD),
  );
  wsD.send(JSON.stringify({ type: "replay", project: REF, channel: "room1", since: 0 }));
  check(
    "M6 replay channel tanpa join -> error",
    await waitFor(() => msgsD.some((m) => m.type === "error" && /joining/.test(m.error)), 5000),
    JSON.stringify(msgsD),
  );
  try {
    wsC.close();
    wsD.close();
  } catch {}

  // ==== M7: dedup realtime pada tabel numeric/bigint ====
  // Regresi bug live 2026-12-02 (deployment cb20de37): insert/update
  // pada tabel yang punya kolom numeric/bigint diterima subscriber 2x
  // (live + history), karena jalur REST membawa numeric/bigint sebagai
  // STRING ("1.11", "42") sedangkan jalur trigger (to_jsonb) sebagai
  // NUMBER JSON (1.11, 42) — dedupKey kedua jalur berbeda. Perbaikan:
  // canonical() menormalisasi string angka ke Number HANYA untuk
  // dedupKey; payload ke klien tidak disentuh.
  console.log("\n== M7. Dedup numeric/bigint (regresi bug live 2026-12-02) ==");
  const amounts = await api(BASE_A, `/api/v1/${REF}/tables`, {
    method: "POST",
    token: consoleToken,
    body: {
      name: "amounts",
      columns: [
        { name: "label", type: "text", nullable: true },
        { name: "amount", type: "numeric", nullable: true },
        { name: "big", type: "bigint", nullable: true },
      ],
    },
  });
  check("M7 tabel amounts (numeric/bigint) dibuat", amounts.status === 201, `HTTP ${amounts.status}`);
  // PENTING: subscriber dan tulis HARUS di instance yang sama (A).
  // Bug live terjadi karena SATU instance menerima salinan yang sama
  // dari dua jalur (REST write-path + trigger LISTEN) dengan dedupKey
  // berbeda — bila subscriber di B sedangkan tulis di A, B hanya
  // melihat salinan trigger dan duplikasi live-nya tertutup (history
  // tetap ganda: A mencatat 2 baris per write).
  const wsE = await connectWs(WS_A);
  const msgsE = collect(wsE);
  wsE.send(JSON.stringify({ type: "subscribe", project: REF, table: "amounts", token: APIKEY }));
  check("M7 subscribe ack amounts", await waitFor(() => msgsE.some((m) => m.type === "subscribed" && m.table === "amounts"), 5000));
  wsE.send(JSON.stringify({ type: "subscribe", project: REF, table: "notes", token: APIKEY }));
  check("M7 subscribe ack notes (kontrol)", await waitFor(() => msgsE.some((m) => m.type === "subscribed" && m.table === "notes"), 5000));
  const insN1 = await api(BASE_A, `/api/v1/${REF}/tables/amounts`, {
    method: "POST",
    apiKey: APIKEY,
    body: { label: "n1", amount: "1.11", big: "42" },
  });
  check("M7 insert numeric/bigint 201", insN1.status === 201, `HTTP ${insN1.status}`);
  const nid1 = insN1.data?.id;
  check(
    "M7 subscriber terima INSERT numeric/bigint",
    await waitFor(() => changesFor(msgsE, "amounts", nid1).filter((m) => m.event === "INSERT").length >= 1, 5000),
    `diterima ${changesFor(msgsE, "amounts", nid1).length}x`,
  );
  // Tunggu sampai di luar jendela dedup (1,5 dtk): salinan kedua dari
  // jalur trigger — bila ada — sudah pasti tiba. Cek penentu: tepat 1.
  await sleep(2000);
  check(
    "M7 INSERT numeric/bigint tepat 1x (tanpa duplikat lintas jalur)",
    changesFor(msgsE, "amounts", nid1).filter((m) => m.event === "INSERT").length === 1,
    `total ${changesFor(msgsE, "amounts", nid1).filter((m) => m.event === "INSERT").length}x`,
  );
  // UPDATE juga harus tepat 1x (old_row REST = string, trigger = number).
  const updN1 = await api(BASE_A, `/api/v1/${REF}/tables/amounts?id=eq.${nid1}`, {
    method: "PATCH",
    apiKey: APIKEY,
    body: { amount: "2.22" },
  });
  check("M7 update amount 200", updN1.status === 200, `HTTP ${updN1.status}`);
  check(
    "M7 subscriber terima UPDATE numeric",
    await waitFor(() => changesFor(msgsE, "amounts", nid1).filter((m) => m.event === "UPDATE").length >= 1, 5000),
    `diterima ${changesFor(msgsE, "amounts", nid1).filter((m) => m.event === "UPDATE").length}x`,
  );
  await sleep(2000);
  check(
    "M7 UPDATE numeric tepat 1x (tanpa duplikat lintas jalur)",
    changesFor(msgsE, "amounts", nid1).filter((m) => m.event === "UPDATE").length === 1,
    `total UPDATE ${changesFor(msgsE, "amounts", nid1).filter((m) => m.event === "UPDATE").length}x`,
  );
  // History: tepat 1 baris per write (bukan 2).
  const histN = Number(psql(`SELECT count(*) FROM forge.realtime_history WHERE project='${REF}' AND kind='change' AND scope='amounts'`));
  check("M7 history: 1 baris per write numeric/bigint", histN === 2, `baris=${histN}`);
  // Replay sejak 0: tiap write tepat 1x.
  wsE.send(JSON.stringify({ type: "replay", project: REF, table: "amounts", since: 0 }));
  check(
    "M7 replay since=0: INSERT+UPDATE masing-masing 1x",
    await waitFor(() => {
      const reps = msgsE.filter((m) => m.type === "replay" && m.since === 0);
      const last = reps[reps.length - 1];
      if (!last) return false;
      const ins = last.messages.filter((m) => m.event === "INSERT" && m.row?.id === nid1);
      const upd = last.messages.filter((m) => m.event === "UPDATE" && m.row?.id === nid1);
      return ins.length === 1 && upd.length === 1;
    }, 5000),
  );
  // Payload tidak berubah representasi: nilai numerik tetap terbaca.
  // Tipenya tidak diuji di sini (string dari jalur REST vs number dari
  // trigger — jalur pemenang adalah race); yang diuji nilainya.
  const liveIns = changesFor(msgsE, "amounts", nid1).find((m) => m.event === "INSERT");
  check(
    "M7 payload INSERT masih membawa amount=1.11, big=42",
    liveIns && String(liveIns.row?.amount) === "1.11" && String(liveIns.row?.big) === "42",
    JSON.stringify(liveIns?.row),
  );
  // Kontrol tabel text-only: insert notes tepat 1x (seperti M2).
  const insT = await api(BASE_A, `/api/v1/${REF}/tables/notes`, {
    method: "POST",
    apiKey: APIKEY,
    body: { title: "Kontrol text M7", done: false },
  });
  check("M7 kontrol insert text 201", insT.status === 201, `HTTP ${insT.status}`);
  await sleep(2000);
  check(
    "M7 kontrol text-only tetap tepat 1x",
    changesFor(msgsE, "notes", insT.data?.id).filter((m) => m.event === "INSERT").length === 1,
    `total ${changesFor(msgsE, "notes", insT.data?.id).filter((m) => m.event === "INSERT").length}x`,
  );
  try {
    wsE.close();
  } catch {}

  // ==== M8: replay paginasi (Fase 4 item 7) ====
  // Replay dulu mentok 100 pesan; sekarang ada `limit` (default 100,
  // maks 1000, di-clamp bukan error) + `has_more`/`next_since` untuk
  // jalan halaman demi halaman. Buktikan: 250 pesan kembali lengkap
  // lewat 3 halaman tanpa duplikat, default tetap 100, clamp jalan,
  // dan SDK mengikuti paginasi sendiri saat reconnect.
  console.log("\n== M8. Replay paginasi >100 pesan ==");
  const bulk = await api(BASE_A, `/api/v1/${REF}/tables`, {
    method: "POST",
    token: consoleToken,
    body: {
      name: "bulk",
      columns: [{ name: "title", type: "text", nullable: false }],
    },
  });
  check("M8 tabel bulk dibuat", bulk.status === 201, `HTTP ${bulk.status}`);
  const N_BULK = 250;
  const bulkIds = [];
  let seedOk = true;
  for (let base = 0; base < N_BULK; base += 25) {
    const idxs = [];
    for (let i = base; i < Math.min(base + 25, N_BULK); i++) idxs.push(i);
    const res = await Promise.all(
      idxs.map((i) =>
        api(BASE_A, `/api/v1/${REF}/tables/bulk`, {
          method: "POST",
          apiKey: APIKEY,
          body: { title: `bulk-${i}` },
        }),
      ),
    );
    for (const r of res) {
      if (r.status !== 201 || !r.data?.id) seedOk = false;
      bulkIds.push(r.data?.id);
    }
  }
  check("M8 seed 250 baris bulk via REST", seedOk && bulkIds.filter(Boolean).length === N_BULK);
  const listBulk = await api(BASE_A, `/api/v1/${REF}/tables/bulk?limit=1`, { apiKey: APIKEY });
  check("M8 count bulk = 250", listBulk.data?.count === N_BULK, `count=${listBulk.data?.count}`);
  const histBulk = Number(
    psql(`SELECT count(*) FROM forge.realtime_history WHERE project='${REF}' AND kind='change' AND scope='bulk'`),
  );
  check("M8 history bulk = 250 baris", histBulk === N_BULK, `baris=${histBulk}`);

  const wsF = await connectWs(WS_B);
  const msgsF = collect(wsF);
  wsF.send(JSON.stringify({ type: "subscribe", project: REF, table: "bulk", token: APIKEY }));
  check("M8 subscribe ack bulk", await waitFor(() => msgsF.some((m) => m.type === "subscribed" && m.table === "bulk"), 5000));
  const lastReplayF = (pred) => {
    const reps = msgsF.filter((m) => m.type === "replay" && (!pred || pred(m)));
    return reps[reps.length - 1];
  };
  // Halaman 1: tanpa limit -> default 100.
  wsF.send(JSON.stringify({ type: "replay", project: REF, table: "bulk", since: 0 }));
  check(
    "M8 hal.1 tanpa limit -> 100 pesan, has_more, limit=100",
    await waitFor(() => {
      const r = lastReplayF((m) => m.since === 0 && m.limit === 100);
      return !!r && r.messages.length === 100 && r.has_more === true && typeof r.next_since === "number";
    }, 5000),
    JSON.stringify(lastReplayF((m) => m.since === 0))?.slice(0, 200),
  );
  const p1 = lastReplayF((m) => m.since === 0 && m.limit === 100);
  check(
    "M8 hal.1 next_since = seq pesan ke-100",
    p1?.next_since === p1?.messages?.[99]?.seq,
    `next_since=${p1?.next_since} seq100=${p1?.messages?.[99]?.seq}`,
  );
  // Halaman 2: sejak cursor hal.1.
  wsF.send(JSON.stringify({ type: "replay", project: REF, table: "bulk", since: p1.next_since }));
  check(
    "M8 hal.2 -> 100 pesan, has_more",
    await waitFor(() => {
      const r = lastReplayF((m) => m.since === p1.next_since);
      return !!r && r.messages.length === 100 && r.has_more === true && typeof r.next_since === "number";
    }, 5000),
  );
  const p2 = lastReplayF((m) => m.since === p1.next_since);
  // Halaman 3: sisa 50, has_more false.
  wsF.send(JSON.stringify({ type: "replay", project: REF, table: "bulk", since: p2.next_since }));
  check(
    "M8 hal.3 -> 50 pesan, has_more=false",
    await waitFor(() => {
      const r = lastReplayF((m) => m.since === p2.next_since);
      return !!r && r.messages.length === 50 && r.has_more === false;
    }, 5000),
  );
  const p3 = lastReplayF((m) => m.since === p2.next_since);
  const allSeqs = [...p1.messages, ...p2.messages, ...p3.messages].map((m) => m.seq);
  const allTitles = [...p1.messages, ...p2.messages, ...p3.messages].map((m) => m.row?.title);
  check("M8 3 halaman = 250 pesan", allSeqs.length === 250, `total=${allSeqs.length}`);
  check("M8 tanpa duplikat: 250 seq unik", new Set(allSeqs).size === 250, `unik=${new Set(allSeqs).size}`);
  check(
    "M8 seq menaik antar halaman (tidak loncat/ulang)",
    allSeqs.every((s, i) => i === 0 || s > allSeqs[i - 1]),
  );
  check(
    "M8 semua judul bulk-0..bulk-249 hadir tepat 1x",
    new Set(allTitles).size === 250 && allTitles.every((t) => /^bulk-\d+$/.test(t ?? "")),
    `unik=${new Set(allTitles).size}`,
  );
  // Clamp: limit 5000 -> 1000 (bukan error), semua 250 dalam 1 halaman.
  wsF.send(JSON.stringify({ type: "replay", project: REF, table: "bulk", since: 0, limit: 5000 }));
  check(
    "M8 limit=5000 di-clamp ke 1000: 250 pesan 1 halaman, has_more=false",
    await waitFor(() => {
      const r = lastReplayF((m) => m.limit === 1000);
      return !!r && r.messages.length === 250 && r.has_more === false;
    }, 5000),
    JSON.stringify(lastReplayF((m) => m.limit === 1000))?.slice(0, 200),
  );
  // limit kecil dihormati: 50 per halaman.
  wsF.send(JSON.stringify({ type: "replay", project: REF, table: "bulk", since: 0, limit: 50 }));
  check(
    "M8 limit=50 -> 50 pesan, has_more, next_since = seq ke-50",
    await waitFor(() => {
      const r = lastReplayF((m) => m.limit === 50);
      return !!r && r.messages.length === 50 && r.has_more === true && r.next_since === r.messages[49].seq;
    }, 5000),
  );
  try {
    wsF.close();
  } catch {}

  // SDK mengikuti paginasi sendiri: 1 baris live, lalu 150 baris
  // ditulis selagi B mati — saat reconnect SDK harus menerima ke-150
  // itu lengkap (2 halaman server) masing-masing tepat 1x.
  console.log("\n== M8b. SDK mengikuti paginasi replay saat reconnect ==");
  const fbBulk = createClient(BASE_B, REF, APIKEY);
  const sdkBulkSeen = [];
  let sdkBulkStatus = null;
  const chBulk = fbBulk
    .channel("bulk", { reconnectBaseDelayMs: 200, reconnectMaxDelayMs: 2000 })
    .on("*", (p) => sdkBulkSeen.push(p.row?.id))
    .onStatus((s) => {
      sdkBulkStatus = s;
    });
  chBulk.subscribe();
  check("M8b SDK bulk SUBSCRIBED", await waitFor(() => sdkBulkStatus === "SUBSCRIBED", 10000), `status=${sdkBulkStatus}`);
  const liveBulk = await api(BASE_B, `/api/v1/${REF}/tables/bulk`, {
    method: "POST",
    apiKey: APIKEY,
    body: { title: "sdk-live" },
  });
  check("M8b SDK terima 1 baris live", await waitFor(() => sdkBulkSeen.includes(liveBulk.data?.id), 5000));
  await stopServer("B");
  await sleep(1000);
  const N_MISSED = 150;
  const missedIds = [];
  let missedOk = true;
  for (let base = 0; base < N_MISSED; base += 25) {
    const idxs = [];
    for (let i = base; i < Math.min(base + 25, N_MISSED); i++) idxs.push(i);
    const res = await Promise.all(
      idxs.map((i) =>
        api(BASE_A, `/api/v1/${REF}/tables/bulk`, {
          method: "POST",
          apiKey: APIKEY,
          body: { title: `missed-${i}` },
        }),
      ),
    );
    for (const r of res) {
      if (r.status !== 201 || !r.data?.id) missedOk = false;
      missedIds.push(r.data?.id);
    }
  }
  check("M8b 150 baris ditulis via A selagi B mati", missedOk && missedIds.filter(Boolean).length === N_MISSED);
  await startServer("B");
  const gotAllMissed = await waitFor(
    () => missedIds.every((id) => sdkBulkSeen.includes(id)),
    30000,
  );
  check("M8b SDK terima ke-150 baris tertinggal setelah reconnect", gotAllMissed, `diterima ${sdkBulkSeen.filter((id) => missedIds.includes(id)).length}/150`);
  const countMissed = (id) => sdkBulkSeen.filter((x) => x === id).length;
  check(
    "M8b tanpa duplikat: tiap baris tertinggal tepat 1x",
    missedIds.every((id) => countMissed(id) === 1),
    `duplikat: ${missedIds.filter((id) => countMissed(id) !== 1).slice(0, 3)}`,
  );
  check("M8b SDK status kembali SUBSCRIBED", sdkBulkStatus === "SUBSCRIBED", `status=${sdkBulkStatus}`);
  chBulk.unsubscribe();

  // ==== R: regresi realtime Fase 2 melawan instance B ====
  console.log("\n== R. Regresi realtime Fase 2 (test-p2-rest-ws.mjs, via B) ==");
  try {
    execSync("node test-p2-rest-ws.mjs", {
      cwd: BACKEND,
      stdio: "inherit",
      env: {
        ...process.env,
        BASE: BASE_B,
        WS_URL: WS_B,
        REF,
        APIKEY,
        CONSOLE_TOKEN: consoleToken,
        DATABASE_URL: DB_URL,
      },
    });
    check("R test-p2-rest-ws.mjs lolos", true);
  } catch {
    check("R test-p2-rest-ws.mjs lolos", false, "lihat output di atas");
  }

  // ---- cleanup: hapus project uji ----
  const del = await api(BASE_B, `/projects/${REF}`, { method: "DELETE", token: consoleToken });
  check("cleanup hapus project", del.status === 204, `HTTP ${del.status}`);

  console.log(`\nP3-REALTIME: ${failures === 0 ? "SEMUA LOLOS" : failures + " GAGAL"}`);
  return failures;
}

main()
  .then(async (f) => {
    for (const which of [...servers.keys()]) {
      try {
        await stopServer(which);
      } catch {}
    }
    process.exit(f === 0 ? 0 : 1);
  })
  .catch(async (err) => {
    console.error("P3 FATAL:", err);
    for (const which of [...servers.keys()]) {
      try {
        const proc = servers.get(which);
        proc?.kill("SIGKILL");
      } catch {}
    }
    process.exit(1);
  });
