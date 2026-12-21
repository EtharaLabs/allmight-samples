"""CSV reports and exports (R9), and the payment webhook (R5.6 - R5.9)."""

from __future__ import annotations

import json
import logging
from decimal import Decimal

from . import db, domain, guards, mail, payments
from .routes import router
from .util import csv_plain, csv_row, csv_text, iso_utc, money, parse_rfc3339, round_half_up
from .web import HttpError, Response, csv_response, json_response

log = logging.getLogger("pickpath.reports")


# --------------------------------------------------------------------------
# on-hand (R9.3)
# --------------------------------------------------------------------------

ON_HAND_SQL = """
select t.* from (
  select l.id as lot_id, s.code as sku, l.lot_code, b.code as bin, l.expiry_date,
         l.qa_hold, coalesce(lf.count_hold, false) as count_hold,
         coalesce(lm.s, 0) + coalesce(mv.s, 0) as on_hand,
         coalesce(pt.s, 0) as reserved
    from lots l
    join skus s on s.id = l.sku_id
    join bins b on b.id = l.bin_id
    left join lot_flags lf on lf.lot_id = l.id
    left join (select lot_id, sum(units) s from legacy_movements group by lot_id) lm
           on lm.lot_id = l.id
    left join (select lot_id, sum(units) s from movements group by lot_id) mv on mv.lot_id = l.id
    left join (select lot_id, sum(units) s from pick_tasks
                where status in ('open','picked') group by lot_id) pt on pt.lot_id = l.id
) t
where t.on_hand > 0
order by t.lot_id
"""


@router.get("/reports/on-hand.csv")
def on_hand_report(request):
    guards.require_role(request, "supervisor", "finance")
    today = db.today()
    rows = db.query(ON_HAND_SQL, [], timeout=120.0)
    out = [csv_row(["lot_id", "sku", "lot_code", "bin", "expiry_date", "on_hand", "reserved",
                    "available", "status"])]
    for row in rows:
        if row["bin"] == domain.QUARANTINE_BIN:
            status = "quarantine"
        elif row["qa_hold"] or row["count_hold"]:
            status = "hold"
        elif row["expiry_date"] < today:
            status = "expired"
        else:
            status = "available"
        on_hand = int(row["on_hand"])
        reserved = int(row["reserved"])
        available = on_hand - reserved if status == "available" else 0
        out.append(csv_row([
            csv_plain(int(row["lot_id"])),
            csv_text(row["sku"]),
            csv_text(row["lot_code"]),
            csv_text(row["bin"]),
            csv_plain(row["expiry_date"].isoformat()),
            csv_plain(on_hand),
            csv_plain(reserved),
            csv_plain(available),
            csv_plain(status),
        ]))
    return csv_response("".join(out), filename="on-hand.csv")


# --------------------------------------------------------------------------
# ledger (R9.4)
# --------------------------------------------------------------------------


@router.get("/reports/ledger.csv")
def ledger_report(request):
    guards.require_role(request, "supervisor", "finance")
    code = (request.q("sku", "") or "").strip().upper()
    sku = db.query_one("select id from skus where upper(btrim(code)) = $1", [code]) if code \
        else None
    out = [csv_row(["lot_id", "kind", "units", "at"])]
    if sku is None:
        if not code:
            raise HttpError(400, "A sku query parameter is needed.")
        return csv_response("".join(out), filename="ledger.csv")
    rows = db.query(
        "select m.lot_id, m.kind, m.units, t.at, m.id as mid, 0 as src"
        " from legacy_movements m join legacy_movement_times t on t.movement_id = m.id"
        " join lots l on l.id = m.lot_id where l.sku_id = $1"
        " union all"
        " select m.lot_id, m.kind, m.units, m.at, m.id, 1"
        " from movements m join lots l on l.id = m.lot_id where l.sku_id = $1"
        " order by at, src, mid",
        [sku["id"]],
        timeout=120.0,
    )
    for row in rows:
        out.append(csv_row([
            csv_plain(int(row["lot_id"])),
            csv_plain(row["kind"]),
            csv_plain(int(row["units"])),
            csv_plain(iso_utc(row["at"])),
        ]))
    return csv_response("".join(out), filename="ledger.csv")


# --------------------------------------------------------------------------
# valuation (R9.5)
# --------------------------------------------------------------------------


@router.get("/reports/valuation.csv")
def valuation_report(request):
    guards.require_role(request, "finance")
    raw = request.q("as_of")
    if raw is None:
        raise HttpError(400, "An as_of query parameter is needed.")
    as_of = parse_rfc3339(raw)
    if as_of is None:
        raise HttpError(
            400,
            "as_of must be an RFC 3339 instant with Z or an explicit offset, "
            "such as 2026-05-08T12:00:00Z.",
        )
    rows = db.query(
        "select l.sku_id, s.code as sku, m.units, l.unit_cost, t.at as at, m.id as mid, 0 as src"
        " from legacy_movements m join legacy_movement_times t on t.movement_id = m.id"
        " join lots l on l.id = m.lot_id join skus s on s.id = l.sku_id where t.at <= $1"
        " union all"
        " select l.sku_id, s.code, m.units, l.unit_cost, m.at, m.id, 1"
        " from movements m join lots l on l.id = m.lot_id join skus s on s.id = l.sku_id"
        " where m.at <= $1",
        [as_of],
        timeout=120.0,
    )
    by_sku = {}
    for row in rows:
        entry = by_sku.get(row["sku_id"])
        if entry is None:
            entry = by_sku[row["sku_id"]] = {"code": row["sku"], "on_hand": 0, "pos": []}
        units = int(row["units"])
        entry["on_hand"] += units
        if units > 0:
            entry["pos"].append((row["at"], int(row["src"]), int(row["mid"]), units,
                                 Decimal(row["unit_cost"])))
    out = [csv_row(["sku", "on_hand", "fifo_value_cents"])]
    for sku_id in sorted(by_sku, key=lambda k: by_sku[k]["code"]):
        entry = by_sku[sku_id]
        on_hand = entry["on_hand"]
        if on_hand <= 0:
            continue
        remaining = on_hand
        value = Decimal(0)
        for at, src, mid, units, cost in sorted(
            entry["pos"], key=lambda r: (r[0], r[1], r[2]), reverse=True
        ):
            if remaining <= 0:
                break
            take = min(units, remaining)
            value += Decimal(take) * cost
            remaining -= take
        out.append(csv_row([
            csv_text(entry["code"]),
            csv_plain(on_hand),
            csv_plain(round_half_up(value * 100)),
        ]))
    return csv_response("".join(out), filename="valuation.csv")


# --------------------------------------------------------------------------
# order export (R9.6)
# --------------------------------------------------------------------------


def orders_export_csv(request):
    user = guards.require_user(request)
    if user["role"] in ("buyer", "approver"):
        where_new = "where o.customer_id = $1"
        where_old = "where lo.customer_id = $1"
        params = [user["customer_id"]]
    elif user["role"] == "finance":
        where_new = ""
        where_old = ""
        params = []
    else:
        raise HttpError(403, "Your role may not download the order export.")
    sql = (
        "select o.number, o.customer_id, c.name as customer_name, o.placed_at, o.status,"
        " o.po_number, o.ship_date, o.total_cents from orders o"
        " join customers c on c.id = o.customer_id %s"
        " union all"
        " select lo.number, lo.customer_id, c.name, t.placed_at, lo.status, lo.po_number,"
        " lo.ship_date, lo.total_cents from legacy_orders lo"
        " join customers c on c.id = lo.customer_id"
        " join legacy_order_times t on t.order_id = lo.id %s"
        " order by placed_at, number"
    ) % (where_new, where_old)
    rows = db.query(sql, params, timeout=120.0)
    out = [csv_row(["number", "customer_id", "customer_name", "placed_at", "status",
                    "po_number", "ship_date", "total_cents"])]
    for row in rows:
        out.append(csv_row([
            csv_text(row["number"]),
            csv_plain(int(row["customer_id"])),
            csv_text(row["customer_name"]),
            csv_plain(iso_utc(row["placed_at"])),
            csv_plain(row["status"]),
            csv_text(row["po_number"] or ""),
            csv_plain(row["ship_date"].isoformat()),
            csv_plain(int(row["total_cents"])),
        ]))
    return csv_response("".join(out), filename="orders.csv")


# --------------------------------------------------------------------------
# payment webhook (R5.6 - R5.9)
# --------------------------------------------------------------------------


@router.post("/webhooks/payments")
def payments_webhook(request):
    signature = request.headers.get("Stripe-Signature")
    if not payments.verify_signature(request.raw_body, signature):
        return Response(400, b'{"error":"bad signature"}', "application/json; charset=utf-8")
    try:
        event = json.loads(request.raw_body.decode("utf-8"))
    except Exception:
        return Response(400, b'{"error":"bad body"}', "application/json; charset=utf-8")
    if not isinstance(event, dict):
        return Response(400, b'{"error":"bad body"}', "application/json; charset=utf-8")
    event_id = event.get("id")
    kind = event.get("type") or ""
    obj = ((event.get("data") or {}).get("object")) or {}
    if not isinstance(obj, dict):
        obj = {}
    if kind not in ("checkout.session.completed", "refund.created"):
        return json_response({"received": True}, 200)
    try:
        with db.tx(lock=True) as conn:
            if event_id:
                claimed = conn.execute(
                    "insert into payment_events (event_id, kind) values ($1, $2)"
                    " on conflict do nothing returning event_id",
                    [str(event_id), kind],
                ).rows
                if not claimed:
                    return json_response({"received": True, "duplicate": True}, 200)
            if kind == "checkout.session.completed":
                _handle_checkout_completed(conn, obj)
            elif kind == "refund.created":
                _handle_refund_created(conn, obj)
    except Exception:
        log.exception("webhook %s failed", event_id)
        return json_response({"error": "could not be processed"}, 500)
    mail.wake()
    payments.wake()
    return json_response({"received": True}, 200)


def _handle_checkout_completed(conn, session):
    metadata = session.get("metadata") or {}
    raw_order_id = metadata.get("order_id")
    order = None
    if raw_order_id is not None:
        try:
            order_id = int(str(raw_order_id))
        except ValueError:
            order_id = None
        if order_id is not None:
            rows = conn.execute("select * from orders where id = $1", [order_id]).rows
            order = rows[0] if rows else None
    if order is None and session.get("id"):
        rows = conn.execute(
            "select o.* from checkout_sessions cs join orders o on o.id = cs.order_id"
            " where cs.session_id = $1",
            [session["id"]],
        ).rows
        order = rows[0] if rows else None
    if order is None:
        log.warning("checkout.session.completed for an unknown order: %s", session.get("id"))
        return
    paid = (session.get("payment_status") or "").lower() == "paid"
    amount = session.get("amount_total")
    try:
        amount = int(amount)
    except (TypeError, ValueError):
        amount = None
    payment_intent = session.get("payment_intent")
    if isinstance(payment_intent, dict):
        payment_intent = payment_intent.get("id")

    is_current = session.get("id") and order["checkout_session_id"] == session.get("id")
    if (
        paid
        and is_current
        and order["paid_at"] is None
        and order["status"] == "awaiting_payment"
        and amount == int(order["total_cents"])
    ):
        conn.execute(
            "update orders set paid_at = now(), payment_intent = $2, status = 'in_fulfilment'"
            " where id = $1",
            [order["id"], payment_intent],
        )
        order = conn.execute("select * from orders where id = $1", [order["id"]]).rows[0]
        event = domain.Event(conn, "payment")
        domain.allocate_order(conn, order, event)
        event.finish()
        creator = conn.execute(
            "select full_name, email from users where id = $1", [order["created_by"]]
        ).rows[0]
        body = (
            "Thank you - your payment for order %s has been received.\n\n"
            "Order total: %s\nShip date: %s\n\nYou can follow the order here: %s\n"
            % (order["number"], money(order["total_cents"]), order["ship_date"].isoformat(),
               _order_url(order["id"]))
        )
        mail.enqueue(
            conn, creator["full_name"], creator["email"],
            "Order confirmed: %s" % order["number"], body,
            dedupe_key="order-confirmed-%d" % int(order["id"]),
        )
        return

    # R5.8: money taken for an order this session cannot pay for is given back.
    if paid and amount and payment_intent:
        already = conn.execute(
            "select 1 from refunds where order_id = $1 and payment_intent = $2",
            [order["id"], payment_intent],
        ).rows
        if not already:
            domain.create_refund_for_session(
                conn, order, amount, payment_intent, "late or superseded payment"
            )
            log.info("order %s: refunding late payment of %d", order["number"], amount)


def _order_url(order_id):
    from .config import get as get_config

    return get_config().url("/orders/%d" % int(order_id))


def _handle_refund_created(conn, refund):
    metadata = refund.get("metadata") or {}
    row = None
    raw_id = metadata.get("refund_id")
    if raw_id is not None:
        try:
            rows = conn.execute(
                "select * from refunds where id = $1 for update", [int(str(raw_id))]
            ).rows
            row = rows[0] if rows else None
        except ValueError:
            row = None
    if row is None and refund.get("id"):
        rows = conn.execute(
            "select * from refunds where provider_refund_id = $1 for update", [refund["id"]]
        ).rows
        row = rows[0] if rows else None
    if row is None:
        log.warning("refund.created for an unknown refund: %s", refund.get("id"))
        return
    conn.execute(
        "update refunds set provider_refund_id = coalesce(provider_refund_id, $2) where id = $1",
        [row["id"], refund.get("id")],
    )
    if row["status"] == "refunded":
        return
    conn.execute(
        "update refunds set status = 'refunded', refunded_at = now() where id = $1", [row["id"]]
    )
    order = conn.execute("select * from orders where id = $1", [row["order_id"]]).rows[0]
    creator = conn.execute(
        "select full_name, email from users where id = $1", [order["created_by"]]
    ).rows[0]
    body = (
        "A refund has been issued for order %s.\n\nRefund amount: %s\n\n"
        "It will appear on the card that paid for the order.\n"
        % (order["number"], money(row["amount_cents"]))
    )
    mail.enqueue(
        conn, creator["full_name"], creator["email"],
        "Refund issued for order %s" % order["number"], body,
        dedupe_key="refund-issued-%d" % int(row["id"]),
    )
