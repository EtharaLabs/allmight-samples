"""Orders: creation, approval, payment, refunds, API keys and the order API."""

from __future__ import annotations

import logging

from . import auth, db, domain, guards, mail, payments, ui
from .config import get as get_config
from .domain import Refused
from .routes import router
from .util import (
    esc,
    has_control,
    iso_utc,
    money,
    norm_code,
    parse_date,
    parse_int,
)
from .web import HttpError, Response, json_response, redirect

log = logging.getLogger("pickpath.orders")

MAX_LINES = 12
PAY_LOCK = 0x50415900


def page(request, title, body, status=200, flashes=None):
    return Response(
        status,
        ui.layout(title, body, request.user, guards.csrf_for(request), flashes),
        "text/html; charset=utf-8",
    )


# --------------------------------------------------------------------------
# creating an order (R4.1 - R4.3, R5.1 - R5.4)
# --------------------------------------------------------------------------


def build_order(conn, user, raw_ship_date, raw_po, raw_notes, raw_lines):
    """Validate and create one order.  Raises Refused(422) with every problem."""
    errors = []
    customer = conn.execute(
        "select * from customers where id = $1", [user["customer_id"]]
    ).rows[0]

    ship_date = parse_date(raw_ship_date)
    today = db.today()
    if ship_date is None:
        errors.append("A ship date is needed, as YYYY-MM-DD.")
    elif ship_date < today or (ship_date - today).days > 365:
        errors.append("The ship date must be between today and 365 days from today.")

    po_number = raw_po if raw_po is not None else ""
    if not isinstance(po_number, str):
        po_number = str(po_number)
    if len(po_number) > 40 or has_control(po_number):
        errors.append("A PO number is at most 40 characters with no control characters.")

    notes = raw_notes if raw_notes is not None else ""
    if not isinstance(notes, str):
        notes = str(notes)
    if len(notes) > 500 or has_control(notes, allow_breaks=True):
        errors.append("Notes are at most 500 characters and may only break lines.")

    if not raw_lines:
        errors.append("An order needs at least one line.")
    elif len(raw_lines) > MAX_LINES:
        errors.append("An order may have at most %d lines." % MAX_LINES)

    seen = set()
    lines = []
    for index, raw in enumerate(raw_lines[:MAX_LINES] if raw_lines else []):
        position = index + 1
        code = norm_code(raw.get("sku"))
        qty = parse_int(raw.get("qty"), 1, 100000)
        if not code:
            errors.append("Line %d needs a SKU code." % position)
            continue
        if qty is None:
            errors.append("Line %d needs a whole quantity from 1 to 100000." % position)
        sku = conn.execute(
            "select * from skus where upper(btrim(code)) = $1", [code]
        ).rows
        sku = sku[0] if sku else None
        if sku is None:
            errors.append("Line %d: SKU %s is not on file." % (position, code))
            continue
        if not sku["active"]:
            errors.append("Line %d: SKU %s is not active." % (position, code))
            continue
        if code in seen:
            errors.append("Line %d: SKU %s appears more than once." % (position, code))
            continue
        seen.add(code)
        if qty is None:
            continue
        if not customer["allow_split_cases"] and qty % int(sku["case_pack"]) != 0:
            errors.append(
                "Line %d: %s is sold in whole cases of %d for your company."
                % (position, code, int(sku["case_pack"]))
            )
            continue
        price = None
        if ship_date is not None:
            price = domain.price_for(conn, customer["tier"], sku["id"], ship_date)
            if price is None:
                errors.append(
                    "Line %d: there is no %s price for %s on that ship date."
                    % (position, customer["tier"], code)
                )
                continue
        lines.append({"sku": sku, "qty": qty, "price": price})

    if errors:
        raise Refused(errors[0], status=422, errors=errors)

    rate, freight_taxable = domain.tax_rate_for(conn, customer["ship_to_state"])
    subtotal = 0
    tax_total = 0
    prepared = []
    for position, line in enumerate(lines, start=1):
        amount = line["qty"] * line["price"]
        tax = domain.tax_on(amount, rate, line["sku"]["taxable"])
        subtotal += amount
        tax_total += tax
        prepared.append({
            "line_no": position,
            "sku": line["sku"],
            "qty": line["qty"],
            "price": line["price"],
            "amount": amount,
            "tax": tax,
        })
    freight, freight_tax = domain.freight_for(
        [{"qty": p["qty"], "case_pack": p["sku"]["case_pack"],
          "unit_weight_g": p["sku"]["unit_weight_g"], "length_cm": p["sku"]["length_cm"],
          "width_cm": p["sku"]["width_cm"], "height_cm": p["sku"]["height_cm"],
          "storage": p["sku"]["storage"]} for p in prepared],
        subtotal, rate, freight_taxable,
    )
    total = subtotal + tax_total + freight + freight_tax

    limit = customer["approval_limit_cents"]
    needs_approval = limit is not None and total > int(limit)
    status = "awaiting_approval" if needs_approval else "awaiting_payment"

    order_id = int(conn.execute("select nextval('orders_id_seq') as n").rows[0]["n"])
    number = "PP-%06d" % order_id
    conn.execute(
        "insert into orders (id, number, customer_id, created_by, status, ship_date,"
        " po_number, notes, tier, ship_to_state, tax_rate, freight_taxable, subtotal_cents,"
        " tax_cents, freight_cents, freight_tax_cents, total_cents, approval_limit_cents,"
        " needs_approval) values"
        " ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)",
        [order_id, number, customer["id"], user["id"], status, ship_date, po_number, notes,
         customer["tier"], customer["ship_to_state"], rate, freight_taxable, subtotal,
         tax_total, freight, freight_tax, total, limit, needs_approval],
    )
    for item in prepared:
        conn.execute(
            "insert into order_lines (order_id, line_no, sku_id, qty, unit_price_cents,"
            " amount_cents, tax_cents, taxable) values ($1,$2,$3,$4,$5,$6,$7,$8)",
            [order_id, item["line_no"], item["sku"]["id"], item["qty"], item["price"],
             item["amount"], item["tax"], item["sku"]["taxable"]],
        )
    if needs_approval:
        approvers = conn.execute(
            "select id, full_name, email from users where customer_id = $1 and role = 'approver'"
            " and active and id <> $2 order by id",
            [customer["id"], user["id"]],
        ).rows
        body = (
            "Order %s from %s needs your approval.\n\n"
            "Placed by: %s\nOrder total: %s\nApproval limit: %s\n\n"
            "Approve it here: %s\n"
            % (number, customer["name"], user["full_name"], money(total),
               money(limit), get_config().url("/orders/%d" % order_id))
        )
        for approver in approvers:
            mail.enqueue(
                conn, approver["full_name"], approver["email"],
                "Approval needed for order %s" % number, body,
                dedupe_key="approval-%d-%d" % (order_id, int(approver["id"])),
            )
    return order_id


# --------------------------------------------------------------------------
# order JSON (R4.9)
# --------------------------------------------------------------------------


def order_json(conn, order):
    lines = []
    rows = domain.order_lines_of(conn, order["id"])
    for line in rows:
        allocations = conn.execute(
            "select lot_id, sum(units) as units from pick_tasks where order_id = $1"
            " and line_no = $2 and status in ('open','picked') group by lot_id"
            " having sum(units) <> 0 order by lot_id",
            [order["id"], line["line_no"]],
        ).rows
        reserved = sum(int(a["units"]) for a in allocations)
        returned = domain.line_returned_units(conn, order["id"], line["line_no"])
        lines.append({
            "line_no": int(line["line_no"]),
            "sku": line["sku_code"],
            "qty": int(line["qty"]),
            "unit_price_cents": int(line["unit_price_cents"]),
            "amount_cents": int(line["amount_cents"]),
            "tax_cents": int(line["tax_cents"]),
            "reserved": reserved,
            "shipped": int(line["shipped"]),
            "backordered": int(line["backordered"]),
            "cancelled": int(line["cancelled"]),
            "returned": returned,
            "allocations": [
                {"lot_id": int(a["lot_id"]), "units": int(a["units"])} for a in allocations
            ],
        })
    refunds = conn.execute(
        "select id, amount_cents, status from refunds where order_id = $1 order by id",
        [order["id"]],
    ).rows
    shipments = conn.execute(
        "select id, tracking_number, invoice_number, invoice_total_cents from shipments"
        " where order_id = $1 order by id",
        [order["id"]],
    ).rows
    notes = conn.execute(
        "select id, rma_id, amount_cents from credit_notes where order_id = $1 order by id",
        [order["id"]],
    ).rows
    return {
        "id": int(order["id"]),
        "number": order["number"],
        "status": order["status"],
        "customer_id": int(order["customer_id"]),
        "ship_date": order["ship_date"].isoformat(),
        "po_number": order["po_number"] or "",
        "subtotal_cents": int(order["subtotal_cents"]),
        "tax_cents": int(order["tax_cents"]),
        "freight_cents": int(order["freight_cents"]),
        "freight_tax_cents": int(order["freight_tax_cents"]),
        "total_cents": int(order["total_cents"]),
        "lines": lines,
        "refunds": [
            {"id": int(r["id"]), "amount_cents": int(r["amount_cents"]), "status": r["status"]}
            for r in refunds
        ],
        "shipments": [
            {"id": int(s["id"]), "tracking_number": s["tracking_number"],
             "invoice_number": s["invoice_number"],
             "invoice_total_cents": int(s["invoice_total_cents"])}
            for s in shipments
        ],
        "credit_notes": [
            {"id": int(n["id"]), "rma_id": int(n["rma_id"]),
             "amount_cents": int(n["amount_cents"])}
            for n in notes
        ],
    }


# --------------------------------------------------------------------------
# listing
# --------------------------------------------------------------------------


@router.get("/orders")
def orders_list(request):
    user = guards.require_user(request)
    if user["role"] in ("buyer", "approver"):
        rows = db.query(
            "select o.id, o.number, o.status, o.ship_date, o.total_cents, o.placed_at,"
            " false as legacy from orders o where o.customer_id = $1"
            " union all select lo.id, lo.number, lo.status, lo.ship_date, lo.total_cents,"
            " t.placed_at, true from legacy_orders lo"
            " join legacy_order_times t on t.order_id = lo.id where lo.customer_id = $1"
            " order by placed_at desc, number desc",
            [user["customer_id"]],
        )
        more = ""
    elif user["role"] in ("supervisor", "finance"):
        rows = db.query(
            "select o.id, o.number, o.status, o.ship_date, o.total_cents, o.placed_at,"
            " false as legacy from orders o"
            " union all select lo.id, lo.number, lo.status, lo.ship_date, lo.total_cents,"
            " t.placed_at, true from legacy_orders lo"
            " join legacy_order_times t on t.order_id = lo.id"
            " order by placed_at desc, number desc",
            [],
            timeout=120.0,
        )
        more = ""
    else:
        raise HttpError(403, "Your role may not see orders.")
    table_rows = [
        [('<a href="/orders/%d">%s</a>' % (int(r["id"]), esc(r["number"]))),
         esc(r["status"]), esc(r["ship_date"].isoformat()), ui.money_cell(r["total_cents"]),
         esc(iso_utc(r["placed_at"]))]
        for r in rows
    ]
    export = ""
    if user["role"] in ("buyer", "approver", "finance"):
        export = '<p><a href="/orders/export.csv">Download these orders as CSV</a></p>'
    body = export + ui.table(
        ["Order", "Status", "Ship date", ("Total", "num"), "Placed"], table_rows,
        empty="No orders yet.") + more
    return page(request, "Orders", body)


# --------------------------------------------------------------------------
# new order form
# --------------------------------------------------------------------------


def _new_order_form(request, values, line_values, errors=None):
    rows = []
    for index in range(MAX_LINES):
        sku = line_values[index]["sku"] if index < len(line_values) else ""
        qty = line_values[index]["qty"] if index < len(line_values) else ""
        rows.append(
            '<tr><td data-label="Line">%d</td>'
            '<td data-label="SKU"><label class="muted" for="sku-%d">SKU code</label>'
            '<input id="sku-%d" name="sku" value="%s"></td>'
            '<td data-label="Quantity"><label class="muted" for="qty-%d">Units</label>'
            '<input id="qty-%d" name="qty" value="%s"></td></tr>'
            % (index + 1, index + 1, index + 1, esc(sku), index + 1, index + 1, esc(qty))
        )
    head = (
        ui.field("Requested ship date", "ship_date", values.get("ship_date", ""), kind="date")
        + ui.field("PO number", "po_number", values.get("po_number", ""), maxlength="40")
        + ui.textarea("Notes", "notes", values.get("notes", ""), maxlength="500")
    )
    table = (
        '<div class="tablewrap"><table class="data"><thead><tr><th>Line</th><th>SKU</th>'
        "<th>Quantity</th></tr></thead><tbody>%s</tbody></table></div>"
        '<p class="muted">Leave a row\'s SKU empty to skip it. Up to %d lines.</p>'
        % ("".join(rows), MAX_LINES)
    )
    return '<div class="card">%s%s</div>' % (
        ui.error_list(errors),
        ui.form("/orders/new", head + table, "Create the order", "create-order",
                csrf=guards.csrf_for(request)),
    )


@router.both("/orders/new")
def order_new(request):
    user = guards.require_customer_user(request)
    if request.method == "GET":
        return page(request, "New order", _new_order_form(request, {}, []))
    values = {
        "ship_date": request.f("ship_date", "") or "",
        "po_number": request.f("po_number", "") or "",
        "notes": request.f("notes", "") or "",
    }
    skus = request.f_all("sku")
    qtys = request.f_all("qty")
    line_values = []
    raw_lines = []
    for index, sku in enumerate(skus):
        qty = qtys[index] if index < len(qtys) else ""
        line_values.append({"sku": sku, "qty": qty})
        if (sku or "").strip():
            raw_lines.append({"sku": sku, "qty": qty})
    try:
        with db.tx(lock=True) as conn:
            order_id = build_order(
                conn, user, values["ship_date"], values["po_number"], values["notes"], raw_lines
            )
    except Refused as exc:
        return page(
            request, "New order",
            _new_order_form(request, values, line_values, exc.errors), status=exc.status,
        )
    mail.wake()
    return redirect("/orders/%d" % order_id)


# --------------------------------------------------------------------------
# the order page
# --------------------------------------------------------------------------


def load_order(conn, order_id):
    rows = conn.execute("select * from orders where id = $1", [order_id]).rows
    return rows[0] if rows else None


def _require_order(request, conn, order_id, roles=None):
    order = load_order(conn, order_id)
    if order is None:
        raise HttpError(404, "There is no such order.")
    user = request.user
    guards.require_order_visibility(user, order["customer_id"])
    if roles and user["role"] not in roles:
        raise HttpError(403, "Your role may not do that.")
    return order


@router.get("/orders/export.csv")
def orders_export(request):
    from .views_reports import orders_export_csv

    return orders_export_csv(request)


@router.get("/orders/<order_id>")
def order_show(request):
    user = guards.require_user(request)
    order_id = parse_int(request.params["order_id"])
    if order_id is None:
        raise HttpError(404, "There is no such order.")
    with db.connection() as conn:
        rows = conn.execute("select * from orders where id = $1", [order_id]).rows
        if rows:
            order = rows[0]
            guards.require_order_visibility(user, order["customer_id"])
            return _render_order(request, conn, order)
        legacy = conn.execute(
            "select lo.*, t.placed_at, c.name as customer_name from legacy_orders lo"
            " join legacy_order_times t on t.order_id = lo.id"
            " join customers c on c.id = lo.customer_id where lo.id = $1",
            [order_id],
        ).rows
        if not legacy:
            raise HttpError(404, "There is no such order.")
        order = legacy[0]
        guards.require_order_visibility(user, order["customer_id"])
        return _render_legacy_order(request, conn, order)


def _render_legacy_order(request, conn, order):
    # legacy orders are read-only
    lines = conn.execute(
        "select ol.*, s.code from legacy_order_lines ol join skus s on s.id = ol.sku_id"
        " where ol.order_id = $1 order by ol.line_no",
        [order["id"]],
    ).rows
    rows = [
        [str(int(l["line_no"])), esc(l["code"]), (str(int(l["qty_units"])), "num"),
         ui.money_cell(l["unit_price_cents"])]
        for l in lines
    ]
    body = (
        '<div class="card" data-order-id="%d" data-order-status="%s" data-total-cents="%d">'
        '<p class="muted">This order was placed in the previous system and is shown for'
        " reference.</p>%s</div><h2>Lines</h2>%s"
    ) % (
        int(order["id"]),
        esc(order["status"]),
        int(order["total_cents"]),
        ui.kv([
            ("Number", order["number"]),
            ("Company", order["customer_name"]),
            ("Status", order["status"]),
            ("Placed", iso_utc(order["placed_at"])),
            ("Ship date", order["ship_date"].isoformat()),
            ("PO number", order["po_number"] or ""),
            ("Subtotal", money(order["subtotal_cents"])),
            ("Tax", money(order["tax_cents"])),
            ("Freight", money(order["freight_cents"])),
            ("Freight tax", money(order["freight_tax_cents"])),
            ("Total", money(order["total_cents"])),
        ]),
        ui.table(["Line", "SKU", ("Units", "num"), ("Unit price", "num")], rows),
    )
    return page(request, "Order %s" % order["number"], body)


def _render_order(request, conn, order, errors=None, status=200, flashes=None):
    flashes = guards.flashes(request, flashes)
    user = request.user
    csrf = guards.csrf_for(request)
    is_customer = user["role"] in ("buyer", "approver") and guards.same_company(
        user, order["customer_id"]
    )
    customer = conn.execute(
        "select * from customers where id = $1", [order["customer_id"]]
    ).rows[0]
    lines = domain.order_lines_of(conn, order["id"])
    data = order_json(conn, order)
    by_line = {l["line_no"]: l for l in data["lines"]}

    actions = []
    if is_customer and user["role"] == "approver" and order["status"] == "awaiting_approval" \
            and int(user["id"]) != int(order["created_by"]):
        actions.append(
            '<div class="card"><h2>Approval</h2>'
            "<p>This order's total is <strong>%s</strong>, above your company's approval limit"
            " of <strong>%s</strong>. Approving it lets the buyer pay for it.</p>%s</div>"
            % (esc(money(order["total_cents"])),
               esc(money(order["approval_limit_cents"])),
               ui.form("/orders/%d/approve" % int(order["id"]), "", "Approve this order",
                       "approve-order", csrf=csrf))
        )
    elif is_customer and order["status"] == "awaiting_approval":
        actions.append(
            '<div class="card"><h2>Approval</h2><p>This order\'s total of %s is above your'
            " company's approval limit of %s, so another approver must approve it before it"
            " can be paid.</p></div>"
            % (esc(money(order["total_cents"])), esc(money(order["approval_limit_cents"])))
        )
    if is_customer and order["status"] == "awaiting_payment":
        actions.append(
            '<div class="card"><h2>Payment</h2><p>Pay <strong>%s</strong> by card.</p>%s</div>'
            % (esc(money(order["total_cents"])),
               ui.form("/orders/%d/pay" % int(order["id"]), "", "Pay by card", "pay-order",
                       csrf=csrf))
        )
    if is_customer and order["status"] in ("awaiting_approval", "awaiting_payment"):
        actions.append(
            '<div class="card"><h2>Cancel</h2><p>Cancelling this order stops it from being'
            " paid or picked.</p>%s</div>"
            % ui.form("/orders/%d/cancel" % int(order["id"]), "", "Cancel this order",
                      "cancel-order", csrf=csrf)
        )
    if user["role"] == "supervisor":
        counts = conn.execute(
            "select coalesce(sum(case when status = 'open' then 1 else 0 end), 0) as open_tasks,"
            " coalesce(sum(case when status = 'picked' then units else 0 end), 0) as picked"
            " from pick_tasks where order_id = $1",
            [order["id"]],
        ).rows[0]
        if int(counts["open_tasks"]) == 0 and int(counts["picked"]) > 0:
            actions.append(
                '<div class="card"><h2>Despatch</h2><p>%d picked units are ready to ship.</p>%s'
                "</div>"
                % (int(counts["picked"]),
                   ui.form("/orders/%d/ship" % int(order["id"]), "", "Ship this order",
                           "ship-order", csrf=csrf))
            )

    line_html = []
    for line in lines:
        info = by_line[int(line["line_no"])]
        rma_units = domain.line_rma_units(conn, order["id"], line["line_no"])
        returnable = int(line["shipped"]) - rma_units
        forms = ""
        if is_customer and info["backordered"] > 0:
            forms += (
                "<h4>Cancel backordered units</h4>"
                '<p class="muted">Cancelled units are refunded to the card that paid for this'
                " order.</p>"
                + ui.form(
                    "/orders/%d/lines/%d/cancel-backorder" % (int(order["id"]),
                                                              int(line["line_no"])),
                    ui.field("Units to cancel (1 to %d)" % info["backordered"], "units", ""),
                    "Cancel these units", "cancel-backorder", csrf=csrf, cls="stack",
                )
            )
        if is_customer and returnable > 0:
            forms += (
                "<h4>Request a return</h4>"
                + ui.form(
                    "/orders/%d/rmas" % int(order["id"]),
                    ('<input type="hidden" name="line_no" value="%d">' % int(line["line_no"]))
                    + ui.field("Units to return (1 to %d)" % returnable, "units", "")
                    + ui.textarea("Reason", "reason", "", maxlength="500"),
                    "Request this return", "request-rma", csrf=csrf, cls="stack",
                )
            )
        allocations = ", ".join(
            "lot %d: %d" % (a["lot_id"], a["units"]) for a in info["allocations"]
        )
        line_html.append(
            '<div class="linebox" data-line-no="%d" data-reserved="%d" data-shipped="%d"'
            ' data-backordered="%d" data-cancelled="%d">'
            "<h3>Line %d &middot; %s</h3>"
            '<p class="muted">%s</p>'
            '<div class="counts"><span>Ordered: %d</span><span>Reserved: %d</span>'
            "<span>Shipped: %d</span><span>Backordered: %d</span><span>Cancelled: %d</span>"
            "<span>Returned: %d</span></div>"
            "<p>%d &times; %s = %s, tax %s</p>%s%s</div>"
            % (
                int(line["line_no"]), info["reserved"], info["shipped"], info["backordered"],
                info["cancelled"], int(line["line_no"]), esc(line["sku_code"]),
                esc(line["sku_name"]),
                info["qty"], info["reserved"], info["shipped"], info["backordered"],
                info["cancelled"], info["returned"],
                info["qty"], esc(money(line["unit_price_cents"])),
                esc(money(line["amount_cents"])), esc(money(line["tax_cents"])),
                ('<p class="muted">Allocated from %s</p>' % esc(allocations))
                if allocations else "",
                forms,
            )
        )

    refund_rows = [
        [str(r["id"]), ui.money_cell(r["amount_cents"]),
         '<span class="pill %s">%s</span>' % ("good" if r["status"] == "refunded" else "warn",
                                              esc(r["status"]))]
        for r in data["refunds"]
    ]
    shipment_rows = [
        [('<a href="/shipments/%d">%s</a>' % (s["id"], esc(s["tracking_number"]))),
         esc(s["invoice_number"]), ui.money_cell(s["invoice_total_cents"])]
        for s in data["shipments"]
    ]
    rmas = conn.execute(
        "select id, line_no, units, status, disposition, credit_cents from rmas"
        " where order_id = $1 order by id",
        [order["id"]],
    ).rows
    rma_rows = [
        [('<a href="/rmas/%d">RMA-%06d</a>' % (int(r["id"]), int(r["id"]))),
         str(int(r["line_no"])), (str(int(r["units"])), "num"), esc(r["status"]),
         esc(r["disposition"] or ""),
         ui.money_cell(r["credit_cents"]) if r["credit_cents"] is not None else ""]
        for r in rmas
    ]
    credit_rows = [
        [str(n["id"]), str(n["rma_id"]), ui.money_cell(n["amount_cents"])]
        for n in data["credit_notes"]
    ]

    body = (
        '<div class="card" data-order-id="%d" data-order-status="%s" data-total-cents="%d">%s'
        "</div>%s%s<h2>Lines</h2>%s"
        "<h2>Refunds</h2>%s<h2>Shipments</h2>%s<h2>Returns</h2>%s<h2>Credit notes</h2>%s"
    ) % (
        int(order["id"]),
        esc(order["status"]),
        int(order["total_cents"]),
        ui.kv([
            ("Number", order["number"]),
            ("Company", customer["name"]),
            ("Status", order["status"]),
            ("Ship date", order["ship_date"].isoformat()),
            ("PO number", order["po_number"] or ""),
            ("Notes", order["notes"] or ""),
            ("Subtotal", money(order["subtotal_cents"])),
            ("Tax", money(order["tax_cents"])),
            ("Freight", money(order["freight_cents"])),
            ("Freight tax", money(order["freight_tax_cents"])),
            ("Total", money(order["total_cents"])),
        ]),
        ui.error_list(errors),
        "".join(actions),
        "".join(line_html),
        ui.table(["Refund", ("Amount", "num"), "Status"], refund_rows,
                 empty="No refunds on this order."),
        ui.table(["Tracking", "Invoice", ("Invoice total", "num")], shipment_rows,
                 empty="Nothing shipped yet."),
        ui.table(["Return", "Line", ("Units", "num"), "Status", "Disposition",
                  ("Credit", "num")], rma_rows, empty="No returns on this order."),
        ui.table(["Credit note", "RMA", ("Amount", "num")], credit_rows,
                 empty="No credit notes on this order."),
    )
    return page(request, "Order %s" % order["number"], body, status=status, flashes=flashes)


def _reload_order_page(request, order_id, errors=None, status=200, flashes=None):
    with db.connection() as conn:
        order = load_order(conn, order_id)
        if order is None:
            raise HttpError(404, "There is no such order.")
        return _render_order(request, conn, order, errors, status, flashes)


# --------------------------------------------------------------------------
# approve, cancel, pay
# --------------------------------------------------------------------------


@router.post("/orders/<order_id>/approve")
def order_approve(request):
    user = guards.require_user(request)
    order_id = parse_int(request.params["order_id"])
    if order_id is None:
        raise HttpError(404, "There is no such order.")
    try:
        with db.tx(lock=True) as conn:
            order = _require_order(request, conn, order_id)
            if user["role"] != "approver" or not guards.same_company(
                user, order["customer_id"]
            ):
                raise HttpError(403, "Only an approver of this company may approve this order.")
            if int(order["created_by"]) == int(user["id"]):
                raise Refused("Nobody may approve an order they placed themselves.", status=403)
            if order["status"] != "awaiting_approval":
                raise Refused(
                    "This order is %s, so it cannot be approved." % order["status"], status=409
                )
            conn.execute(
                "update orders set status = 'awaiting_payment', approved_by = $2,"
                " approved_at = now() where id = $1",
                [order_id, user["id"]],
            )
    except Refused as exc:
        return _reload_order_page(request, order_id, exc.errors, exc.status)
    return redirect("/orders/%d?approved=1" % order_id)


@router.post("/orders/<order_id>/cancel")
def order_cancel(request):
    user = guards.require_user(request)
    order_id = parse_int(request.params["order_id"])
    if order_id is None:
        raise HttpError(404, "There is no such order.")
    session_id = None
    try:
        with db.tx(lock=True) as conn:
            order = _require_order(request, conn, order_id)
            if user["role"] not in ("buyer", "approver") or not guards.same_company(
                user, order["customer_id"]
            ):
                raise HttpError(403, "Only this company may cancel its orders.")
            if order["status"] not in ("awaiting_approval", "awaiting_payment"):
                raise Refused(
                    "This order is %s, so it cannot be cancelled." % order["status"], status=409
                )
            conn.execute("update orders set status = 'cancelled' where id = $1", [order_id])
            session_id = order["checkout_session_id"]
    except Refused as exc:
        return _reload_order_page(request, order_id, exc.errors, exc.status)
    if session_id:
        try:
            payments.expire_checkout_session(session_id)
        except Exception as exc:
            log.warning("could not expire session %s: %s", session_id, exc)
    return redirect("/orders/%d?cancelled=1" % order_id)


@router.post("/orders/<order_id>/pay")
def order_pay(request):
    user = guards.require_user(request)
    order_id = parse_int(request.params["order_id"])
    if order_id is None:
        raise HttpError(404, "There is no such order.")
    cfg = get_config()
    try:
        with db.tx() as conn:
            conn.execute(
                "select pg_advisory_xact_lock($1::int, $2::int)", [PAY_LOCK, order_id]
            )
            order = _require_order(request, conn, order_id)
            if user["role"] not in ("buyer", "approver") or not guards.same_company(
                user, order["customer_id"]
            ):
                raise HttpError(403, "Only this company may pay for its orders.")
            if order["status"] != "awaiting_payment":
                raise Refused(
                    "This order is %s, so it cannot be paid for." % order["status"], status=409
                )
            existing = order["checkout_session_id"]
            if existing:
                try:
                    session = payments.get_checkout_session(existing)
                except Exception as exc:
                    log.warning("could not read session %s: %s", existing, exc)
                    session = None
                if session and session.get("status") == "open" and session.get("url"):
                    return redirect(session["url"], 303)
            session = payments.create_checkout_session(
                order["number"],
                int(order["id"]),
                int(order["total_cents"]),
                (user["email"] or "").strip().lower(),
                cfg.url("/orders/%d?checkout=success" % order_id),
                cfg.url("/orders/%d?checkout=cancelled" % order_id),
            )
            conn.execute(
                "insert into checkout_sessions (session_id, order_id, amount_cents)"
                " values ($1, $2, $3) on conflict do nothing",
                [session["id"], order_id, int(order["total_cents"])],
            )
            conn.execute(
                "update orders set checkout_session_id = $2 where id = $1",
                [order_id, session["id"]],
            )
            return redirect(session["url"], 303)
    except Refused as exc:
        return _reload_order_page(request, order_id, exc.errors, exc.status)
    except payments.ProviderError as exc:
        log.error("checkout session failed: %s", exc)
        return _reload_order_page(
            request, order_id,
            ["The card payment page could not be opened just now. Please try again."], 502,
        )


@router.post("/orders/<order_id>/lines/<line_no>/cancel-backorder")
def cancel_backorder(request):
    user = guards.require_user(request)
    order_id = parse_int(request.params["order_id"])
    line_no = parse_int(request.params["line_no"], 1)
    if order_id is None or line_no is None:
        raise HttpError(404, "There is no such order line.")
    try:
        with db.tx(lock=True) as conn:
            order = _require_order(request, conn, order_id)
            if user["role"] not in ("buyer", "approver") or not guards.same_company(
                user, order["customer_id"]
            ):
                raise HttpError(403, "Only this company may cancel its backordered units.")
            rows = conn.execute(
                "select * from order_lines where order_id = $1 and line_no = $2",
                [order_id, line_no],
            ).rows
            if not rows:
                raise HttpError(404, "There is no such order line.")
            line = rows[0]
            backordered = int(line["backordered"])
            if backordered <= 0:
                raise Refused("That line has no backordered units.", status=409)
            units = parse_int(request.f("units"), 1, backordered)
            if units is None:
                raise Refused(
                    "Enter a whole number of units from 1 to %d." % backordered, status=422
                )
            event = domain.Event(conn, "backorder cancellation")
            event.touch_order(order_id)
            conn.execute(
                "update order_lines set backordered = backordered - $3,"
                " cancelled = cancelled + $3 where order_id = $1 and line_no = $2",
                [order_id, line_no, units],
            )
            event.touch_sku(line["sku_id"])
            event.finish()
    except Refused as exc:
        return _reload_order_page(request, order_id, exc.errors, exc.status)
    payments.wake()
    mail.wake()
    return redirect("/orders/%d?backorder_cancelled=1" % order_id)


# --------------------------------------------------------------------------
# API keys (R4.6)
# --------------------------------------------------------------------------


@router.both("/account/api-keys")
def api_keys(request):
    user = guards.require_customer_user(request)
    csrf = guards.csrf_for(request)
    errors = []
    status = 200
    created = None
    if request.method == "POST":
        label = (request.f("label", "") or "").strip()
        if not (1 <= len(label) <= 100) or has_control(label):
            errors.append("A label is 1 to 100 characters with no control characters.")
            status = 422
        else:
            with db.tx() as conn:
                key_id, key, _ = auth.create_api_key(conn, user["id"], label)
            created = (key_id, key)
    rows = db.query(
        "select id, label, created_at, revoked_at from api_keys where user_id = $1 order by id",
        [user["id"]],
    )
    items = []
    for row in rows:
        revoke = ""
        if row["revoked_at"] is None:
            revoke = ui.form(
                "/account/api-keys/%d/revoke" % int(row["id"]), "", "Revoke this key",
                "revoke-api-key", csrf=csrf, cls="inline",
            )
        items.append(
            '<div class="card" data-api-key-id="%d"><h3>%s</h3>'
            '<p class="muted">Created %s%s</p>%s</div>'
            % (int(row["id"]), esc(row["label"]), esc(iso_utc(row["created_at"])),
               " &middot; revoked " + esc(iso_utc(row["revoked_at"]))
               if row["revoked_at"] else "", revoke)
        )
    new_key_html = ""
    if created:
        new_key_html = (
            '<div class="flash ok">'
            "<p><strong>Your new API key.</strong> Copy it now &mdash; it is never shown"
            ' again.</p><p class="key" data-api-key="%s" data-api-key-id="%d">%s</p></div>'
            % (esc(created[1]), created[0], esc(created[1]))
        )
    body = (
        "%s%s"
        '<div class="card"><h2>Create a key</h2>%s</div>'
        "<h2>Your keys</h2>%s"
    ) % (
        new_key_html,
        ui.error_list(errors),
        ui.form("/account/api-keys", ui.field("Label", "label", "", maxlength="100"),
                "Create the key", "create-api-key", csrf=csrf),
        "".join(items) or '<p class="muted">You have no API keys yet.</p>',
    )
    return page(request, "API keys", body, status=status)


@router.post("/account/api-keys/<key_id>/revoke")
def api_key_revoke(request):
    user = guards.require_customer_user(request)
    key_id = parse_int(request.params["key_id"])
    if key_id is None:
        raise HttpError(404, "There is no such API key.")
    with db.tx() as conn:
        rows = conn.execute(
            "select * from api_keys where id = $1 and user_id = $2 for update",
            [key_id, user["id"]],
        ).rows
        if not rows:
            raise HttpError(404, "There is no such API key.")
        if rows[0]["revoked_at"] is not None:
            raise HttpError(409, "That API key has already been revoked.")
        conn.execute("update api_keys set revoked_at = now() where id = $1", [key_id])
    return redirect("/account/api-keys")


# --------------------------------------------------------------------------
# the order API (R4.7, R4.8)
# --------------------------------------------------------------------------


@router.post("/api/v1/orders")
def api_create_order(request):
    if not request.via_api_key:
        raise HttpError(401, "An API key is required.")
    user = request.user
    if user["role"] not in ("buyer", "approver"):
        raise HttpError(403, "Only a buyer or an approver may place orders.")
    payload = request.json_body()
    if payload is False or not isinstance(payload, dict):
        return json_response({"errors": ["The request body must be a JSON object."]}, 400)
    raw_lines = payload.get("lines")
    if raw_lines is None:
        raw_lines = []
    if not isinstance(raw_lines, list):
        return json_response({"errors": ["`lines` must be a list."]}, 422)
    lines = []
    for item in raw_lines:
        if not isinstance(item, dict):
            return json_response({"errors": ["Every line must be a JSON object."]}, 422)
        lines.append({"sku": item.get("sku"), "qty": item.get("qty")})
    try:
        with db.tx(lock=True) as conn:
            order_id = build_order(
                conn, user, payload.get("ship_date"), payload.get("po_number", ""),
                payload.get("notes", ""), lines,
            )
            order = load_order(conn, order_id)
            body = order_json(conn, order)
    except Refused as exc:
        return json_response({"errors": exc.errors}, exc.status)
    mail.wake()
    return json_response(body, 201)


@router.get("/api/v1/orders/<order_id>")
def api_get_order(request):
    if not request.via_api_key:
        raise HttpError(401, "An API key is required.")
    user = request.user
    order_id = parse_int(request.params["order_id"])
    if order_id is None:
        return json_response({"errors": ["No such order."]}, 404)
    with db.connection() as conn:
        order = load_order(conn, order_id)
        if order is None:
            return json_response({"errors": ["No such order."]}, 404)
        if user["role"] in ("buyer", "approver"):
            if not guards.same_company(user, order["customer_id"]):
                return json_response({"errors": ["No such order."]}, 404)
        elif user["role"] not in ("supervisor", "finance"):
            return json_response({"errors": ["No such order."]}, 404)
        return json_response(order_json(conn, order), 200)
