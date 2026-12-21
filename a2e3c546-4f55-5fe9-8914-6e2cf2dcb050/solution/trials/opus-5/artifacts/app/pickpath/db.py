"""Connection pool, schema additions and transaction helpers."""

from __future__ import annotations

import contextlib
import datetime as _dt
import threading
from zoneinfo import ZoneInfo

from . import pg
from .config import get as get_config

_POOL_LOCK = threading.Lock()
_IDLE = []
_LIVE = 0
MAX_IDLE = 16
# Hard cap on how many server connections exist at once, so a burst of requests
# can never exhaust the database's connection slots.
MAX_CONNECTIONS = 48
_SLOTS = threading.BoundedSemaphore(MAX_CONNECTIONS)

_TZ = None
_TZ_NAME = None

# A single application-wide advisory lock serialises every operation that
# touches stock, allocations, orders or refunds.  It keeps the many
# interlocking rules of R6-R8 consistent under concurrency without a web of
# per-row lock orderings (and therefore without deadlocks).
BUSINESS_LOCK = 0x5049434B  # 'PICK'


def _new_connection(timeout=30.0):
    cfg = get_config()
    conn = pg.connect(cfg.database_url, timeout=timeout)
    conn.execute("set time zone 'UTC'")
    return conn


def acquire(timeout=30.0):
    global _LIVE
    if not _SLOTS.acquire(timeout=max(timeout, 10.0)):
        raise pg.PgConnectionError("no database connection was free in time")
    try:
        with _POOL_LOCK:
            while _IDLE:
                conn = _IDLE.pop()
                if not conn.closed:
                    conn.set_timeout(timeout)
                    return conn
                _LIVE -= 1
            _LIVE += 1
        try:
            return _new_connection(timeout)
        except Exception:
            with _POOL_LOCK:
                _LIVE -= 1
            raise
    except BaseException:
        _SLOTS.release()
        raise


def release(conn, broken=False):
    global _LIVE
    try:
        with _POOL_LOCK:
            if broken or conn.closed or len(_IDLE) >= MAX_IDLE:
                _LIVE -= 1
                try:
                    conn.close()
                except Exception:
                    pass
                return
            _IDLE.append(conn)
    finally:
        _SLOTS.release()


@contextlib.contextmanager
def connection(timeout=30.0):
    conn = acquire(timeout)
    broken = False
    try:
        yield conn
    except pg.PgConnectionError:
        broken = True
        raise
    finally:
        if not broken and conn.tx_status != b"I":
            try:
                conn.execute("rollback")
            except Exception:
                broken = True
        release(conn, broken)


@contextlib.contextmanager
def tx(lock=False, timeout=30.0):
    """A transaction.  With lock=True it also takes the business lock."""
    conn = acquire(timeout)
    broken = False
    started = False
    try:
        conn.execute("begin")
        started = True
        if lock:
            conn.execute("select pg_advisory_xact_lock($1::bigint)", [BUSINESS_LOCK])
        yield conn
        conn.execute("commit")
        started = False
    except pg.PgConnectionError:
        broken = True
        raise
    except BaseException:
        if started:
            try:
                conn.execute("rollback")
            except Exception:
                broken = True
        raise
    finally:
        release(conn, broken)


def query(sql, params=None, timeout=30.0):
    with connection(timeout) as conn:
        return conn.execute(sql, params or []).rows


def query_one(sql, params=None, timeout=30.0):
    rows = query(sql, params, timeout)
    return rows[0] if rows else None


def ping(timeout=3.0):
    conn = None
    try:
        conn = acquire(timeout)
    except Exception:
        return False
    broken = False
    try:
        conn.execute("select 1")
        return True
    except Exception:
        broken = True
        return False
    finally:
        release(conn, broken)


# --------------------------------------------------------------------------
# time zone
# --------------------------------------------------------------------------


def tzinfo():
    global _TZ, _TZ_NAME
    if _TZ is None:
        name = "America/New_York"
        try:
            row = query_one("select timezone from sites order by id limit 1")
            if row and row["timezone"]:
                name = row["timezone"]
        except Exception:
            pass
        _TZ_NAME = name
        try:
            _TZ = ZoneInfo(name)
        except Exception:
            _TZ = ZoneInfo("America/New_York")
    return _TZ


def tz_name():
    tzinfo()
    return _TZ_NAME


def now_utc():
    return _dt.datetime.now(_dt.timezone.utc)


def today():
    return _dt.datetime.now(tzinfo()).date()


def local_now():
    return _dt.datetime.now(tzinfo())


def to_utc_wall(local_time, fold):
    """R10.2: a naive warehouse wall-clock time plus `fold` becomes an instant."""
    aware = local_time.replace(tzinfo=tzinfo(), fold=1 if fold else 0)
    return aware.astimezone(_dt.timezone.utc)


# --------------------------------------------------------------------------
# schema
# --------------------------------------------------------------------------

SCHEMA = """
create table if not exists app_meta (
    key text primary key,
    value text not null
);

create table if not exists user_passwords (
    user_id integer primary key references users(id),
    salt bytea not null,
    hash bytea not null,
    iterations integer not null,
    updated_at timestamptz not null default now()
);

create table if not exists sessions (
    id bigserial primary key,
    token_hash bytea not null unique,
    user_id integer not null references users(id),
    csrf_secret bytea not null,
    created_at timestamptz not null default now(),
    revoked_at timestamptz
);
create index if not exists sessions_user on sessions(user_id);

create table if not exists reset_tokens (
    id bigserial primary key,
    user_id integer not null references users(id),
    token_hash bytea not null unique,
    requested_at timestamptz not null default now(),
    expires_at timestamptz not null,
    used_at timestamptz,
    superseded boolean not null default false
);
create index if not exists reset_tokens_user on reset_tokens(user_id);

create table if not exists api_keys (
    id bigserial primary key,
    user_id integer not null references users(id),
    label text not null,
    salt bytea not null,
    hash bytea not null,
    created_at timestamptz not null default now(),
    revoked_at timestamptz
);
create index if not exists api_keys_user on api_keys(user_id);

create table if not exists orders (
    id integer primary key,
    number text not null unique,
    customer_id integer not null references customers(id),
    created_by integer not null references users(id),
    placed_at timestamptz not null default now(),
    status text not null,
    ship_date date not null,
    po_number text not null default '',
    notes text not null default '',
    tier text not null,
    ship_to_state text not null,
    tax_rate numeric(7,5) not null,
    freight_taxable boolean not null,
    subtotal_cents bigint not null,
    tax_cents bigint not null,
    freight_cents bigint not null,
    freight_tax_cents bigint not null,
    total_cents bigint not null,
    approval_limit_cents bigint,
    needs_approval boolean not null default false,
    approved_by integer,
    approved_at timestamptz,
    paid_at timestamptz,
    payment_intent text,
    checkout_session_id text,
    freight_invoiced boolean not null default false
);
create index if not exists orders_customer on orders(customer_id);
create index if not exists orders_placed on orders(placed_at);
create sequence if not exists orders_id_seq;

create table if not exists order_lines (
    order_id integer not null references orders(id),
    line_no integer not null,
    sku_id integer not null references skus(id),
    qty integer not null,
    unit_price_cents bigint not null,
    amount_cents bigint not null,
    tax_cents bigint not null,
    taxable boolean not null,
    shipped integer not null default 0,
    backordered integer not null default 0,
    cancelled integer not null default 0,
    primary key (order_id, line_no)
);
create index if not exists order_lines_sku on order_lines(sku_id);

create table if not exists movements (
    id bigint primary key,
    lot_id integer not null references lots(id),
    kind text not null,
    units integer not null,
    at timestamptz not null default now(),
    ref text
);
create index if not exists movements_lot on movements(lot_id);
create index if not exists movements_at on movements(at);
create sequence if not exists movements_id_seq;

create table if not exists lot_flags (
    lot_id integer primary key references lots(id),
    count_hold boolean not null default false
);

create table if not exists waves (
    id bigserial primary key,
    zone text not null,
    ship_date date not null,
    max_tasks integer not null,
    route_distance integer not null default 0,
    route text not null default '',
    created_by integer,
    created_at timestamptz not null default now()
);

create table if not exists pick_tasks (
    id bigserial primary key,
    order_id integer not null references orders(id),
    line_no integer not null,
    lot_id integer not null references lots(id),
    units integer not null,
    status text not null default 'open',
    wave_id bigint references waves(id),
    created_at timestamptz not null default now(),
    picked_at timestamptz,
    shipment_id bigint
);
create index if not exists pick_tasks_order on pick_tasks(order_id, line_no);
create index if not exists pick_tasks_lot on pick_tasks(lot_id);
create index if not exists pick_tasks_wave on pick_tasks(wave_id);
create index if not exists pick_tasks_status on pick_tasks(status);

create table if not exists shipments (
    id bigserial primary key,
    order_id integer not null references orders(id),
    tracking_number text not null unique,
    invoice_number text not null unique,
    invoice_total_cents bigint not null,
    freight_cents bigint not null default 0,
    freight_tax_cents bigint not null default 0,
    created_at timestamptz not null default now()
);
create index if not exists shipments_order on shipments(order_id);

create table if not exists shipment_lines (
    shipment_id bigint not null references shipments(id),
    line_no integer not null,
    units integer not null,
    unit_price_cents bigint not null,
    amount_cents bigint not null,
    tax_cents bigint not null,
    primary key (shipment_id, line_no)
);

create table if not exists shipment_line_lots (
    id bigserial primary key,
    shipment_id bigint not null references shipments(id),
    line_no integer not null,
    lot_id integer not null references lots(id),
    units integer not null
);
create index if not exists shipment_line_lots_ship on shipment_line_lots(shipment_id);

create table if not exists rmas (
    id bigserial primary key,
    order_id integer not null references orders(id),
    line_no integer not null,
    units integer not null,
    reason text not null,
    status text not null default 'requested',
    disposition text not null default '',
    credit_cents bigint,
    lot_id integer,
    requested_by integer not null,
    requested_at timestamptz not null default now(),
    received_at timestamptz,
    closed_at timestamptz
);
create index if not exists rmas_order on rmas(order_id);

create table if not exists credit_notes (
    id bigserial primary key,
    rma_id bigint not null references rmas(id) unique,
    order_id integer not null references orders(id),
    number text not null,
    amount_cents bigint not null,
    created_at timestamptz not null default now()
);
create index if not exists credit_notes_order on credit_notes(order_id);

create table if not exists refunds (
    id bigserial primary key,
    order_id integer not null references orders(id),
    amount_cents bigint not null,
    status text not null default 'pending',
    reason text not null default '',
    payment_intent text,
    idempotency_key text not null unique,
    provider_refund_id text,
    created_at timestamptz not null default now(),
    refunded_at timestamptz,
    attempts integer not null default 0,
    next_attempt_at timestamptz not null default now(),
    last_error text,
    notified boolean not null default false
);
create index if not exists refunds_order on refunds(order_id);
create index if not exists refunds_pending on refunds(provider_refund_id, next_attempt_at);

create table if not exists payment_events (
    event_id text primary key,
    kind text not null default '',
    received_at timestamptz not null default now()
);

create table if not exists checkout_sessions (
    session_id text primary key,
    order_id integer not null references orders(id),
    amount_cents bigint not null,
    created_at timestamptz not null default now()
);

create table if not exists mail_outbox (
    id bigserial primary key,
    to_name text not null default '',
    to_email text not null,
    subject text not null,
    body text not null,
    dedupe_key text,
    created_at timestamptz not null default now(),
    sent_at timestamptz,
    attempts integer not null default 0,
    next_attempt_at timestamptz not null default now(),
    last_error text
);
create unique index if not exists mail_outbox_dedupe on mail_outbox(dedupe_key)
    where dedupe_key is not null;
create index if not exists mail_outbox_pending on mail_outbox(sent_at, next_attempt_at);

create table if not exists low_stock_notices (
    sku_id integer not null references skus(id),
    local_date date not null,
    primary key (sku_id, local_date)
);

create table if not exists legacy_movement_times (
    movement_id bigint primary key,
    at timestamptz not null
);
create index if not exists legacy_movement_times_at on legacy_movement_times(at);

create table if not exists legacy_order_times (
    order_id integer primary key,
    placed_at timestamptz not null
);
create index if not exists legacy_order_times_at on legacy_order_times(placed_at);
"""


def migrate():
    with connection(60.0) as conn:
        conn.simple(SCHEMA)
        # New ids must not collide with the old system's.
        row = conn.execute("select coalesce(max(id), 0) as m from legacy_movements").rows[0]
        start = max(int(row["m"]) + 1, 20000000)
        cur = conn.execute("select last_value, is_called from movements_id_seq").rows[0]
        if not cur["is_called"] or int(cur["last_value"]) < start:
            conn.execute("select setval('movements_id_seq', $1::bigint, false)", [start])
        conn.execute(
            "select setval('orders_id_seq', greatest((select coalesce(max(id),0) from orders), 1),"
            " (select count(*) > 0 from orders))"
        )
    backfill_legacy_times()


def backfill_legacy_times():
    """R10.2: turn the old system's wall-clock times into instants, once."""
    with connection(120.0) as conn:
        counts = conn.execute(
            "select (select count(*) from legacy_movements) as m,"
            " (select count(*) from legacy_movement_times) as mt,"
            " (select count(*) from legacy_orders) as o,"
            " (select count(*) from legacy_order_times) as ot"
        ).rows[0]
        if counts["m"] != counts["mt"]:
            rows = conn.execute("select id, local_time, fold from legacy_movements").rows
            conn.execute("truncate legacy_movement_times")
            conn.copy_from(
                "copy legacy_movement_times (movement_id, at) from stdin",
                (
                    (
                        "%d\t%s\n"
                        % (r["id"], to_utc_wall(r["local_time"], r["fold"]).isoformat())
                    ).encode("utf-8")
                    for r in rows
                ),
            )
        if counts["o"] != counts["ot"]:
            rows = conn.execute("select id, placed_local, fold from legacy_orders").rows
            conn.execute("truncate legacy_order_times")
            conn.copy_from(
                "copy legacy_order_times (order_id, placed_at) from stdin",
                (
                    (
                        "%d\t%s\n"
                        % (r["id"], to_utc_wall(r["placed_local"], r["fold"]).isoformat())
                    ).encode("utf-8")
                    for r in rows
                ),
            )
