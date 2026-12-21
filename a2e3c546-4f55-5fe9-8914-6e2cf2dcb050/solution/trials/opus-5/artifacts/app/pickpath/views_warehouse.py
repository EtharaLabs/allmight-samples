"""Warehouse pages: waves, pick confirmations, shipments, invoices, returns."""

from __future__ import annotations

import logging

from . import db, domain, guards, mail, payments, ui
from .domain import Refused
from .routes import router
from .util import esc, has_control, iso_utc, money, parse_date, parse_int
from .views_orders import _render_order, load_order, page
from .web import HttpError, redirect

log = logging.getLogger("pickpath.warehouse")

ZONES = ("A", "C", "F")


def _nudge():
    mail.wake()
    payments.wake()


# --------------------------------------------------------------------------
# waves (R7.2, R7.3)
# --------------------------------------------------------------------------


@router.both("/waves")
def waves(request):
    user = guards.require_role(request, "supervisor", "picker")
    errors = []
    status = 200
    values = {"zone": user["zone"] or "A", "ship_date": "", "max_tasks": "12"}
    if request.method == "POST":
        if user["role"] != "supervisor":
            raise HttpError(403, "Only a supervisor may create waves.")
        values = {k: (request.f(k, "") or "") for k in ("zone", "ship_date", "max_tasks")}
        zone = (values["zone"] or "").strip().upper()
        if zone not in ZONES:
            errors.append("A zone is A, C or F.")
        ship_date = parse_date(values["ship_date"])
        if ship_date is None:
            errors.append("A ship date is needed, as YYYY-MM-DD.")
        max_tasks = parse_int(values["max_tasks"], 1, 12)
        if max_tasks is None:
            errors.append("Maximum tasks is a whole number from 1 to 12.")
        if not errors:
            try:
                with db.tx(lock=True) as conn:
                    wave_id = domain.create_wave(conn, zone, ship_date, max_tasks, user["id"])
                return redirect("/waves/%d" % wave_id)
            except Refused as exc:
                errors.extend(exc.errors)
                status = exc.status
        else:
            status = 422

    if user["role"] == "picker":
        rows = db.query(
            "select w.*, (select count(*) from pick_tasks t where t.wave_id = w.id) as tasks"
            " from waves w where w.zone = $1 order by w.id desc limit 100",
            [user["zone"]],
        )
    else:
        rows = db.query(
            "select w.*, (select count(*) from pick_tasks t where t.wave_id = w.id) as tasks"
            " from waves w order by w.id desc limit 100"
        )
    table_rows = [
        [('<a href="/waves/%d">Wave %d</a>' % (int(r["id"]), int(r["id"]))),
         esc(r["zone"]), esc(r["ship_date"].isoformat()), (str(int(r["tasks"])), "num"),
         (str(int(r["route_distance"])), "num")]
        for r in rows
    ]
    create = ""
    if user["role"] == "supervisor":
        inner = (
            ui.select("Zone", "zone", [(z, z) for z in ZONES], values.get("zone", "A"))
            + ui.field("Ship date", "ship_date", values.get("ship_date", ""), kind="date")
            + ui.field("Maximum tasks (1-12)", "max_tasks", values.get("max_tasks", "12"))
        )
        create = '<div class="card"><h2>Create a wave</h2>%s%s</div>' % (
            ui.error_list(errors),
            ui.form("/waves", inner, "Create the wave", "create-wave",
                    csrf=guards.csrf_for(request)),
        )
    elif errors:
        create = ui.error_list(errors)
    body = create + "<h2>Waves</h2>" + ui.table(
        ["Wave", "Zone", "Ship date", ("Tasks", "num"), ("Distance", "num")], table_rows,
        empty="No waves yet.")
    return page(request, "Waves", body, status=status)


@router.get("/waves/<wave_id>")
def wave_show(request):
    user = guards.require_role(request, "supervisor", "picker")
    wave_id = parse_int(request.params["wave_id"])
    if wave_id is None:
        raise HttpError(404, "There is no such wave.")
    return _wave_page(request, wave_id, user)


def _wave_page(request, wave_id, user, errors=None, status=200, flashes=None,
               error_task=None):
    flashes = guards.flashes(request, flashes)
    with db.connection() as conn:
        rows = conn.execute("select * from waves where id = $1", [wave_id]).rows
        if not rows:
            raise HttpError(404, "There is no such wave.")
        if user["role"] == "picker" and rows[0]["zone"] != user["zone"]:
            raise HttpError(403, "That wave is not in your zone.")
        wave, stops, distance = domain.wave_stops(conn, wave_id)
    csrf = guards.csrf_for(request)
    may_confirm = user["role"] == "supervisor" or (
        user["role"] == "picker" and user["zone"] == wave["zone"]
    )
    stop_html = []
    for index, stop in enumerate(stops, start=1):
        tasks_html = []
        for task in stop["tasks"]:
            form = ""
            if may_confirm and task["status"] == "open":
                form = ui.form(
                    "/pick-tasks/%d/confirm" % int(task["id"]),
                    ui.field("Bin code", "bin_code", "")
                    + ui.field("Lot code", "lot_code", "")
                    + ui.field("Units picked (0 to %d)" % int(task["units"]), "units",
                               str(int(task["units"]))),
                    "Confirm this pick", "confirm-pick", csrf=csrf,
                )
            task_errors = ""
            if errors and error_task is not None and int(error_task) == int(task["id"]):
                task_errors = ui.error_list(errors)
            tasks_html.append(
                '<div class="task" data-task-id="%d" data-order-id="%d" data-line-no="%d"'
                ' data-lot-id="%d" data-units="%d" data-task-status="%s">'
                "<p><strong>%s</strong> &middot; lot <strong>%s</strong> &middot; "
                "<strong>%d</strong> units &middot; order %s line %d &middot; %s</p>"
                '<p class="muted">%s</p>%s%s</div>'
                % (
                    int(task["id"]), int(task["order_id"]), int(task["line_no"]),
                    int(task["lot_id"]), int(task["units"]),
                    esc(task["status"] if task["status"] in ("open", "picked") else "picked"),
                    esc(task["sku_code"]), esc(task["lot_code"]), int(task["units"]),
                    esc(task["order_number"]), int(task["line_no"]),
                    esc(task["status"]),
                    esc(task["sku_name"]),
                    task_errors,
                    form,
                )
            )
        stop_html.append(
            '<div class="stop" data-stop-seq="%d" data-bin="%s"><h3>Stop %d &middot; bin %s</h3>'
            "%s</div>"
            % (index, esc(stop["bin"]), index, esc(stop["bin"]), "".join(tasks_html))
        )
    general_errors = ""
    if errors and error_task is None:
        general_errors = ui.error_list(errors)
    body = (
        '<div class="card" data-wave-id="%d" data-zone="%s" data-ship-date="%s"'
        ' data-route-distance="%d">%s</div>%s<h2>Pick path</h2>%s'
    ) % (
        int(wave["id"]),
        esc(wave["zone"]),
        esc(wave["ship_date"].isoformat()),
        int(distance),
        ui.kv([
            ("Zone", wave["zone"]),
            ("Ship date", wave["ship_date"].isoformat()),
            ("Stops", len(stops)),
            ("Total distance", "%d" % int(distance)),
        ]),
        general_errors,
        "".join(stop_html) or '<p class="muted">This wave has no tasks.</p>',
    )
    return page(request, "Wave %d" % int(wave["id"]), body, status=status, flashes=flashes)


@router.post("/pick-tasks/<task_id>/confirm")
def pick_confirm(request):
    user = guards.require_role(request, "supervisor", "picker")
    task_id = parse_int(request.params["task_id"])
    if task_id is None:
        raise HttpError(404, "There is no such pick task.")
    wave_id = None
    try:
        with db.tx(lock=True) as conn:
            rows = conn.execute(
                "select t.*, l.lot_code, b.code as bin_code, b.zone, s.case_pack,"
                " c.allow_split_cases from pick_tasks t"
                " join lots l on l.id = t.lot_id join bins b on b.id = l.bin_id"
                " join order_lines ol on ol.order_id = t.order_id and ol.line_no = t.line_no"
                " join skus s on s.id = ol.sku_id join orders o on o.id = t.order_id"
                " join customers c on c.id = o.customer_id where t.id = $1",
                [task_id],
            ).rows
            if not rows:
                raise HttpError(404, "There is no such pick task.")
            task = rows[0]
            if user["role"] == "picker" and user["zone"] != task["zone"]:
                raise HttpError(403, "That pick is not in your zone.")
            wave_id = task["wave_id"]
            if wave_id is None:
                raise Refused("That pick is not in a wave yet.", status=409)
            if task["status"] != "open":
                raise Refused(
                    "This pick has already been confirmed. Nothing has changed; pick the next"
                    " task on the list.",
                    status=409,
                )
            supplied_bin = (request.f("bin_code", "") or "").strip().lower()
            supplied_lot = (request.f("lot_code", "") or "").strip().lower()
            if supplied_bin != (task["bin_code"] or "").strip().lower():
                raise Refused(
                    "That is not this task's bin. Go to bin %s and confirm the pick there."
                    % task["bin_code"],
                    status=409,
                )
            if supplied_lot != (task["lot_code"] or "").strip().lower():
                raise Refused(
                    "That is not this task's lot. This task is for lot %s in bin %s; check the"
                    " label on the carton and try again."
                    % (task["lot_code"], task["bin_code"]),
                    status=409,
                )
            units = parse_int(request.f("units"), 0, int(task["units"]))
            if units is None:
                raise Refused(
                    "Units picked must be a whole number from 0 to %d." % int(task["units"]),
                    status=422,
                )
            if not task["allow_split_cases"] and units % int(task["case_pack"]) != 0:
                raise Refused(
                    "This customer takes whole cases only, so units picked must be a multiple"
                    " of %d." % int(task["case_pack"]),
                    status=422,
                )
            event = domain.Event(conn, "pick")
            domain.confirm_pick(conn, task, units, event)
            event.finish()
    except Refused as exc:
        if wave_id is None:
            raise HttpError(exc.status, exc.message)
        return _wave_page(request, int(wave_id), user, exc.errors, exc.status,
                          error_task=task_id)
    _nudge()
    return redirect("/waves/%d?picked=1" % int(wave_id))


# --------------------------------------------------------------------------
# shipping (R8.1 - R8.3)
# --------------------------------------------------------------------------


@router.post("/orders/<order_id>/ship")
def order_ship(request):
    guards.require_role(request, "supervisor")
    order_id = parse_int(request.params["order_id"])
    if order_id is None:
        raise HttpError(404, "There is no such order.")
    try:
        with db.tx(lock=True) as conn:
            order = load_order(conn, order_id)
            if order is None:
                raise HttpError(404, "There is no such order.")
            event = domain.Event(conn, "shipment")
            shipment_id = domain.ship_order(conn, order, event)
            event.finish()
    except Refused as exc:
        with db.connection() as conn:
            order = load_order(conn, order_id)
            if order is None:
                raise HttpError(404, "There is no such order.")
            return _render_order(request, conn, order, exc.errors, exc.status)
    _nudge()
    return redirect("/shipments/%d" % shipment_id)


@router.get("/shipments/<shipment_id>")
def shipment_show(request):
    user = guards.require_user(request)
    shipment_id = parse_int(request.params["shipment_id"])
    if shipment_id is None:
        raise HttpError(404, "There is no such shipment.")
    with db.connection() as conn:
        rows = conn.execute(
            "select s.*, o.number, o.customer_id, o.tax_rate from shipments s"
            " join orders o on o.id = s.order_id where s.id = $1",
            [shipment_id],
        ).rows
        if not rows:
            raise HttpError(404, "There is no such shipment.")
        shipment = rows[0]
        guards.require_order_visibility(user, shipment["customer_id"], "shipment")
        lines = conn.execute(
            "select sl.*, s.code as sku_code, s.name as sku_name from shipment_lines sl"
            " join order_lines ol on ol.order_id = $2 and ol.line_no = sl.line_no"
            " join skus s on s.id = ol.sku_id where sl.shipment_id = $1 order by sl.line_no",
            [shipment_id, shipment["order_id"]],
        ).rows
    line_html = []
    for line in lines:
        line_html.append(
            '<tr data-invoice-line-no="%d" data-units="%d" data-amount-cents="%d"'
            ' data-tax-cents="%d">'
            '<td data-label="Line">%d</td><td data-label="SKU">%s</td>'
            '<td data-label="Units" class="num">%d</td>'
            '<td data-label="Unit price" class="num">%s</td>'
            '<td data-label="Amount" class="num">%s</td>'
            '<td data-label="Tax" class="num">%s</td></tr>'
            % (int(line["line_no"]), int(line["units"]), int(line["amount_cents"]),
               int(line["tax_cents"]), int(line["line_no"]), esc(line["sku_code"]),
               int(line["units"]), esc(money(line["unit_price_cents"])),
               esc(money(line["amount_cents"])), esc(money(line["tax_cents"])))
        )
    freight_rows = ""
    if int(shipment["freight_cents"]) or int(shipment["freight_tax_cents"]):
        freight_rows = (
            '<tr><td data-label="Line"></td><td data-label="SKU">Freight</td>'
            '<td data-label="Units" class="num"></td>'
            '<td data-label="Unit price" class="num"></td>'
            '<td data-label="Amount" class="num">%s</td>'
            '<td data-label="Tax" class="num">%s</td></tr>'
            % (esc(money(shipment["freight_cents"])), esc(money(shipment["freight_tax_cents"])))
        )
    body = (
        '<div class="card" data-shipment-id="%d" data-order-id="%d"'
        ' data-tracking-number="%s" data-invoice-number="%s"'
        ' data-invoice-total-cents="%d" data-freight-cents="%d" data-freight-tax-cents="%d">%s'
        "</div><h2>Invoice %s</h2>"
        '<div class="tablewrap"><table class="data"><thead><tr><th>Line</th><th>SKU</th>'
        '<th class="num">Units</th><th class="num">Unit price</th><th class="num">Amount</th>'
        '<th class="num">Tax</th></tr></thead><tbody>%s%s</tbody></table></div>'
        "<p><strong>Invoice total: %s</strong></p>"
    ) % (
        shipment_id,
        int(shipment["order_id"]),
        esc(shipment["tracking_number"]),
        esc(shipment["invoice_number"]),
        int(shipment["invoice_total_cents"]),
        int(shipment["freight_cents"]),
        int(shipment["freight_tax_cents"]),
        ui.kv([
            ("Order", ui.Safe('<a href="/orders/%d">%s</a>'
                              % (int(shipment["order_id"]), esc(shipment["number"])))),
            ("Tracking number", shipment["tracking_number"]),
            ("Invoice number", shipment["invoice_number"]),
            ("Shipped", iso_utc(shipment["created_at"])),
            ("Freight", money(shipment["freight_cents"])),
            ("Freight tax", money(shipment["freight_tax_cents"])),
            ("Invoice total", money(shipment["invoice_total_cents"])),
        ]),
        esc(shipment["invoice_number"]),
        "".join(line_html),
        freight_rows,
        esc(money(shipment["invoice_total_cents"])),
    )
    return page(request, "Shipment %s" % shipment["tracking_number"], body)


# --------------------------------------------------------------------------
# returns (R8.4 - R8.7)
# --------------------------------------------------------------------------


@router.post("/orders/<order_id>/rmas")
def rma_create(request):
    user = guards.require_user(request)
    order_id = parse_int(request.params["order_id"])
    if order_id is None:
        raise HttpError(404, "There is no such order.")
    try:
        with db.tx(lock=True) as conn:
            order = load_order(conn, order_id)
            if order is None:
                raise HttpError(404, "There is no such order.")
            guards.require_order_visibility(user, order["customer_id"])
            if user["role"] not in ("buyer", "approver") or not guards.same_company(
                user, order["customer_id"]
            ):
                raise HttpError(403, "Only this company may request its returns.")
            line_no = parse_int(request.f("line_no"), 1)
            if line_no is None:
                raise Refused("A line number is needed.", status=422)
            rows = conn.execute(
                "select * from order_lines where order_id = $1 and line_no = $2",
                [order_id, line_no],
            ).rows
            if not rows:
                raise Refused("There is no such line on this order.", status=422)
            line = rows[0]
            already = domain.line_rma_units(conn, order_id, line_no)
            returnable = int(line["shipped"]) - already
            if returnable <= 0:
                raise Refused("There is nothing left to return on that line.", status=422)
            units = parse_int(request.f("units"), 1, returnable)
            if units is None:
                raise Refused(
                    "Units must be a whole number from 1 to %d." % returnable, status=422
                )
            reason = request.f("reason", "") or ""
            if not (1 <= len(reason) <= 500) or has_control(reason, allow_breaks=True):
                raise Refused("A reason of 1 to 500 characters is needed.", status=422)
            rma_id = int(
                conn.execute(
                    "insert into rmas (order_id, line_no, units, reason, requested_by)"
                    " values ($1,$2,$3,$4,$5) returning id",
                    [order_id, line_no, units, reason, user["id"]],
                ).rows[0]["id"]
            )
    except Refused as exc:
        with db.connection() as conn:
            order = load_order(conn, order_id)
            return _render_order(request, conn, order, exc.errors, exc.status)
    return redirect("/rmas/%d" % rma_id)


@router.get("/rmas/<rma_id>")
def rma_show(request):
    user = guards.require_user(request)
    rma_id = parse_int(request.params["rma_id"])
    if rma_id is None:
        raise HttpError(404, "There is no such return.")
    return _rma_page(request, rma_id, user)


def _rma_page(request, rma_id, user, errors=None, status=200, flashes=None):
    flashes = guards.flashes(request, flashes)
    with db.connection() as conn:
        rows = conn.execute(
            "select r.*, o.number, o.customer_id from rmas r join orders o on o.id = r.order_id"
            " where r.id = $1",
            [rma_id],
        ).rows
        if not rows:
            raise HttpError(404, "There is no such return.")
        rma = rows[0]
        guards.require_order_visibility(user, rma["customer_id"], "return")
        line = conn.execute(
            "select ol.*, s.code as sku_code, s.name as sku_name from order_lines ol"
            " join skus s on s.id = ol.sku_id where ol.order_id = $1 and ol.line_no = $2",
            [rma["order_id"], rma["line_no"]],
        ).rows[0]
        note = conn.execute(
            "select * from credit_notes where rma_id = $1", [rma_id]
        ).rows
        note = note[0] if note else None
    csrf = guards.csrf_for(request)
    actions = ""
    if user["role"] == "supervisor" and rma["status"] == "requested":
        actions = '<div class="card"><h2>Receive</h2><p>Receiving puts these units in %s and' \
                  " issues a credit note.</p>%s</div>" % (
                      esc(domain.QUARANTINE_BIN),
                      ui.form("/rmas/%d/receive" % rma_id, "", "Receive this return",
                              "receive-rma", csrf=csrf),
                  )
    elif user["role"] == "supervisor" and rma["status"] == "quarantined":
        actions = '<div class="card"><h2>Inspect</h2>%s</div>' % ui.form(
            "/rmas/%d/inspect" % rma_id,
            ui.select("Outcome", "outcome",
                      [("restock", "restock"), ("damaged", "damaged")], "restock"),
            "Record the inspection", "inspect-rma", csrf=csrf,
        )
    body = (
        '<div class="card" data-rma-id="%d" data-rma-status="%s" data-disposition="%s"'
        ' data-credit-cents="%s">%s</div>%s%s'
    ) % (
        rma_id,
        esc(rma["status"]),
        esc(rma["disposition"] or ""),
        esc("" if rma["credit_cents"] is None else str(int(rma["credit_cents"]))),
        ui.kv([
            ("Return", "RMA-%06d" % rma_id),
            ("Order", ui.Safe('<a href="/orders/%d">%s</a>'
                              % (int(rma["order_id"]), esc(rma["number"])))),
            ("Line", "%d (%s)" % (int(rma["line_no"]), line["sku_code"])),
            ("Units", int(rma["units"])),
            ("Reason", rma["reason"]),
            ("Status", rma["status"]),
            ("Disposition", rma["disposition"] or ""),
            ("Credit", money(rma["credit_cents"]) if rma["credit_cents"] is not None else ""),
            ("Credit note", note["number"] if note else ""),
        ]),
        ui.error_list(errors),
        actions,
    )
    return page(request, "Return RMA-%06d" % rma_id, body, status=status, flashes=flashes)


@router.post("/rmas/<rma_id>/receive")
def rma_receive(request):
    user = guards.require_role(request, "supervisor")
    rma_id = parse_int(request.params["rma_id"])
    if rma_id is None:
        raise HttpError(404, "There is no such return.")
    try:
        with db.tx(lock=True) as conn:
            rows = conn.execute("select * from rmas where id = $1 for update", [rma_id]).rows
            if not rows:
                raise HttpError(404, "There is no such return.")
            rma = rows[0]
            if rma["status"] != "requested":
                raise Refused(
                    "This return is %s, so it cannot be received." % rma["status"], status=409
                )
            order = load_order(conn, rma["order_id"])
            line = conn.execute(
                "select * from order_lines where order_id = $1 and line_no = $2",
                [rma["order_id"], rma["line_no"]],
            ).rows[0]
            domain.receive_rma(conn, rma, order, line)
    except Refused as exc:
        return _rma_page(request, rma_id, user, exc.errors, exc.status)
    _nudge()
    return redirect("/rmas/%d?received=1" % rma_id)


@router.post("/rmas/<rma_id>/inspect")
def rma_inspect(request):
    user = guards.require_role(request, "supervisor")
    rma_id = parse_int(request.params["rma_id"])
    if rma_id is None:
        raise HttpError(404, "There is no such return.")
    outcome = (request.f("outcome", "") or "").strip().lower()
    try:
        with db.tx(lock=True) as conn:
            rows = conn.execute("select * from rmas where id = $1 for update", [rma_id]).rows
            if not rows:
                raise HttpError(404, "There is no such return.")
            rma = rows[0]
            if rma["status"] != "quarantined":
                raise Refused(
                    "This return is %s, so it cannot be inspected." % rma["status"], status=409
                )
            if outcome not in ("restock", "damaged"):
                raise Refused("The outcome must be restock or damaged.", status=422)
            event = domain.Event(conn, "return inspection")
            domain.inspect_rma(conn, rma, outcome, event)
            event.finish()
    except Refused as exc:
        return _rma_page(request, rma_id, user, exc.errors, exc.status)
    _nudge()
    return redirect("/rmas/%d?inspected=1" % rma_id)
