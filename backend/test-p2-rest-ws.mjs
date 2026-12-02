// ForgeBase Fase 2 item 10 — realtime E2E checks (dedup, subscribe filter,
// schema/apply trigger, big payload). Dipanggil dari test-p2-rest.sh.
// Env: BASE (http://127.0.0.1:3003), WS_URL (ws://127.0.0.1:3003/realtime/v1),
// REF, APIKEY, CONSOLE_TOKEN, DATABASE_URL (untuk cek pg_trigger via psql).
// Keluar 0 bila semua cek lolos, 1 bila ada yang gagal.
import WebSocket from "ws";
import { execSync } from "child_process";

const BASE = process.env.BASE || "http://127.0.0.1:3003";
const WS_URL = process.env.WS_URL || "ws://127.0.0.1:3003/realtime/v1";
const REF = process.env.REF;
const APIKEY = process.env.APIKEY;
const CONSOLE_TOKEN = process.env.CONSOLE_TOKEN;
if (!REF || !APIKEY || !CONSOLE_TOKEN) {
  console.error("REF, APIKEY, CONSOLE_TOKEN wajib diisi");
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
const changesFor = (msgs, table, id) =>
  msgs.filter(
    (m) => m.type === "change" && m.table === table && (!id || m.row?.id === id || m.old_row?.id === id),
  );

async function main() {
  // ---- Setup: tabel signals (untuk filter) ----
  let r = await api(`/api/v1/${REF}/tables`, {
    method: "POST",
    token: CONSOLE_TOKEN,
    body: {
      name: "signals",
      columns: [
        { name: "status", type: "text", nullable: false },
        { name: "score", type: "integer", nullable: false },
      ],
    },
  });
  check("setup tabel signals", r.status === 201, `HTTP ${r.status}`);

  // ==== D1: tulis 1 baris -> tepat 1 event (bukan 2) ====
  {
    const ws = await connectWs();
    const msgs = collect(ws);
    ws.send(JSON.stringify({ type: "subscribe", project: REF, table: "books", token: APIKEY }));
    check("D1 subscribe ack", await waitFor(() => msgs.some((m) => m.type === "subscribed"), 3000));
    const ins = await api(`/api/v1/${REF}/tables/books`, {
      method: "POST",
      apiKey: APIKEY,
      body: { title: "Dedup Row", word_count: 42, author_id: null },
    });
    check("D1 insert ok", ins.status === 201, `HTTP ${ins.status}`);
    const id = ins.data?.id;
    await sleep(2500);
    const evs = changesFor(msgs, "books", id).filter((m) => m.event === "INSERT");
    check("D1 tepat 1 event INSERT (dedup)", evs.length === 1, `diterima ${evs.length}x`);

    // ==== D2: PATCH -> tepat 1 event UPDATE ====
    const upd = await api(`/api/v1/${REF}/tables/books?id=eq.${id}`, {
      method: "PATCH",
      apiKey: APIKEY,
      body: { word_count: 43 },
    });
    check("D2 patch ok", Array.isArray(upd.data) && upd.data.length === 1, `HTTP ${upd.status}`);
    await sleep(2500);
    const uevs = changesFor(msgs, "books", id).filter((m) => m.event === "UPDATE");
    check("D2 tepat 1 event UPDATE (dedup)", uevs.length === 1, `diterima ${uevs.length}x`);
    ws.close();
  }

  // ==== F1: filter objek {status eq active} ====
  {
    const ws = await connectWs();
    const msgs = collect(ws);
    ws.send(
      JSON.stringify({
        type: "subscribe",
        project: REF,
        table: "signals",
        token: APIKEY,
        filter: { column: "status", op: "eq", value: "active" },
      }),
    );
    check(
      "F1 subscribe ack + filter digema",
      await waitFor(
        () =>
          msgs.some(
            (m) =>
              m.type === "subscribed" &&
              Array.isArray(m.filter) &&
              m.filter[0]?.column === "status",
          ),
        3000,
      ),
    );
    const a = await api(`/api/v1/${REF}/tables/signals`, {
      method: "POST",
      apiKey: APIKEY,
      body: { status: "active", score: 7 },
    });
    const b = await api(`/api/v1/${REF}/tables/signals`, {
      method: "POST",
      apiKey: APIKEY,
      body: { status: "idle", score: 7 },
    });
    check("F1 seed 2 baris", a.status === 201 && b.status === 201);
    await sleep(2500);
    const evs = changesFor(msgs, "signals");
    check(
      "F1 hanya baris cocok yang diteruskan",
      evs.length === 1 && evs[0].row?.id === a.data?.id,
      `diterima ${evs.length}x (id cocok: ${evs[0]?.row?.id === a.data?.id})`,
    );
    ws.close();
  }

  // ==== F2: filter string "score=in.(10,20)" ====
  {
    const ws = await connectWs();
    const msgs = collect(ws);
    ws.send(
      JSON.stringify({
        type: "subscribe",
        project: REF,
        table: "signals",
        token: APIKEY,
        filter: "score=in.(10,20)",
      }),
    );
    check("F2 subscribe ack", await waitFor(() => msgs.some((m) => m.type === "subscribed"), 3000));
    const a = await api(`/api/v1/${REF}/tables/signals`, {
      method: "POST",
      apiKey: APIKEY,
      body: { status: "active", score: 10 },
    });
    const b = await api(`/api/v1/${REF}/tables/signals`, {
      method: "POST",
      apiKey: APIKEY,
      body: { status: "active", score: 30 },
    });
    check("F2 seed 2 baris", a.status === 201 && b.status === 201);
    await sleep(2500);
    const evs = changesFor(msgs, "signals");
    check(
      "F2 filter in. hanya meneruskan skor 10",
      evs.length === 1 && evs[0].row?.id === a.data?.id,
      `diterima ${evs.length}x`,
    );
    ws.close();
  }

  // ==== F3: filter kolom tak dikenal -> error, tidak subscribed ====
  {
    const ws = await connectWs();
    const msgs = collect(ws);
    ws.send(
      JSON.stringify({
        type: "subscribe",
        project: REF,
        table: "signals",
        token: APIKEY,
        filter: { column: "tidak_ada", op: "eq", value: "x" },
      }),
    );
    check(
      "F3 filter invalid ditolak",
      await waitFor(
        () => msgs.some((m) => m.type === "error" && /unknown filter column/.test(m.error)),
        3000,
      ),
      JSON.stringify(msgs),
    );
    check("F3 tidak ada ack subscribed", !msgs.some((m) => m.type === "subscribed"));
    ws.close();
  }

  // ==== T1: tabel via schema/apply punya trigger + event jalan ====
  {
    r = await api(`/api/v1/${REF}/schema/apply`, {
      method: "POST",
      token: CONSOLE_TOKEN,
      body: {
        sql: "CREATE TABLE via_apply (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), label text);",
      },
    });
    check("T1 schema/apply ok", r.status === 200, `HTTP ${r.status} ${JSON.stringify(r.data)}`);
    check(
      "T1 triggers_created berisi fb_notify_via_apply",
      Array.isArray(r.data?.triggers_created) && r.data.triggers_created.includes("fb_notify_via_apply"),
      JSON.stringify(r.data?.triggers_created),
    );
    const trigCount = execSync(
      `psql "${process.env.DATABASE_URL}" -t -A -c "SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='p_${REF}' AND c.relname='via_apply' AND t.tgname='fb_notify_via_apply'"`,
      { encoding: "utf8" },
    ).trim();
    check("T1 trigger ada di pg_trigger", trigCount === "1", `count=${trigCount}`);
    const ws = await connectWs();
    const msgs = collect(ws);
    ws.send(JSON.stringify({ type: "subscribe", project: REF, table: "via_apply", token: APIKEY }));
    check("T1 subscribe ack", await waitFor(() => msgs.some((m) => m.type === "subscribed"), 3000));
    const ins = await api(`/api/v1/${REF}/tables/via_apply`, {
      method: "POST",
      apiKey: APIKEY,
      body: { label: "dari apply" },
    });
    check("T1 insert ok", ins.status === 201, `HTTP ${ins.status}`);
    await sleep(2500);
    const evs = changesFor(msgs, "via_apply", ins.data?.id).filter((m) => m.event === "INSERT");
    check("T1 tepat 1 event dari tabel schema/apply", evs.length === 1, `diterima ${evs.length}x`);
    ws.close();
  }

  // ==== T2: payload besar (>7 KB) tidak hilang ====
  {
    const big = "x".repeat(9000);
    const ws = await connectWs();
    const msgs = collect(ws);
    ws.send(JSON.stringify({ type: "subscribe", project: REF, table: "books", token: APIKEY }));
    check("T2 subscribe ack", await waitFor(() => msgs.some((m) => m.type === "subscribed"), 3000));
    const ins = await api(`/api/v1/${REF}/tables/books`, {
      method: "POST",
      apiKey: APIKEY,
      body: { title: "Big Row", word_count: 1, note: big },
    });
    check("T2 insert big ok", ins.status === 201, `HTTP ${ins.status}`);
    const id = ins.data?.id;
    await sleep(2500);
    const evs = changesFor(msgs, "books", id).filter((m) => m.event === "INSERT");
    check("T2 tepat 1 event INSERT big", evs.length === 1, `diterima ${evs.length}x`);
    check(
      "T2 event membawa row penuh (refetch server)",
      evs.length === 1 && evs[0].row?.note?.length === 9000 && evs[0].truncated === false,
      `note.length=${evs[0]?.row?.note?.length}, truncated=${evs[0]?.truncated}`,
    );
    // Hapus baris besar: DELETE tidak bisa di-refetch -> truncated:true + id saja.
    const del = await api(`/api/v1/${REF}/tables/books?id=eq.${id}`, {
      method: "DELETE",
      apiKey: APIKEY,
    });
    check("T2 delete big ok", del.data?.deleted === 1, JSON.stringify(del.data));
    await sleep(2500);
    const devs = msgs.filter(
      (m) => m.type === "change" && m.table === "books" && m.event === "DELETE" && m.old_row?.id === id,
    );
    check("T2 tepat 1 event DELETE big", devs.length === 1, `diterima ${devs.length}x`);
    check(
      "T2 DELETE big jujur truncated + id saja",
      devs.length === 1 && devs[0].truncated === true && devs[0].old_row?.id === id && Object.keys(devs[0].old_row).length === 1,
      `truncated=${devs[0]?.truncated}, old_row keys=${devs[0] ? Object.keys(devs[0].old_row).join(",") : "-"}`,
    );
    // GET ulang memastikan data besar memang tersimpan penuh di DB.
    const get = await api(`/api/v1/${REF}/tables/books?title=eq.Big%20Row`, { apiKey: APIKEY });
    check("T2 baris besar sudah terhapus (GET 0)", get.data?.count === 0, `count=${get.data?.count}`);
    ws.close();
  }

  console.log(`\nWS: ${failures === 0 ? "SEMUA LOLOS" : failures + " GAGAL"}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("WS FATAL:", err);
  process.exit(1);
});
