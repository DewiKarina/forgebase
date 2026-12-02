// ForgeBase Fase 2 item 15 — E2E test: rpc() di SDK JS.
// Melawan backend lokal sungguhan (bukan mock): Postgres lokal +
// backend di :3007 (lihat README di bawah untuk cara menjalankan).
// Setup (console signup, project, tabel, seed, RPC) dilakukan lewat
// HTTP mentah, lalu SEMUA pemanggilan RPC diuji lewat SDK — dan hasil
// SDK dibandingkan dengan panggilan curl langsung (fetch mentah) yang
// sama, supaya terbukti SDK tidak mengubah hasil backend.
//
// Usage (dari clients/forgebase-js/):
//   npm run build   # atau: npx -p typescript@5.7.2 tsc -p tsconfig.json
//   BASE=http://127.0.0.1:3007 node test-p2-rpc.mjs
// Keluar 0 bila semua cek lolos, 1 bila ada yang gagal.
import { existsSync, statSync } from "node:fs";
import { execSync } from "node:child_process";

const BASE = process.env.BASE || "http://127.0.0.1:3007";

// Rebuild dist when missing OR stale (src newer than dist) — a stale
// dist silently hides new SDK methods (e.g. rpc()) behind "not a function".
const distPath = new URL("./dist/index.js", import.meta.url);
const srcPath = new URL("./src/index.ts", import.meta.url);
if (
  !existsSync(distPath) ||
  statSync(srcPath).mtimeMs > statSync(distPath).mtimeMs
) {
  execSync("npx -y -p typescript@5.7.2 tsc -p tsconfig.json", { stdio: "inherit" });
}
const { createClient } = await import("./dist/index.js");

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
  if (cond) pass++;
  else fail++;
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- raw HTTP helper (curl-equivalent) ----
async function raw(method, path, { token, apiKey, body } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (apiKey) headers.apikey = apiKey;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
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

// ---- setup ----
const stamp = Date.now();
const email = `p2rpc-${stamp}@forgebase.local`;
const signup = await raw("POST", "/auth/signup", {
  body: { email, password: "P2RpcPass12345" },
});
check("setup: console signup", signup.status === 201 || signup.status === 200, `status=${signup.status}`);
const consoleToken = signup.data.token;
const proj = await raw("POST", "/projects", {
  token: consoleToken,
  body: { name: "P2 RPC SDK" },
});
check("setup: project dibuat", !!proj.data?.ref, `ref=${proj.data?.ref}`);
const ref = proj.data.ref;
const apiKey = proj.data.apiKey; // service key
const anonKey = proj.data.anonKey;

const mkTable = async (name, columns) =>
  raw("POST", `/api/v1/${ref}/tables`, {
    token: consoleToken,
    body: { name, columns },
  });
check(
  "setup: tabel chapters",
  (await mkTable("chapters", [
    { name: "title", type: "text", nullable: false },
    { name: "word_count", type: "integer", nullable: false },
  ])).status === 201,
);
check(
  "setup: tabel missions",
  (await mkTable("missions", [
    { name: "name", type: "text", nullable: false },
    { name: "claimed", type: "boolean", nullable: false },
    { name: "reward", type: "integer", nullable: false },
  ])).status === 201,
);
for (const row of [
  { title: "Bab 1", word_count: 1200 },
  { title: "Bab 2", word_count: 800 },
  { title: "Bab 1", word_count: 500 },
]) {
  await raw("POST", `/api/v1/${ref}/tables/chapters`, { apiKey, body: row });
}
for (const row of [
  { name: "read", claimed: false, reward: 2 },
  { name: "checkin", claimed: true, reward: 1 },
]) {
  await raw("POST", `/api/v1/${ref}/tables/missions`, { apiKey, body: row });
}

const mkRpc = async (name, args, returns, body, extra = {}) =>
  raw("POST", `/api/v1/${ref}/rpc`, {
    token: consoleToken,
    body: { name, args, returns, language: "sql", body, ...extra },
  });
check(
  "setup: RPC add_numbers (skalar, 2 arg)",
  (await mkRpc("add_numbers", [
    { name: "a", type: "integer" },
    { name: "b", type: "integer" },
  ], "integer", "SELECT a + b")).status === 201,
);
check(
  "setup: RPC greet (skalar text, 1 arg)",
  (await mkRpc("greet", [{ name: "name", type: "text" }], "text", "SELECT 'halo ' || name")).status === 201,
);
check(
  "setup: RPC chapter_word_counts (RETURNS TABLE)",
  (await mkRpc(
    "chapter_word_counts",
    [],
    { table: [{ name: "chapter_title", type: "text" }, { name: "total_words", type: "bigint" }] },
    "SELECT title, sum(word_count)::bigint FROM chapters GROUP BY title ORDER BY title",
  )).status === 201,
);
check(
  "setup: RPC word_counts_setof (SETOF integer)",
  (await mkRpc("word_counts_setof", [], { setof: "integer" }, "SELECT word_count FROM chapters ORDER BY word_count"))
    .status === 201,
);
check(
  "setup: RPC get_mission_status (hanya authenticated)",
  (await mkRpc(
    "get_mission_status",
    [],
    { table: [{ name: "mission", type: "text" }, { name: "done", type: "boolean" }, { name: "reward", type: "integer" }] },
    "SELECT name, claimed, reward FROM missions ORDER BY name",
    { allowed_roles: ["authenticated"] },
  )).status === 201,
);
check(
  "setup: RPC noop (void)",
  (await mkRpc("noop", [], "void", "SELECT NULL")).status === 201,
);

// ---- SDK clients ----
const anon = createClient(BASE, ref, anonKey); // anon key
const svc = createClient(BASE, ref, apiKey); // service key

// ---- 1. skalar dengan argumen ----
{
  const { data, error } = await anon.rpc("add_numbers", { a: 2, b: 3 });
  check("JS anon add_numbers(2,3) = 5", error === null && data === 5, JSON.stringify({ data, error }));
  const curl = await raw("POST", `/api/v1/${ref}/rpc/add_numbers`, {
    apiKey: anonKey,
    body: { args: { a: 2, b: 3 } },
  });
  check(
    "JS add_numbers cocok dengan curl",
    curl.status === 200 && curl.data.data[0].add_numbers === data,
    `curl=${JSON.stringify(curl.data)}`,
  );
}
{
  const { data, error } = await anon.rpc("greet", { name: "Fikri" });
  check("JS anon greet('Fikri') = 'halo Fikri'", error === null && data === "halo Fikri", JSON.stringify({ data, error }));
}

// ---- 2. RETURNS TABLE ----
{
  const { data, error } = await anon.rpc("chapter_word_counts");
  check(
    "JS anon chapter_word_counts = 2 baris (Bab 1=1700, Bab 2=800)",
    error === null &&
      Array.isArray(data) &&
      data.length === 2 &&
      data[0].chapter_title === "Bab 1" &&
      data[0].total_words === "1700" &&
      data[1].total_words === "800",
    JSON.stringify({ data, error }),
  );
  const curl = await raw("POST", `/api/v1/${ref}/rpc/chapter_word_counts`, {
    apiKey: anonKey,
    body: { args: {} },
  });
  check("JS chapter_word_counts cocok dengan curl", curl.status === 200 && eq(curl.data.data, data));
}

// ---- 3. SETOF skalar satu kolom -> array nilai ----
{
  const { data, error } = await anon.rpc("word_counts_setof");
  check("JS anon word_counts_setof = [500,800,1200]", error === null && eq(data, [500, 800, 1200]), JSON.stringify({ data, error }));
}

// ---- 4. void ----
{
  const { data, error } = await anon.rpc("noop");
  check("JS anon noop (void) = null tanpa error", error === null && data === null, JSON.stringify({ data, error }));
}

// ---- 5. error diteruskan, bukan crash ----
{
  const { data, error } = await anon.rpc("get_mission_status");
  check(
    "JS anon get_mission_status -> 403 diteruskan",
    data === null && error !== null && error.status === 403,
    JSON.stringify(error),
  );
}
{
  const { data, error } = await anon.rpc("tidak_ada_fungsi");
  check(
    "JS anon fungsi tak ada -> 404 diteruskan",
    data === null && error !== null && error.status === 404,
    JSON.stringify(error),
  );
}
{
  const { data, error } = await anon.rpc("add_numbers", { a: 2 });
  check(
    "JS anon add_numbers arg kurang -> 400 diteruskan",
    data === null && error !== null && error.status === 400 && /missing argument/.test(error.message),
    JSON.stringify(error),
  );
}
{
  const { data, error } = await anon.rpc("add_numbers", { a: 2, b: 3, c: 9 });
  check(
    "JS anon add_numbers arg tak dikenal -> 400 diteruskan",
    data === null && error !== null && error.status === 400 && /unknown argument/.test(error.message),
    JSON.stringify(error),
  );
}

// ---- 6. service key bypass otorisasi ----
{
  const { data, error } = await svc.rpc("get_mission_status");
  check(
    "JS service get_mission_status = 2 baris",
    error === null &&
      Array.isArray(data) &&
      data.length === 2 &&
      data[0].mission === "checkin" &&
      data[0].done === true &&
      data[1].mission === "read",
    JSON.stringify({ data, error }),
  );
}

// ---- 7. authenticated (end-user login lewat SDK) ----
{
  const su = await anon.auth.signUp({ email: `p2rpc-user-${stamp}@forgebase.local`, password: "UserPass12345" });
  check("JS signup end-user lewat SDK", su.error === null && !!su.data?.token, JSON.stringify(su.error));
  // klien `anon` sekarang punya sesi user -> rpc memakai Bearer user JWT
  const { data, error } = await anon.rpc("get_mission_status");
  check(
    "JS authenticated get_mission_status = 2 baris",
    error === null && Array.isArray(data) && data.length === 2,
    JSON.stringify({ data, error }),
  );
  const { data: sum, error: err2 } = await anon.rpc("add_numbers", { a: 10, b: 20 });
  check("JS authenticated add_numbers(10,20) = 30", err2 === null && sum === 30, JSON.stringify({ sum, error: err2 }));
}

console.log(`\nHASIL JS: PASS=${pass} FAIL=${fail}`);
process.exit(fail === 0 ? 0 : 1);
