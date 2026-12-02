#!/usr/bin/env python3
"""Integration test for forgebase-py against a live backend.

Usage:
    python3 test-client.py [--base http://localhost:3000] [--console-token TOKEN]

With no --console-token, a fresh console user is created via the
signup endpoint. Requires: backend running + Postgres up. Python 3 stdlib only.
Prints PASS/FAIL per check and "ALL PASS" at the end; exit 0 on success.
"""
import argparse
import json
import sys
import time
import urllib.error
import urllib.request

from forgebase import create_console_client, create_client

failures = 0


def check(name, cond, extra=""):
    global failures
    print("%s %s%s" % ("PASS" if cond else "FAIL", name, (" — " + str(extra)) if extra else ""))
    if not cond:
        failures += 1


def raw_post(base, path, body, token=None):
    req = urllib.request.Request(
        base + path,
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json",
                  **({"Authorization": "Bearer " + token} if token else {})},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status, json.loads(res.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode("utf-8"))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", default="http://localhost:3000")
    parser.add_argument("--console-token", default=None)
    args = parser.parse_args()
    base = args.base.rstrip("/")

    console_token = args.console_token
    if not console_token:
        email = "py-client-test-%d@forgebase.local" % int(time.time() * 1000)
        status, signup = raw_post(
            base, "/auth/signup",
            {"email": email, "password": "PyClientTest123"})
        check("console signup", status == 201 and bool(signup.get("token")), status)
        console_token = signup.get("token")

    # 1. Console client: create a project.
    console_client = create_console_client(base, "unused", console_token)
    proj, err = console_client.console.create_project("Python Client Test")
    check("console create_project", err is None and bool(proj and proj.get("apiKey")),
          err["message"] if err else "")
    ref = proj["ref"]
    api_key = proj["apiKey"]

    # 2. App client: auth signup/login/me.
    fb = create_client(base, ref, api_key)
    sess, err = fb.auth.sign_up({"email": "user@example.com", "password": "secret123"})
    check("auth.sign_up returns session", err is None and bool(sess and sess.get("token")),
          err["message"] if err else "")
    me, err = fb.auth.get_user()
    check("auth.get_user", err is None and me and me.get("email") == "user@example.com",
          err["message"] if err else "")
    _, err = fb.auth.sign_out()
    check("auth.sign_out", err is None, err["message"] if err else "")
    sess, err = fb.auth.sign_in({"email": "user@example.com", "password": "secret123"})
    check("auth.sign_in after sign_out", err is None and bool(sess and sess.get("token")),
          err["message"] if err else "")

    # 3. Database: create table via the console REST API, then CRUD via the client.
    status, _ = raw_post(
        base, "/api/v1/%s/tables" % ref,
        {"name": "todos", "columns": [
            {"name": "title", "type": "text", "nullable": False},
            {"name": "done", "type": "boolean", "nullable": True}]},
        token=console_token)
    check("create table via API", status in (200, 201), status)
    sql_rows, err = console_client.console.sql("SELECT 1 AS one", project_ref=ref)
    check("console sql SELECT", err is None and sql_rows["rows"][0]["one"] == 1,
          err["message"] if err else "")
    inserted, err = fb.from_("todos").insert({"title": "Buy milk", "done": False})
    check("db insert", err is None and bool(inserted and inserted.get("id")),
          err["message"] if err else "")
    row_id = inserted["id"]
    listed, err = fb.from_("todos").select().eq("done", False).execute()
    check("db select with filter", err is None and listed["count"] == 1,
          err["message"] if err else "")
    _, err = fb.from_("todos").update({"done": True}).eq("id", row_id).execute()
    check("db update", err is None, err["message"] if err else "")
    one, err = fb.from_("todos").select().eq("id", row_id).single()
    check("db single after update", err is None and one and one.get("done") is True,
          err["message"] if err else "")
    _, err = fb.from_("todos").delete().eq("id", row_id).execute()
    check("db delete", err is None, err["message"] if err else "")
    empty, err = fb.from_("todos").select().execute()
    check("db empty after delete", err is None and empty["count"] == 0,
          "count=%s" % (empty or {}).get("count"))

    # 4. Storage: create bucket, upload, download, list, remove.
    console_fb = create_console_client(base, ref, console_token, api_key)
    _, err = console_fb.storage.create_bucket("docs", True)
    check("storage create_bucket", err is None, err["message"] if err else "")
    _, err = fb.storage.from_("docs").upload("hello.txt", "hello forgebase")
    check("storage upload", err is None, err["message"] if err else "")
    data, err = fb.storage.from_("docs").download("hello.txt")
    check("storage download", err is None and data == b"hello forgebase",
          err["message"] if err else "")
    files, err = fb.storage.from_("docs").list()
    check("storage list", err is None and isinstance(files, list) and len(files) == 1,
          err["message"] if err else "")
    _, err = fb.storage.from_("docs").remove("hello.txt")
    check("storage remove", err is None, err["message"] if err else "")

    # 5. Edge function: deploy via console REST, invoke via the client.
    status, _ = raw_post(
        base, "/functions/v1/%s" % ref,
        {"slug": "hello", "code": 'return { hello: "world", got: input };'},
        token=console_token)
    check("deploy function", status in (200, 201), status)
    fn_res, err = fb.functions.invoke("hello", {"name": "py-client"})
    check("functions.invoke", err is None and fn_res and fn_res.get("hello") == "world",
          err["message"] if err else "")

    # 6. Auth error path: bad password must return an error, not raise.
    _, err = fb.auth.sign_in({"email": "user@example.com", "password": "wrongpass"})
    check("auth.sign_in wrong password returns error", err is not None,
          err["message"] if err else "no error returned")

    # 7. Console: list users + audit log.
    users, err = console_client.console.list_users(ref)
    check("console list_users", err is None and users and users.get("count") == 1,
          err["message"] if err else "")
    audit, err = console_client.console.get_audit_log(ref)
    check("console get_audit_log", err is None and isinstance((audit or {}).get("data"), list),
          err["message"] if err else "")

    # 8. Cleanup: delete the project, then the client must fail honestly.
    _, err = console_client.console.delete_project(ref)
    check("console delete_project", err is None, err["message"] if err else "")
    _, err = fb.from_("todos").select().execute()
    check("client fails honestly after project delete", err is not None,
          err["message"] if err else "unexpected success")

    print("PY CLIENT TEST: ALL PASS" if failures == 0
          else "PY CLIENT TEST: %d FAILURES" % failures)
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
