# forgebase-py

The Python client for ForgeBase — auth, database, storage, edge
functions, realtime. Python 3 standard library only: no pip
dependencies (`urllib` + `json` + `base64` + `socket` + `ssl`). Every
method returns a `(data, error)` tuple (supabase-js style) — `error`
is `None` on success.

## Install

This package lives in the ForgeBase repo (`clients/forgebase-py`).
Copy the folder into your project, or add it to `PYTHONPATH`:

```bash
PYTHONPATH=clients/forgebase-py python3 your_app.py
```

Requires Python 3.8+.

## Quick start

```python
from forgebase import create_client

fb = create_client("http://localhost:3000", "my-project-ref", "fbk_...")

# Auth
session, error = fb.auth.sign_up({"email": "user@example.com", "password": "secret123"})

# Database — PostgREST-style query builder
data, error = fb.from_("todos").select().eq("done", False).execute()
# data is {"data": [...], "count": N}

# Storage
_, error = fb.storage.from_("docs").upload("hello.txt", "hello forgebase")
content, error = fb.storage.from_("docs").download("hello.txt")  # bytes

# Edge functions
result, error = fb.functions.invoke("hello", {"name": "world"})
```

(`from_` has a trailing underscore because `from` is a Python keyword.)

## Console client

```python
from forgebase import create_console_client

client = create_console_client("http://localhost:3000", "my-project-ref", "<CONSOLE_JWT>", "fbk_...")
proj, error = client.console.create_project("My App")
users, error = client.console.list_users("my-project-ref")
result, error = client.console.sql("SELECT 1 AS one")
audit, error = client.console.get_audit_log("my-project-ref")
```

## Auth reference

- `auth.sign_up({"email", "password"})` — signs the user up and in (returns a session).
- `auth.sign_in({"email", "password"})` — MFA users get `{"mfa_required": True, "mfa_token": ...}`.
- `auth.get_user()` — the current user from the server.
- `auth.sign_out()` — revokes the server session and clears the local one.
- `auth.reset_password_for_email(email)` / `auth.reset_password(token, password)` — password recovery.
- `auth.sign_in_with_magic_link(email)` / `auth.verify_magic_link(token)` — passwordless sign-in.

## Query builder reference

```python
fb.from_("todos").select("title,done").eq("done", False).order("created_at", ascending=False).limit(10).offset(20).execute()
fb.from_("todos").insert({"title": "Buy milk", "done": False})
fb.from_("todos").update({"done": True}).eq("id", row_id).execute()
fb.from_("todos").delete().eq("id", row_id).execute()
fb.from_("todos").select().eq("id", row_id).single()
```

Filters: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like` (the value is sent
verbatim — include `%` wildcards yourself for `like`).

## Realtime

Postgres changes + broadcast + presence over one WebSocket
(`/realtime/v1`), mirroring `forgebase-js`. The WebSocket client is a
minimal RFC 6455 implementation on the standard library — still no
pip dependencies — and runs on a background daemon thread; handlers
run on that thread, so keep them short and thread-safe.

```python
ch = fb.channel("todos") \
    .on("INSERT", lambda p: print("new row:", p["row"])) \
    .on("UPDATE", lambda p: print("changed:", p["row"], "was:", p["old_row"])) \
    .subscribe()

room = fb.channel("chat:lobby") \
    .on_broadcast("message", lambda p: print(p["from"], ":", p["payload"])) \
    .on_presence("sync", lambda p: print("online:", p["state"])) \
    .subscribe()
room.send("message", {"text": "halo"})   # broadcast to other members
room.track({"user": "ana"})              # presence (re-tracked on reconnect)
room.unsubscribe()
```

- `fb.channel(name, opts)` (or `fb.realtime.channel(name, opts)`).
  When change handlers are registered and `name` is a valid table
  name, `subscribe()` also subscribes to that table's changes with
  the caller's token (user JWT, else console JWT, else API key), so
  RLS applies; otherwise it only joins the broadcast room.
- `on("INSERT" | "UPDATE" | "DELETE" | "*")` — change payloads are
  `{"event", "table", "row", "old_row"}` (+ `"truncated": True` when
  the server could not deliver the full row).
- `on_broadcast(event | "*")` — payloads are
  `{"event", "payload", "from", "channel"}`. Table changes are also
  relayed by the server as broadcasts on `db:<table>` and surface to
  `on(...)` handlers as well.
- `on_presence("sync" | "join" | "leave" | "*")` — payloads are
  `{"event", "channel", "state", "client_id?"}` where `state` is
  always the full snapshot. `ch.presence()` returns the same snapshot.
- `on_status(cb)` — `"SUBSCRIBED" | "CHANNEL_ERROR" | "CLOSED"`.
  `on_error(cb)` — server errors (e.g. private channel rejected).
- `send(event, payload)` / `broadcast(...)` / `track(state)` /
  `untrack()` return the usual `(data, error)` tuple. While the
  socket is down the message is queued and flushed after reconnect
  (`data == {"ok": True, "queued": True}`); a closed channel returns
  an error instead of raising.
- `subscribe(status_cb=None, filter=None, since=None)` — `filter` is
  server-side row filtering (`{"column", "op", "value"}` or
  `"column=op.value"`); `since` seeds the highest-seen `seq`, so the
  first replay asks for everything after it.
- Reconnect is automatic with backoff, and missed messages are
  fetched back with a `replay` request (everything after the highest
  `seq` seen per scope); duplicates are dropped by that same `seq`.
  `ch.last_seq("change:<table>")` / `ch.last_seq("broadcast:<channel>")`
  expose the highest `seq` seen. `ch.request_replay("change" |
  "broadcast", since=None)` is the manual escape hatch.
- Options (`opts` dict): `client_id`, `reconnect` (default `True`),
  `reconnect_base_delay_ms` (1000), `reconnect_max_delay_ms`
  (30000), `ping_interval_ms` (30000, 0 disables), `replay` (default
  `True`).

Limitations: the socket is a raw TCP socket, so `http_proxy` /
`https_proxy` are NOT honoured for realtime (the REST calls do honour
them via urllib). There is no async API — this SDK is synchronous,
so realtime is callback-based on a thread, not `async for`. A handler
that raises is swallowed so one bad callback cannot kill the channel.

## Test

```bash
python3 test-client.py            # creates its own console user + project
python3 test-client.py --base http://localhost:3000 --console-token <TOKEN>
```

Runs against a live backend and prints `PY CLIENT TEST: ALL PASS` on
success. It creates a throwaway project, exercises auth, database,
storage, functions and the console user client, then deletes the project.

```bash
python3 test-realtime-py.py       # realtime vs a local mock WS server
BASE=http://127.0.0.1:3007 python3 test-realtime-live.py   # realtime vs live backend
```

`test-realtime-py.py` needs no backend: it runs a mock WebSocket
server (stdlib only) that speaks the same wire protocol as
`backend/src/realtime.ts` and proves token-on-subscribe, exactly-once
delivery, replay-since-seq, reconnect-via-replay, broadcast,
presence, private channels and unsubscribe. `test-realtime-live.py`
does the same against a real backend (throwaway project, deleted at
the end) — see its header for the exact `BASE`.
