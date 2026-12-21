"""The card-payment provider: client, webhook verification, refund dispatch."""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from . import db
from .config import get as get_config

log = logging.getLogger("pickpath.payments")

_WAKE = threading.Event()


class ProviderError(Exception):
    def __init__(self, status, body):
        self.status = status
        self.body = body
        super().__init__("provider answered %s: %s" % (status, body[:300]))


def _request(method, path, data=None, headers=None, timeout=20):
    cfg = get_config()
    url = cfg.payments_api_url + path
    body = None
    hdrs = dict(headers or {})
    if data is not None:
        body = urllib.parse.urlencode(data, doseq=True).encode("utf-8")
        hdrs["Content-Type"] = "application/x-www-form-urlencoded"
    req = urllib.request.Request(url, data=body, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            status = resp.status
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", "replace")
        raise ProviderError(exc.code, raw)
    if status < 200 or status >= 300:
        raise ProviderError(status, raw)
    try:
        return json.loads(raw) if raw else {}
    except ValueError:
        raise ProviderError(status, raw)


# --------------------------------------------------------------------------
# Checkout
# --------------------------------------------------------------------------


def create_checkout_session(order_number, order_id, total_cents, email, success_url, cancel_url):
    data = {
        "mode": "payment",
        "success_url": success_url,
        "cancel_url": cancel_url,
        "customer_email": email,
        "metadata[order_id]": str(order_id),
        "line_items[0][price_data][currency]": "usd",
        "line_items[0][price_data][unit_amount]": str(int(total_cents)),
        "line_items[0][price_data][product_data][name]": "Order %s" % order_number,
        "line_items[0][quantity]": "1",
    }
    return _request("POST", "/v1/checkout/sessions", data)


def get_checkout_session(session_id):
    return _request("GET", "/v1/checkout/sessions/" + urllib.parse.quote(session_id, safe=""))


def expire_checkout_session(session_id):
    return _request(
        "POST", "/v1/checkout/sessions/" + urllib.parse.quote(session_id, safe="") + "/expire", {}
    )


# --------------------------------------------------------------------------
# Webhook endpoint registration and signatures
# --------------------------------------------------------------------------


def register_webhook():
    cfg = get_config()
    url = cfg.url("/webhooks/payments")
    for attempt in range(60):
        try:
            _request("POST", "/v1/webhook_endpoints", {"url": url})
            log.info("registered webhook endpoint %s", url)
            return True
        except Exception as exc:
            log.warning("webhook registration failed (%s), retrying", exc)
            time.sleep(min(2 + attempt, 10))
    return False


def verify_signature(raw_body: bytes, header: str, tolerance=300):
    """R5.6: t=<unix seconds>,v1=<hex> over '<t>.<raw body>'."""
    if not header:
        return False
    timestamp = None
    signatures = []
    for part in header.split(","):
        key, _, value = part.strip().partition("=")
        key = key.strip()
        value = value.strip()
        if key == "t":
            try:
                timestamp = int(value)
            except ValueError:
                return False
        elif key == "v1":
            signatures.append(value)
    if timestamp is None or not signatures:
        return False
    if abs(time.time() - timestamp) > tolerance:
        return False
    try:
        secret = get_config().webhook_secret()
    except OSError:
        return False
    payload = ("%d." % timestamp).encode("ascii") + raw_body
    expected = hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).hexdigest()
    for candidate in signatures:
        if hmac.compare_digest(expected, candidate.lower()):
            return True
    return False


# --------------------------------------------------------------------------
# Refunds
# --------------------------------------------------------------------------


def wake():
    _WAKE.set()


def _dispatch_one(row):
    data = {
        "payment_intent": row["payment_intent"],
        "amount": str(int(row["amount_cents"])),
        "metadata[order_id]": str(row["order_id"]),
        "metadata[refund_id]": str(row["id"]),
    }
    headers = {"Idempotency-Key": row["idempotency_key"]}
    result = _request("POST", "/v1/refunds", data, headers, timeout=25)
    refund_id = result.get("id")
    if not refund_id:
        raise ProviderError(200, json.dumps(result))
    with db.tx() as conn:
        conn.execute(
            "update refunds set provider_refund_id = $2, last_error = null"
            " where id = $1 and provider_refund_id is null",
            [row["id"], refund_id],
        )
        status = (result.get("status") or "").lower()
        if status in ("succeeded", "pending", "") and result.get("id"):
            pass
    log.info("refund %s sent to provider as %s", row["id"], refund_id)


def dispatch_once():
    rows = db.query(
        "select id, order_id, amount_cents, payment_intent, idempotency_key, attempts"
        " from refunds where provider_refund_id is null and payment_intent is not null"
        " and next_attempt_at <= now() order by id limit 10"
    )
    if not rows:
        return False
    for row in rows:
        with db.tx() as conn:
            claimed = conn.execute(
                "update refunds set attempts = attempts + 1,"
                " next_attempt_at = now() + interval '5 seconds'"
                " where id = $1 and provider_refund_id is null returning id",
                [row["id"]],
            ).rows
        if not claimed:
            continue
        try:
            _dispatch_one(row)
        except Exception as exc:
            log.warning("refund %s failed: %s", row["id"], exc)
            try:
                db.query(
                    "update refunds set last_error = $2 where id = $1", [row["id"], str(exc)[:500]]
                )
            except Exception:
                pass
    return True


def worker():
    while True:
        try:
            busy = dispatch_once()
        except Exception as exc:
            log.warning("refund worker: %s", exc)
            busy = False
        if not busy:
            _WAKE.wait(1.0)
        _WAKE.clear()


def start():
    threading.Thread(target=worker, name="refunds", daemon=True).start()
    threading.Thread(target=register_webhook, name="webhook-register", daemon=True).start()
