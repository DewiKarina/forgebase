#!/usr/bin/env python3
"""Tes realtime forgebase-py melawan server WebSocket MOCK lokal.

Apa yang MOCK vs LIVE — jujur soal ini:
  * MOCK: server WebSocket di file ini. Server ini hanya mengimplementasi
    ulang protokol wire yang didokumentasikan di backend/src/realtime.ts
    (subscribe / join / broadcast / track / presence / ping-pong /
    replay / private-channel auth + nomor urut `seq` global), jadi SDK
    diuji terhadap bentuk pesan yang persis dipakai backend asli. Server
    ini TIDAK menjalankan Postgres, RLS, atau backend asli — tidak ada
    yang di sini membuktikan server live.
  * LIVE: kode SDK-nya sendiri (clients/forgebase-py/forgebase.py),
    klien WebSocket stdlib dari SDK itu sendiri, thread + timer asli,
    dan penutupan soket sungguhan (terminate) untuk memaksa reconnect.

Yang dibuktikan tes ini:
  1. subscribe mengirim token (subscribe + join membawa token API key).
  2. change diterima tepat 1x (termasuk saat pesan yang sama dikirim
     ulang dengan `seq` yang sama — didrop sebagai duplikat).
  3. replay sejak seq tertentu hanya mengembalikan yang belum diterima.
  4. reconnect menerima pesan yang tertinggal via replay.
  5. broadcast antar dua channel + tidak ada echo ke pengirim.
  6. presence track + snapshot sync.
  7. channel private menolak anon, menerima pemegang token.
  8. unsubscribe menghentikan reconnect.

Penggunaan (dari clients/forgebase-py/):
    python3 test-realtime-py.py
Keluar 0 bila semua cek lolos, 1 bila ada yang gagal. Stdlib only.
"""

import base64
import hashlib
import json
import os
import re
import socket
import socketserver
import struct
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from forgebase import create_client  # noqa: E402

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
API_KEY = "fbk_test_api_key"
PROJECT = "test-ref"

failures = 0
passed = 0


def check(name, cond, extra=""):
    global failures, passed
    print("%s %s%s" % ("PASS" if cond else "FAIL", name,
                       (" — " + str(extra)) if extra else ""))
    if cond:
        passed += 1
    else:
        failures += 1


def wait_for(cond, timeout=8.0, poll=0.02):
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


def sleep(s):
    time.sleep(s)


# ---------------------------------------------------------------------------
# Mock realtime server — hanya meniru protokol backend/src/realtime.ts.
# ---------------------------------------------------------------------------

def _ws_accept(key):
    return base64.b64encode(
        hashlib.sha1((key + WS_GUID).encode("ascii")).digest()).decode("ascii")


def _ws_frame(payload):
    data = payload if isinstance(payload, bytes) else payload.encode("utf-8")
    header = bytearray([0x81])
    n = len(data)
    if n < 126:
        header.append(n)
    elif n < 65536:
        header.append(126)
        header += struct.pack(">H", n)
    else:
        header.append(127)
        header += struct.pack(">Q", n)
    return bytes(header) + data


class _MockHandler(socketserver.BaseRequestHandler):
    def handle(self):
        self.server.register_conn(self)
        self.client_id = None
        self.send_lock = threading.Lock()
        try:
            rfile = self.request.makefile("rb")
            headers = {}
            while True:
                line = rfile.readline(8192)
                if not line or line in (b"\r\n", b"\n"):
                    break
                if b":" in line:
                    k, v = line.decode("latin-1").split(":", 1)
                    headers[k.strip().lower()] = v.strip()
            key = headers.get("sec-websocket-key", "")
            self.request.sendall((
                "HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                "Sec-WebSocket-Accept: %s\r\n\r\n" % _ws_accept(key)
            ).encode("ascii"))
            self.rfile = rfile
            while True:
                msg = self._read_message()
                if msg is None:
                    break
                self.server.handle_message(self, msg)
        except Exception:
            pass
        finally:
            try:
                self.request.close()
            except Exception:
                pass
            self.server.unregister_conn(self)

    def _read_exact(self, n):
        buf = b""
        while len(buf) < n:
            chunk = self.rfile.read(n - len(buf))
            if not chunk:
                return None
            buf += chunk
        return buf

    def _read_message(self):
        head = self._read_exact(2)
        if head is None:
            return None
        opcode = head[0] & 0x0F
        masked = head[1] & 0x80
        length = head[1] & 0x7F
        if length == 126:
            raw = self._read_exact(2)
            if raw is None:
                return None
            length = struct.unpack(">H", raw)[0]
        elif length == 127:
            raw = self._read_exact(8)
            if raw is None:
                return None
            length = struct.unpack(">Q", raw)[0]
        mask = self._read_exact(4) if masked else None
        if mask is None and masked:
            return None
        payload = self._read_exact(length)
        if payload is None:
            return None
        if mask:
            payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        if opcode == 0x8:
            return None
        if opcode == 0x9:  # ping dari klien -> pong
            self.send_raw(_ws_frame(b""))
            return {"type": "__ping__"}
        if opcode != 0x1:
            return {"type": "__unknown__"}
        try:
            return json.loads(payload.decode("utf-8"))
        except ValueError:
            return {"type": "__bad_json__"}

    def send_raw(self, data):
        with self.send_lock:
            try:
                self.request.sendall(data)
            except Exception:
                pass

    def send_text(self, text):
        self.send_raw(_ws_frame(text))

    def send_json(self, obj):
        self.send_text(json.dumps(obj))


class _MockRealtimeServer(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, addr):
        super().__init__(addr, _MockHandler)
        self.lock = threading.Lock()
        self.seq = 0
        self.history = []          # (scope, wire_dict)
        self.joins = []            # {client_id, channel, token}
        self.subscribes = []       # {table, token}
        self.replay_requests = []  # {table|channel, since}
        self.pings = 0
        self.join_count = {}       # client_id -> n
        self.track_count = {}      # client_id -> n
        self.members = []          # {conn, project, channel, client_id, presence}
        self.subs = []             # {conn, project, table}
        self.conns_by_client = {}  # client_id -> handler
        self.conns = set()

    # -- bookkeeping -------------------------------------------------------
    def register_conn(self, handler):
        with self.lock:
            self.conns.add(handler)

    def unregister_conn(self, handler):
        with self.lock:
            self.conns.discard(handler)
            self.conns_by_client.pop(handler.client_id, None)
            removed = [m for m in self.members if m["conn"] is handler]
            self.members = [m for m in self.members if m["conn"] is not handler]
            self.subs = [s for s in self.subs if s["conn"] is not handler]
        for m in removed:
            self._broadcast_presence(m["project"], m["channel"], "sync", None, None)

    def _presence_state(self, project, channel):
        with self.lock:
            return {m["client_id"]: m["presence"] for m in self.members
                    if m["project"] == project and m["channel"] == channel
                    and m["presence"] is not None}

    def _send(self, handler, obj):
        handler.send_json(obj)

    def _broadcast_presence(self, project, channel, event, client_id, state):
        with self.lock:
            targets = [m for m in self.members
                       if m["project"] == project and m["channel"] == channel]
        snapshot = self._presence_state(project, channel)
        for m in targets:
            if event != "sync":
                self._send(m["conn"], {"type": "presence", "channel": channel,
                                       "event": event, "client_id": client_id,
                                       "state": state})
            self._send(m["conn"], {"type": "presence", "channel": channel,
                                   "event": "sync", "state": snapshot})

    def _next_seq(self):
        with self.lock:
            self.seq += 1
            return self.seq

    # -- dipakai tes untuk menggerakkan server ------------------------------
    def emit_change(self, table, event, row, old_row=None, project=PROJECT):
        msg = {"type": "change", "event": event, "project": project,
               "table": table, "row": row, "old_row": old_row,
               "seq": self._next_seq()}
        with self.lock:
            self.history.append(("change:%s" % table, dict(msg)))
            targets = [s for s in self.subs
                       if s["project"] == project and s["table"] == table]
        for s in targets:
            self._send(s["conn"], msg)
        return msg

    def deliver_to_subs(self, msg):
        """Kirim ulang satu pesan wire ke subscriber yang cocok (uji dedup)."""
        with self.lock:
            targets = [s for s in self.subs
                       if s["project"] == msg.get("project")
                       and s["table"] == msg.get("table")]
        for s in targets:
            self._send(s["conn"], msg)

    def terminate_client(self, client_id):
        with self.lock:
            handler = self.conns_by_client.get(client_id)
        if handler is not None:
            try:
                handler.request.shutdown(socket.SHUT_RDWR)
            except Exception:
                pass
            try:
                handler.request.close()
            except Exception:
                pass

    # -- protokol ------------------------------------------------------------
    def handle_message(self, handler, data):
        if not isinstance(data, dict):
            return
        if data.get("type") == "__ping__":
            return
        if data.get("type") == "__bad_json__":
            self._send(handler, {"type": "error", "error": "invalid JSON"})
            return
        mtype = data.get("type")
        if mtype == "ping":
            with self.lock:
                self.pings += 1
            self._send(handler, {"type": "pong"})
            return
        if mtype == "subscribe":
            with self.lock:
                self.subscribes.append({"table": data.get("table"),
                                        "token": data.get("token")})
            if not re.match(r"^[a-z0-9_]+$", str(data.get("table") or "")):
                self._send(handler, {"type": "error",
                                     "error": "subscribe requires project and a valid table name"})
                return
            with self.lock:
                self.subs = [s for s in self.subs if s["conn"] is not handler]
                self.subs.append({"conn": handler, "project": data.get("project"),
                                  "table": data.get("table")})
            self._send(handler, {"type": "subscribed",
                                 "project": data.get("project"),
                                 "table": data.get("table")})
            return
        if mtype == "unsubscribe":
            with self.lock:
                self.subs = [s for s in self.subs
                             if not (s["conn"] is handler
                                     and s["table"] == data.get("table"))]
            return
        if mtype == "join":
            channel = str(data.get("channel") or "")
            if not re.match(r"^[A-Za-z0-9_:.-]{1,64}$", channel):
                self._send(handler, {"type": "error",
                                     "error": "join requires project and a valid channel name"})
                return
            if channel.startswith("private:") and not data.get("token"):
                self._send(handler, {"type": "error",
                                     "error": "channel is private: join requires an authenticated token"})
                return
            client_id = str(data.get("client_id") or "anon")
            handler.client_id = client_id
            with self.lock:
                self.joins.append({"client_id": client_id, "channel": channel,
                                   "token": data.get("token")})
                self.join_count[client_id] = self.join_count.get(client_id, 0) + 1
                self.conns_by_client[client_id] = handler
                self.members = [m for m in self.members if m["conn"] is not handler]
                self.members.append({"conn": handler, "project": data.get("project"),
                                     "channel": channel, "client_id": client_id,
                                     "presence": None})
            self._send(handler, {"type": "joined", "project": data.get("project"),
                                 "channel": channel, "client_id": client_id})
            self._send(handler, {"type": "presence", "channel": channel,
                                 "event": "sync",
                                 "state": self._presence_state(data.get("project"), channel)})
            return
        if mtype == "leave":
            with self.lock:
                removed = [m for m in self.members
                           if m["conn"] is handler
                           and m["channel"] == data.get("channel")]
                self.members = [m for m in self.members
                                if not (m["conn"] is handler
                                        and m["channel"] == data.get("channel"))]
            for m in removed:
                self._broadcast_presence(m["project"], m["channel"], "sync", None, None)
            return
        if mtype == "broadcast":
            with self.lock:
                member = next((m for m in self.members
                               if m["conn"] is handler
                               and m["project"] == data.get("project")
                               and m["channel"] == data.get("channel")), None)
            if member is None:
                self._send(handler, {"type": "error",
                                     "error": "broadcast requires joining the channel first"})
                return
            msg = {"type": "broadcast", "channel": data.get("channel"),
                   "event": data.get("event") if isinstance(data.get("event"), str) else "message",
                   "payload": data.get("payload"),
                   "from": member["client_id"], "seq": self._next_seq()}
            with self.lock:
                self.history.append(("broadcast:%s" % msg["channel"], dict(msg)))
                targets = [m for m in self.members
                           if m["project"] == data.get("project")
                           and m["channel"] == data.get("channel")
                           and m["conn"] is not handler]
            for m in targets:
                self._send(m["conn"], msg)
            return
        if mtype == "track":
            with self.lock:
                member = next((m for m in self.members
                               if m["conn"] is handler
                               and m["project"] == data.get("project")
                               and m["channel"] == data.get("channel")), None)
            if member is None:
                self._send(handler, {"type": "error",
                                     "error": "track requires joining the channel first"})
                return
            with self.lock:
                self.track_count[member["client_id"]] = \
                    self.track_count.get(member["client_id"], 0) + 1
            is_new = member["presence"] is None and data.get("state") is not None
            state = data.get("state")
            member["presence"] = state if isinstance(state, dict) else None
            self._broadcast_presence(data.get("project"), data.get("channel"),
                                     "join" if is_new else "sync",
                                     member["client_id"], member["presence"])
            return
        if mtype == "replay":
            if "table" in data:
                scope = "change:%s" % data["table"]
                key = {"table": data["table"]}
            else:
                scope = "broadcast:%s" % data.get("channel")
                key = {"channel": data.get("channel")}
            since = data.get("since") or 0
            with self.lock:
                self.replay_requests.append(dict(key, since=since))
                msgs = [m for (s, m) in self.history
                        if s == scope and m.get("seq", 0) > since][:100]
            out = {"type": "replay", "project": data.get("project"),
                   "since": since, "messages": msgs}
            out.update(key)
            self._send(handler, out)
            return
        self._send(handler, {"type": "error", "error": "unknown message type"})


# ---------------------------------------------------------------------------
# Tes.
# ---------------------------------------------------------------------------

def main():
    server = _MockRealtimeServer(("127.0.0.1", 0))
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    port = server.server_address[1]
    base = "http://127.0.0.1:%d" % port
    opts = {"reconnect_base_delay_ms": 100, "reconnect_max_delay_ms": 1000,
            "ping_interval_ms": 200}

    fb_a = create_client(base, PROJECT, API_KEY)
    fb_b = create_client(base, PROJECT, API_KEY)

    got_a = {"broadcasts": [], "presence": [], "status": [], "errors": []}
    got_b = {"broadcasts": [], "presence": [], "status": [], "errors": []}

    ch_a = fb_a.channel("chat:lobby", opts) \
        .on_broadcast("message", lambda p: got_a["broadcasts"].append(p)) \
        .on_broadcast("*", lambda p: got_a["broadcasts"].append(p)
                       if p["event"] != "message" else None) \
        .on_presence("*", lambda p: got_a["presence"].append(p)) \
        .on_status(lambda s: got_a["status"].append(s)) \
        .on_error(lambda e: got_a["errors"].append(e))
    ch_b = fb_b.channel("chat:lobby", opts) \
        .on_broadcast("message", lambda p: got_b["broadcasts"].append(p)) \
        .on_presence("*", lambda p: got_b["presence"].append(p)) \
        .on_status(lambda s: got_b["status"].append(s)) \
        .on_error(lambda e: got_b["errors"].append(e))

    ch_a.subscribe()
    ch_b.subscribe()

    check("kedua channel SUBSCRIBED",
          wait_for(lambda: "SUBSCRIBED" in got_a["status"]
                   and "SUBSCRIBED" in got_b["status"]))

    # 1. Token dikirim saat subscribe (join + subscribe tabel).
    join_a = next((j for j in server.joins
                   if j["client_id"] == ch_a.client_id
                   and j["channel"] == "chat:lobby"), None)
    check("join mengirim token apiKey (bukan anon)",
          join_a is not None and join_a["token"] == API_KEY,
          "token=%s" % (join_a or {}).get("token"))

    # 2. Ping keepalive sampai ke server.
    check("ping keepalive terkirim",
          wait_for(lambda: server.pings >= 1, timeout=3.0),
          "pings=%d" % server.pings)

    # 3. Chat: A kirim, B terima, A TIDAK menerima pesannya sendiri.
    data, err = ch_a.send("message", {"text": "halo dari ana"})
    check("send() langsung saat online (tidak queued)",
          err is None and data == {"ok": True, "queued": False},
          json.dumps({"data": data, "error": err}))
    check("B menerima broadcast A",
          wait_for(lambda: any(m["event"] == "message"
                               and (m["payload"] or {}).get("text") == "halo dari ana"
                               and m["from"] == ch_a.client_id
                               for m in got_b["broadcasts"])))
    sleep(0.3)
    check("broadcast TIDAK di-echo ke pengirim",
          not any((m["payload"] or {}).get("text") == "halo dari ana"
                  for m in got_a["broadcasts"]))

    # 4. Alias broadcast(): B kirim, A terima.
    data, err = ch_b.broadcast("message", {"text": "balasan budi"})
    check("A menerima broadcast() B",
          wait_for(lambda: any(m["event"] == "message"
                               and (m["payload"] or {}).get("text") == "balasan budi"
                               and m["from"] == ch_b.client_id
                               for m in got_a["broadcasts"])))

    # 5. Presence: keduanya track, keduanya saling melihat di sync.
    ch_a.track({"user": "ana"})
    ch_b.track({"user": "budi"})
    check("sync presence B berisi A",
          wait_for(lambda: any(p["event"] == "sync"
                               and (p["state"].get(ch_a.client_id) or {}).get("user") == "ana"
                               for p in got_b["presence"])))
    check("sync presence A berisi B",
          wait_for(lambda: any(p["event"] == "sync"
                               and (p["state"].get(ch_b.client_id) or {}).get("user") == "budi"
                               for p in got_a["presence"])))
    check("presence() snapshot berisi kedua user",
          (ch_a.presence().get(ch_a.client_id) or {}).get("user") == "ana"
          and (ch_a.presence().get(ch_b.client_id) or {}).get("user") == "budi",
          json.dumps(ch_a.presence()))

    # 6. Postgres changes + dedup berdasarkan seq.
    changes = []
    got_c = {"status": []}
    fb_c = create_client(base, PROJECT, API_KEY)
    ch_c = fb_c.channel("todos", opts) \
        .on("INSERT", lambda p: changes.append(p)) \
        .on("UPDATE", lambda p: changes.append(p)) \
        .on_status(lambda s: got_c["status"].append(s)) \
        .subscribe()
    check("channel tabel SUBSCRIBED",
          wait_for(lambda: "SUBSCRIBED" in got_c["status"]))
    check("table subscribe mengirim token",
          wait_for(lambda: any(s["table"] == "todos" and s["token"] == API_KEY
                               for s in server.subscribes)),
          json.dumps(server.subscribes))
    msg1 = server.emit_change("todos", "INSERT",
                              {"id": 1, "title": "Realtime row"})
    check("table INSERT change diterima",
          wait_for(lambda: any(p["event"] == "INSERT"
                               and (p["row"] or {}).get("title") == "Realtime row"
                               for p in changes)))
    msg2 = server.emit_change("todos", "UPDATE",
                              {"id": 1, "title": "Realtime row v2"},
                              old_row={"id": 1, "title": "Realtime row"})
    check("table UPDATE change membawa old_row",
          wait_for(lambda: any(p["event"] == "UPDATE"
                               and (p["row"] or {}).get("title") == "Realtime row v2"
                               and (p["old_row"] or {}).get("title") == "Realtime row"
                               for p in changes)))
    check("change INSERT diterima tepat 1x (live)",
          sum(1 for p in changes
              if p["event"] == "INSERT"
              and (p["row"] or {}).get("title") == "Realtime row") == 1)
    server.deliver_to_subs(msg1)  # kirim ulang pesan yang sama, seq sama
    sleep(0.3)
    check("duplikat seq yang sama didrop (tetap 1x)",
          sum(1 for p in changes
              if p["event"] == "INSERT"
              and (p["row"] or {}).get("title") == "Realtime row") == 1)

    # 7. Reconnect + replay: pesan yang tertinggal diterima via replay.
    got_c_status = []
    ch_c.on_status(lambda s: got_c_status.append(s))
    last_live_seq = ch_c.last_seq("change:todos")
    check("last_seq tercatat sebelum putus",
          last_live_seq == msg2["seq"], "last_seq=%s seq2=%s" % (last_live_seq, msg2["seq"]))
    server.terminate_client(ch_c.client_id)
    check("klien melaporkan CHANNEL_ERROR saat putus",
          wait_for(lambda: "CHANNEL_ERROR" in got_c_status, timeout=8.0))
    missed1 = server.emit_change("todos", "INSERT",
                                 {"id": 2, "title": "saat putus 1"})
    missed2 = server.emit_change("todos", "UPDATE",
                                 {"id": 2, "title": "saat putus 2"},
                                 old_row={"id": 2, "title": "saat putus 1"})
    check("replay diminta sejak last_seq yang terakhir dilihat",
          wait_for(lambda: any(r.get("table") == "todos"
                               and r.get("since") == last_live_seq
                               for r in server.replay_requests),
                   timeout=8.0),
          json.dumps(server.replay_requests))
    check("pesan tertinggal 1 diterima via replay",
          wait_for(lambda: any(p["event"] == "INSERT"
                               and (p["row"] or {}).get("title") == "saat putus 1"
                               for p in changes)))
    check("pesan tertinggal 2 diterima via replay",
          wait_for(lambda: any(p["event"] == "UPDATE"
                               and (p["row"] or {}).get("title") == "saat putus 2"
                               for p in changes)))
    sleep(0.3)
    check("replay tidak menduplikasi (saat putus 1 tetap 1x)",
          sum(1 for p in changes
              if (p["row"] or {}).get("title") == "saat putus 1") == 1)
    check("replay tidak menduplikasi (saat putus 2 tetap 1x)",
          sum(1 for p in changes
              if (p["row"] or {}).get("title") == "saat putus 2") == 1)
    check("replay TIDAK mengembalikan yang sudah diterima (INSERT awal tetap 1x)",
          sum(1 for p in changes
              if p["event"] == "INSERT"
              and (p["row"] or {}).get("title") == "Realtime row") == 1)

    # 8. Replay eksplisit dengan `since`: hanya yang belum diterima.
    msg5 = server.emit_change("todos", "INSERT",
                              {"id": 3, "title": "sebelum D subscribe 1"})
    msg6 = server.emit_change("todos", "INSERT",
                              {"id": 4, "title": "sebelum D subscribe 2"})
    sleep(0.2)  # C menerima keduanya live; D belum subscribe
    changes_d = []
    fb_d = create_client(base, PROJECT, API_KEY)
    ch_d = fb_d.channel("todos", opts) \
        .on("INSERT", lambda p: changes_d.append(p)) \
        .subscribe(since=msg5["seq"])
    check("replay eksplisit diminta sejak since yang diberikan",
          wait_for(lambda: any(r.get("table") == "todos"
                               and r.get("since") == msg5["seq"]
                               for r in server.replay_requests),
                   timeout=8.0),
          json.dumps(server.replay_requests))
    check("D hanya menerima pesan setelah since (seq6)",
          wait_for(lambda: any((p["row"] or {}).get("title") == "sebelum D subscribe 2"
                               for p in changes_d)))
    sleep(0.3)
    check("D TIDAK menerima pesan pada/ sebelum since (seq5)",
          not any((p["row"] or {}).get("title") == "sebelum D subscribe 1"
                  for p in changes_d))
    ch_d.unsubscribe()

    # 9. Reconnect channel chat: antrean terkirim, presence di-track ulang,
    #    replay broadcast diminta sejak seq terakhir.
    joins_before = server.join_count.get(ch_a.client_id, 0)
    tracks_before = server.track_count.get(ch_a.client_id, 0)
    b_before = len(got_b["broadcasts"])
    last_bcast_seq = ch_a.last_seq("broadcast:chat:lobby")
    server.terminate_client(ch_a.client_id)
    check("A melaporkan CHANNEL_ERROR saat putus",
          wait_for(lambda: "CHANNEL_ERROR" in got_a["status"], timeout=8.0))
    data, err = ch_a.send("message", {"text": "pesan saat putus"})
    check("send() saat putus diantre (queued)",
          err is None and data == {"ok": True, "queued": True},
          json.dumps({"data": data, "error": err}))
    check("klien join lagi setelah soket dimatikan server",
          wait_for(lambda: server.join_count.get(ch_a.client_id, 0) > joins_before,
                   timeout=8.0),
          "joins=%s" % server.join_count.get(ch_a.client_id))
    check("presence di-track ulang setelah reconnect",
          wait_for(lambda: server.track_count.get(ch_a.client_id, 0) > tracks_before,
                   timeout=8.0),
          "tracks=%s" % server.track_count.get(ch_a.client_id))
    check("B melihat A kembali di presence setelah reconnect",
          wait_for(lambda: any(p["event"] == "sync"
                               and (p["state"].get(ch_a.client_id) or {}).get("user") == "ana"
                               for p in got_b["presence"])))
    check("replay broadcast diminta sejak seq terakhir dilihat A",
          wait_for(lambda: any(r.get("channel") == "chat:lobby"
                               and r.get("since") == last_bcast_seq
                               for r in server.replay_requests),
                   timeout=8.0) if last_bcast_seq > 0 else True,
          json.dumps(server.replay_requests))
    check("pesan antrean terkirim setelah reconnect",
          wait_for(lambda: any((m["payload"] or {}).get("text") == "pesan saat putus"
                               for m in got_b["broadcasts"][b_before:])))
    sleep(0.3)
    check("replay TIDAK meng-echo pesan sendiri ke pengirim",
          not any((m["payload"] or {}).get("text") == "pesan saat putus"
                  for m in got_a["broadcasts"]))
    data, err = ch_b.send("message", {"text": "masih nyambung?"})
    check("chat tetap jalan setelah reconnect",
          wait_for(lambda: any((m["payload"] or {}).get("text") == "masih nyambung?"
                               for m in got_a["broadcasts"])))

    # 10. Channel private: anon ditolak, pemegang token diterima.
    anon_errors = []
    fb_anon = create_client(base, PROJECT)  # tanpa apiKey -> tanpa token
    ch_anon = fb_anon.channel("private:room", opts) \
        .on_error(lambda e: anon_errors.append(e)) \
        .subscribe()
    check("channel private menolak anon",
          wait_for(lambda: any("private" in e.get("message", "")
                               for e in anon_errors)),
          json.dumps(anon_errors))
    ch_anon.unsubscribe()
    priv_joined = []
    fb_priv = create_client(base, PROJECT, API_KEY)
    ch_priv = fb_priv.channel("private:room", opts) \
        .on_status(lambda s: priv_joined.append(s) if s == "SUBSCRIBED" else None) \
        .subscribe()
    check("channel private menerima apiKey",
          wait_for(lambda: len(priv_joined) == 1))
    ch_priv.unsubscribe()

    # 11. Unsubscribe menghentikan reconnect.
    joins_at_unsub = server.join_count.get(ch_a.client_id, 0)
    ch_a.unsubscribe()
    ch_b.unsubscribe()
    ch_c.unsubscribe()
    sleep(1.5)
    check("unsubscribe menghentikan reconnect",
          server.join_count.get(ch_a.client_id, 0) == joins_at_unsub,
          "joins=%s vs %s" % (server.join_count.get(ch_a.client_id), joins_at_unsub))
    check("status CLOSED diterima",
          "CLOSED" in got_a["status"] and "CLOSED" in got_b["status"])
    check("tidak ada error channel yang tak terduga",
          len(got_a["errors"]) == 0 and len(got_b["errors"]) == 0,
          json.dumps(got_a["errors"] + got_b["errors"]))

    server.shutdown()
    server.server_close()
    print("PY REALTIME TEST: %s (PASS=%d FAIL=%d)"
          % ("ALL PASS" if failures == 0 else "FAILURES", passed, failures))
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
