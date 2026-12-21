"""Passwords, sessions, reset links, API keys and CSRF tokens (R2, R4.6, R11.1)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import os

from . import db
from .util import norm_email

SESSION_COOKIE = "pp_session"
PBKDF2_ITERATIONS = 120000
MIN_PASSWORD_LENGTH = 10


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def hash_password(password: str, salt: bytes = None, iterations: int = PBKDF2_ITERATIONS):
    salt = salt or os.urandom(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
    return salt, digest, iterations


def verify_password(password: str, salt: bytes, digest: bytes, iterations: int) -> bool:
    candidate = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), bytes(salt), iterations)
    return hmac.compare_digest(candidate, bytes(digest))


def token_hash(token: str) -> bytes:
    return hashlib.sha256(token.encode("utf-8")).digest()


# --------------------------------------------------------------------------
# users
# --------------------------------------------------------------------------


def find_active_user_by_email(conn, email):
    rows = conn.execute(
        "select * from users where lower(btrim(email)) = $1 and active", [norm_email(email)]
    ).rows
    return rows[0] if rows else None


def set_password(conn, user_id, password):
    salt, digest, iters = hash_password(password)
    conn.execute(
        "insert into user_passwords (user_id, salt, hash, iterations, updated_at)"
        " values ($1, $2, $3, $4, now()) on conflict (user_id) do update"
        " set salt = excluded.salt, hash = excluded.hash,"
        " iterations = excluded.iterations, updated_at = now()",
        [user_id, salt, digest, iters],
    )


def check_credentials(email, password):
    with db.connection() as conn:
        user = find_active_user_by_email(conn, email)
        if user is None:
            # Spend comparable time so that unknown addresses are not obvious.
            hash_password(password or "")
            return None
        rows = conn.execute(
            "select salt, hash, iterations from user_passwords where user_id = $1", [user["id"]]
        ).rows
        if not rows:
            hash_password(password or "")
            return None
        rec = rows[0]
        if not verify_password(password or "", rec["salt"], rec["hash"], rec["iterations"]):
            return None
        return user


# --------------------------------------------------------------------------
# sessions
# --------------------------------------------------------------------------


def start_session(conn, user_id):
    token = _b64(os.urandom(32))
    secret = os.urandom(32)
    conn.execute(
        "insert into sessions (token_hash, user_id, csrf_secret) values ($1, $2, $3)",
        [token_hash(token), user_id, secret],
    )
    return token


def load_session(token):
    if not token:
        return None, None
    rows = db.query(
        "select s.id, s.csrf_secret, u.* from sessions s join users u on u.id = s.user_id"
        " where s.token_hash = $1 and s.revoked_at is null and u.active",
        [token_hash(token)],
    )
    if not rows:
        return None, None
    row = rows[0]
    return row, bytes(row["csrf_secret"])


def end_session(token):
    if not token:
        return
    db.query(
        "update sessions set revoked_at = now() where token_hash = $1 and revoked_at is null",
        [token_hash(token)],
    )


def revoke_user_sessions(conn, user_id):
    conn.execute(
        "update sessions set revoked_at = now() where user_id = $1 and revoked_at is null",
        [user_id],
    )


# --------------------------------------------------------------------------
# CSRF
# --------------------------------------------------------------------------


def csrf_token(secret: bytes) -> str:
    return hmac.new(bytes(secret), b"pickpath-csrf", hashlib.sha256).hexdigest()


def csrf_ok(secret, supplied) -> bool:
    if not secret or not supplied:
        return False
    return hmac.compare_digest(csrf_token(secret), str(supplied))


# --------------------------------------------------------------------------
# password reset
# --------------------------------------------------------------------------


def create_reset_token(conn, user_id, ttl_seconds):
    conn.execute(
        "update reset_tokens set superseded = true where user_id = $1"
        " and used_at is null and not superseded",
        [user_id],
    )
    token = _b64(os.urandom(32))
    conn.execute(
        "insert into reset_tokens (user_id, token_hash, requested_at, expires_at)"
        " values ($1, $2, now(), now() + make_interval(secs => $3::double precision))",
        [user_id, token_hash(token), float(ttl_seconds)],
    )
    return token


def lookup_reset_token(conn, token, for_update=False):
    sql = (
        "select r.*, u.id as uid, u.full_name, u.email, u.active from reset_tokens r"
        " join users u on u.id = r.user_id where r.token_hash = $1"
    )
    if for_update:
        sql += " for update of r"
    rows = conn.execute(sql, [token_hash(token)]).rows
    return rows[0] if rows else None


def reset_token_state(row):
    """Returns 'ok', 'spent' (used / expired / replaced / inactive)."""
    if row is None:
        return "unknown"
    if row["used_at"] is not None or row["superseded"] or not row["active"]:
        return "spent"
    if row["expires_at"] <= db.now_utc():
        return "spent"
    return "ok"


# --------------------------------------------------------------------------
# API keys
# --------------------------------------------------------------------------


def create_api_key(conn, user_id, label):
    secret = _b64(os.urandom(24))
    row = conn.execute(
        "insert into api_keys (user_id, label, salt, hash) values ($1, $2, $3, $4) returning id",
        [user_id, label, b"\x00", b"\x00"],
    ).rows[0]
    key_id = int(row["id"])
    key = "ppk_%d_%s" % (key_id, secret)
    salt, digest, iters = hash_password(key)
    conn.execute(
        "update api_keys set salt = $2, hash = $3 where id = $1", [key_id, salt, digest]
    )
    return key_id, key, iters


def api_key_user(key):
    if not key or not key.startswith("ppk_"):
        return None
    parts = key.split("_", 2)
    if len(parts) != 3 or not parts[1].isdigit():
        return None
    rows = db.query(
        "select k.id, k.salt, k.hash, u.* from api_keys k join users u on u.id = k.user_id"
        " where k.id = $1 and k.revoked_at is null",
        [int(parts[1])],
    )
    if not rows:
        return None
    row = rows[0]
    if not row["active"]:
        return None
    if not verify_password(key, row["salt"], row["hash"], PBKDF2_ITERATIONS):
        return None
    return row
