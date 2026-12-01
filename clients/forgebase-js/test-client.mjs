// Integration test for forgebase-js against a live backend.
// Usage: FORGEBASE_URL=http://localhost:3000 node test-client.mjs
// Requires: backend running + Postgres up. Builds the client first
// (run `npm run build` in this folder) or uses dist/ if present.
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createClient, createConsoleClient } from "./dist/index.js";

const BASE = process.env.FORGEBASE_URL || "http://localhost:3000";
let failures = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
  if (!cond) failures++;
}

if (!existsSync(new URL("./dist/index.js", import.meta.url))) {
  execSync("npm run build", { stdio: "inherit" });
}

const consoleEmail = `client-test-${Date.now()}@forgebase.local`;
const consolePassword = "ClientTest123";

// 1. Console signup via raw fetch (the client has no console-signup helper;
//    console signup is a one-time setup call, not an app-developer flow).
const signupRes = await fetch(`${BASE}/auth/signup`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: consoleEmail, password: consolePassword }),
});
const signup = await signupRes.json();
check("console signup", signupRes.ok && !!signup.token, signupRes.status);
const consoleToken = signup.token;

// 2. Console client: create a project.
const consoleClient = createConsoleClient(BASE, "unused", consoleToken);
const { data: proj, error: projErr } = await consoleClient.console.createProject("Client Test");
check("console createProject", !projErr && !!proj?.apiKey, projErr?.message || "");
const ref = proj.ref;
const apiKey = proj.apiKey;

// 3. App client: auth signup/login/me.
const fb = createClient(BASE, ref, apiKey);
const { data: sess, error: suErr } = await fb.auth.signUp({
  email: "user@example.com",
  password: "UserPass123",
});
check("auth.signUp returns session", !suErr && !!sess?.token, suErr?.message || "");
const { data: me, error: meErr } = await fb.auth.getUser();
check("auth.getUser", !meErr && me?.email === "user@example.com", meErr?.message || "");

// 4. Database: create table via the tables API, then CRUD via the client.
const tableRes = await fetch(`${BASE}/api/v1/${ref}/tables`, {
  method: "POST",
  headers: { Authorization: `Bearer ${consoleToken}`, "Content-Type": "application/json" },
  body: JSON.stringify({
    name: "todos",
    columns: [
      { name: "title", type: "text", nullable: false },
      { name: "done", type: "boolean", nullable: true },
    ],
  }),
});
check("create table via API", tableRes.ok, tableRes.status);
const { data: sqlRows, error: sqlErr } = await consoleClient.console.sql("SELECT 1 AS one", { projectRef: ref });
check("console sql SELECT", !sqlErr && sqlRows?.rows?.[0]?.one === 1, sqlErr?.message || "");
const { data: inserted, error: insErr } = await fb
  .from("todos")
  .insert({ title: "Buy milk", done: false });
check("db insert", !insErr && !!inserted?.id, insErr?.message || "");
const rowId = inserted.id;
const { data: listed, error: listErr } = await fb.from("todos").select().eq("done", false);
check("db select with filter", !listErr && listed.count === 1, listErr?.message || "");
const { error: updErr } = await fb.from("todos").update({ done: true }).eq("id", rowId);
check("db update", !updErr, updErr?.message || "");
const { data: one, error: oneErr } = await fb.from("todos").select().eq("id", rowId).single();
check("db single after update", !oneErr && one?.done === true, oneErr?.message || "");
const { error: delErr } = await fb.from("todos").delete().eq("id", rowId);
check("db delete", !delErr, delErr?.message || "");
const { data: empty } = await fb.from("todos").select();
check("db empty after delete", empty?.count === 0, `count=${empty?.count}`);

// 5. Storage: create bucket, upload, download, list, remove.
// The console client below is built with the real project ref so its
// project-scoped calls (createBucket) hit the right project.
const consoleFb = createConsoleClient(BASE, ref, consoleToken, apiKey);
const { error: bErr } = await consoleFb.storage.createBucket("docs", true);
check("storage createBucket", !bErr, bErr?.message || "");
const { error: upErr } = await fb.storage.from("docs").upload("hello.txt", "hello forgebase");
check("storage upload", !upErr, upErr?.message || "");
const { data: text, error: dlErr } = await fb.storage.from("docs").download("hello.txt");
check("storage download", !dlErr && text === "hello forgebase", dlErr?.message || String(text));
const { data: files } = await fb.storage.from("docs").list();
check("storage list", Array.isArray(files) && files.length === 1, JSON.stringify(files));
const { error: rmErr } = await fb.storage.from("docs").remove("hello.txt");
check("storage remove", !rmErr, rmErr?.message || "");

// 6. Edge function: deploy via console REST, invoke via the client.
const deployRes = await fetch(`${BASE}/functions/v1/${ref}`, {
  method: "POST",
  headers: { Authorization: `Bearer ${consoleToken}`, "Content-Type": "application/json" },
  body: JSON.stringify({ slug: "hello", code: 'return { hello: "world", got: input };' }),
});
check("deploy function", deployRes.ok, deployRes.status);
const { data: fnRes, error: fnErr } = await fb.functions.invoke("hello", { name: "client" });
check("functions.invoke", !fnErr && fnRes?.hello === "world", fnErr?.message || "");

// 7. Realtime: subscribe, insert a row, expect the INSERT event.
const realtimeOk = await new Promise((resolve) => {
  const timer = setTimeout(() => resolve(false), 10000);
  const ch = fb
    .channel("todos")
    .on("INSERT", (p) => {
      clearTimeout(timer);
      ch.unsubscribe();
      resolve(p.row?.title === "Realtime row");
    })
    .subscribe();
  setTimeout(async () => {
    await fb.from("todos").insert({ title: "Realtime row", done: false });
  }, 500);
});
check("realtime INSERT event", realtimeOk);

// 8. Auth error path: bad password must return an error, not throw.
const { error: badErr } = await fb.auth.signIn({ email: "user@example.com", password: "wrongpass" });
check("auth.signIn wrong password returns error", !!badErr, badErr?.message || "no error returned");

// 9. Console: list users + audit log.
const { data: users, error: usersErr } = await consoleClient.console.listUsers(ref);
check("console listUsers", !usersErr && users?.count === 1, usersErr?.message || "");
const { data: audit, error: auditErr } = await consoleClient.console.getAuditLog(ref);
check("console getAuditLog", !auditErr && Array.isArray(audit?.data), auditErr?.message || "");

// 10. Cleanup: delete the project, then the client must fail honestly.
const { error: delProjErr } = await consoleClient.console.deleteProject(ref);
check("console deleteProject", !delProjErr, delProjErr?.message || "");
const { error: goneErr } = await fb.from("todos").select();
check("client fails honestly after project delete", !!goneErr, goneErr?.message || "unexpected success");

console.log(failures === 0 ? "CLIENT TEST: ALL PASS" : `CLIENT TEST: ${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
