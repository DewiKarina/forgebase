#!/usr/bin/env node
/**
 * forgebase CLI — login, projects, SQL, tables, functions, users.
 * Dependency-free: Node built-ins only (fetch, fs, os, readline).
 *
 *   forgebase login --url http://localhost:3000 --email you@example.com
 *   forgebase projects list
 *   forgebase projects create "My App"
 *   forgebase sql --project my-app --query "SELECT * FROM todos"
 *   forgebase tables list --project my-app
 *   forgebase functions deploy --project my-app --slug hello --file ./hello.js
 *   forgebase functions invoke --project my-app --slug hello --input '{"name":"Forge"}'
 *   forgebase users list --project my-app
 *   forgebase logout
 *
 * Login stores the URL + console JWT + refresh token in ~/.forgebaserc
 * (mode 0600). The access token lives 15 minutes; the CLI refreshes it
 * automatically with the stored refresh token when it expires.
 */
import { readFileSync, writeFileSync, unlinkSync, existsSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const RC = join(homedir(), ".forgebaserc");
const VERSION = "0.1.0";

function loadRc() {
  try {
    return JSON.parse(readFileSync(RC, "utf8"));
  } catch {
    return null;
  }
}
function saveRc(rc) {
  writeFileSync(RC, JSON.stringify(rc, null, 2));
  chmodSync(RC, 0o600);
}
function die(msg) {
  console.error(`error: ${msg}`);
  process.exit(1);
}
function out(obj) {
  console.log(JSON.stringify(obj, null, 2));
}

/** Parse `--flag value` / `--flag=value` / positional args. */
function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        flags[a.slice(2)] = argv[++i];
      } else {
        flags[a.slice(2)] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

function prompt(question, hidden = false) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      // Non-interactive stdin (pipe / heredoc / file): read the first
      // line. The old readline-based version lost a race here — stdin
      // EOF fired "close" before the line was delivered, so piped
      // answers always resolved to "" and `projects delete` could
      // never be confirmed from a script.
      process.stdout.write(question);
      let buf = "";
      const cleanup = () => {
        process.stdin.off("data", onData);
        process.stdin.off("end", onEnd);
      };
      const onData = (chunk) => {
        buf += chunk;
        const nl = buf.indexOf("\n");
        if (nl !== -1) {
          cleanup();
          resolve(buf.slice(0, nl).trim());
        }
      };
      const onEnd = () => {
        cleanup();
        resolve(buf.trim());
      };
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", onData);
      process.stdin.on("end", onEnd);
      return;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    if (hidden) {
      // No echo for passwords: read a line with stdout muted.
      const stdin = process.stdin;
      stdin.setRawMode(true);
      let buf = "";
      process.stdout.write(question);
      stdin.on("data", (ch) => {
        const s = ch.toString("utf8");
        if (s === "\n" || s === "\r") {
          stdin.setRawMode(false);
          process.stdout.write("\n");
          rl.close();
          resolve(buf);
        } else if (s === "\u0003") {
          process.exit(1);
        } else if (s === "\u007f") {
          buf = buf.slice(0, -1);
        } else {
          buf += s;
        }
      });
      return;
    }
    rl.question(question, (ans) => {
      rl.close();
      resolve(ans);
    });
  });
}

async function api(path, { method = "GET", body, token } = {}) {
  const rc = loadRc();
  if (!rc?.url) die("not logged in — run `forgebase login` first");
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers["Authorization"] = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(`${rc.url.replace(/\/$/, "")}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    die(`cannot reach ${rc.url}: ${err.message}`);
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

/** Console token, refreshed automatically when expired. */
async function consoleToken() {
  const rc = loadRc();
  if (!rc?.token) die("not logged in — run `forgebase login` first");
  // A cheap probe: list projects. 401 means the access token expired.
  const probe = await api("/projects", { token: rc.token });
  if (probe.status !== 401) return rc.token;
  if (!rc.refreshToken) die("session expired — run `forgebase login` again");
  const res = await api("/auth/refresh", {
    method: "POST",
    body: { refreshToken: rc.refreshToken },
  });
  if (res.status !== 200 || !res.data?.token) {
    die("session expired — run `forgebase login` again");
  }
  rc.token = res.data.token;
  if (res.data.refreshToken) rc.refreshToken = res.data.refreshToken;
  saveRc(rc);
  return rc.token;
}

async function requireProject(flags) {
  const ref = flags.project || flags.p;
  if (!ref) die("missing --project <ref>");
  return ref;
}

const HELP = `forgebase ${VERSION} — command-line client for ForgeBase

Usage: forgebase <command> [args] [--flags]

  login [--url URL] [--email EMAIL]      Log in as a console user (prompts for anything missing)
  logout                                 Forget the saved session
  projects list                          List projects
  projects create <name>                 Create a project (prints ref + keys)
  projects delete <ref>                  Delete a project (asks for confirmation)
  projects keys <ref>                    Show a project's API keys
  sql --project <ref> --query <sql> [--allow-write]
                                         Run SQL as a console user
  tables list --project <ref>            List tables of a project
  tables rows --project <ref> --table <name> [--limit N]
                                         List rows of a table
  functions deploy --project <ref> --slug <slug> --file <code.js>
                                         Deploy (upsert) an edge function
  functions list --project <ref>         List deployed functions
  functions invoke --project <ref> --slug <slug> [--input <json>]
                                         Invoke a function (needs the project API key)
  users list --project <ref>             List end users of a project
  backup export --project <ref> --file <export.json>
                                         Export a whole project (schema + data + storage) to a JSON file
  backup import --project <ref> --file <export.json>
                                         Restore an export into an empty project
  backup import --create <name> --file <export.json>
                                         Create a project and restore an export into it
  version                                Print the CLI version
  help                                   Show this help
`;

async function main() {
  // NOTE: do not destructure a `sub` here — commands like `login` and
  // `sql` take `--flags` first, and treating the first flag as a
  // subcommand made `login` prompt for the URL forever (it hung).
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(HELP);
    return;
  }
  if (cmd === "version" || cmd === "--version" || cmd === "-v") {
    console.log(`forgebase ${VERSION}`);
    return;
  }

  if (cmd === "login") {
    const { flags } = parseArgs(args);
    const url = flags.url || (await prompt("ForgeBase URL: "));
    const email = flags.email || (await prompt("Email: "));
    const password = flags.password || (await prompt("Password: ", true));
    if (!url || !email || !password) die("url, email and password are required");
    const base = url.replace(/\/$/, "");
    let res;
    try {
      res = await fetch(`${base}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
    } catch (err) {
      die(`cannot reach ${base}: ${err.message}`);
    }
    if (!res.ok) {
      const body = await res.text();
      die(`login failed (HTTP ${res.status}): ${body}`);
    }
    const data = await res.json();
    saveRc({ url: base, token: data.token, refreshToken: data.refreshToken, email });
    console.log(`logged in as ${email} at ${base}`);
    return;
  }

  if (cmd === "logout") {
    if (existsSync(RC)) unlinkSync(RC);
    console.log("logged out");
    return;
  }

  if (cmd === "projects") {
    const [sub, ...rest] = args;
    const token = await consoleToken();
    if (sub === "list") {
      const { status, data } = await api("/projects", { token });
      if (status !== 200) die(`HTTP ${status}: ${JSON.stringify(data)}`);
      out(data);
      return;
    }
    if (sub === "create") {
      const { positional } = parseArgs(rest);
      const name = positional.join(" ");
      if (!name) die("usage: forgebase projects create <name>");
      const { status, data } = await api("/projects", { method: "POST", token, body: { name } });
      if (status !== 201) die(`HTTP ${status}: ${JSON.stringify(data)}`);
      console.log(`created project ${data.ref}`);
      out({ ref: data.ref, apiKey: data.apiKey, anonKey: data.anonKey });
      return;
    }
    if (sub === "delete") {
      const { positional } = parseArgs(rest);
      const ref = positional[0];
      if (!ref) die("usage: forgebase projects delete <ref>");
      const yes = await prompt(`Delete project ${ref}? This cannot be undone. Type the ref to confirm: `);
      if (yes.trim() !== ref) die("aborted — confirmation did not match");
      const { status, data } = await api(`/projects/${encodeURIComponent(ref)}`, {
        method: "DELETE",
        token,
      });
      if (status !== 204) die(`HTTP ${status}: ${JSON.stringify(data)}`);
      console.log(`deleted project ${ref}`);
      return;
    }
    if (sub === "keys") {
      const { positional } = parseArgs(rest);
      const ref = positional[0];
      if (!ref) die("usage: forgebase projects keys <ref>");
      const { status, data } = await api(`/projects/${encodeURIComponent(ref)}/keys`, { token });
      if (status !== 200) die(`HTTP ${status}: ${JSON.stringify(data)}`);
      out(data);
      return;
    }
    die("unknown projects subcommand — see `forgebase help`");
  }

  if (cmd === "sql") {
    const { flags } = parseArgs(args);
    const ref = await requireProject(flags);
    const query = flags.query || flags.q;
    if (!query) die("usage: forgebase sql --project <ref> --query <sql>");
    const token = await consoleToken();
    const { status, data } = await api("/api/v1/sql", {
      method: "POST",
      token,
      body: { sql: query, allowWrite: flags["allow-write"] === true, projectRef: ref },
    });
    if (status !== 200) die(`HTTP ${status}: ${JSON.stringify(data)}`);
    out(data);
    return;
  }

  if (cmd === "tables") {
    const [sub, ...rest] = args;
    const token = await consoleToken();
    const { flags } = parseArgs(rest);
    const ref = await requireProject(flags);
    if (sub === "list") {
      const { status, data } = await api(`/api/v1/${encodeURIComponent(ref)}/tables`, { token });
      if (status !== 200) die(`HTTP ${status}: ${JSON.stringify(data)}`);
      out(data);
      return;
    }
    if (sub === "rows") {
      const table = flags.table;
      if (!table) die("usage: forgebase tables rows --project <ref> --table <name>");
      const limit = flags.limit || 20;
      const { status, data } = await api(
        `/api/v1/${encodeURIComponent(ref)}/tables/${encodeURIComponent(table)}?limit=${limit}`,
        { token },
      );
      if (status !== 200) die(`HTTP ${status}: ${JSON.stringify(data)}`);
      out(data);
      return;
    }
    die("unknown tables subcommand — see `forgebase help`");
  }

  if (cmd === "functions") {
    const [sub, ...rest] = args;
    const token = await consoleToken();
    const { flags } = parseArgs(rest);
    const ref = await requireProject(flags);
    if (sub === "list") {
      const { status, data } = await api(`/functions/v1/${encodeURIComponent(ref)}`, { token });
      if (status !== 200) die(`HTTP ${status}: ${JSON.stringify(data)}`);
      out(data);
      return;
    }
    if (sub === "deploy") {
      const slug = flags.slug;
      const file = flags.file;
      if (!slug || !file) die("usage: forgebase functions deploy --project <ref> --slug <slug> --file <code.js>");
      let code;
      try {
        code = readFileSync(file, "utf8");
      } catch {
        die(`cannot read ${file}`);
      }
      const { status, data } = await api(`/functions/v1/${encodeURIComponent(ref)}`, {
        method: "POST",
        token,
        body: { slug, code },
      });
      if (status !== 201) die(`HTTP ${status}: ${JSON.stringify(data)}`);
      console.log(`deployed function ${slug}`);
      out(data);
      return;
    }
    if (sub === "invoke") {
      const slug = flags.slug;
      if (!slug) die("usage: forgebase functions invoke --project <ref> --slug <slug> [--input <json>]");
      let input = {};
      if (flags.input) {
        try {
          input = JSON.parse(flags.input);
        } catch {
          die("--input must be valid JSON");
        }
      }
      const { status, data } = await api(
        `/projects/${encodeURIComponent(ref)}/keys`,
        { token },
      );
      if (status !== 200) die(`HTTP ${status}: ${JSON.stringify(data)}`);
      const apiKey = data.apiKey;
      const rc = loadRc();
      let res;
      try {
        res = await fetch(`${rc.url.replace(/\/$/, "")}/functions/v1/${encodeURIComponent(ref)}/${encodeURIComponent(slug)}`, {
          method: "POST",
          headers: { apikey: apiKey, "Content-Type": "application/json" },
          body: JSON.stringify(input),
        });
      } catch (err) {
        die(`cannot reach ${rc.url}: ${err.message}`);
      }
      const text = await res.text();
      if (!res.ok) die(`HTTP ${res.status}: ${text}`);
      try {
        out(JSON.parse(text));
      } catch {
        console.log(text);
      }
      return;
    }
    die("unknown functions subcommand — see `forgebase help`");
  }

  if (cmd === "backup") {
    const [sub, ...rest] = args;
    const token = await consoleToken();
    const { flags } = parseArgs(rest);
    if (sub === "export") {
      const ref = await requireProject(flags);
      const file = flags.file || flags.o;
      if (!file) die("usage: forgebase backup export --project <ref> --file <export.json>");
      const { status, data } = await api(`/api/v1/${encodeURIComponent(ref)}/export`, { token });
      if (status !== 200) die(`HTTP ${status}: ${JSON.stringify(data)}`);
      writeFileSync(file, JSON.stringify(data, null, 2));
      console.log(`exported project ${ref} to ${file}`);
      return;
    }
    if (sub === "import") {
      const file = flags.file;
      if (!file) die("usage: forgebase backup import [--project <ref> | --create <name>] --file <export.json>");
      let ref = flags.project || flags.p;
      if (flags.create && !ref) {
        const { status, data } = await api("/projects", { method: "POST", token, body: { name: flags.create } });
        if (status !== 201) die(`HTTP ${status}: ${JSON.stringify(data)}`);
        ref = data.ref;
        console.log(`created project ${ref}`);
      }
      if (!ref) die("usage: forgebase backup import [--project <ref> | --create <name>] --file <export.json>");
      let buf;
      try {
        buf = readFileSync(file);
      } catch {
        die(`cannot read ${file}`);
      }
      const rc = loadRc();
      const form = new FormData();
      form.append("backup", new Blob([buf], { type: "application/json" }), "backup.json");
      let res;
      try {
        res = await fetch(`${rc.url.replace(/\/$/, "")}/api/v1/${encodeURIComponent(ref)}/import`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: form,
        });
      } catch (err) {
        die(`cannot reach ${rc.url}: ${err.message}`);
      }
      const text = await res.text();
      if (!res.ok) die(`HTTP ${res.status}: ${text}`);
      try {
        out(JSON.parse(text));
      } catch {
        console.log(text);
      }
      return;
    }
    die("unknown backup subcommand — see `forgebase help`");
  }

  if (cmd === "users") {
    const [sub, ...rest] = args;
    const token = await consoleToken();
    const { flags } = parseArgs(rest);
    const ref = await requireProject(flags);
    if (sub === "list") {
      const { status, data } = await api(`/auth/${encodeURIComponent(ref)}/users`, { token });
      if (status !== 200) die(`HTTP ${status}: ${JSON.stringify(data)}`);
      out(data);
      return;
    }
    die("unknown users subcommand — see `forgebase help`");
  }

  die(`unknown command "${cmd}" — see \`forgebase help\``);
}

main().catch((err) => {
  console.error(`error: ${err.message}`);
  process.exit(1);
});
