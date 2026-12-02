"""ForgeBase Fase 2 item 15 — E2E test: rpc() di SDK Python.
Melawan backend lokal sungguhan (bukan mock): Postgres lokal +
backend di :3007. Setup (console signup, project, tabel, seed, RPC)
dilakukan lewat HTTP mentah (urllib), lalu SEMUA pemanggilan RPC
diuji lewat SDK — dan hasil SDK dibandingkan dengan panggilan curl
langsung (urllib mentah) yang sama.

Usage (dari clients/forgebase-py/):
    BASE=http://127.0.0.1:3007 python3 test_p2_rpc.py
Keluar 0 bila semua cek lolos, 1 bila ada yang gagal.
"""

import json
import os
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from forgebase import create_client  # noqa: E402

BASE = os.environ.get("BASE", "http://127.0.0.1:3007")

passed = 0
failed = 0


def check(name, cond, extra=""):
    global passed, failed
    print("%s %s%s" % ("PASS" if cond else "FAIL", name, (" — " + str(extra)) if extra else ""))
    if cond:
        passed += 1
    else:
        failed += 1


def raw(method, path, token=None, api_key=None, body=None):
    """HTTP mentah (curl-equivalent). Returns (status, parsed_json)."""
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    if api_key:
        headers["apikey"] = api_key
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            text = res.read().decode("utf-8")
            return res.status, json.loads(text) if text else None
    except urllib.error.HTTPError as e:
        text = e.read().decode("utf-8")
        try:
            return e.code, json.loads(text) if text else None
        except ValueError:
            return e.code, text


# ---- setup ----
stamp = int(time.time() * 1000)
status, signup = raw("POST", "/auth/signup",
                     body={"email": "p2rpc-py-%d@forgebase.local" % stamp,
                           "password": "P2RpcPass12345"})
check("setup: console signup", status in (200, 201), "status=%s" % status)
console_token = signup["token"]
status, proj = raw("POST", "/projects", token=console_token, body={"name": "P2 RPC SDK Py"})
check("setup: project dibuat", bool(proj.get("ref")), "ref=%s" % proj.get("ref"))
ref = proj["ref"]
api_key = proj["apiKey"]   # service key
anon_key = proj["anonKey"]


def mk_table(name, columns):
    return raw("POST", "/api/v1/%s/tables" % ref, token=console_token,
               body={"name": name, "columns": columns})


status, _ = mk_table("chapters", [
    {"name": "title", "type": "text", "nullable": False},
    {"name": "word_count", "type": "integer", "nullable": False},
])
check("setup: tabel chapters", status == 201)
status, _ = mk_table("missions", [
    {"name": "name", "type": "text", "nullable": False},
    {"name": "claimed", "type": "boolean", "nullable": False},
    {"name": "reward", "type": "integer", "nullable": False},
])
check("setup: tabel missions", status == 201)
for row in ({"title": "Bab 1", "word_count": 1200},
            {"title": "Bab 2", "word_count": 800},
            {"title": "Bab 1", "word_count": 500}):
    raw("POST", "/api/v1/%s/tables/chapters" % ref, api_key=api_key, body=row)
for row in ({"name": "read", "claimed": False, "reward": 2},
            {"name": "checkin", "claimed": True, "reward": 1}):
    raw("POST", "/api/v1/%s/tables/missions" % ref, api_key=api_key, body=row)


def mk_rpc(name, args, returns, body, extra=None):
    payload = {"name": name, "args": args, "returns": returns,
               "language": "sql", "body": body}
    if extra:
        payload.update(extra)
    return raw("POST", "/api/v1/%s/rpc" % ref, token=console_token, body=payload)


status, _ = mk_rpc("add_numbers",
                   [{"name": "a", "type": "integer"}, {"name": "b", "type": "integer"}],
                   "integer", "SELECT a + b")
check("setup: RPC add_numbers (skalar, 2 arg)", status == 201)
status, _ = mk_rpc("greet", [{"name": "name", "type": "text"}],
                   "text", "SELECT 'halo ' || name")
check("setup: RPC greet (skalar text, 1 arg)", status == 201)
status, _ = mk_rpc(
    "chapter_word_counts", [],
    {"table": [{"name": "chapter_title", "type": "text"},
               {"name": "total_words", "type": "bigint"}]},
    "SELECT title, sum(word_count)::bigint FROM chapters GROUP BY title ORDER BY title")
check("setup: RPC chapter_word_counts (RETURNS TABLE)", status == 201)
status, _ = mk_rpc("word_counts_setof", [], {"setof": "integer"},
                   "SELECT word_count FROM chapters ORDER BY word_count")
check("setup: RPC word_counts_setof (SETOF integer)", status == 201)
status, _ = mk_rpc(
    "get_mission_status", [],
    {"table": [{"name": "mission", "type": "text"},
               {"name": "done", "type": "boolean"},
               {"name": "reward", "type": "integer"}]},
    "SELECT name, claimed, reward FROM missions ORDER BY name",
    {"allowed_roles": ["authenticated"]})
check("setup: RPC get_mission_status (hanya authenticated)", status == 201)
status, _ = mk_rpc("noop", [], "void", "SELECT NULL")
check("setup: RPC noop (void)", status == 201)

# ---- SDK clients ----
anon = create_client(BASE, ref, anon_key)  # anon key
svc = create_client(BASE, ref, api_key)    # service key

# ---- 1. skalar dengan argumen ----
data, error = anon.rpc("add_numbers", {"a": 2, "b": 3})
check("PY anon add_numbers(2,3) = 5", error is None and data == 5,
      json.dumps({"data": data, "error": error}))
status, curl = raw("POST", "/api/v1/%s/rpc/add_numbers" % ref,
                   api_key=anon_key, body={"args": {"a": 2, "b": 3}})
check("PY add_numbers cocok dengan curl", status == 200 and curl["data"][0]["add_numbers"] == data,
      "curl=%s" % json.dumps(curl))

data, error = anon.rpc("greet", {"name": "Fikri"})
check("PY anon greet('Fikri') = 'halo Fikri'", error is None and data == "halo Fikri",
      json.dumps({"data": data, "error": error}))

# ---- 2. RETURNS TABLE ----
data, error = anon.rpc("chapter_word_counts")
check("PY anon chapter_word_counts = 2 baris (Bab 1=1700, Bab 2=800)",
      error is None and isinstance(data, list) and len(data) == 2
      and data[0]["chapter_title"] == "Bab 1" and data[0]["total_words"] == "1700"
      and data[1]["total_words"] == "800",
      json.dumps({"data": data, "error": error}))
status, curl = raw("POST", "/api/v1/%s/rpc/chapter_word_counts" % ref,
                   api_key=anon_key, body={"args": {}})
check("PY chapter_word_counts cocok dengan curl", status == 200 and curl["data"] == data)

# ---- 3. SETOF skalar satu kolom -> list nilai ----
data, error = anon.rpc("word_counts_setof")
check("PY anon word_counts_setof = [500,800,1200]", error is None and data == [500, 800, 1200],
      json.dumps({"data": data, "error": error}))

# ---- 4. void ----
data, error = anon.rpc("noop")
check("PY anon noop (void) = None tanpa error", error is None and data is None,
      json.dumps({"data": data, "error": error}))

# ---- 5. error diteruskan, bukan crash ----
data, error = anon.rpc("get_mission_status")
check("PY anon get_mission_status -> 403 diteruskan",
      data is None and error is not None and error.get("status") == 403,
      json.dumps(error))
data, error = anon.rpc("tidak_ada_fungsi")
check("PY anon fungsi tak ada -> 404 diteruskan",
      data is None and error is not None and error.get("status") == 404,
      json.dumps(error))
data, error = anon.rpc("add_numbers", {"a": 2})
check("PY anon add_numbers arg kurang -> 400 diteruskan",
      data is None and error is not None and error.get("status") == 400
      and "missing argument" in error.get("message", ""),
      json.dumps(error))
data, error = anon.rpc("add_numbers", {"a": 2, "b": 3, "c": 9})
check("PY anon add_numbers arg tak dikenal -> 400 diteruskan",
      data is None and error is not None and error.get("status") == 400
      and "unknown argument" in error.get("message", ""),
      json.dumps(error))

# ---- 6. service key bypass otorisasi ----
data, error = svc.rpc("get_mission_status")
check("PY service get_mission_status = 2 baris",
      error is None and isinstance(data, list) and len(data) == 2
      and data[0]["mission"] == "checkin" and data[0]["done"] is True
      and data[1]["mission"] == "read",
      json.dumps({"data": data, "error": error}))

# ---- 7. authenticated (end-user login lewat SDK) ----
session, error = anon.auth.sign_up(
    {"email": "p2rpc-user-py-%d@forgebase.local" % stamp, "password": "UserPass12345"})
check("PY signup end-user lewat SDK", error is None and bool(session and session.get("token")),
      json.dumps(error))
# klien `anon` sekarang punya sesi user -> rpc memakai Bearer user JWT
data, error = anon.rpc("get_mission_status")
check("PY authenticated get_mission_status = 2 baris",
      error is None and isinstance(data, list) and len(data) == 2,
      json.dumps({"data": data, "error": error}))
data, error = anon.rpc("add_numbers", {"a": 10, "b": 20})
check("PY authenticated add_numbers(10,20) = 30", error is None and data == 30,
      json.dumps({"data": data, "error": error}))

print("\nHASIL PY: PASS=%d FAIL=%d" % (passed, failed))
sys.exit(0 if failed == 0 else 1)
