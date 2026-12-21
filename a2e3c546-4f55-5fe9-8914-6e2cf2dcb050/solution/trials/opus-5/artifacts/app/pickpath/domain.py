"""Business rules: pricing, allocation, picking, shipping, returns, refunds."""

from __future__ import annotations

import logging
import secrets
import uuid
from decimal import Decimal

from . import db, mail
from .util import ceil_div, money, round_half_up

log = logging.getLogger("pickpath.domain")

STORAGE_ZONE = {"ambient": "A", "chilled": "C", "frozen": "F"}
ZONE_STORAGE = {"A": "ambient", "C": "chilled", "F": "frozen"}
QUARANTINE_BIN = "QA-01"
COLD_CHAIN_SURCHARGE = 650
FREE_FREIGHT_SUBTOTAL = 250000
FREIGHT_BASE = 1200
FREIGHT_PER_HALF_KG = 90


class Refused(Exception):
    """A business rule said no.  `status` is the HTTP status to answer with."""

    def __init__(self, message, status=422, errors=None):
        super().__init__(message)
        self.message = message
        self.status = status
        self.errors = errors or [message]


# --------------------------------------------------------------------------
# pricing, tax and freight (R5.1 - R5.4)
# --------------------------------------------------------------------------


def price_for(conn, tier, sku_id, ship_date):
    rows = conn.execute(
        "select unit_price_cents from price_list where tier = $1 and sku_id = $2"
        " and effective_from <= $3 order by effective_from desc, id desc limit 1",
        [tier, sku_id, ship_date],
    ).rows
    return int(rows[0]["unit_price_cents"]) if rows else None


def tax_on(amount_cents, rate, taxable):
    if not taxable:
        return 0
    return round_half_up(Decimal(int(amount_cents)) * Decimal(rate))


def freight_for(lines, subtotal_cents, rate, freight_taxable):
    """R5.3.  `lines` are dicts with qty, case_pack, unit_weight_g, dims, storage."""
    total_grams = 0
    cold = False
    for line in lines:
        qty = int(line["qty"])
        cases = ceil_div(qty, int(line["case_pack"]))
        actual = qty * int(line["unit_weight_g"])
        volume = int(line["length_cm"]) * int(line["width_cm"]) * int(line["height_cm"])
        dim = cases * ceil_div(volume, 5)
        total_grams += max(actual, dim)
        if line["storage"] in ("chilled", "frozen"):
            cold = True
    half_kg = ceil_div(total_grams, 500)
    if subtotal_cents >= FREE_FREIGHT_SUBTOTAL:
        freight = 0
    else:
        freight = FREIGHT_BASE + FREIGHT_PER_HALF_KG * half_kg
    if cold:
        freight += COLD_CHAIN_SURCHARGE
    freight_tax = tax_on(freight, rate, freight_taxable)
    return freight, freight_tax


def tax_rate_for(conn, state):
    rows = conn.execute(
        "select rate, freight_taxable from tax_rates where state = $1", [state]
    ).rows
    if not rows:
        raise Refused("unknown ship-to state %r" % state)
    return rows[0]["rate"], rows[0]["freight_taxable"]


# --------------------------------------------------------------------------
# order money
# --------------------------------------------------------------------------


def order_lines_of(conn, order_id, for_update=False):
    sql = (
        "select ol.*, s.code as sku_code, s.name as sku_name, s.case_pack, s.storage"
        " from order_lines ol join skus s on s.id = ol.sku_id"
        " where ol.order_id = $1 order by ol.line_no"
    )
    return conn.execute(sql, [order_id]).rows


def due_cents(conn, order, lines=None):
    """R5.10: what the customer still owes for the order."""
    if lines is None:
        lines = order_lines_of(conn, order["id"])
    total_qty = sum(int(l["qty"]) for l in lines)
    total_cancelled = sum(int(l["cancelled"]) for l in lines)
    if total_qty > 0 and total_cancelled >= total_qty:
        return 0
    rate = order["tax_rate"]
    total = int(order["freight_cents"]) + int(order["freight_tax_cents"])
    for line in lines:
        kept = int(line["qty"]) - int(line["cancelled"])
        amount = kept * int(line["unit_price_cents"])
        total += amount + tax_on(amount, rate, line["taxable"])
    return total


def recompute_order_status(conn, order_id):
    order = conn.execute("select * from orders where id = $1", [order_id]).rows[0]
    if order["paid_at"] is None:
        return order["status"]
    lines = conn.execute(
        "select qty, shipped, cancelled from order_lines where order_id = $1", [order_id]
    ).rows
    qty = sum(int(l["qty"]) for l in lines)
    shipped = sum(int(l["shipped"]) for l in lines)
    cancelled = sum(int(l["cancelled"]) for l in lines)
    if qty > 0 and cancelled >= qty:
        status = "cancelled"
    elif shipped + cancelled >= qty and shipped > 0:
        status = "complete"
    else:
        status = "in_fulfilment"
    if status != order["status"]:
        conn.execute("update orders set status = $2 where id = $1", [order_id, status])
    return status


# --------------------------------------------------------------------------
# events: one unit of work that may cancel units and so owe a refund
# --------------------------------------------------------------------------


class Event:
    """Tracks what one business event changed, then settles refunds, status,
    order emails and low-stock warnings at the end (R5.10, R9.2)."""

    def __init__(self, conn, reason=""):
        self.conn = conn
        self.reason = reason
        self.before = {}
        self.orders = set()
        self.skus = set()

    def touch_order(self, order_id):
        order_id = int(order_id)
        self.orders.add(order_id)
        if order_id not in self.before:
            rows = self.conn.execute("select * from orders where id = $1", [order_id]).rows
            if rows:
                self.before[order_id] = due_cents(self.conn, rows[0])

    def touch_sku(self, sku_id):
        if sku_id is not None:
            self.skus.add(int(sku_id))

    def finish(self):
        for order_id in sorted(self.orders):
            rows = self.conn.execute("select * from orders where id = $1", [order_id]).rows
            if not rows:
                continue
            order = rows[0]
            after = due_cents(self.conn, order)
            before = self.before.get(order_id, after)
            if before > after and order["paid_at"] is not None:
                create_refund(self.conn, order, before - after, self.reason)
            recompute_order_status(self.conn, order_id)
        for sku_id in sorted(self.skus):
            check_low_stock(self.conn, sku_id)


# --------------------------------------------------------------------------
# refunds (R5.9)
# --------------------------------------------------------------------------


def create_refund(conn, order, amount_cents, reason=""):
    amount_cents = int(amount_cents)
    if amount_cents <= 0:
        return None
    key = "pp-refund-" + uuid.uuid4().hex
    row = conn.execute(
        "insert into refunds (order_id, amount_cents, status, reason, payment_intent,"
        " idempotency_key) values ($1, $2, 'pending', $3, $4, $5) returning id",
        [order["id"], amount_cents, reason or "", order["payment_intent"], key],
    ).rows[0]
    log.info("order %s: refund %s of %d cents queued", order["number"], row["id"], amount_cents)
    return int(row["id"])


def create_refund_for_session(conn, order, amount_cents, payment_intent, reason=""):
    amount_cents = int(amount_cents)
    if amount_cents <= 0 or not payment_intent:
        return None
    key = "pp-refund-" + uuid.uuid4().hex
    row = conn.execute(
        "insert into refunds (order_id, amount_cents, status, reason, payment_intent,"
        " idempotency_key) values ($1, $2, 'pending', $3, $4, $5) returning id",
        [order["id"], amount_cents, reason or "", payment_intent, key],
    ).rows[0]
    return int(row["id"])


# --------------------------------------------------------------------------
# stock
# --------------------------------------------------------------------------


LOT_STOCK_SQL = """
select l.id, l.sku_id, l.lot_code, l.expiry_date, l.bin_id, l.unit_cost, l.qa_hold,
       b.code as bin_code, b.zone, b.aisle, b.bay, b.level,
       coalesce(lf.count_hold, false) as count_hold,
       coalesce(lm.s, 0) + coalesce(mv.s, 0) as on_hand,
       coalesce(pt.s, 0) as reserved,
       coalesce(pk.s, 0) as picked_units,
       coalesce(lm.n, 0) + coalesce(mv.n, 0) as version
  from lots l
  join bins b on b.id = l.bin_id
  left join lot_flags lf on lf.lot_id = l.id
  left join lateral (select sum(units) s, count(*) n from legacy_movements
                      where lot_id = l.id) lm on true
  left join lateral (select sum(units) s, count(*) n from movements
                      where lot_id = l.id) mv on true
  left join lateral (select sum(units) s from pick_tasks
                      where lot_id = l.id and status in ('open','picked')) pt on true
  left join lateral (select sum(units) s from pick_tasks
                      where lot_id = l.id and status = 'picked') pk on true
"""


def lot_stock(conn, lot_id):
    rows = conn.execute(LOT_STOCK_SQL + " where l.id = $1", [lot_id]).rows
    return rows[0] if rows else None


def sku_lots(conn, sku_id):
    return conn.execute(
        LOT_STOCK_SQL + " where l.sku_id = $1 order by l.expiry_date, l.id", [sku_id]
    ).rows


def record_movement(conn, lot_id, kind, units, ref=None, at=None):
    conn.execute(
        "insert into movements (id, lot_id, kind, units, at, ref)"
        " values (nextval('movements_id_seq'), $1, $2, $3, coalesce($4, now()), $5)",
        [lot_id, kind, int(units), at, ref],
    )


def set_count_hold(conn, lot_id, value):
    conn.execute(
        "insert into lot_flags (lot_id, count_hold) values ($1, $2)"
        " on conflict (lot_id) do update set count_hold = excluded.count_hold",
        [lot_id, bool(value)],
    )


def lot_status(row, today=None):
    today = today or db.today()
    if row["bin_code"] == QUARANTINE_BIN:
        return "quarantine"
    if row["qa_hold"] or row["count_hold"]:
        return "hold"
    if row["expiry_date"] < today:
        return "expired"
    return "available"


# --------------------------------------------------------------------------
# low stock (R9.2)
# --------------------------------------------------------------------------


def sku_available_units(conn, sku_id):
    row = conn.execute(
        """
        select coalesce(sum(t.on_hand - t.reserved), 0) as a from (
          select coalesce(lm.s, 0) + coalesce(mv.s, 0) as on_hand, coalesce(pt.s, 0) as reserved
            from lots l join bins b on b.id = l.bin_id
            left join lot_flags lf on lf.lot_id = l.id
            left join lateral (select sum(units) s from legacy_movements where lot_id=l.id) lm on true
            left join lateral (select sum(units) s from movements where lot_id=l.id) mv on true
            left join lateral (select sum(units) s from pick_tasks
                                where lot_id=l.id and status in ('open','picked')) pt on true
           where l.sku_id = $1 and b.code <> $2 and not l.qa_hold
             and not coalesce(lf.count_hold, false) and l.expiry_date >= $3
        ) t
        """,
        [sku_id, QUARANTINE_BIN, db.today()],
    ).rows[0]
    return int(row["a"])


def check_low_stock(conn, sku_id):
    rows = conn.execute(
        "select id, code, name, reorder_point from skus where id = $1", [sku_id]
    ).rows
    if not rows:
        return
    sku = rows[0]
    available = sku_available_units(conn, sku_id)
    if available >= int(sku["reorder_point"]):
        return
    claimed = conn.execute(
        "insert into low_stock_notices (sku_id, local_date) values ($1, $2)"
        " on conflict do nothing returning sku_id",
        [sku_id, db.today()],
    ).rows
    if not claimed:
        return
    supervisors = conn.execute(
        "select id, full_name, email from users where role = 'supervisor' and active order by id"
    ).rows
    subject = "Low stock: %s" % sku["code"]
    body = (
        "Stock of %s (%s) has fallen below its reorder point.\n\n"
        "Available units: %d\nReorder point: %d\n"
        % (sku["code"], sku["name"], available, int(sku["reorder_point"]))
    )
    for sup in supervisors:
        mail.enqueue(conn, sup["full_name"], sup["email"], subject, body)


# --------------------------------------------------------------------------
# allocation (R6)
# --------------------------------------------------------------------------


def allocate_units(conn, order, line, units, event):
    """FEFO-allocate up to `units` units of one order line.  Returns the number
    allocated.  `order` must carry ship_date and customer settings."""
    units = int(units)
    if units <= 0:
        return 0
    cust = conn.execute(
        "select min_shelf_life_days, allow_split_cases, backorders_allowed"
        " from customers where id = $1",
        [order["customer_id"]],
    ).rows[0]
    sku = conn.execute("select id, case_pack from skus where id = $1", [line["sku_id"]]).rows[0]
    case_pack = int(sku["case_pack"])
    min_shelf = int(cust["min_shelf_life_days"])
    split_ok = bool(cust["allow_split_cases"])
    ship_date = order["ship_date"]

    lots = sku_lots(conn, line["sku_id"])
    remaining = units
    allocated = 0
    for lot in lots:
        if remaining <= 0:
            break
        if lot["bin_code"] == QUARANTINE_BIN or lot["qa_hold"] or lot["count_hold"]:
            continue
        if (lot["expiry_date"] - ship_date).days < min_shelf:
            continue
        available = int(lot["on_hand"]) - int(lot["reserved"])
        if available <= 0:
            continue
        cap = available if split_ok else (available // case_pack) * case_pack
        take = min(remaining, cap)
        if take <= 0:
            continue
        add_to_task(conn, order["id"], line["line_no"], lot["id"], take)
        remaining -= take
        allocated += take
    if allocated:
        event.touch_sku(line["sku_id"])
    return allocated


def add_to_task(conn, order_id, line_no, lot_id, units):
    """R7.1: grow an open, unwaved task for the same line and lot, else make one."""
    rows = conn.execute(
        "select id from pick_tasks where order_id = $1 and line_no = $2 and lot_id = $3"
        " and status = 'open' and wave_id is null order by id limit 1",
        [order_id, line_no, lot_id],
    ).rows
    if rows:
        conn.execute(
            "update pick_tasks set units = units + $2 where id = $1", [rows[0]["id"], int(units)]
        )
        return int(rows[0]["id"])
    row = conn.execute(
        "insert into pick_tasks (order_id, line_no, lot_id, units) values ($1, $2, $3, $4)"
        " returning id",
        [order_id, line_no, lot_id, int(units)],
    ).rows[0]
    return int(row["id"])


def place_unallocated(conn, order, line, units, event):
    """R6.3: leftovers are backordered, or cancelled when the company forbids them."""
    units = int(units)
    if units <= 0:
        return
    cust = conn.execute(
        "select backorders_allowed from customers where id = $1", [order["customer_id"]]
    ).rows[0]
    event.touch_order(order["id"])
    if cust["backorders_allowed"]:
        conn.execute(
            "update order_lines set backordered = backordered + $3"
            " where order_id = $1 and line_no = $2",
            [order["id"], line["line_no"], units],
        )
    else:
        conn.execute(
            "update order_lines set cancelled = cancelled + $3"
            " where order_id = $1 and line_no = $2",
            [order["id"], line["line_no"], units],
        )


def allocate_order(conn, order, event):
    """R6.3: allocate a freshly paid order, line by line."""
    lines = order_lines_of(conn, order["id"])
    for line in lines:
        event.touch_order(order["id"])
        got = allocate_units(conn, order, line, int(line["qty"]), event)
        place_unallocated(conn, order, line, int(line["qty"]) - got, event)
        event.touch_sku(line["sku_id"])


def fill_backorders(conn, sku_id, event):
    """R6.4: after new stock appears, give it to the waiting lines in turn."""
    rows = conn.execute(
        "select ol.order_id, ol.line_no, ol.sku_id, ol.backordered, o.ship_date,"
        " o.customer_id, o.id as oid from order_lines ol join orders o on o.id = ol.order_id"
        " where ol.sku_id = $1 and ol.backordered > 0 and o.paid_at is not null"
        " order by ol.order_id, ol.line_no",
        [sku_id],
    ).rows
    for row in rows:
        order = conn.execute("select * from orders where id = $1", [row["order_id"]]).rows[0]
        line = {"line_no": row["line_no"], "sku_id": row["sku_id"]}
        got = allocate_units(conn, order, line, int(row["backordered"]), event)
        if got:
            conn.execute(
                "update order_lines set backordered = backordered - $3"
                " where order_id = $1 and line_no = $2",
                [row["order_id"], row["line_no"], got],
            )
            event.touch_order(row["order_id"])
    event.touch_sku(sku_id)


# --------------------------------------------------------------------------
# receipts (R3.3)
# --------------------------------------------------------------------------


def receive_stock(conn, sku, lot_code, expiry_date, bin_row, units, unit_cost, event):
    rows = conn.execute(
        "select * from lots where sku_id = $1 and lower(btrim(lot_code)) = $2",
        [sku["id"], lot_code.strip().lower()],
    ).rows
    if rows:
        lot = rows[0]
        if (
            lot["expiry_date"] != expiry_date
            or int(lot["bin_id"]) != int(bin_row["id"])
            or Decimal(lot["unit_cost"]) != Decimal(unit_cost)
        ):
            raise Refused(
                "This lot already exists with a different expiry date, bin or unit cost.",
                status=409,
            )
        lot_id = int(lot["id"])
    else:
        lot_id = int(
            conn.execute(
                "insert into lots (sku_id, lot_code, expiry_date, bin_id, unit_cost, qa_hold)"
                " values ($1, $2, $3, $4, $5, false) returning id",
                [sku["id"], lot_code.strip(), expiry_date, bin_row["id"], unit_cost],
            ).rows[0]["id"]
        )
    record_movement(conn, lot_id, "receipt", int(units), ref="receipt")
    fill_backorders(conn, sku["id"], event)
    return lot_id


# --------------------------------------------------------------------------
# picking (R7)
# --------------------------------------------------------------------------


def wave_candidate_tasks(conn, zone, ship_date, limit):
    return conn.execute(
        "select t.id, t.order_id, t.line_no, t.lot_id, t.units, l.expiry_date, b.code as bin_code"
        " from pick_tasks t join lots l on l.id = t.lot_id join bins b on b.id = l.bin_id"
        " join orders o on o.id = t.order_id"
        " where t.status = 'open' and t.wave_id is null and b.zone = $1 and o.ship_date = $2"
        " order by t.order_id, t.line_no, l.expiry_date, l.id limit $3",
        [zone, ship_date, int(limit)],
    ).rows


def bin_coords(code, conn=None, cache=None):
    """Aisle and bay from a bin code such as A03-07-2."""
    aisle = int(code[1:3])
    bay = int(code[4:6])
    return aisle, bay


def distance(a1, b1, a2, b2):
    if a1 == a2:
        return abs(b1 - b2)
    return 4 * abs(a1 - a2) + min(b1 + b2, 42 - b1 - b2)


def best_route(bin_codes):
    """R7.3: shortest closed walk from the depot over every stop; ties broken by
    the lexicographically smallest list of bin codes."""
    stops = sorted(set(bin_codes))
    n = len(stops)
    if n == 0:
        return [], 0
    coords = [bin_coords(code) for code in stops]
    depot = (0, 0)
    d_from_depot = [distance(depot[0], depot[1], a, b) for a, b in coords]
    d = [[0] * n for _ in range(n)]
    for i in range(n):
        for j in range(n):
            if i != j:
                d[i][j] = distance(coords[i][0], coords[i][1], coords[j][0], coords[j][1])
    if n == 1:
        return stops, d_from_depot[0] * 2

    full = 1 << n
    # best[mask][last] = (cost, path tuple).  Stops are indexed in bin-code
    # order, so comparing index tuples compares code sequences.
    best = [[None] * n for _ in range(full)]
    for i in range(n):
        best[1 << i][i] = (d_from_depot[i], (i,))
    for mask in range(full):
        row = best[mask]
        for last in range(n):
            cur = row[last]
            if cur is None:
                continue
            cost, path = cur
            for nxt in range(n):
                bit = 1 << nxt
                if mask & bit:
                    continue
                nmask = mask | bit
                ncost = cost + d[last][nxt]
                npath = path + (nxt,)
                have = best[nmask][nxt]
                if have is None or ncost < have[0] or (ncost == have[0] and npath < have[1]):
                    best[nmask][nxt] = (ncost, npath)
    final = None
    for last in range(n):
        cur = best[full - 1][last]
        if cur is None:
            continue
        total = cur[0] + d_from_depot[last]
        cand = (total, cur[1])
        if final is None or cand[0] < final[0] or (cand[0] == final[0] and cand[1] < final[1]):
            final = cand
    return [stops[i] for i in final[1]], final[0]


def create_wave(conn, zone, ship_date, max_tasks, user_id):
    tasks = wave_candidate_tasks(conn, zone, ship_date, max_tasks)
    if not tasks:
        raise Refused("There are no pickable tasks for that zone and ship date.", status=409)
    route, dist = best_route([t["bin_code"] for t in tasks])
    wave_id = int(
        conn.execute(
            "insert into waves (zone, ship_date, max_tasks, route_distance, route, created_by)"
            " values ($1, $2, $3, $4, $5, $6) returning id",
            [zone, ship_date, int(max_tasks), dist, "\n".join(route), user_id],
        ).rows[0]["id"]
    )
    conn.execute(
        "update pick_tasks set wave_id = $1 where id = any($2::bigint[])",
        [wave_id, [int(t["id"]) for t in tasks]],
    )
    return wave_id


def wave_stops(conn, wave_id):
    wave = conn.execute("select * from waves where id = $1", [wave_id]).rows[0]
    tasks = conn.execute(
        "select t.*, l.lot_code, l.expiry_date, b.code as bin_code, s.code as sku_code,"
        " s.name as sku_name, o.number as order_number"
        " from pick_tasks t join lots l on l.id = t.lot_id join bins b on b.id = l.bin_id"
        " join order_lines ol on ol.order_id = t.order_id and ol.line_no = t.line_no"
        " join skus s on s.id = ol.sku_id join orders o on o.id = t.order_id"
        " where t.wave_id = $1 order by t.order_id, t.line_no, l.expiry_date, l.id",
        [wave_id],
    ).rows
    order = [c for c in (wave["route"] or "").split("\n") if c]
    present = [t["bin_code"] for t in tasks]
    route, dist = (order, int(wave["route_distance"]))
    if sorted(set(order)) != sorted(set(present)):
        route, dist = best_route(present)
    stops = []
    for code in route:
        stops.append({"bin": code, "tasks": [t for t in tasks if t["bin_code"] == code]})
    return wave, stops, dist


def confirm_pick(conn, task, units, event):
    """R7.4 / R7.5."""
    original = int(task["units"])
    units = int(units)
    order = conn.execute("select * from orders where id = $1", [task["order_id"]]).rows[0]
    line = conn.execute(
        "select ol.*, s.case_pack from order_lines ol join skus s on s.id = ol.sku_id"
        " where ol.order_id = $1 and ol.line_no = $2",
        [task["order_id"], task["line_no"]],
    ).rows[0]
    conn.execute(
        "update pick_tasks set status = 'picked', units = $2, picked_at = now() where id = $1",
        [task["id"], units],
    )
    event.touch_sku(line["sku_id"])
    if units < original:
        set_count_hold(conn, task["lot_id"], True)
        missing = original - units
        event.touch_order(order["id"])
        got = allocate_units(conn, order, line, missing, event)
        place_unallocated(conn, order, line, missing - got, event)
    return units


# --------------------------------------------------------------------------
# cycle counts (R7.7)
# --------------------------------------------------------------------------


def cycle_count(conn, lot, counted_units, event):
    picked = int(lot["picked_units"])
    old_on_hand = int(lot["on_hand"])
    new_on_hand = counted_units + picked
    record_movement(conn, lot["id"], "count", new_on_hand - old_on_hand, ref="cycle count")
    set_count_hold(conn, lot["id"], False)
    event.touch_sku(lot["sku_id"])

    open_reserved = int(lot["reserved"]) - picked
    excess = open_reserved - counted_units
    if excess > 0:
        tasks = conn.execute(
            "select * from pick_tasks where lot_id = $1 and status = 'open'"
            " order by order_id desc, line_no desc, id desc",
            [lot["id"]],
        ).rows
        released = {}
        for task in tasks:
            if excess <= 0:
                break
            take = min(int(task["units"]), excess)
            excess -= take
            remaining = int(task["units"]) - take
            if remaining == 0:
                conn.execute("delete from pick_tasks where id = $1", [task["id"]])
            else:
                conn.execute(
                    "update pick_tasks set units = $2 where id = $1", [task["id"], remaining]
                )
            key = (int(task["order_id"]), int(task["line_no"]))
            released[key] = released.get(key, 0) + take
        for (order_id, line_no), units in sorted(released.items()):
            order = conn.execute("select * from orders where id = $1", [order_id]).rows[0]
            line = conn.execute(
                "select * from order_lines where order_id = $1 and line_no = $2",
                [order_id, line_no],
            ).rows[0]
            event.touch_order(order_id)
            got = allocate_units(conn, order, line, units, event)
            place_unallocated(conn, order, line, units - got, event)
    fill_backorders(conn, lot["sku_id"], event)


# --------------------------------------------------------------------------
# shipping (R8.1 - R8.3)
# --------------------------------------------------------------------------


def new_tracking_number(conn):
    for _ in range(50):
        candidate = "PP" + "".join(secrets.choice("0123456789") for _ in range(10))
        rows = conn.execute(
            "select 1 from shipments where tracking_number = $1", [candidate]
        ).rows
        if not rows:
            return candidate
    raise Refused("Could not allocate a tracking number.", status=500)


def ship_order(conn, order, event):
    open_tasks = conn.execute(
        "select count(*) as n from pick_tasks where order_id = $1 and status = 'open'",
        [order["id"]],
    ).rows[0]["n"]
    if int(open_tasks) > 0:
        raise Refused("Some picks for this order are not confirmed yet.", status=409)
    tasks = conn.execute(
        "select * from pick_tasks where order_id = $1 and status = 'picked' order by line_no, id",
        [order["id"]],
    ).rows
    total_units = sum(int(t["units"]) for t in tasks)
    if total_units <= 0:
        raise Refused("There is nothing picked and unshipped on this order.", status=409)

    lines = {int(l["line_no"]): l for l in order_lines_of(conn, order["id"])}
    by_line = {}
    for task in tasks:
        by_line.setdefault(int(task["line_no"]), []).append(task)

    tracking = new_tracking_number(conn)
    freight = 0
    freight_tax = 0
    if not order["freight_invoiced"]:
        freight = int(order["freight_cents"])
        freight_tax = int(order["freight_tax_cents"])
    shipment_id = int(
        conn.execute(
            "insert into shipments (order_id, tracking_number, invoice_number,"
            " invoice_total_cents, freight_cents, freight_tax_cents)"
            " values ($1, $2, '', 0, $3, $4) returning id",
            [order["id"], tracking, freight, freight_tax],
        ).rows[0]["id"]
    )
    invoice_number = "INV-%06d" % shipment_id
    rate = order["tax_rate"]
    invoice_total = freight + freight_tax
    invoice_lines = []
    for line_no in sorted(by_line):
        line = lines[line_no]
        line_tasks = [t for t in by_line[line_no] if int(t["units"]) > 0]
        units = sum(int(t["units"]) for t in line_tasks)
        if units <= 0:
            continue
        price = int(line["unit_price_cents"])
        shipped_before = int(line["shipped"])
        shipped_after = shipped_before + units
        tax_after = tax_on(shipped_after * price, rate, line["taxable"])
        tax_before = tax_on(shipped_before * price, rate, line["taxable"])
        line_tax = tax_after - tax_before
        amount = units * price
        conn.execute(
            "insert into shipment_lines (shipment_id, line_no, units, unit_price_cents,"
            " amount_cents, tax_cents) values ($1, $2, $3, $4, $5, $6)",
            [shipment_id, line_no, units, price, amount, line_tax],
        )
        invoice_total += amount + line_tax
        invoice_lines.append((line_no, units, price, amount, line_tax))
        conn.execute(
            "update order_lines set shipped = shipped + $3 where order_id = $1 and line_no = $2",
            [order["id"], line_no, units],
        )
        for task in line_tasks:
            conn.execute(
                "insert into shipment_line_lots (shipment_id, line_no, lot_id, units)"
                " values ($1, $2, $3, $4)",
                [shipment_id, line_no, task["lot_id"], int(task["units"])],
            )
            record_movement(conn, task["lot_id"], "ship", -int(task["units"]), ref=tracking)
        event.touch_sku(line["sku_id"])
    for task in tasks:
        conn.execute(
            "update pick_tasks set status = 'shipped', shipment_id = $2 where id = $1",
            [task["id"], shipment_id],
        )
    conn.execute(
        "update shipments set invoice_number = $2, invoice_total_cents = $3 where id = $1",
        [shipment_id, invoice_number, invoice_total],
    )
    if freight or freight_tax or not order["freight_invoiced"]:
        conn.execute(
            "update orders set freight_invoiced = true where id = $1", [order["id"]]
        )
    event.touch_order(order["id"])

    creator = conn.execute(
        "select full_name, email from users where id = $1", [order["created_by"]]
    ).rows[0]
    body = (
        "Order %s has shipped.\n\n"
        "Tracking number: %s\nInvoice number: %s\nInvoice total: %s\n"
        % (order["number"], tracking, invoice_number, money(invoice_total))
    )
    mail.enqueue(
        conn,
        creator["full_name"],
        creator["email"],
        "Shipped: order %s" % order["number"],
        body,
        dedupe_key="shipment-%d" % shipment_id,
    )
    return shipment_id


# --------------------------------------------------------------------------
# returns (R8.4 - R8.7)
# --------------------------------------------------------------------------


def line_returned_units(conn, order_id, line_no, statuses=("quarantined", "closed")):
    row = conn.execute(
        "select coalesce(sum(units), 0) as n from rmas where order_id = $1 and line_no = $2"
        " and status = any($3::text[])",
        [order_id, line_no, list(statuses)],
    ).rows[0]
    return int(row["n"])


def line_rma_units(conn, order_id, line_no):
    row = conn.execute(
        "select coalesce(sum(units), 0) as n from rmas where order_id = $1 and line_no = $2",
        [order_id, line_no],
    ).rows[0]
    return int(row["n"])


def receive_rma(conn, rma, order, line):
    returned_before = line_returned_units(conn, order["id"], line["line_no"])
    shipped = int(line["shipped"])
    price = int(line["unit_price_cents"])
    rate = order["tax_rate"]

    def value(units):
        amount = units * price
        return amount + tax_on(amount, rate, line["taxable"])

    before = value(shipped - returned_before)
    after = value(shipped - returned_before - int(rma["units"]))
    credit = before - after
    conn.execute(
        "update rmas set status = 'quarantined', received_at = now(), credit_cents = $2"
        " where id = $1",
        [rma["id"], credit],
    )
    note_id = int(
        conn.execute(
            "insert into credit_notes (rma_id, order_id, number, amount_cents)"
            " values ($1, $2, '', $3) returning id",
            [rma["id"], order["id"], credit],
        ).rows[0]["id"]
    )
    conn.execute(
        "update credit_notes set number = $2 where id = $1", [note_id, "CN-%06d" % note_id]
    )
    requester = conn.execute(
        "select full_name, email from users where id = $1", [rma["requested_by"]]
    ).rows[0]
    body = (
        "A credit note has been issued for order %s.\n\n"
        "Return: RMA-%06d\nUnits: %d\nCredit amount: %s\n"
        % (order["number"], int(rma["id"]), int(rma["units"]), money(credit))
    )
    mail.enqueue(
        conn,
        requester["full_name"],
        requester["email"],
        "Credit note for order %s" % order["number"],
        body,
        dedupe_key="credit-note-%d" % note_id,
    )
    return credit


def rma_lot(conn, order_id, line_no):
    rows = conn.execute(
        "select l.id, l.expiry_date from shipment_line_lots sll join lots l on l.id = sll.lot_id"
        " join shipments s on s.id = sll.shipment_id"
        " where s.order_id = $1 and sll.line_no = $2 order by l.expiry_date, l.id limit 1",
        [order_id, line_no],
    ).rows
    return rows[0] if rows else None


def inspect_rma(conn, rma, outcome, event):
    lot = rma_lot(conn, rma["order_id"], rma["line_no"])
    disposition = "written_off"
    if outcome == "restock" and lot is not None:
        if (lot["expiry_date"] - db.today()).days >= 7:
            record_movement(conn, lot["id"], "restock", int(rma["units"]), ref="RMA %d" % rma["id"])
            disposition = "restocked"
            sku_row = conn.execute(
                "select sku_id from lots where id = $1", [lot["id"]]
            ).rows[0]
            fill_backorders(conn, int(sku_row["sku_id"]), event)
    conn.execute(
        "update rmas set status = 'closed', disposition = $2, closed_at = now(), lot_id = $3"
        " where id = $1",
        [rma["id"], disposition, lot["id"] if lot else None],
    )
    return disposition
