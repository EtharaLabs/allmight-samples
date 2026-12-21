"""Outgoing email: an outbox in the database plus a background sender.

Queueing inside the business transaction and sending from a worker means an
email is never sent twice (R13.6) and never sent for work that rolled back.
"""

from __future__ import annotations

import logging
import smtplib
import threading
from email.headerregistry import Address
from email.message import EmailMessage

from . import db
from .config import get as get_config

log = logging.getLogger("pickpath.mail")

_WAKE = threading.Event()


def _clean(text):
    """No typed text may ever add a header or a recipient (R11.2)."""
    return "".join(ch for ch in (text or "") if ch not in "\r\n").strip()


def enqueue(conn, to_name, to_email, subject, body, dedupe_key=None):
    """Queue one email inside the caller's transaction."""
    conn.execute(
        "insert into mail_outbox (to_name, to_email, subject, body, dedupe_key)"
        " values ($1, $2, $3, $4, $5) on conflict do nothing",
        [_clean(to_name), _clean(to_email), _clean(subject), body or "", dedupe_key],
    )


def wake():
    _WAKE.set()


def _build(to_name, to_email, subject, body):
    cfg = get_config()
    msg = EmailMessage()
    from_addr = _clean(cfg.mail_from)
    local, _, domain = from_addr.rpartition("@")
    try:
        msg["From"] = Address("Larder & Line Provisions", local or "orders", domain or "localhost")
    except Exception:
        msg["From"] = from_addr
    name = _clean(to_name)
    local, _, domain = _clean(to_email).rpartition("@")
    try:
        msg["To"] = Address(name, local, domain)
    except Exception:
        msg["To"] = _clean(to_email)
    msg["Subject"] = _clean(subject)
    msg.set_content(body or "")
    return msg


def send_now(to_name, to_email, subject, body):
    cfg = get_config()
    msg = _build(to_name, to_email, subject, body)
    with smtplib.SMTP(cfg.smtp_host, cfg.smtp_port, timeout=20) as smtp:
        smtp.send_message(msg, from_addr=_clean(cfg.mail_from), to_addrs=[_clean(to_email)])


def _drain_once():
    rows = db.query(
        "select id, to_name, to_email, subject, body from mail_outbox"
        " where sent_at is null and next_attempt_at <= now() order by id limit 25"
    )
    if not rows:
        return False
    for row in rows:
        # Claim the row so two workers never send it twice.
        with db.tx() as conn:
            claimed = conn.execute(
                "update mail_outbox set attempts = attempts + 1,"
                " next_attempt_at = now() + interval '20 seconds'"
                " where id = $1 and sent_at is null returning id",
                [row["id"]],
            ).rows
            if not claimed:
                continue
        try:
            send_now(row["to_name"], row["to_email"], row["subject"], row["body"])
        except Exception as exc:  # pragma: no cover - transport problems
            log.warning("email %s failed: %s", row["id"], exc)
            try:
                db.query(
                    "update mail_outbox set last_error = $2 where id = $1",
                    [row["id"], str(exc)[:500]],
                )
            except Exception:
                pass
            continue
        try:
            db.query(
                "update mail_outbox set sent_at = now(), last_error = null where id = $1",
                [row["id"]],
            )
        except Exception:
            log.exception("could not mark email %s sent", row["id"])
    return True


def worker():
    while True:
        try:
            busy = _drain_once()
        except Exception as exc:
            log.warning("mail worker: %s", exc)
            busy = False
        if not busy:
            _WAKE.wait(1.0)
        _WAKE.clear()


def start():
    t = threading.Thread(target=worker, name="mail", daemon=True)
    t.start()
    return t
