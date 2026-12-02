"""forgebase-py — the Python client for ForgeBase.

Python 3 standard library only: no pip dependencies (urllib + json +
base64). Mirrors forgebase-js: every method returns ``(data, error)``
— ``error`` is None on success, otherwise ``{"message": ..., "status":
...}`` — so callers never need try/except for ordinary API failures.

Realtime (Postgres changes + broadcast + presence) runs over one
WebSocket (``/realtime/v1``) on a background daemon thread, with a
minimal RFC 6455 client written on the standard library (``socket`` +
``ssl``) — still no pip dependencies. Handlers run on that thread, so
keep them short and thread-safe. ``send()``/``track()`` return the
usual ``(data, error)`` tuple; a message sent while the socket is down
is queued and flushed after reconnect (``data == {"ok": True,
"queued": True}``). Missed messages are fetched back with a ``replay``
request (everything after the highest ``seq`` seen per scope), and
duplicates — a replay overlapping a live delivery — are dropped by
that same ``seq``.

Usage::

    ch = fb.channel("todos").on("INSERT", lambda p: print(p["row"])).subscribe()
    ch.send("hello", {"text": "halo"})   # broadcast (needs a channel name)
    ch.track({"user": "ana"})            # presence
    ch.unsubscribe()

Usage::

    from forgebase import create_client

    fb = create_client("http://localhost:3000", "my-project-ref", "fbk_...")
    data, error = fb.auth.sign_up({"email": "user@example.com", "password": "secret123"})
    data, error = fb.from_("todos").select().eq("done", False).execute()
"""

import base64
import hashlib
import json
import mimetypes
import os
import re
import socket
import ssl
import struct
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

__all__ = ["create_client", "create_console_client", "ForgeBaseClient",
           "RealtimeChannel", "RealtimeClient"]

_FILTER_OPS = ("eq", "neq", "gt", "gte", "lt", "lte", "like")


def _ok(data):
    return data, None


def _fail(message, status=None):
    return None, {"message": message, "status": status}


def _unwrap_rpc_rows(body):
    """Shape the backend's RPC rows (``{"data": [...]}``, one dict per
    row, one key per output column) into what ``rpc()`` returns: None
    for a ``void`` function (``{"ok": True}`` and no ``data``), the
    single value for a one-row one-column result, a list of plain
    values when every row has exactly one column (scalar SETOF), and
    the row dicts unchanged otherwise (multi-column SETOF/TABLE)."""
    if not isinstance(body, dict) or body.get("data") is None:
        return None
    rows = body["data"] if isinstance(body["data"], list) else []
    if not all(isinstance(r, dict) and len(r) == 1 for r in rows):
        return rows
    values = [next(iter(r.values())) for r in rows]
    return values[0] if len(values) == 1 else values


def _read_jwt_claim(token, claim):
    """Read one claim from a JWT payload without verifying (client-side only)."""
    try:
        payload = token.split(".")[1]
        payload += "=" * (-len(payload) % 4)
        decoded = json.loads(base64.urlsafe_b64decode(payload))
        return decoded.get(claim)
    except Exception:
        return None


class _State:
    def __init__(self, base_url, ref, api_key=None, console_token=None):
        self.base_url = base_url.rstrip("/")
        self.ref = ref
        self.api_key = api_key
        self.console_token = console_token
        self.user_token = None
        self.on_auth_state_change = None


def _request(state, path, method="GET", body=None, token="apikey", raw_bytes=False):
    """Low-level request. Returns (parsed_body_or_bytes, error)."""
    url = state.base_url + path
    headers = {}
    data = None
    if body is not None:
        if isinstance(body, (bytes, bytearray)):
            data = bytes(body)
        else:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
    if token == "user" and state.user_token:
        headers["Authorization"] = "Bearer " + state.user_token
    elif token == "console" and state.console_token:
        headers["Authorization"] = "Bearer " + state.console_token
    elif token == "apikey" and state.api_key:
        headers["apikey"] = state.api_key
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            raw = res.read()
            if raw_bytes:
                return _ok(raw)
            if not raw:
                return _ok(None)
            try:
                return _ok(json.loads(raw.decode("utf-8")))
            except (ValueError, UnicodeDecodeError):
                return _ok(raw.decode("utf-8", "replace"))
    except urllib.error.HTTPError as e:
        raw = e.read()
        message = "request failed with HTTP %d" % e.code
        try:
            parsed = json.loads(raw.decode("utf-8"))
            if isinstance(parsed, dict) and isinstance(parsed.get("error"), str):
                message = parsed["error"]
        except (ValueError, UnicodeDecodeError):
            if raw:
                message = raw.decode("utf-8", "replace")
        return _fail(message, e.code)
    except urllib.error.URLError as e:
        return _fail("network error: %s" % e.reason)
    except OSError as e:
        return _fail("network error: %s" % e)


class QueryBuilder:
    """PostgREST-style query builder: select/insert/update/delete + filters."""

    def __init__(self, state, table):
        self._state = state
        self._table = table
        self._filters = []
        self._orders = []
        self._select_cols = None
        self._limit = None
        self._offset = None
        self._pending = None  # ("update", patch) or ("delete",)

    def select(self, columns="*"):
        self._select_cols = columns
        return self

    def eq(self, column, value):
        return self._filter("eq", column, value)

    def neq(self, column, value):
        return self._filter("neq", column, value)

    def gt(self, column, value):
        return self._filter("gt", column, value)

    def gte(self, column, value):
        return self._filter("gte", column, value)

    def lt(self, column, value):
        return self._filter("lt", column, value)

    def lte(self, column, value):
        return self._filter("lte", column, value)

    def like(self, column, value):
        return self._filter("like", column, value)

    def order(self, column, ascending=True):
        self._orders.append("%s.%s" % (column, "asc" if ascending else "desc"))
        return self

    def limit(self, n):
        self._limit = n
        return self

    def offset(self, n):
        self._offset = n
        return self

    def _filter(self, op, column, value):
        if op not in _FILTER_OPS:
            raise ValueError("unknown filter operator: %s" % op)
        if isinstance(value, bool):
            rendered = "true" if value else "false"
        else:
            rendered = str(value)
        self._filters.append(
            "%s=%s.%s" % (column, op, urllib.parse.quote(rendered, safe=""))
        )
        return self

    def _query_string(self):
        q = {}
        if self._select_cols and self._select_cols != "*":
            q["select"] = self._select_cols
        if self._limit is not None:
            q["limit"] = str(self._limit)
        if self._offset is not None:
            q["offset"] = str(self._offset)
        if self._orders:
            q["order"] = ",".join(self._orders)
        base = urllib.parse.urlencode(q)
        extra = "&".join(self._filters)
        return "&".join(p for p in (base, extra) if p)

    def _url(self):
        qs = self._query_string()
        path = "/api/v1/%s/tables/%s" % (self._state.ref, self._table)
        return path + ("?" + qs if qs else "")

    def execute(self):
        """Run the built SELECT — or the pending update/delete, if set."""
        if self._pending is not None and self._pending[0] == "update":
            _, patch = self._pending
            return _request(self._state, self._url(), method="PATCH", body=patch)
        if self._pending is not None and self._pending[0] == "delete":
            return _request(self._state, self._url(), method="DELETE")
        return _request(self._state, self._url())

    def insert(self, row):
        """Insert one row (or a list of rows — the server inserts the first)."""
        return _request(
            self._state,
            "/api/v1/%s/tables/%s" % (self._state.ref, self._table),
            method="POST",
            body=row,
        )

    def update(self, patch):
        """Set the pending update; chain filters, then call execute()."""
        self._pending = ("update", patch)
        return self

    def delete(self):
        """Set the pending delete; chain filters, then call execute()."""
        self._pending = ("delete",)
        return self

    def single(self):
        """First matching row, or (None, error)."""
        data, error = self.limit(1).execute()
        if error is not None:
            return None, error
        rows = (data or {}).get("data") or []
        return (rows[0] if rows else None), None


class AuthClient:
    def __init__(self, state):
        self._state = state
        self._session = None

    @property
    def session(self):
        return self._session

    def _set_session(self, session):
        self._session = session
        self._state.user_token = session["token"] if session else None
        if self._state.on_auth_state_change is not None:
            self._state.on_auth_state_change(session)

    def sign_up(self, credentials):
        """Sign up an end user. Also signs them in (returns a session)."""
        data, error = _request(
            self._state, "/auth/%s/signup" % self._state.ref,
            method="POST", body=credentials, token="none",
        )
        if error is not None:
            return None, error
        session = {"token": data["token"], "user": data["user"]}
        self._set_session(session)
        return session, None

    def sign_in(self, credentials):
        """Sign in. MFA users get {"mfa_required": True, "mfa_token": ...}."""
        data, error = _request(
            self._state, "/auth/%s/login" % self._state.ref,
            method="POST", body=credentials, token="none",
        )
        if error is not None:
            return None, error
        if data.get("mfa_required"):
            return {"mfa_required": True, "mfa_token": data["mfa_token"]}, None
        session = {"token": data["token"], "user": data["user"]}
        self._set_session(session)
        return session, None

    def get_user(self):
        """Get the current user from the server."""
        data, error = _request(
            self._state, "/auth/%s/me" % self._state.ref, token="user"
        )
        if error is not None:
            return None, error
        return data["user"], None

    def sign_out(self):
        """Sign out locally and revoke the server session."""
        if self._session is not None:
            sid = _read_jwt_claim(self._session["token"], "sid")
            if isinstance(sid, str) and sid:
                _request(
                    self._state,
                    "/auth/%s/sessions/%s" % (self._state.ref, urllib.parse.quote(sid, safe="")),
                    method="DELETE",
                    token="user",
                )
        self._set_session(None)
        return {"ok": True}, None

    def reset_password_for_email(self, email):
        """Request a password-reset email. Always succeeds (no enumeration)."""
        return _request(
            self._state, "/auth/%s/recover" % self._state.ref,
            method="POST", body={"email": email}, token="none",
        )

    def reset_password(self, token, password):
        """Complete a password reset with the token from the email."""
        return _request(
            self._state, "/auth/%s/reset-password" % self._state.ref,
            method="POST", body={"token": token, "password": password}, token="none",
        )

    def sign_in_with_magic_link(self, email):
        """Request a magic-link email. Always succeeds (no enumeration)."""
        return _request(
            self._state, "/auth/%s/magic-link" % self._state.ref,
            method="POST", body={"email": email}, token="none",
        )

    def verify_magic_link(self, token):
        """Verify a magic-link token — returns a session."""
        data, error = _request(
            self._state, "/auth/%s/magic-link/verify" % self._state.ref,
            method="POST", body={"token": token}, token="none",
        )
        if error is not None:
            return None, error
        session = {"token": data["token"], "user": data["user"]}
        self._set_session(session)
        return session, None


class StorageBucket:
    def __init__(self, state, bucket):
        self._state = state
        self._bucket = bucket

    def list(self):
        """List files in the bucket."""
        return _request(
            self._state,
            "/storage/v1/%s/buckets/%s/files" % (self._state.ref, self._bucket),
        )

    def upload(self, path, content):
        """Upload a file. ``content`` may be str, bytes, or bytearray."""
        if isinstance(content, str):
            raw = content.encode("utf-8")
        else:
            raw = bytes(content)
        filename = path.split("/")[-1] or "file"
        boundary = uuid.uuid4().hex
        mime = mimetypes.guess_type(filename)[0] or "application/octet-stream"
        body = (
            ("--%s\r\n" % boundary).encode()
            + ('Content-Disposition: form-data; name="file"; filename="%s"\r\n' % filename).encode()
            + ("Content-Type: %s\r\n\r\n" % mime).encode()
            + raw
            + ("\r\n--%s--\r\n" % boundary).encode()
        )
        url = self._state.base_url + "/storage/v1/%s/buckets/%s/upload" % (
            self._state.ref, self._bucket)
        headers = {
            "Content-Type": "multipart/form-data; boundary=%s" % boundary,
        }
        if self._state.api_key:
            headers["apikey"] = self._state.api_key
        req = urllib.request.Request(url, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=60) as res:
                raw_resp = res.read()
                try:
                    return json.loads(raw_resp.decode("utf-8")), None
                except ValueError:
                    return raw_resp.decode("utf-8", "replace"), None
        except urllib.error.HTTPError as e:
            raw_resp = e.read()
            message = "request failed with HTTP %d" % e.code
            try:
                parsed = json.loads(raw_resp.decode("utf-8"))
                if isinstance(parsed, dict) and isinstance(parsed.get("error"), str):
                    message = parsed["error"]
            except ValueError:
                pass
            return None, {"message": message, "status": e.code}
        except (urllib.error.URLError, OSError) as e:
            return None, {"message": "network error: %s" % e, "status": None}

    def download(self, path):
        """Download a file as bytes."""
        return _request(
            self._state,
            "/storage/v1/%s/buckets/%s/%s"
            % (self._state.ref, self._bucket, urllib.parse.quote(path, safe="")),
            raw_bytes=True,
        )

    def remove(self, path):
        return _request(
            self._state,
            "/storage/v1/%s/buckets/%s/%s"
            % (self._state.ref, self._bucket, urllib.parse.quote(path, safe="")),
            method="DELETE",
        )


class StorageClient:
    def __init__(self, state):
        self._state = state

    def from_(self, bucket):
        return StorageBucket(self._state, bucket)

    def create_bucket(self, name, public=False):
        """Create a bucket (console JWT required)."""
        return _request(
            self._state,
            "/storage/v1/%s/buckets" % self._state.ref,
            method="POST",
            body={"name": name, "public": public},
            token="console",
        )


class FunctionsClient:
    def __init__(self, state):
        self._state = state

    def invoke(self, slug, input=None):
        return _request(
            self._state,
            "/functions/v1/%s/%s" % (self._state.ref, slug),
            method="POST",
            body=input if input is not None else {},
        )


class ConsoleClient:
    """Console operations — require an console JWT (see create_console_client)."""

    def __init__(self, state):
        self._state = state

    def list_projects(self):
        return _request(self._state, "/projects", token="console")

    def create_project(self, name):
        return _request(
            self._state, "/projects", method="POST",
            body={"name": name}, token="console",
        )

    def delete_project(self, ref):
        return _request(
            self._state, "/projects/%s" % ref, method="DELETE", token="console"
        )

    def sql(self, sql, allow_write=False, project_ref=None):
        """Run SQL as a console user (read-only unless allow_write is set)."""
        body = {"sql": sql, "allowWrite": allow_write}
        if project_ref is not None:
            body["projectRef"] = project_ref
        return _request(
            self._state, "/api/v1/sql", method="POST", body=body, token="console"
        )

    def list_users(self, project_ref):
        return _request(
            self._state, "/auth/%s/users" % project_ref, token="console"
        )

    def get_audit_log(self, project_ref=None):
        q = ("?project_ref=%s" % urllib.parse.quote(project_ref, safe="")) if project_ref else ""
        return _request(self._state, "/api/v1/audit" + q, token="console")


_WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
_TABLE_NAME_RE = re.compile(r"^[a-z0-9_]+$")
_CHANNEL_NAME_RE = re.compile(r"^[A-Za-z0-9_:.-]{1,64}$")
# Server limit is 1 MiB per message; refuse anything far beyond that
# rather than buffering unbounded data from a hostile peer.
_MAX_WS_MESSAGE = 8 * 1024 * 1024


def _random_client_id():
    return "client-" + uuid.uuid4().hex[:16]


class _WebSocket:
    """Minimal WebSocket client (RFC 6455) on the standard library.

    Only what RealtimeChannel needs: text frames, ping/pong/close,
    fragmented messages, ``ws``/``wss``. Client frames are masked, as
    the spec requires. No dependencies, no proxy support (a raw socket
    cannot honour ``http_proxy`` — see the RealtimeChannel docstring).
    """

    def __init__(self, url, on_message, on_pong=None):
        parsed = urllib.parse.urlparse(url)
        self._host = parsed.hostname
        self._port = parsed.port or (443 if parsed.scheme == "wss" else 80)
        self._secure = parsed.scheme == "wss"
        self._path = parsed.path or "/"
        if parsed.query:
            self._path += "?" + parsed.query
        self._on_message = on_message
        self._on_pong = on_pong
        self._sock = None
        self._closed = True
        self._send_lock = threading.Lock()
        self._recv_buf = bytearray()

    @property
    def is_open(self):
        return self._sock is not None and not self._closed

    def connect(self, timeout=10):
        """HTTP Upgrade handshake. Raises OSError on any failure."""
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        sock = socket.create_connection((self._host, self._port), timeout=timeout)
        try:
            if self._secure:
                sock = ssl.create_default_context().wrap_socket(
                    sock, server_hostname=self._host)
            sock.settimeout(timeout)
            sock.sendall((
                "GET %s HTTP/1.1\r\n" % self._path
                + "Host: %s\r\n" % self._host
                + "Upgrade: websocket\r\n"
                + "Connection: Upgrade\r\n"
                + "Sec-WebSocket-Key: %s\r\n" % key
                + "Sec-WebSocket-Version: 13\r\n\r\n"
            ).encode("ascii"))
            resp = b""
            while b"\r\n\r\n" not in resp:
                chunk = sock.recv(4096)
                if not chunk:
                    raise OSError("websocket handshake: connection closed")
                resp += chunk
                if len(resp) > 8192:
                    raise OSError("websocket handshake: response too large")
            head = resp.split(b"\r\n\r\n", 1)[0].decode("latin-1")
            lines = head.split("\r\n")
            if not lines or not lines[0].startswith("HTTP/1.1 101"):
                raise OSError("websocket handshake: unexpected status: %s"
                              % (lines[0] if lines else ""))
            accept = None
            for line in lines[1:]:
                if line.lower().startswith("sec-websocket-accept:"):
                    accept = line.split(":", 1)[1].strip()
            expected = base64.b64encode(hashlib.sha1(
                (key + _WS_GUID).encode("ascii")).digest()).decode("ascii")
            if accept != expected:
                raise OSError("websocket handshake: bad Sec-WebSocket-Accept")
        except Exception:
            try:
                sock.close()
            except Exception:
                pass
            raise
        sock.settimeout(1.0)
        self._sock = sock
        self._closed = False

    def _send_frame(self, opcode, payload):
        if self._closed or self._sock is None:
            raise OSError("websocket is closed")
        mask = os.urandom(4)
        length = len(payload)
        header = bytearray([0x80 | opcode])
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header += struct.pack(">H", length)
        else:
            header.append(0x80 | 127)
            header += struct.pack(">Q", length)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        with self._send_lock:
            self._sock.sendall(bytes(header) + mask + masked)

    def send_text(self, text):
        self._send_frame(0x1, text.encode("utf-8"))

    def send_pong(self, payload=b""):
        self._send_frame(0xA, payload)

    def _recv_exact(self, n):
        while len(self._recv_buf) < n:
            try:
                chunk = self._sock.recv(65536)
            except socket.timeout:
                if self._closed:
                    raise OSError("websocket closed")
                continue
            if not chunk:
                raise OSError("websocket closed by peer")
            self._recv_buf += chunk
        out = bytes(self._recv_buf[:n])
        del self._recv_buf[:n]
        return out

    def _read_frame(self):
        head = self._recv_exact(2)
        fin = head[0] & 0x80
        opcode = head[0] & 0x0F
        masked = head[1] & 0x80
        length = head[1] & 0x7F
        if length == 126:
            length = struct.unpack(">H", self._recv_exact(2))[0]
        elif length == 127:
            length = struct.unpack(">Q", self._recv_exact(8))[0]
        if length > _MAX_WS_MESSAGE:
            raise OSError("websocket message too large")
        mask = self._recv_exact(4) if masked else None
        payload = self._recv_exact(length)
        if mask:
            payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        return fin, opcode, payload

    def recv_loop(self):
        """Block reading frames until the socket closes or errors.

        Text messages go to ``on_message``; ping is answered with pong
        automatically. Never raises — a dead socket just ends the loop.
        """
        fragments = bytearray()
        try:
            while not self._closed:
                fin, opcode, payload = self._read_frame()
                if opcode == 0x9:  # ping
                    try:
                        self.send_pong(payload)
                    except Exception:
                        pass
                    continue
                if opcode == 0xA:  # pong
                    if self._on_pong is not None:
                        try:
                            self._on_pong()
                        except Exception:
                            pass
                    continue
                if opcode == 0x8:  # close
                    break
                if opcode == 0x0:  # continuation
                    fragments += payload
                    if fin:
                        text = bytes(fragments).decode("utf-8", "replace")
                        fragments = bytearray()
                        self._on_message(text)
                    continue
                if opcode == 0x1:  # text
                    if fin:
                        self._on_message(payload.decode("utf-8", "replace"))
                    else:
                        fragments = bytearray(payload)
                    continue
                # Unknown opcode: ignore (future server extensions).
        except Exception:
            pass
        finally:
            self.close()

    def close(self):
        if self._closed and self._sock is None:
            return
        self._closed = True
        sock, self._sock = self._sock, None
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except Exception:
                pass
            try:
                sock.close()
            except Exception:
                pass


class RealtimeChannel:
    """Realtime channel: Postgres Changes + Broadcast + Presence over
    one WebSocket (``/realtime/v1``), mirroring forgebase-js and the
    server protocol in ``backend/src/realtime.ts``.

    ::

        ch = fb.channel("lobby") \\
            .on_broadcast("message", lambda p: print(p["payload"])) \\
            .on_presence("sync", lambda p: print("online:", p["state"])) \\
            .subscribe()
        ch.send("message", {"text": "halo"})
        ch.track({"user": "ana"})

    ``channel(name)`` is one room: when change handlers (``on("INSERT"
    | ...)``) are registered and ``name`` is a valid table name,
    ``subscribe()`` also subscribes to that table's changes (with the
    caller's token, so RLS applies); otherwise it only joins the
    broadcast room. Broadcast and presence share the same socket, so
    one ``subscribe()`` covers all three. Messages sent while the
    socket is down are queued and flushed after reconnect (including
    the re-``track`` of the last presence state). Messages missed
    while down are fetched back with a ``replay`` request (everything
    after the highest ``seq`` seen); duplicates — a replay overlapping
    a live delivery — are dropped by that same ``seq``.

    Options (dict, snake_case — the JS names in parentheses):

    - ``client_id`` — stable identity for presence. Defaults to a
      random id, kept across reconnects.
    - ``reconnect`` (default True) — reconnect automatically after an
      unexpected close.
    - ``reconnect_base_delay_ms`` (default 1000) — first reconnect
      delay; doubles each attempt.
    - ``reconnect_max_delay_ms`` (default 30000) — cap for the delay.
    - ``ping_interval_ms`` (default 30000) — keepalive interval; 0
      disables it.
    - ``replay`` (default True) — fetch missed messages on reconnect.

    Threading: the socket runs on a background daemon thread and all
    handlers (``on`` / ``on_broadcast`` / ``on_presence`` /
    ``on_status`` / ``on_error``) run on that thread — keep them short,
    thread-safe, and non-blocking. A handler that raises is swallowed
    so one bad callback cannot kill the channel. ``send()`` /
    ``track()`` are safe to call from any thread and return the usual
    ``(data, error)`` tuple instead of raising.

    Limitations (honest): the socket is a raw TCP socket, so
    ``http_proxy``/``https_proxy`` environment variables are NOT
    honoured — the realtime connection goes direct, while the REST
    calls in this SDK go through urllib (which does honour them). There
    is no async API: this SDK is synchronous, so realtime is
    callback-based on a thread, not ``async for``. ``send()`` reports
    ``{"queued": True}`` when offline rather than blocking until the
    reconnect — poll the status handler (``SUBSCRIBED``) if delivery
    timing matters.
    """

    def __init__(self, state, name, opts=None):
        opts = opts or {}
        self._state = state
        self._name = name
        self._client_id = opts.get("client_id") or _random_client_id()
        self._reconnect = opts.get("reconnect", True)
        self._reconnect_base_delay_ms = opts.get("reconnect_base_delay_ms", 1000)
        self._reconnect_max_delay_ms = opts.get("reconnect_max_delay_ms", 30000)
        self._ping_interval_ms = opts.get("ping_interval_ms", 30000)
        self._replay = opts.get("replay", True)
        self._change_handlers = []     # (event, cb)
        self._broadcast_handlers = []  # (event, cb)
        self._presence_handlers = []   # (event, cb)
        self._status_handlers = []
        self._error_handlers = []
        self._queue = []  # raw JSON strings waiting for (re)join; max 200
        self._queue_lock = threading.Lock()
        self._ws = None
        self._joined = False
        self._table_subscribed = False
        self._status_emitted = False
        self._closed = False
        self._reconnect_attempts = 0
        self._tracked_state = None
        self._table_filter = None
        self._presence_snapshot = {}
        self._last_error = None
        self._last_pong_at = None
        # Highest `seq` seen per scope ("change:<table>" /
        # "broadcast:<channel>"). Survives reconnects: on re-subscribe
        # the channel replays everything after this point, and any
        # message at or below it is dropped as a duplicate.
        self._last_seq_by_scope = {}
        # Scopes already replay-requested on the current connection.
        self._replay_requested = set()
        self._stop = threading.Event()
        self._thread = None
        self._ping_thread = None

    @property
    def client_id(self):
        """This channel's stable client id (used as `from` and in presence)."""
        return self._client_id

    @property
    def error(self):
        """Last server error received on this channel, if any."""
        return self._last_error

    def presence(self):
        """Last known full presence snapshot for this channel."""
        return dict(self._presence_snapshot)

    def presence_state(self):
        """Alias of ``presence()``."""
        return self.presence()

    def last_seq(self, scope):
        """Highest ``seq`` seen for a scope (``"change:<table>"`` or
        ``"broadcast:<channel>"``); 0 when nothing was seen yet."""
        return self._last_seq_by_scope.get(scope, 0)

    def on(self, event, cb):
        """Postgres change handler (``INSERT`` / ``UPDATE`` / ``DELETE`` / ``"*"``)."""
        self._change_handlers.append((event, cb))
        return self

    def on_broadcast(self, event, cb):
        """Broadcast handler for one event name, or ``"*"`` for every broadcast."""
        self._broadcast_handlers.append((event, cb))
        return self

    def on_presence(self, event, cb):
        """Presence handler for ``"sync"`` | ``"join"`` | ``"leave"``, or ``"*"``."""
        self._presence_handlers.append((event, cb))
        return self

    def on_status(self, cb):
        """Status handler (``SUBSCRIBED`` / ``CHANNEL_ERROR`` / ``CLOSED``)."""
        self._status_handlers.append(cb)
        return self

    def on_error(self, cb):
        """Server-error handler (e.g. private channel rejected, RLS 403)."""
        self._error_handlers.append(cb)
        return self

    def subscribe(self, status_cb=None, filter=None, since=None):
        """Open the socket (or re-open after ``unsubscribe()``), join
        the room and — when change handlers are registered — subscribe
        to the table. The current token (end-user JWT, else console
        JWT, else API key) is sent with both messages, so the socket
        is never forced to anon. ``filter`` (optional) is server-side
        row filtering for the table subscription: one filter or an
        array (AND), each either an object ``{"column", "op",
        "value"}`` or a string ``"column=op.value"`` (e.g.
        ``"status=eq.active"``). ``since`` (optional) seeds the
        highest-seen ``seq`` for both scopes, so the first replay
        request asks for everything after ``since`` (and live messages
        at or below it are dropped as already seen)."""
        if status_cb is not None:
            self._status_handlers.append(status_cb)
        if filter is not None:
            self._table_filter = filter
        if since is not None:
            for scope in ("change:%s" % self._name,
                          "broadcast:%s" % self._name,
                          "broadcast:db:%s" % self._name):
                self._last_seq_by_scope[scope] = since
        self._closed = False
        if self._thread is not None and self._thread.is_alive():
            # Restart while the old thread is still winding down from
            # unsubscribe(): clear the stop flag so it keeps running as
            # the live thread instead of exiting — unless it already
            # decided to exit, in which case start a fresh thread.
            self._stop.clear()
            self._start_ping_thread()
            time.sleep(0.05)
            if not self._thread.is_alive():
                self._ensure_connected()
            return self
        self._ensure_connected()
        return self

    def send(self, event, payload=None):
        """Broadcast an event to every OTHER member of the channel (the
        server never echoes to the sender). Queued while offline; the
        returned ``(data, error)`` reports ``{"ok": True, "queued":
        False}`` when sent immediately and ``{"queued": True}`` when
        queued for after (re)join."""
        if self._closed:
            return _fail("channel is closed (unsubscribed)")
        self._ensure_connected()
        raw = json.dumps({
            "type": "broadcast",
            "project": self._state.ref,
            "channel": self._name,
            "event": event,
            "payload": payload,
        })
        return self._send_or_queue(raw)

    def broadcast(self, event, payload=None):
        """Alias of ``send()`` (Supabase-style name)."""
        return self.send(event, payload)

    def track(self, state):
        """Publish presence state for this channel (e.g. ``{"user":
        "ana"}``). The state is re-published automatically after every
        reconnect. Pass ``None`` to stop tracking (see ``untrack()``)."""
        if self._closed:
            return _fail("channel is closed (unsubscribed)")
        self._tracked_state = state
        self._ensure_connected()
        raw = json.dumps({
            "type": "track",
            "project": self._state.ref,
            "channel": self._name,
            "state": state,
        })
        return self._send_or_queue(raw)

    def untrack(self):
        """Stop tracking presence on this channel."""
        return self.track(None)

    def request_replay(self, kind="change", since=None):
        """Ask the server for everything missed since ``since`` (or
        since the highest ``seq`` seen on that scope when ``since`` is
        None). ``kind`` is ``"change"`` (table scope) or
        ``"broadcast"`` (channel scope). Normally automatic on
        (re-)subscribe; this is the manual escape hatch."""
        if not self._replay:
            return
        ws = self._ws
        if ws is None or not ws.is_open:
            return
        scope_key = ("change:%s" % self._name if kind == "change"
                     else "broadcast:%s" % self._name)
        if scope_key in self._replay_requested:
            return
        if since is None:
            since = self._last_seq_by_scope.get(scope_key)
        if not since or since <= 0:
            return
        self._replay_requested.add(scope_key)
        try:
            ws.send_text(json.dumps({
                "type": "replay",
                "project": self._state.ref,
                ("table" if kind == "change" else "channel"): self._name,
                "since": since,
            }))
        except Exception:
            # Socket is going away; the next reconnect retries.
            self._replay_requested.discard(scope_key)

    def unsubscribe(self):
        """Leave the room and the table subscription; stops reconnecting."""
        if self._closed and self._ws is None:
            return
        self._closed = True
        self._stop.set()
        with self._queue_lock:
            self._queue = []
        ws = self._ws
        try:
            if ws is not None and ws.is_open:
                try:
                    ws.send_text(json.dumps({
                        "type": "leave",
                        "project": self._state.ref,
                        "channel": self._name,
                    }))
                except Exception:
                    pass
                if self._needs_table_subscribe():
                    try:
                        ws.send_text(json.dumps({
                            "type": "unsubscribe",
                            "project": self._state.ref,
                            "table": self._name,
                        }))
                    except Exception:
                        pass
        finally:
            if ws is not None:
                ws.close()
            self._ws = None
        self._joined = False
        self._table_subscribed = False
        self._emit_status("CLOSED")

    # -- internals ---------------------------------------------------------

    def _auth_token(self):
        """Token for the WS handshake: user JWT first, then console JWT, then API key."""
        state = self._state
        return state.user_token or state.console_token or state.api_key

    def _needs_table_subscribe(self):
        """True when a table subscription is wanted (change handlers + table-like name)."""
        return len(self._change_handlers) > 0 and bool(_TABLE_NAME_RE.match(self._name))

    def _ws_url(self):
        base = self._state.base_url
        if base.startswith("https://"):
            ws_base = "wss://" + base[len("https://"):]
        elif base.startswith("http://"):
            ws_base = "ws://" + base[len("http://"):]
        else:
            ws_base = base
        return ws_base + "/realtime/v1"

    def _ensure_connected(self):
        if self._closed:
            return
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True,
                                        name="forgebase-realtime")
        self._thread.start()
        self._start_ping_thread()

    def _start_ping_thread(self):
        if self._ping_interval_ms <= 0:
            return
        if self._ping_thread is not None and self._ping_thread.is_alive():
            return
        self._ping_thread = threading.Thread(target=self._ping_loop, daemon=True,
                                             name="forgebase-realtime-ping")
        self._ping_thread.start()

    def _ping_loop(self):
        interval = self._ping_interval_ms / 1000.0
        while not self._stop.wait(interval):
            ws = self._ws
            if ws is not None and ws.is_open:
                try:
                    ws.send_text(json.dumps({"type": "ping"}))
                except Exception:
                    pass

    def _mark_pong(self):
        self._last_pong_at = time.time()

    def _sleep_backoff(self):
        """Sleep the reconnect delay; True when told to stop meanwhile."""
        delay_ms = min(self._reconnect_base_delay_ms
                       * (2 ** max(self._reconnect_attempts - 1, 0)),
                       self._reconnect_max_delay_ms)
        return self._stop.wait(delay_ms / 1000.0)

    def _run(self):
        """Background thread: connect, read, reconnect with backoff."""
        url = self._ws_url()
        while not self._stop.is_set():
            if self._closed:
                return
            ws = _WebSocket(url, on_message=self._on_message,
                            on_pong=self._mark_pong)
            try:
                ws.connect(timeout=10)
            except Exception:
                if self._closed or not self._reconnect or self._stop.is_set():
                    return
                self._emit_status("CHANNEL_ERROR")
                self._reconnect_attempts += 1
                if self._sleep_backoff():
                    return
                continue
            self._ws = ws
            self._joined = False
            self._table_subscribed = False
            self._status_emitted = False
            # A new connection may replay once per scope (lastSeq
            # survives — it is the whole point of the replay).
            self._replay_requested = set()
            self._reconnect_attempts = 0
            if self._closed or self._stop.is_set():
                # Unsubscribed while the handshake was in flight.
                ws.close()
                self._ws = None
                return
            try:
                self._send_open_messages()
            except Exception:
                pass
            if self._closed or self._stop.is_set():
                ws.close()
                self._ws = None
                return
            ws.recv_loop()
            if self._ws is ws:
                self._ws = None
            self._joined = False
            self._table_subscribed = False
            if self._closed or not self._reconnect or self._stop.is_set():
                return
            # Let callers know the socket dropped (e.g. so they can
            # queue work until SUBSCRIBED fires again), then reconnect
            # with backoff.
            self._emit_status("CHANNEL_ERROR")
            self._reconnect_attempts += 1
            if self._sleep_backoff():
                return

    def _send_open_messages(self):
        ws = self._ws
        if ws is None:
            return
        token = self._auth_token()
        if self._needs_table_subscribe():
            msg = {"type": "subscribe", "project": self._state.ref,
                   "table": self._name}
            if token:
                msg["token"] = token
            if self._table_filter is not None:
                msg["filter"] = self._table_filter
            ws.send_text(json.dumps(msg))
        join = {"type": "join", "project": self._state.ref,
                "channel": self._name, "client_id": self._client_id}
        if token:
            join["token"] = token
        ws.send_text(json.dumps(join))
        if self._tracked_state is not None:
            ws.send_text(json.dumps({
                "type": "track", "project": self._state.ref,
                "channel": self._name, "state": self._tracked_state,
            }))
        # Queued broadcasts/tracks go out after the join (the server
        # processes messages in order, so join is always handled first).
        self._flush_queue()

    def _on_message(self, text):
        try:
            msg = json.loads(text)
        except ValueError:
            return
        if isinstance(msg, dict):
            self._dispatch(msg)

    def _dispatch(self, msg):
        msg_type = str(msg.get("type") or "")
        if msg_type == "replay":
            # Replay answer: each message is a normal change/broadcast
            # with a seq, dispatched through the same path (so the seq
            # dedup below drops anything already seen live).
            messages = msg.get("messages")
            if isinstance(messages, list):
                for m in messages:
                    if isinstance(m, dict):
                        self._dispatch(m)
            return
        if msg_type == "subscribed":
            self._table_subscribed = True
            self.request_replay("change")
            self._maybe_emit_subscribed()
            return
        if msg_type == "joined":
            self._joined = True
            if isinstance(msg.get("client_id"), str) and msg.get("client_id"):
                self._client_id = msg["client_id"]
            self._flush_queue()
            self.request_replay("broadcast")
            self._maybe_emit_subscribed()
            return
        if msg_type == "pong":
            self._last_pong_at = time.time()
            return
        if msg_type == "error":
            err = {"message": str(msg.get("error") or "realtime error")}
            if type(msg.get("status")) is int:
                err["status"] = msg["status"]
            self._last_error = err
            for cb in list(self._error_handlers):
                try:
                    cb(err)
                except Exception:
                    pass
            self._emit_status("CHANNEL_ERROR")
            return
        if msg_type == "change":
            table = str(msg.get("table") or "")
            if table != self._name and "db:%s" % table != self._name:
                return
            event = str(msg.get("event") or "")
            if event not in ("INSERT", "UPDATE", "DELETE"):
                return
            if not self._note_seq("change:%s" % table, msg.get("seq")):
                return
            payload = {
                "event": event,
                "table": table,
                "row": msg.get("row"),
                "old_row": msg.get("old_row"),
            }
            if msg.get("truncated"):
                payload["truncated"] = True
            for h_event, cb in list(self._change_handlers):
                if h_event == "*" or h_event == event:
                    try:
                        cb(payload)
                    except Exception:
                        pass
            return
        if msg_type == "broadcast":
            channel = str(msg.get("channel") or "")
            event = str(msg.get("event") or "message")
            if not self._note_seq("broadcast:%s" % channel, msg.get("seq")):
                return
            # Database broadcast: a table change relayed on `db:<table>`.
            # Surface it to change handlers too (with old_row intact).
            if channel.startswith("db:"):
                inner = msg.get("payload")
                if isinstance(inner, dict):
                    table = str(inner.get("table") or channel[3:])
                    if (table == self._name or channel == self._name) \
                            and "row" in inner:
                        if event in ("INSERT", "UPDATE", "DELETE"):
                            change = {
                                "event": event,
                                "table": table,
                                "row": inner.get("row"),
                                "old_row": inner.get("old_row"),
                            }
                            for h_event, cb in list(self._change_handlers):
                                if h_event == "*" or h_event == event:
                                    try:
                                        cb(change)
                                    except Exception:
                                        pass
            # Broadcasts carry no `table` field — they must NOT be
            # dropped by the change filter above; they are dispatched
            # here, by channel.
            if channel != self._name:
                return
            # The live path never echoes to the sender, but a replay
            # answer is per-channel history: it can contain a broadcast
            # this client sent itself before the drop. Drop it here —
            # the seq above is already recorded, so it is never
            # redelivered — instead of surprising the caller with
            # their own message back. (forgebase-js does not filter
            # this; the live path makes it invisible there too.)
            if str(msg.get("from") or "") == self._client_id:
                return
            payload = {
                "event": event,
                "payload": msg.get("payload"),
                "from": str(msg.get("from") or ""),
                "channel": channel,
            }
            for h_event, cb in list(self._broadcast_handlers):
                if h_event == "*" or h_event == event:
                    try:
                        cb(payload)
                    except Exception:
                        pass
            return
        if msg_type == "presence":
            channel = str(msg.get("channel") or "")
            if channel != self._name:
                return
            event = str(msg.get("event") or "sync")
            if event not in ("sync", "join", "leave"):
                return
            if event == "sync":
                state = msg.get("state")
                self._presence_snapshot = dict(state) if isinstance(state, dict) else {}
            elif isinstance(msg.get("client_id"), str):
                if event == "join":
                    state = msg.get("state")
                    self._presence_snapshot[msg["client_id"]] = (
                        dict(state) if isinstance(state, dict) else {})
                else:
                    self._presence_snapshot.pop(msg["client_id"], None)
            payload = {
                "event": event,
                "channel": channel,
                "state": dict(self._presence_snapshot),
            }
            if isinstance(msg.get("client_id"), str):
                payload["client_id"] = msg["client_id"]
            for h_event, cb in list(self._presence_handlers):
                if h_event == "*" or h_event == event:
                    try:
                        cb(payload)
                    except Exception:
                        pass
            return
        # Unknown message types are ignored (e.g. future server extensions).

    def _note_seq(self, scope, seq):
        """Record a message's `seq` for its scope. Returns False when
        the message is a duplicate (seq at or below the highest seen)
        — the caller must drop it. Messages without a seq (old servers,
        or a history failure server-side) are always delivered."""
        if type(seq) is not int:
            return True
        last = self._last_seq_by_scope.get(scope, 0)
        if seq <= last:
            return False
        self._last_seq_by_scope[scope] = seq
        return True

    def _maybe_emit_subscribed(self):
        if self._status_emitted or not self._joined:
            return
        if self._needs_table_subscribe() and not self._table_subscribed:
            return
        self._status_emitted = True
        self._emit_status("SUBSCRIBED")

    def _emit_status(self, status):
        for cb in list(self._status_handlers):
            try:
                cb(status)
            except Exception:
                pass

    def _send_or_queue(self, raw):
        ws = self._ws
        if ws is not None and ws.is_open and self._joined:
            try:
                ws.send_text(raw)
                return _ok({"ok": True, "queued": False})
            except Exception:
                pass  # socket died mid-send; queue below instead
        with self._queue_lock:
            self._queue.append(raw)
            if len(self._queue) > 200:
                self._queue.pop(0)
        return _ok({"ok": True, "queued": True})

    def _flush_queue(self):
        ws = self._ws
        if ws is None or not ws.is_open:
            return
        with self._queue_lock:
            pending = self._queue
            self._queue = []
        for raw in pending:
            try:
                ws.send_text(raw)
            except Exception:
                with self._queue_lock:
                    self._queue = [raw] + self._queue
                return


class RealtimeClient:
    def __init__(self, state):
        self._state = state

    def channel(self, table, opts=None):
        return RealtimeChannel(self._state, table, opts)


class ForgeBaseClient:
    def __init__(self, base_url, ref, api_key=None, console_token=None):
        self._state = _State(base_url, ref, api_key, console_token)
        self.auth = AuthClient(self._state)
        self.storage = StorageClient(self._state)
        self.functions = FunctionsClient(self._state)
        self.realtime = RealtimeClient(self._state)
        self.console = ConsoleClient(self._state)

    @property
    def session(self):
        return self.auth.session

    def on_auth_state_change(self, callback):
        self._state.on_auth_state_change = callback

    def from_(self, table):
        """Query builder for a table. (``from`` is a Python keyword.)"""
        return QueryBuilder(self._state, table)

    def rpc(self, name, args=None):
        """Call a Postgres function registered with the backend (POST
        /api/v1/:ref/rpc/:name), supabase-py style:
        ``fb.rpc("add_numbers", {"a": 2, "b": 3})``.

        Auth follows the client: the signed-in end-user JWT when there
        is a session (``authenticated`` role), else the console JWT
        (``service`` role), else the project API key (``service`` for
        the service key, ``anon`` for the anon key). Backend errors
        (403 not allowed for this role, 404 unknown function, 400
        bad/missing argument) come back as ``(None, {"message", "status"})``,
        never as a raise.

        Return shape: a ``void`` function returns ``(None, None)``; a
        scalar function returns the value itself; a single-column SETOF
        returns a list of values; a multi-column SETOF/TABLE returns a
        list of row dicts (one key per output column, exactly as the
        backend sends them).
        """
        state = self._state
        if state.user_token:
            token = "user"
        elif state.console_token:
            token = "console"
        else:
            token = "apikey"
        data, error = _request(
            state,
            "/api/v1/%s/rpc/%s"
            % (state.ref, urllib.parse.quote(name, safe="")),
            method="POST",
            body={"args": args if args is not None else {}},
            token=token,
        )
        if error is not None:
            return None, error
        return _unwrap_rpc_rows(data), None

    def channel(self, table, opts=None):
        """Realtime channel for a table / room name (see RealtimeChannel).

        ``opts`` is a dict: ``client_id``, ``reconnect``,
        ``reconnect_base_delay_ms``, ``reconnect_max_delay_ms``,
        ``ping_interval_ms``, ``replay``. Same as
        ``client.realtime.channel(table, opts)``.
        """
        return RealtimeChannel(self._state, table, opts)

    def set_console_token(self, token):
        """Set (or clear) the console JWT used by ``client.console``."""
        self._state.console_token = token


def create_client(base_url, ref, api_key=None):
    """App client: project API key (or anon key for reads)."""
    return ForgeBaseClient(base_url, ref, api_key)


def create_console_client(base_url, ref, console_token, api_key=None):
    """Console client: same API, plus ``client.console.*`` (needs a console JWT)."""
    return ForgeBaseClient(base_url, ref, api_key, console_token)
