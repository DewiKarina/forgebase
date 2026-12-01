# forgebase-py

The Python client for ForgeBase — auth, database, storage, edge
functions. Python 3 standard library only: no pip dependencies
(`urllib` + `json` + `base64`). Every method returns a
`(data, error)` tuple (supabase-js style) — `error` is `None` on
success.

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

## What is not included

**Realtime is not in this client.** The Python standard library has no
WebSocket client, and this package will not pretend otherwise. If you
need realtime (Postgres changes, broadcast, presence), use
`forgebase-js`, or talk to the WebSocket endpoint
(`/realtime/v1`) directly with a WebSocket library of your choice.

## Test

```bash
python3 test-client.py            # creates its own console user + project
python3 test-client.py --base http://localhost:3000 --console-token <TOKEN>
```

Runs against a live backend and prints `PY CLIENT TEST: ALL PASS` on
success. It creates a throwaway project, exercises auth, database,
storage, functions and the console user client, then deletes the project.
