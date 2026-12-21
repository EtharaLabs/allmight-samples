"""Supervisor and finance pages: SKUs, receipts, lots, prices, customers, users."""

from __future__ import annotations

from . import db, domain, guards, ui
from .domain import Refused
from .routes import router
from .util import (
    esc,
    has_control,
    money,
    norm_code,
    norm_email,
    parse_date,
    parse_int,
    parse_unit_cost,
    valid_display_name,
    valid_sku_code,
)
from .web import HttpError, Response, redirect

TIERS = ("standard", "gold", "platinum")
STORAGES = ("ambient", "chilled", "frozen")
ROLES = ("buyer", "approver", "picker", "supervisor", "finance")
ZONES = ("A", "C", "F")


def page(request, title, body, status=200, flashes=None):
    return Response(
        status,
        ui.layout(title, body, request.user, guards.csrf_for(request), flashes),
        "text/html; charset=utf-8",
    )


def _bool_field(value):
    if value is None:
        return None
    v = str(value).strip().lower()
    if v in ("true", "1", "yes", "on"):
        return True
    if v in ("false", "0", "no", "off"):
        return False
    return None


# --------------------------------------------------------------------------
# SKUs (R3.2)
# --------------------------------------------------------------------------


def _sku_form(request, values, errors=None):
    inner = (
        ui.field("SKU code", "code", values.get("code", ""), maxlength="24")
        + ui.field("Name", "name", values.get("name", ""), maxlength="120")
        + ui.field("Units per case", "case_pack", values.get("case_pack", ""))
        + ui.field("Unit weight (g)", "unit_weight_g", values.get("unit_weight_g", ""))
        + ui.field("Case length (cm)", "length_cm", values.get("length_cm", ""))
        + ui.field("Case width (cm)", "width_cm", values.get("width_cm", ""))
        + ui.field("Case height (cm)", "height_cm", values.get("height_cm", ""))
        + ui.select("Storage", "storage", [(s, s) for s in STORAGES], values.get("storage", ""))
        + ui.select("Taxable", "taxable", [("true", "true"), ("false", "false")],
                    values.get("taxable", "false"))
        + ui.field("Reorder point", "reorder_point", values.get("reorder_point", "0"))
    )
    return '<div class="card">%s%s</div>' % (
        ui.error_list(errors),
        ui.form("/skus/new", inner, "Create the SKU", "create-sku",
                csrf=guards.csrf_for(request)),
    )


@router.both("/skus/new")
def sku_new(request):
    guards.require_role(request, "supervisor")
    if request.method == "GET":
        return page(request, "Add a product", _sku_form(request, {}))
    values = {k: (request.f(k, "") or "") for k in (
        "code", "name", "case_pack", "unit_weight_g", "length_cm", "width_cm", "height_cm",
        "storage", "taxable", "reorder_point")}
    errors = []
    code = norm_code(values["code"])
    if not valid_sku_code(code):
        errors.append(
            "A SKU code is 1 to 24 characters of A-Z, 0-9 and -, starting with a letter or digit."
        )
    name = (values["name"] or "").strip()
    if not (1 <= len(name) <= 120) or has_control(name):
        errors.append("A name is 1 to 120 characters with no control characters.")
    nums = {}
    for fieldname, lo, hi, label in (
        ("case_pack", 1, 500, "Units per case must be a whole number from 1 to 500."),
        ("unit_weight_g", 1, 100000, "Unit weight must be a whole number from 1 to 100000."),
        ("length_cm", 1, 300, "Case length must be a whole number from 1 to 300."),
        ("width_cm", 1, 300, "Case width must be a whole number from 1 to 300."),
        ("height_cm", 1, 300, "Case height must be a whole number from 1 to 300."),
        ("reorder_point", 0, 1000000, "Reorder point must be a whole number from 0 to 1000000."),
    ):
        n = parse_int(values[fieldname], lo, hi)
        if n is None:
            errors.append(label)
        nums[fieldname] = n
    storage = (values["storage"] or "").strip()
    if storage not in STORAGES:
        errors.append("Storage must be ambient, chilled or frozen.")
    taxable = _bool_field(values["taxable"])
    if taxable is None:
        errors.append("Taxable must be true or false.")
    if not errors:
        existing = db.query_one(
            "select id from skus where upper(btrim(code)) = $1", [code]
        )
        if existing:
            errors.append("That SKU code is already in use.")
    if errors:
        return page(request, "Add a product", _sku_form(request, values, errors), status=422)
    with db.tx(lock=True) as conn:
        dup = conn.execute("select id from skus where upper(btrim(code)) = $1", [code]).rows
        if dup:
            return page(
                request, "Add a product",
                _sku_form(request, values, ["That SKU code is already in use."]), status=422,
            )
        row = conn.execute(
            "insert into skus (code, name, case_pack, unit_weight_g, length_cm, width_cm,"
            " height_cm, storage, taxable, reorder_point, active)"
            " values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true) returning id",
            [code, name, nums["case_pack"], nums["unit_weight_g"], nums["length_cm"],
             nums["width_cm"], nums["height_cm"], storage, taxable, nums["reorder_point"]],
        ).rows[0]
    return redirect("/skus/%d" % int(row["id"]))


@router.get("/skus/<sku_id>")
def sku_show(request):
    guards.require_role(request, "supervisor", "finance")
    sku_id = parse_int(request.params["sku_id"])
    if sku_id is None:
        raise HttpError(404, "There is no such SKU.")
    sku = db.query_one("select * from skus where id = $1", [sku_id])
    if sku is None:
        raise HttpError(404, "There is no such SKU.")
    with db.connection() as conn:
        lots = domain.sku_lots(conn, sku_id)
        available = domain.sku_available_units(conn, sku_id)
    today = db.today()
    rows = []
    for lot in lots:
        status = domain.lot_status(lot, today)
        rows.append([
            ('<a href="/lots/%d">%d</a>' % (int(lot["id"]), int(lot["id"]))),
            esc(lot["lot_code"]),
            esc(lot["bin_code"]),
            esc(lot["expiry_date"].isoformat()),
            (str(int(lot["on_hand"])), "num"),
            (str(int(lot["reserved"])), "num"),
            esc(status),
        ])
    prices = db.query(
        "select tier, unit_price_cents, effective_from from price_list where sku_id = $1"
        " order by tier, effective_from",
        [sku_id],
    )
    price_rows = [
        [esc(p["tier"]), ui.money_cell(p["unit_price_cents"]),
         esc(p["effective_from"].isoformat())]
        for p in prices
    ]
    body = (
        '<div class="card" data-sku-id="%d">%s</div>'
        '<h2>Lots</h2>%s<h2>Prices</h2>%s'
    ) % (
        sku_id,
        ui.kv([
            ("Code", sku["code"]),
            ("Name", sku["name"]),
            ("Storage", sku["storage"]),
            ("Zone", domain.STORAGE_ZONE.get(sku["storage"], "")),
            ("Units per case", sku["case_pack"]),
            ("Unit weight", "%d g" % int(sku["unit_weight_g"])),
            ("Case size", "%d x %d x %d cm" % (int(sku["length_cm"]), int(sku["width_cm"]),
                                               int(sku["height_cm"]))),
            ("Taxable", "yes" if sku["taxable"] else "no"),
            ("Reorder point", sku["reorder_point"]),
            ("Available", available),
            ("Active", "yes" if sku["active"] else "no"),
        ]),
        ui.table(["Lot", "Lot code", "Bin", "Expiry", ("On hand", "num"), ("Reserved", "num"),
                  "Status"], rows, empty="This SKU has no lots."),
        ui.table(["Tier", ("Unit price", "num"), "Effective from"], price_rows,
                 empty="No prices yet."),
    )
    return page(request, "SKU %s" % sku["code"], body)


# --------------------------------------------------------------------------
# receipts (R3.3)
# --------------------------------------------------------------------------


def _receipt_form(request, values, errors=None):
    inner = (
        ui.field("SKU code", "sku", values.get("sku", ""))
        + ui.field("Lot code", "lot_code", values.get("lot_code", ""), maxlength="32")
        + ui.field("Expiry date", "expiry_date", values.get("expiry_date", ""), kind="date")
        + ui.field("Bin", "bin", values.get("bin", ""))
        + ui.field("Units", "units", values.get("units", ""))
        + ui.field("Unit cost (US dollars)", "unit_cost", values.get("unit_cost", ""))
    )
    return '<div class="card">%s%s</div>' % (
        ui.error_list(errors),
        ui.form("/receipts/new", inner, "Receive the stock", "receive",
                csrf=guards.csrf_for(request)),
    )


@router.both("/receipts/new")
def receipt_new(request):
    guards.require_role(request, "supervisor")
    if request.method == "GET":
        return page(request, "Receive stock", _receipt_form(request, {}))
    values = {k: (request.f(k, "") or "") for k in
              ("sku", "lot_code", "expiry_date", "bin", "units", "unit_cost")}
    errors = []
    code = norm_code(values["sku"])
    sku = db.query_one("select * from skus where upper(btrim(code)) = $1", [code]) if code else None
    if sku is None:
        errors.append("That SKU code is not on file.")
    lot_code = (values["lot_code"] or "").strip()
    if not (1 <= len(lot_code) <= 32) or has_control(lot_code):
        errors.append("A lot code is 1 to 32 characters with no control characters.")
    expiry = parse_date(values["expiry_date"])
    if expiry is None:
        errors.append("An expiry date is needed, as YYYY-MM-DD.")
    bin_code = norm_code(values["bin"])
    bin_row = db.query_one("select * from bins where upper(btrim(code)) = $1", [bin_code])
    if bin_row is None:
        errors.append("That bin is not on file.")
    elif sku is not None and bin_row["zone"] != domain.STORAGE_ZONE.get(sku["storage"]):
        errors.append(
            "A %s SKU must be received into a zone %s bin."
            % (sku["storage"], domain.STORAGE_ZONE.get(sku["storage"]))
        )
    units = parse_int(values["units"], 1, 1000000)
    if units is None:
        errors.append("Units must be a whole number from 1 to 1000000.")
    cost = parse_unit_cost(values["unit_cost"])
    if cost is None:
        errors.append(
            "A unit cost is US dollars greater than zero with at most 4 decimal places."
        )
    if errors:
        return page(request, "Receive stock", _receipt_form(request, values, errors), status=422)
    try:
        with db.tx(lock=True) as conn:
            event = domain.Event(conn, "receipt")
            lot_id = domain.receive_stock(
                conn, sku, lot_code, expiry, bin_row, units, cost, event
            )
            event.touch_sku(sku["id"])
            event.finish()
    except Refused as exc:
        return page(
            request, "Receive stock", _receipt_form(request, values, exc.errors),
            status=exc.status,
        )
    _nudge()
    return redirect("/lots/%d" % lot_id)


def _nudge():
    from . import mail, payments

    mail.wake()
    payments.wake()


# --------------------------------------------------------------------------
# lots and cycle counts (R7.7)
# --------------------------------------------------------------------------


@router.get("/lots/<lot_id>")
def lot_show(request):
    user = guards.require_role(request, "supervisor", "finance")
    lot_id = parse_int(request.params["lot_id"])
    if lot_id is None:
        raise HttpError(404, "There is no such lot.")
    return _lot_page(request, lot_id, user)


def _lot_page(request, lot_id, user, errors=None, status=200, flashes=None):
    flashes = guards.flashes(request, flashes)
    with db.connection() as conn:
        lot = domain.lot_stock(conn, lot_id)
        if lot is None:
            raise HttpError(404, "There is no such lot.")
        sku = conn.execute("select * from skus where id = $1", [lot["sku_id"]]).rows[0]
        tasks = conn.execute(
            "select t.*, o.number from pick_tasks t join orders o on o.id = t.order_id"
            " where t.lot_id = $1 and t.status in ('open','picked') order by t.id",
            [lot_id],
        ).rows
    state = domain.lot_status(lot)
    on_hand = int(lot["on_hand"])
    reserved = int(lot["reserved"])
    available = on_hand - reserved if state == "available" else 0
    count_form = ""
    if user["role"] == "supervisor":
        inner = (
            ui.field("Counted units in the bin", "counted_units", "")
            + ui.field("Version you saw", "version", str(int(lot["version"])))
        )
        count_form = (
            "<h2>Cycle count</h2>"
            '<div class="card">%s<p class="muted">Count the units physically in bin %s. '
            "Units already picked for orders but not yet shipped are not in the bin and are "
            "added back automatically.</p>%s</div>"
        ) % (
            ui.error_list(errors),
            esc(lot["bin_code"]),
            ui.form(
                "/lots/%d/count" % lot_id,
                inner,
                "Record the count",
                "count-lot",
                csrf=guards.csrf_for(request),
            ),
        )
    elif errors:
        count_form = ui.error_list(errors)
    task_rows = [
        [('<a href="/orders/%d">%s</a>' % (int(t["order_id"]), esc(t["number"]))),
         str(int(t["line_no"])), (str(int(t["units"])), "num"), esc(t["status"])]
        for t in tasks
    ]
    body = (
        '<div class="card" data-lot-id="%d" data-on-hand="%d" data-reserved="%d"'
        ' data-lot-version="%d" data-lot-status="%s">%s</div>%s%s'
    ) % (
        lot_id,
        on_hand,
        reserved,
        int(lot["version"]),
        esc(state),
        ui.kv([
            ("Lot code", lot["lot_code"]),
            ("SKU", ui.Safe('<a href="/skus/%d">%s</a>' % (int(sku["id"]), esc(sku["code"])))),
            ("Bin", lot["bin_code"]),
            ("Expiry", lot["expiry_date"].isoformat()),
            ("On hand", on_hand),
            ("Reserved", reserved),
            ("Available", available),
            ("Unit cost", "$%s" % lot["unit_cost"]),
            ("Status", state),
            ("Version", int(lot["version"])),
        ]),
        "<h2>Reservations</h2>" + ui.table(
            ["Order", "Line", ("Units", "num"), "Status"], task_rows,
            empty="Nothing is reserved from this lot."),
        count_form,
    )
    return page(request, "Lot %s" % lot["lot_code"], body, status=status, flashes=flashes)


@router.post("/lots/<lot_id>/count")
def lot_count(request):
    user = guards.require_role(request, "supervisor")
    lot_id = parse_int(request.params["lot_id"])
    if lot_id is None:
        raise HttpError(404, "There is no such lot.")
    counted = parse_int(request.f("counted_units"), 0)
    version = parse_int(request.f("version"), 0)
    if counted is None:
        return _lot_page(request, lot_id, user,
                         ["Counted units must be a whole number of zero or more."], 422)
    if version is None:
        return _lot_page(request, lot_id, user,
                         ["The version must be a whole number."], 422)
    try:
        with db.tx(lock=True) as conn:
            lot = domain.lot_stock(conn, lot_id)
            if lot is None:
                raise HttpError(404, "There is no such lot.")
            if int(lot["version"]) != version:
                raise Refused(
                    "This lot changed while you were counting: it is now at version %d, not %d."
                    " Reload the page and count again with the version shown there."
                    % (int(lot["version"]), version),
                    status=409,
                )
            event = domain.Event(conn, "cycle count")
            domain.cycle_count(conn, lot, counted, event)
            event.finish()
    except Refused as exc:
        return _lot_page(request, lot_id, user, exc.errors, exc.status)
    _nudge()
    return redirect("/lots/%d?counted=1" % lot_id)


# --------------------------------------------------------------------------
# prices (R3.4)
# --------------------------------------------------------------------------


@router.both("/prices")
def prices(request):
    guards.require_role(request, "finance")
    errors = []
    status = 200
    values = {}
    added = False
    flashes = guards.flashes(request)
    if request.method == "POST":
        values = {k: (request.f(k, "") or "") for k in
                  ("tier", "sku", "unit_price_cents", "effective_from")}
        tier = (values["tier"] or "").strip()
        if tier not in TIERS:
            errors.append("A tier is standard, gold or platinum.")
        code = norm_code(values["sku"])
        sku = db.query_one("select * from skus where upper(btrim(code)) = $1", [code]) if code \
            else None
        if sku is None:
            errors.append("That SKU code is not on file.")
        price = parse_int(values["unit_price_cents"], 1, 10000000)
        if price is None:
            errors.append("A unit price is a whole number of cents from 1 to 10000000.")
        eff = parse_date(values["effective_from"])
        if eff is None:
            errors.append("An effective-from date is needed, as YYYY-MM-DD.")
        if not errors:
            with db.tx(lock=True) as conn:
                dup = conn.execute(
                    "select id from price_list where tier = $1 and sku_id = $2"
                    " and effective_from = $3",
                    [tier, sku["id"], eff],
                ).rows
                if dup:
                    errors.append(
                        "There is already a price for that tier, SKU and effective date."
                    )
                else:
                    conn.execute(
                        "insert into price_list (tier, sku_id, unit_price_cents, effective_from)"
                        " values ($1, $2, $3, $4)",
                        [tier, sku["id"], price, eff],
                    )
                    added = True
                    values = {}
        if errors:
            status = 422
        if added:
            return redirect("/prices?added=1")
    inner = (
        ui.select("Tier", "tier", [(t, t) for t in TIERS], values.get("tier", "standard"))
        + ui.field("SKU code", "sku", values.get("sku", ""))
        + ui.field("Unit price (cents)", "unit_price_cents", values.get("unit_price_cents", ""))
        + ui.field("Effective from", "effective_from", values.get("effective_from", ""),
                   kind="date")
    )
    recent = db.query(
        "select p.tier, s.code, p.unit_price_cents, p.effective_from from price_list p"
        " join skus s on s.id = p.sku_id order by p.id desc limit 25"
    )
    rows = [
        [esc(r["tier"]), esc(r["code"]), ui.money_cell(r["unit_price_cents"]),
         esc(r["effective_from"].isoformat())]
        for r in recent
    ]
    body = '<div class="card">%s%s</div><h2>Most recently added</h2>%s' % (
        ui.error_list(errors),
        ui.form("/prices", inner, "Add the price", "create-price",
                csrf=guards.csrf_for(request)),
        ui.table(["Tier", "SKU", ("Unit price", "num"), "Effective from"], rows,
                 empty="No prices yet."),
    )
    return page(request, "Prices", body, status=status, flashes=flashes)


# --------------------------------------------------------------------------
# customers (R3.5)
# --------------------------------------------------------------------------


def _customer_fields(values, states):
    limit = values.get("approval_limit_cents", "")
    if limit is None:
        limit = ""
    return (
        ui.field("Company name", "name", values.get("name", ""), maxlength="120")
        + ui.select("Tier", "tier", [(t, t) for t in TIERS], values.get("tier", "standard"))
        + ui.select("Ship-to state", "ship_to_state", [(s, s) for s in states],
                    values.get("ship_to_state", ""))
        + ui.field("Approval limit (cents, blank for none)", "approval_limit_cents", limit)
        + ui.field("Minimum shelf life (days)", "min_shelf_life_days",
                   values.get("min_shelf_life_days", "0"))
        + ui.select("Allow split cases", "allow_split_cases",
                    [("true", "true"), ("false", "false")],
                    values.get("allow_split_cases", "false"))
        + ui.select("Backorders allowed", "backorders_allowed",
                    [("true", "true"), ("false", "false")],
                    values.get("backorders_allowed", "true"))
    )


def _validate_customer(values, states):
    errors = []
    name = (values.get("name") or "").strip()
    if not (1 <= len(name) <= 120) or has_control(name):
        errors.append("A company name is 1 to 120 characters with no control characters.")
    tier = (values.get("tier") or "").strip()
    if tier not in TIERS:
        errors.append("A tier is standard, gold or platinum.")
    state = (values.get("ship_to_state") or "").strip().upper()
    if state not in states:
        errors.append("The ship-to state must be one we have a tax rate for.")
    raw_limit = (values.get("approval_limit_cents") or "").strip()
    limit = None
    if raw_limit != "":
        limit = parse_int(raw_limit, 0, 100000000)
        if limit is None:
            errors.append(
                "An approval limit is blank or a whole number of cents from 0 to 100000000."
            )
    shelf = parse_int(values.get("min_shelf_life_days"), 0, 365)
    if shelf is None:
        errors.append("Minimum shelf life is a whole number of days from 0 to 365.")
    split = _bool_field(values.get("allow_split_cases"))
    if split is None:
        errors.append("Allow split cases must be true or false.")
    backorders = _bool_field(values.get("backorders_allowed"))
    if backorders is None:
        errors.append("Backorders allowed must be true or false.")
    return errors, {
        "name": name, "tier": tier, "ship_to_state": state, "approval_limit_cents": limit,
        "min_shelf_life_days": shelf, "allow_split_cases": split,
        "backorders_allowed": backorders,
    }


def _states():
    return [r["state"] for r in db.query("select state from tax_rates order by state")]


@router.both("/customers/new")
def customer_new(request):
    guards.require_role(request, "finance")
    states = _states()
    if request.method == "GET":
        body = '<div class="card">%s</div>' % ui.form(
            "/customers/new", _customer_fields({}, states), "Create the customer",
            "create-customer", csrf=guards.csrf_for(request))
        return page(request, "Add a customer", body)
    values = {k: (request.f(k, "") or "") for k in
              ("name", "tier", "ship_to_state", "approval_limit_cents", "min_shelf_life_days",
               "allow_split_cases", "backorders_allowed")}
    errors, clean = _validate_customer(values, states)
    if errors:
        body = '<div class="card">%s%s</div>' % (
            ui.error_list(errors),
            ui.form("/customers/new", _customer_fields(values, states), "Create the customer",
                    "create-customer", csrf=guards.csrf_for(request)),
        )
        return page(request, "Add a customer", body, status=422)
    with db.tx() as conn:
        row = conn.execute(
            "insert into customers (name, tier, ship_to_state, approval_limit_cents,"
            " min_shelf_life_days, allow_split_cases, backorders_allowed)"
            " values ($1,$2,$3,$4,$5,$6,$7) returning id",
            [clean["name"], clean["tier"], clean["ship_to_state"], clean["approval_limit_cents"],
             clean["min_shelf_life_days"], clean["allow_split_cases"],
             clean["backorders_allowed"]],
        ).rows[0]
    return redirect("/customers/%d" % int(row["id"]))


@router.both("/customers/<customer_id>")
def customer_show(request):
    guards.require_role(request, "finance")
    customer_id = parse_int(request.params["customer_id"])
    if customer_id is None:
        raise HttpError(404, "There is no such customer.")
    customer = db.query_one("select * from customers where id = $1", [customer_id])
    if customer is None:
        raise HttpError(404, "There is no such customer.")
    states = _states()
    errors = []
    status = 200
    flashes = guards.flashes(request)
    if request.method == "POST":
        values = {k: (request.f(k, "") or "") for k in
                  ("name", "tier", "ship_to_state", "approval_limit_cents",
                   "min_shelf_life_days", "allow_split_cases", "backorders_allowed")}
        errors, clean = _validate_customer(values, states)
        if errors:
            status = 422
        else:
            with db.tx(lock=True) as conn:
                conn.execute(
                    "update customers set name=$2, tier=$3, ship_to_state=$4,"
                    " approval_limit_cents=$5, min_shelf_life_days=$6, allow_split_cases=$7,"
                    " backorders_allowed=$8 where id=$1",
                    [customer_id, clean["name"], clean["tier"], clean["ship_to_state"],
                     clean["approval_limit_cents"], clean["min_shelf_life_days"],
                     clean["allow_split_cases"], clean["backorders_allowed"]],
                )
            return redirect("/customers/%d?saved=1" % customer_id)
    values = {
        "name": customer["name"], "tier": customer["tier"],
        "ship_to_state": customer["ship_to_state"],
        "approval_limit_cents": "" if customer["approval_limit_cents"] is None
        else str(int(customer["approval_limit_cents"])),
        "min_shelf_life_days": str(int(customer["min_shelf_life_days"])),
        "allow_split_cases": "true" if customer["allow_split_cases"] else "false",
        "backorders_allowed": "true" if customer["backorders_allowed"] else "false",
    }
    users = db.query(
        "select id, full_name, email, role, active from users where customer_id = $1 order by id",
        [customer_id],
    )
    user_rows = [
        [('<a href="/users/%d">%s</a>' % (int(u["id"]), esc(u["full_name"]))),
         esc(u["email"]), esc(u["role"]), "yes" if u["active"] else "no"]
        for u in users
    ]
    body = (
        '<div class="card" data-customer-id="%d">%s</div>'
        '<h2>Settings</h2><div class="card">%s%s</div><h2>People</h2>%s'
    ) % (
        customer_id,
        ui.kv([
            ("Name", customer["name"]),
            ("Tier", customer["tier"]),
            ("Ship-to state", customer["ship_to_state"]),
            ("Approval limit", money(customer["approval_limit_cents"])
             if customer["approval_limit_cents"] is not None else "none"),
            ("Minimum shelf life", "%d days" % int(customer["min_shelf_life_days"])),
            ("Split cases", "allowed" if customer["allow_split_cases"] else "not allowed"),
            ("Backorders", "allowed" if customer["backorders_allowed"] else "not allowed"),
        ]),
        ui.error_list(errors),
        ui.form("/customers/%d" % customer_id, _customer_fields(values, states),
                "Save the customer", "save-customer", csrf=guards.csrf_for(request)),
        ui.table(["Name", "Email", "Role", "Active"], user_rows, empty="Nobody yet."),
    )
    return page(request, customer["name"], body, status=status, flashes=flashes)


# --------------------------------------------------------------------------
# users (R3.6)
# --------------------------------------------------------------------------


def _user_fields(values, customers):
    options = [("", "(none)")] + [(str(int(c["id"])), c["name"]) for c in customers]
    return (
        ui.field("Email address", "email", values.get("email", ""), kind="email")
        + ui.field("Display name", "full_name", values.get("full_name", ""), maxlength="100")
        + ui.select("Role", "role", [(r, r) for r in ROLES], values.get("role", "buyer"))
        + ui.select("Company", "customer_id", options, values.get("customer_id", ""))
        + ui.select("Zone", "zone", [("", "(none)")] + [(z, z) for z in ZONES],
                    values.get("zone", ""))
    )


@router.both("/users/new")
def user_new(request):
    guards.require_role(request, "finance")
    customers = db.query("select id, name from customers order by name, id")
    if request.method == "GET":
        body = '<div class="card">%s</div>' % ui.form(
            "/users/new", _user_fields({}, customers), "Create the user", "create-user",
            csrf=guards.csrf_for(request))
        return page(request, "Add a user", body)
    values = {k: (request.f(k, "") or "") for k in
              ("email", "full_name", "role", "customer_id", "zone")}
    errors = []
    email = norm_email(values["email"])
    if not email or "@" not in email or len(email) > 320 or has_control(email):
        errors.append("A valid email address is needed.")
    name = (values["full_name"] or "").strip()
    if not valid_display_name(name):
        errors.append("A display name is 1 to 100 characters with no control characters.")
    role = (values["role"] or "").strip()
    if role not in ROLES:
        errors.append("A role is buyer, approver, picker, supervisor or finance.")
    raw_customer = (values["customer_id"] or "").strip()
    customer_id = None
    if role in ("buyer", "approver"):
        customer_id = parse_int(raw_customer, 1)
        if customer_id is None:
            errors.append("Buyers and approvers need a company.")
        elif not db.query_one("select id from customers where id = $1", [customer_id]):
            errors.append("That company is not on file.")
    elif raw_customer:
        errors.append("Only buyers and approvers belong to a company.")
    zone = (values["zone"] or "").strip().upper()
    if role == "picker":
        if zone not in ZONES:
            errors.append("A picker needs a zone of A, C or F.")
    elif zone:
        errors.append("Only pickers have a zone.")
    if not errors and db.query_one(
        "select id from users where lower(btrim(email)) = $1", [email]
    ):
        errors.append("That email address is already on file.")
    if errors:
        body = '<div class="card">%s%s</div>' % (
            ui.error_list(errors),
            ui.form("/users/new", _user_fields(values, customers), "Create the user",
                    "create-user", csrf=guards.csrf_for(request)),
        )
        return page(request, "Add a user", body, status=422)
    with db.tx(lock=True) as conn:
        dup = conn.execute(
            "select id from users where lower(btrim(email)) = $1", [email]
        ).rows
        if dup:
            body = '<div class="card">%s%s</div>' % (
                ui.error_list(["That email address is already on file."]),
                ui.form("/users/new", _user_fields(values, customers), "Create the user",
                        "create-user", csrf=guards.csrf_for(request)),
            )
            return page(request, "Add a user", body, status=422)
        row = conn.execute(
            "insert into users (email, full_name, role, customer_id, zone, active)"
            " values ($1,$2,$3,$4,$5,true) returning id",
            [email, name, role, customer_id, zone or None],
        ).rows[0]
    return redirect("/users/%d" % int(row["id"]))


@router.get("/users/<user_id>")
def user_show(request):
    guards.require_role(request, "finance")
    user_id = parse_int(request.params["user_id"])
    if user_id is None:
        raise HttpError(404, "There is no such user.")
    return _user_page(request, user_id)


def _user_page(request, user_id, flashes=None, errors=None, status=200):
    flashes = guards.flashes(request, flashes)
    row = db.query_one("select * from users where id = $1", [user_id])
    if row is None:
        raise HttpError(404, "There is no such user.")
    company = None
    if row["customer_id"] is not None:
        company = db.query_one("select id, name from customers where id = $1",
                               [row["customer_id"]])
    deactivate = ""
    if row["active"]:
        deactivate = "<h2>Access</h2>" + ui.form(
            "/users/%d/deactivate" % user_id, "", "Deactivate this user", "deactivate-user",
            csrf=guards.csrf_for(request),
            confirm_note="Deactivating ends this person's sessions and API keys at once.",
        )
    body = '<div class="card" data-user-id="%d">%s</div>%s%s' % (
        user_id,
        ui.kv([
            ("Name", row["full_name"]),
            ("Email", row["email"]),
            ("Role", row["role"]),
            ("Company", ui.Safe('<a href="/customers/%d">%s</a>'
                                % (int(company["id"]), esc(company["name"])))
             if company else "none"),
            ("Zone", row["zone"] or "none"),
            ("Active", "yes" if row["active"] else "no"),
        ]),
        ui.error_list(errors),
        deactivate,
    )
    return page(request, row["full_name"], body, status=status, flashes=flashes)


@router.post("/users/<user_id>/deactivate")
def user_deactivate(request):
    guards.require_role(request, "finance")
    user_id = parse_int(request.params["user_id"])
    if user_id is None:
        raise HttpError(404, "There is no such user.")
    try:
        with db.tx(lock=True) as conn:
            rows = conn.execute("select * from users where id = $1 for update", [user_id]).rows
            if not rows:
                raise HttpError(404, "There is no such user.")
            if not rows[0]["active"]:
                raise Refused("That user is already inactive.", status=409)
            conn.execute("update users set active = false where id = $1", [user_id])
            conn.execute(
                "update sessions set revoked_at = now() where user_id = $1"
                " and revoked_at is null",
                [user_id],
            )
    except Refused as exc:
        return _user_page(request, user_id, errors=exc.errors, status=exc.status)
    return redirect("/users/%d?deactivated=1" % user_id)
