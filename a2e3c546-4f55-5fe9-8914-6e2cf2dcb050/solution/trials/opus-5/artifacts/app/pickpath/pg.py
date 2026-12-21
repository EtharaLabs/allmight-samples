"""A small, dependency-free PostgreSQL client (wire protocol v3).

Supports trust / cleartext / md5 / SCRAM-SHA-256 authentication, the simple
query protocol, the extended query protocol with text-format parameters, and
COPY ... FROM STDIN.  Only what this application needs is implemented.
"""

from __future__ import annotations

import base64
import binascii
import datetime as _dt
import hashlib
import hmac
import os
import re
import socket
import ssl
import struct
import threading
from decimal import Decimal
from urllib.parse import unquote, urlparse

__all__ = ["Connection", "PgError", "connect", "parse_dsn"]


class PgError(Exception):
    def __init__(self, fields):
        self.fields = fields or {}
        self.severity = self.fields.get("S", "ERROR")
        self.code = self.fields.get("C", "")
        self.message = self.fields.get("M", "")
        self.detail = self.fields.get("D", "")
        self.constraint = self.fields.get("n", "")
        super().__init__(f"{self.severity}: {self.message} ({self.code})")


class PgConnectionError(PgError):
    def __init__(self, message):
        Exception.__init__(self, message)
        self.fields = {}
        self.severity = "FATAL"
        self.code = "08000"
        self.message = message
        self.detail = ""
        self.constraint = ""


# --------------------------------------------------------------------------
# DSN parsing
# --------------------------------------------------------------------------


def parse_dsn(url):
    u = urlparse(url)
    if u.scheme not in ("postgres", "postgresql"):
        raise ValueError("unsupported database URL scheme: %r" % (u.scheme,))
    params = {
        "host": unquote(u.hostname) if u.hostname else "127.0.0.1",
        "port": u.port or 5432,
        "user": unquote(u.username) if u.username else os.environ.get("USER", "postgres"),
        "password": unquote(u.password) if u.password else "",
        "database": unquote(u.path[1:]) if u.path and len(u.path) > 1 else "",
    }
    if not params["database"]:
        params["database"] = params["user"]
    qs = {}
    if u.query:
        for part in u.query.split("&"):
            if not part:
                continue
            k, _, v = part.partition("=")
            qs[unquote(k)] = unquote(v.replace("+", " "))
    params["sslmode"] = qs.get("sslmode", "prefer")
    params["options"] = qs.get("options")
    params["application_name"] = qs.get("application_name", "pickpath")
    return params


# --------------------------------------------------------------------------
# Value decoding
# --------------------------------------------------------------------------

BOOL_OID = 16
BYTEA_OID = 17
CHAR_OID = 18
NAME_OID = 19
INT8_OID = 20
INT2_OID = 21
INT4_OID = 23
TEXT_OID = 25
OID_OID = 26
FLOAT4_OID = 700
FLOAT8_OID = 701
VARCHAR_OID = 1043
DATE_OID = 1082
TIME_OID = 1083
TIMESTAMP_OID = 1114
TIMESTAMPTZ_OID = 1184
NUMERIC_OID = 1700
UUID_OID = 2950
JSON_OID = 114
JSONB_OID = 3802

_TZ_RE = re.compile(r"([+-])(\d{2})(?::?(\d{2}))?(?::?(\d{2}))?$")


def _parse_ts(s, aware):
    tz = None
    if aware:
        m = _TZ_RE.search(s)
        if m:
            sign = 1 if m.group(1) == "+" else -1
            hh = int(m.group(2))
            mm = int(m.group(3) or 0)
            ss = int(m.group(4) or 0)
            tz = _dt.timezone(sign * _dt.timedelta(hours=hh, minutes=mm, seconds=ss))
            s = s[: m.start()]
        elif s.endswith("Z"):
            tz = _dt.timezone.utc
            s = s[:-1]
    s = s.strip()
    date_part, _, time_part = s.partition(" ")
    y, mo, d = (int(x) for x in date_part.split("-"))
    hh = mi = 0
    sec = 0
    micro = 0
    if time_part:
        bits = time_part.split(":")
        hh = int(bits[0])
        mi = int(bits[1]) if len(bits) > 1 else 0
        if len(bits) > 2:
            sp = bits[2]
            if "." in sp:
                whole, _, frac = sp.partition(".")
                sec = int(whole)
                micro = int((frac + "000000")[:6])
            else:
                sec = int(sp)
    return _dt.datetime(y, mo, d, hh, mi, sec, micro, tzinfo=tz)


def _decode_bytea(s):
    if s.startswith("\\x"):
        return binascii.unhexlify(s[2:])
    out = bytearray()
    i = 0
    while i < len(s):
        c = s[i]
        if c == "\\":
            if s[i + 1] == "\\":
                out.append(0x5C)
                i += 2
            else:
                out.append(int(s[i + 1 : i + 4], 8))
                i += 4
        else:
            out.append(ord(c))
            i += 1
    return bytes(out)


def _decode(oid, s):
    if oid in (INT2_OID, INT4_OID, INT8_OID, OID_OID):
        return int(s)
    if oid == BOOL_OID:
        return s == "t"
    if oid == NUMERIC_OID:
        return Decimal(s)
    if oid in (FLOAT4_OID, FLOAT8_OID):
        return float(s)
    if oid == DATE_OID:
        if s in ("infinity", "-infinity"):
            return s
        y, m, d = (int(x) for x in s.split("-"))
        return _dt.date(y, m, d)
    if oid == TIMESTAMP_OID:
        return _parse_ts(s, False)
    if oid == TIMESTAMPTZ_OID:
        return _parse_ts(s, True)
    if oid == BYTEA_OID:
        return _decode_bytea(s)
    return s


# --------------------------------------------------------------------------
# Parameter encoding (text format)
# --------------------------------------------------------------------------


def _encode_param(v):
    if v is None:
        return None
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, Decimal)):
        return str(v)
    if isinstance(v, float):
        return repr(v)
    if isinstance(v, str):
        return v
    if isinstance(v, bytes):
        return "\\x" + v.hex()
    if isinstance(v, _dt.datetime):
        return v.isoformat()
    if isinstance(v, _dt.date):
        return v.isoformat()
    if isinstance(v, (list, tuple)):
        return _encode_array(v)
    raise TypeError("cannot adapt %r" % (type(v),))


def _encode_array(seq):
    parts = []
    for item in seq:
        if item is None:
            parts.append("NULL")
        elif isinstance(item, (list, tuple)):
            parts.append(_encode_array(item))
        else:
            s = _encode_param(item)
            s = s.replace("\\", "\\\\").replace('"', '\\"')
            parts.append('"' + s + '"')
    return "{" + ",".join(parts) + "}"


# --------------------------------------------------------------------------
# SCRAM-SHA-256
# --------------------------------------------------------------------------


def _scram_client_first(nonce):
    return "n,,n=,r=" + nonce


def _scram_final(password, nonce, server_first, client_first_bare):
    attrs = {}
    for item in server_first.split(","):
        k, _, v = item.partition("=")
        attrs[k] = v
    s_nonce = attrs["r"]
    if not s_nonce.startswith(nonce):
        raise PgConnectionError("SCRAM: server nonce mismatch")
    salt = base64.b64decode(attrs["s"])
    iters = int(attrs["i"])
    pw = password.encode("utf-8")
    salted = hashlib.pbkdf2_hmac("sha256", pw, salt, iters)
    client_key = hmac.new(salted, b"Client Key", hashlib.sha256).digest()
    stored_key = hashlib.sha256(client_key).digest()
    final_no_proof = "c=biws,r=" + s_nonce
    auth_message = client_first_bare + "," + server_first + "," + final_no_proof
    client_sig = hmac.new(stored_key, auth_message.encode("utf-8"), hashlib.sha256).digest()
    proof = bytes(a ^ b for a, b in zip(client_key, client_sig))
    server_key = hmac.new(salted, b"Server Key", hashlib.sha256).digest()
    server_sig = hmac.new(server_key, auth_message.encode("utf-8"), hashlib.sha256).digest()
    return final_no_proof + ",p=" + base64.b64encode(proof).decode("ascii"), server_sig


# --------------------------------------------------------------------------
# Connection
# --------------------------------------------------------------------------


class Result:
    __slots__ = ("columns", "rows", "command", "rowcount")

    def __init__(self, columns, rows, command, rowcount):
        self.columns = columns
        self.rows = rows
        self.command = command
        self.rowcount = rowcount

    def __iter__(self):
        return iter(self.rows)

    def __len__(self):
        return len(self.rows)


class Row(dict):
    """A dict that also supports positional access."""

    __slots__ = ("_order",)

    def __init__(self, keys, values):
        super().__init__(zip(keys, values))
        self._order = keys

    def __getitem__(self, key):
        if isinstance(key, int):
            return super().__getitem__(self._order[key])
        return super().__getitem__(key)

    @property
    def values_list(self):
        return [super(Row, self).__getitem__(k) for k in self._order]


class Connection:
    def __init__(self, params, timeout=30.0):
        self.params = params
        self.timeout = timeout
        self.sock = None
        self.buf = b""
        self.server_params = {}
        self.backend_pid = None
        self.backend_key = None
        self.tx_status = b"I"
        self.closed = True
        self.lock = threading.RLock()
        self._connect()

    # -- low level io -----------------------------------------------------

    def _connect(self):
        host = self.params["host"]
        port = int(self.params["port"])
        last = None
        family_list = []
        try:
            family_list = socket.getaddrinfo(host, port, 0, socket.SOCK_STREAM)
        except OSError as exc:
            raise PgConnectionError("cannot resolve %s: %s" % (host, exc))
        for af, stype, proto, _canon, addr in family_list:
            try:
                s = socket.socket(af, stype, proto)
                s.settimeout(self.timeout)
                s.connect(addr)
                try:
                    s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                except OSError:
                    pass
                self.sock = s
                last = None
                break
            except OSError as exc:
                last = exc
                try:
                    s.close()
                except Exception:
                    pass
        if self.sock is None:
            raise PgConnectionError("cannot connect to %s:%s: %s" % (host, port, last))
        self.closed = False
        try:
            if self.params.get("sslmode") in ("require", "verify-ca", "verify-full", "prefer"):
                self._maybe_ssl()
            self._startup()
        except Exception:
            self.close()
            raise

    def _maybe_ssl(self):
        self._send_raw(struct.pack("!ii", 8, 80877103))
        resp = self._recv_exact(1)
        if resp == b"S":
            ctx = ssl.create_default_context()
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_NONE
            self.sock = ctx.wrap_socket(self.sock, server_hostname=self.params["host"])
        elif resp == b"N":
            if self.params.get("sslmode") in ("require", "verify-ca", "verify-full"):
                raise PgConnectionError("server does not support SSL")
        else:
            raise PgConnectionError("bad response to SSL request")

    def _send_raw(self, data):
        try:
            self.sock.sendall(data)
        except OSError as exc:
            self.closed = True
            raise PgConnectionError("send failed: %s" % exc)

    def _recv_exact(self, n):
        while len(self.buf) < n:
            try:
                chunk = self.sock.recv(65536)
            except socket.timeout:
                self.closed = True
                raise PgConnectionError("timed out reading from server")
            except OSError as exc:
                self.closed = True
                raise PgConnectionError("recv failed: %s" % exc)
            if not chunk:
                self.closed = True
                raise PgConnectionError("server closed the connection")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def _read_message(self):
        head = self._recv_exact(5)
        mtype = head[:1]
        (length,) = struct.unpack("!i", head[1:5])
        body = self._recv_exact(length - 4) if length > 4 else b""
        return mtype, body

    # -- startup ----------------------------------------------------------

    def _startup(self):
        payload = bytearray(struct.pack("!i", 196608))
        opts = {
            "user": self.params["user"],
            "database": self.params["database"],
            "client_encoding": "UTF8",
            "application_name": self.params.get("application_name") or "pickpath",
            "DateStyle": "ISO, MDY",
        }
        if self.params.get("options"):
            opts["options"] = self.params["options"]
        for k, v in opts.items():
            payload += k.encode("utf-8") + b"\x00" + str(v).encode("utf-8") + b"\x00"
        payload += b"\x00"
        self._send_raw(struct.pack("!i", len(payload) + 4) + bytes(payload))

        scram_nonce = None
        client_first_bare = None
        server_sig = None
        while True:
            mtype, body = self._read_message()
            if mtype == b"R":
                (code,) = struct.unpack("!i", body[:4])
                rest = body[4:]
                if code == 0:
                    continue
                if code == 3:
                    self._send_msg(b"p", self.params["password"].encode("utf-8") + b"\x00")
                elif code == 5:
                    salt = rest[:4]
                    pw = self.params["password"].encode("utf-8")
                    user = self.params["user"].encode("utf-8")
                    inner = hashlib.md5(pw + user).hexdigest().encode("ascii")
                    digest = b"md5" + hashlib.md5(inner + salt).hexdigest().encode("ascii")
                    self._send_msg(b"p", digest + b"\x00")
                elif code == 10:
                    mechs = [m for m in rest.split(b"\x00") if m]
                    if b"SCRAM-SHA-256" not in mechs:
                        raise PgConnectionError("no supported SASL mechanism: %r" % (mechs,))
                    scram_nonce = base64.b64encode(os.urandom(18)).decode("ascii")
                    cf = _scram_client_first(scram_nonce)
                    client_first_bare = cf[3:]
                    data = b"SCRAM-SHA-256\x00" + struct.pack("!i", len(cf)) + cf.encode("utf-8")
                    self._send_msg(b"p", data)
                elif code == 11:
                    server_first = rest.decode("utf-8")
                    final, server_sig = _scram_final(
                        self.params["password"], scram_nonce, server_first, client_first_bare
                    )
                    self._send_msg(b"p", final.encode("utf-8"))
                elif code == 12:
                    attrs = dict(
                        item.split("=", 1) for item in rest.decode("utf-8").split(",") if "=" in item
                    )
                    if server_sig is not None and base64.b64decode(attrs.get("v", "")) != server_sig:
                        raise PgConnectionError("SCRAM: bad server signature")
                else:
                    raise PgConnectionError("unsupported authentication method %d" % code)
            elif mtype == b"S":
                k, v = body.split(b"\x00")[:2]
                self.server_params[k.decode()] = v.decode()
            elif mtype == b"K":
                self.backend_pid, self.backend_key = struct.unpack("!ii", body[:8])
            elif mtype == b"Z":
                self.tx_status = body[:1]
                return
            elif mtype == b"E":
                raise PgError(_error_fields(body))
            elif mtype == b"N":
                pass
            else:
                raise PgConnectionError("unexpected message %r during startup" % mtype)

    def _send_msg(self, mtype, body):
        self._send_raw(mtype + struct.pack("!i", len(body) + 4) + body)

    # -- queries ----------------------------------------------------------

    def execute(self, sql, params=None):
        """Run one statement; returns a Result."""
        with self.lock:
            if params:
                return self._extended(sql, params)
            return self._extended(sql, [])

    def simple(self, sql):
        """Run (possibly several) statements with the simple query protocol."""
        with self.lock:
            self._send_msg(b"Q", sql.encode("utf-8") + b"\x00")
            return self._collect(expect_ready=True)

    def _extended(self, sql, params):
        enc = [_encode_param(p) for p in params]
        out = bytearray()
        # Parse
        b = bytearray()
        b += b"\x00"  # unnamed statement
        b += sql.encode("utf-8") + b"\x00"
        b += struct.pack("!h", 0)
        out += b"P" + struct.pack("!i", len(b) + 4) + b
        # Bind
        b = bytearray()
        b += b"\x00\x00"  # portal, statement
        b += struct.pack("!h", len(enc))
        for _ in enc:
            b += struct.pack("!h", 0)
        b += struct.pack("!h", len(enc))
        for v in enc:
            if v is None:
                b += struct.pack("!i", -1)
            else:
                raw = v.encode("utf-8")
                b += struct.pack("!i", len(raw)) + raw
        b += struct.pack("!h", 1) + struct.pack("!h", 0)
        out += b"B" + struct.pack("!i", len(b) + 4) + b
        # Describe portal
        b = b"P\x00"
        out += b"D" + struct.pack("!i", len(b) + 4) + b
        # Execute
        b = b"\x00" + struct.pack("!i", 0)
        out += b"E" + struct.pack("!i", len(b) + 4) + b
        # Sync
        out += b"S" + struct.pack("!i", 4)
        self._send_raw(bytes(out))
        return self._collect(expect_ready=True)

    def _collect(self, expect_ready=True):
        columns = []
        oids = []
        rows = []
        command = None
        rowcount = 0
        error = None
        while True:
            mtype, body = self._read_message()
            if mtype == b"T":
                columns = []
                oids = []
                (n,) = struct.unpack("!h", body[:2])
                pos = 2
                for _ in range(n):
                    end = body.index(b"\x00", pos)
                    columns.append(body[pos:end].decode("utf-8"))
                    pos = end + 1
                    oids.append(struct.unpack("!i", body[pos + 6 : pos + 10])[0])
                    pos += 18
            elif mtype == b"D":
                (n,) = struct.unpack("!h", body[:2])
                pos = 2
                vals = []
                for i in range(n):
                    (ln,) = struct.unpack("!i", body[pos : pos + 4])
                    pos += 4
                    if ln < 0:
                        vals.append(None)
                    else:
                        raw = body[pos : pos + ln]
                        pos += ln
                        oid = oids[i] if i < len(oids) else TEXT_OID
                        if oid == BYTEA_OID:
                            vals.append(_decode_bytea(raw.decode("ascii")))
                        else:
                            vals.append(_decode(oid, raw.decode("utf-8")))
                rows.append(Row(columns, vals))
            elif mtype == b"C":
                command = body[:-1].decode("utf-8")
                bits = command.split()
                if bits and bits[-1].isdigit():
                    rowcount = int(bits[-1])
            elif mtype == b"Z":
                self.tx_status = body[:1]
                if error is not None:
                    raise error
                return Result(columns, rows, command, rowcount)
            elif mtype == b"E":
                error = PgError(_error_fields(body))
                if not expect_ready:
                    raise error
            elif mtype in (b"1", b"2", b"3", b"n", b"s", b"I"):
                pass
            elif mtype == b"S":
                parts = body.split(b"\x00")
                if len(parts) >= 2:
                    self.server_params[parts[0].decode()] = parts[1].decode()
            elif mtype == b"N":
                pass
            elif mtype == b"A":
                pass
            elif mtype in (b"G", b"H", b"W"):
                # unexpected copy - terminate it
                if mtype == b"G":
                    self._send_msg(b"f", b"unexpected copy\x00")
            elif mtype == b"d" or mtype == b"c":
                pass
            else:
                raise PgConnectionError("unexpected message %r" % mtype)

    # -- COPY FROM STDIN --------------------------------------------------

    def copy_from(self, sql, rows_iter):
        """`sql` must be a COPY ... FROM STDIN statement (text format)."""
        with self.lock:
            self._send_msg(b"Q", sql.encode("utf-8") + b"\x00")
            # wait for CopyInResponse
            while True:
                mtype, body = self._read_message()
                if mtype == b"G":
                    break
                if mtype == b"E":
                    err = PgError(_error_fields(body))
                    self._drain_to_ready()
                    raise err
                if mtype == b"Z":
                    raise PgConnectionError("server did not start COPY")
            try:
                chunk = bytearray()
                for line in rows_iter:
                    chunk += line
                    if len(chunk) > 1 << 18:
                        self._send_msg(b"d", bytes(chunk))
                        chunk = bytearray()
                if chunk:
                    self._send_msg(b"d", bytes(chunk))
                self._send_msg(b"c", b"")
            except Exception:
                self._send_msg(b"f", b"aborted\x00")
                self._drain_to_ready()
                raise
            return self._collect(expect_ready=True)

    def _drain_to_ready(self):
        while True:
            mtype, body = self._read_message()
            if mtype == b"Z":
                self.tx_status = body[:1]
                return

    # -- transactions -----------------------------------------------------

    def close(self):
        self.closed = True
        if self.sock is not None:
            try:
                self._send_msg(b"X", b"")
            except Exception:
                pass
            try:
                self.sock.close()
            except Exception:
                pass
            self.sock = None

    def set_timeout(self, seconds):
        self.timeout = seconds
        if self.sock is not None:
            try:
                self.sock.settimeout(seconds)
            except OSError:
                pass


def _error_fields(body):
    fields = {}
    for part in body.split(b"\x00"):
        if not part:
            continue
        fields[part[:1].decode("latin-1")] = part[1:].decode("utf-8", "replace")
    return fields


def connect(dsn, timeout=30.0):
    return Connection(parse_dsn(dsn), timeout=timeout)


def copy_escape(value):
    """Escape one field for COPY ... FROM STDIN in text format."""
    if value is None:
        return "\\N"
    if isinstance(value, bool):
        return "t" if value else "f"
    if not isinstance(value, str):
        value = _encode_param(value)
    return (
        value.replace("\\", "\\\\")
        .replace("\t", "\\t")
        .replace("\n", "\\n")
        .replace("\r", "\\r")
    )
