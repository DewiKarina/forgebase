// ForgeBase Fase 2 — tes integrasi (bagian E): filter subscribe lewat SDK JS.
// Setup (console signup, project, tabel, policy anon-select ALLOW) lewat
// HTTP mentah, lalu subscribe LEWAT SDK dengan filter title=eq.match:
// hanya baris yang cocok boleh sampai sebagai change event.
// Usage (dari backend/): BASE=http://127.0.0.1:3100 node test-p2-integration-sdk.mjs
// Keluar 0 bila semua cek lolos, 1 bila ada yang gagal.
import { existsSync, statSync } from "node:fs";
import { execSync } from "node:child_process";

const BASE = process.env.BASE || "http://127.0.0.1:3100";
const SDK_DIR = new URL("../clients/forgebase-js/", import.meta.url).pathname;

// Rebuild dist bila src lebih baru (dist basi menyembunyikan method baru).
const distPath = `${SDK_DIR}dist/index.js`;
const srcPath = `${SDK_DIR}src/index.ts`;
if (!existsSync(distPath) || statSync(srcPath).mtimeMs > statSync(distPath).mtimeMs) {
  execSync("npx -y -p typescript@5.7.2 tsc -p tsconfig.json", { cwd: SDK_DIR, stdio: "inherit" });
}
const { createClient } = await import(distPath);

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
  if (cond) pass++;
  else fail++;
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- setup ---
const email = `p2int-sdk-${Date.now()}@forgebase.local`;
const { data: signup } = await api("/auth/signup", {
  method: "POST",
  body: { email, password: "P2IntSdk123456" },
});
check("console signup", !!signup?.token);
const consoleToken = signup.token;
const { data: proj } = await api("/projects", {
  method: "POST",
  token: consoleToken,
  body: { name: "P2 Integration SDK" },
});
check("project dibuat", !!proj?.ref);
const { ref, apiKey, anonKey } = proj;
const { status: tableStatus } = await api(`/api/v1/${ref}/tables`, {
  method: "POST",
  token: consoleToken,
  body: {
    name: "sdk_filter",
    columns: [
      { name: "title", type: "text", nullable: false },
      { name: "score", type: "integer", nullable: true },
    ],
  },
});
check("tabel sdk_filter dibuat", tableStatus === 201, `HTTP ${tableStatus}`);
const { status: polStatus } = await api(`/api/v1/${ref}/tables/sdk_filter/policies`, {
  method: "POST",
  token: consoleToken,
  body: { role: "anon", operation: "select", allowed: true },
});
check("policy anon-select ALLOW", polStatus === 201, `HTTP ${polStatus}`);

// --- subscribe lewat SDK dengan filter ---
const fb = createClient(BASE, ref, anonKey);
const received = [];
const ch = fb
  .channel("sdk_filter")
  .on("INSERT", (p) => received.push(p?.row?.title));
await new Promise((resolve) => {
  ch.subscribe((status) => {
    if (status === "SUBSCRIBED") resolve();
  }, { column: "title", op: "eq", value: "match" });
  setTimeout(resolve, 5000);
});
check("SDK subscribe SUBSCRIBED", received.length === 0, "belum ada change");

// --- insert 1 baris cocok + 1 tidak cocok (lewat REST, api key) ---
await api(`/api/v1/${ref}/tables/sdk_filter`, {
  method: "POST",
  apiKey,
  body: { title: "match", score: 10 },
});
await api(`/api/v1/${ref}/tables/sdk_filter`, {
  method: "POST",
  apiKey,
  body: { title: "other", score: 20 },
});
await sleep(1500);
check(
  "hanya baris filter-match yang sampai",
  received.length === 1 && received[0] === "match",
  `diterima: ${JSON.stringify(received)}`,
);
ch.unsubscribe();

// --- cleanup ---
const { status: delStatus } = await api(`/projects/${ref}`, { method: "DELETE", token: consoleToken });
check("cleanup delete project", delStatus === 204, `HTTP ${delStatus}`);

console.log(`\nHASIL SDK-FILTER: PASS=${pass} FAIL=${fail}`);
process.exit(fail === 0 ? 0 : 1);
