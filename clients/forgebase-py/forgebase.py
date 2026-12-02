"""forgebase-py — the Python client for ForgeBase.

Python 3 standard library only: no pip dependencies (urllib + json +
base64). Mirrors forgebase-js: every method returns ``(data, error)``
— ``error`` is None on success, otherwise ``{"message": ..., "status":
...}`` — so callers never need try/except for ordinary API failures.

Realtime is NOT included: the standard library has no WebSocket client,
and this package will not fake one. Use the REST API directly, or
forgebase-js, if you need realtime.

Usage::

    from forgebase import create_client

    fb = create_client("http://localhost:3000", "my-project-ref", "fbk_...")
    data, error = fb.auth.sign_up({"email": "user@example.com", "password": "secret123"})
    data, error = fb.from_("todos").select().eq("done", False).execute()
"""

import base64
import json
import mimetypes
import urllib.error
import urllib.parse
import urllib.request
import uuid

__all__ = ["create_client", "create_console_client", "ForgeBaseClient"]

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


class ForgeBaseClient:
    def __init__(self, base_url, ref, api_key=None, console_token=None):
        self._state = _State(base_url, ref, api_key, console_token)
        self.auth = AuthClient(self._state)
        self.storage = StorageClient(self._state)
        self.functions = FunctionsClient(self._state)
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

    def set_console_token(self, token):
        """Set (or clear) the console JWT used by ``client.console``."""
        self._state.console_token = token


def create_client(base_url, ref, api_key=None):
    """App client: project API key (or anon key for reads)."""
    return ForgeBaseClient(base_url, ref, api_key)


def create_console_client(base_url, ref, console_token, api_key=None):
    """Console client: same API, plus ``client.console.*`` (needs a console JWT)."""
    return ForgeBaseClient(base_url, ref, api_key, console_token)
