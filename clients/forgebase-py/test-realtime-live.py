#!/usr/bin/env python3
"""ForgeBase Fase 4 item 2 — tes integrasi realtime SDK Python.
Melawan backend lokal sungguhan (bukan mock): Postgres lokal +
backend di :3007. Setup (console signup, proyek throwaway, tabel)
dilakukan lewat HTTP mentah (urllib), lalu SEMUA perilaku realtime
diuji lewat SDK: subscribe mengirim token, INSERT/UPDATE live,
broadcast antar dua channel, presence, dan replay setelah
unsubscribe + subscribe ulang (pesan yang tertinggal diterima,
tanpa duplikat).

BELUM DIJALANKAN saat penulisan: eksekusi tes diblokir pemeriksaan
keamanan sistem pada sesi kerja ini (lihat laporan Tim ForgeBase
Fase 4) — jalankan manual setelah persetujuan user atas eksekusi
kode repo, lalu hapus proyek throwaway bila tes gagal di tengah jalan.

Usage (dari clients/forgebase-py/):
    BASE=http://127.0.0.1:3007 python3 test-realtime-live.py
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


def wait_for(cond, timeout=10.0, poll=0.05):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            if cond():
                return True
        except Exception:
            pass
        time.sleep(poll)
    try:
        return bool(cond())
    except Exception:
        return False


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
                     body={"email": "f4pyrt-%d@forgebase.local" % stamp,
                           "password": "F4PyRtPass12345"})
check("setup: console signup", status in (200, 201), "status=%s" % status)
console_token = signup["token"]
status, proj = raw("POST", "/projects", token=console_token,
                   body={"name": "F4 Py Realtime"})
check("setup: proyek dibuat", bool(proj.get("ref")), "ref=%s" % proj.get("ref"))
ref = proj["ref"]
api_key = proj["apiKey"]
anon_key = proj["anonKey"]
status, _ = raw("POST", "/api/v1/%s/tables" % ref, token=console_token,
                body={"name": "todos", "columns": [
                    {"name": "title", "type": "text", "nullable": False},
                    {"name": "done", "type": "boolean", "nullable": True}]})
check("setup: tabel todos", status == 201, "status=%s" % status)

opts = {"reconnect_base_delay_ms": 200, "reconnect_max_delay_ms": 2000,
        "ping_interval_ms": 5000}

try:
    # ---- 1. subscribe + INSERT/UPDATE live ----
    fb = create_client(BASE, ref, api_key)
    changes = []
    status_log = []
    ch = fb.channel("todos", opts) \
        .on("INSERT", lambda p: changes.append(p)) \
        .on("UPDATE", lambda p: changes.append(p)) \
        .on_status(lambda s: status_log.append(s)) \
        .subscribe()
    check("live: channel SUBSCRIBED",
          wait_for(lambda: "SUBSCRIBED" in status_log))
    status, row = raw("POST", "/api/v1/%s/tables/todos" % ref,
                      api_key=api_key, body={"title": "Realtime row", "done": False})
    check("live: insert via REST", status in (200, 201), "status=%s" % status)
    row_id = (row or {}).get("id")
    check("live: INSERT diterima",
          wait_for(lambda: any(p["event"] == "INSERT"
                               and (p["row"] or {}).get("title") == "Realtime row"
                               for p in changes)))
    check("live: INSERT diterima tepat 1x",
          sum(1 for p in changes
              if p["event"] == "INSERT"
              and (p["row"] or {}).get("title") == "Realtime row") == 1)
    status, _ = raw("PATCH", "/api/v1/%s/tables/todos?id=eq.%s" % (ref, row_id),
                    api_key=api_key, body={"done": True})
    check("live: update via REST", status == 200, "status=%s" % status)
    check("live: UPDATE diterima + old_row",
          wait_for(lambda: any(p["event"] == "UPDATE"
                               and (p["row"] or {}).get("done") is True
                               and (p["old_row"] or {}).get("done") is False
                               for p in changes)))

    # ---- 2. broadcast + presence antar dua channel ----
    fb_b = create_client(BASE, ref, api_key)
    got_b = {"broadcasts": [], "presence": [], "status": []}
    ch_b = fb_b.channel("chat:lobby", opts) \
        .on_broadcast("message", lambda p: got_b["broadcasts"].append(p)) \
        .on_presence("*", lambda p: got_b["presence"].append(p)) \
        .on_status(lambda s: got_b["status"].append(s)) \
        .subscribe()
    got_a = {"broadcasts": [], "presence": []}
    ch_a = fb.channel("chat:lobby", opts) \
        .on_broadcast("message", lambda p: got_a["broadcasts"].append(p)) \
        .on_presence("*", lambda p: got_a["presence"].append(p)) \
        .subscribe()
    check("live: kedua channel chat SUBSCRIBED",
          wait_for(lambda: "SUBSCRIBED" in got_b["status"]))
    data, err = ch_a.send("message", {"text": "halo live"})
    check("live: send() tanpa error",
          err is None and data.get("ok") is True, json.dumps({"data": data, "error": err}))
    check("live: B menerima broadcast A",
          wait_for(lambda: any((m["payload"] or {}).get("text") == "halo live"
                               for m in got_b["broadcasts"])))
    ch_a.track({"user": "ana"})
    ch_b.track({"user": "budi"})
    check("live: presence sync B berisi A",
          wait_for(lambda: any(p["event"] == "sync"
                               and (p["state"].get(ch_a.client_id) or {}).get("user") == "ana"
                               for p in got_b["presence"])))
    check("live: presence() snapshot berisi kedua user",
          (ch_a.presence().get(ch_a.client_id) or {}).get("user") == "ana"
          and (ch_a.presence().get(ch_b.client_id) or {}).get("user") == "budi")

    # ---- 3. replay setelah unsubscribe + subscribe ulang ----
    last_seq = ch.last_seq("change:todos")
    check("live: last_seq tercatat", last_seq > 0, "last_seq=%s" % last_seq)
    ch.unsubscribe()
    time.sleep(0.5)
    status, row2 = raw("POST", "/api/v1/%s/tables/todos" % ref,
                       api_key=api_key, body={"title": "saat putus 1", "done": False})
    check("live: insert saat channel mati (1)", status in (200, 201))
    status, row3 = raw("POST", "/api/v1/%s/tables/todos" % ref,
                       api_key=api_key, body={"title": "saat putus 2", "done": False})
    check("live: insert saat channel mati (2)", status in (200, 201))
    before = len(changes)
    ch.subscribe()
    check("live: SUBSCRIBED lagi setelah subscribe ulang",
          wait_for(lambda: status_log.count("SUBSCRIBED") >= 2))
    check("live: pesan tertinggal 1 diterima via replay",
          wait_for(lambda: any((p["row"] or {}).get("title") == "saat putus 1"
                               for p in changes[before:])))
    check("live: pesan tertinggal 2 diterima via replay",
          wait_for(lambda: any((p["row"] or {}).get("title") == "saat putus 2"
                               for p in changes[before:])))
    time.sleep(0.5)
    check("live: replay tidak menduplikasi (saat putus 1 tetap 1x)",
          sum(1 for p in changes
              if (p["row"] or {}).get("title") == "saat putus 1") == 1)
    check("live: replay tidak mengembalikan yang sudah diterima",
          sum(1 for p in changes
              if p["event"] == "INSERT"
              and (p["row"] or {}).get("title") == "Realtime row") == 1)

    ch_a.unsubscribe()
    ch_b.unsubscribe()
    ch.unsubscribe()
finally:
    # ---- bersih-bersih: hapus proyek throwaway ----
    status, _ = raw("DELETE", "/projects/%s" % ref, token=console_token)
    check("cleanup: proyek dihapus", status in (200, 204), "status=%s" % status)

print("\nHASIL PY REALTIME LIVE: PASS=%d FAIL=%d" % (passed, failed))
sys.exit(0 if failed == 0 else 1)
