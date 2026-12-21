'use strict';
// Schema additions applied idempotently on every start. The old platform's
// tables are never dropped, renamed, emptied or rewritten; only new columns,
// indexes and tables are added alongside them.

const DDL = `
-- ---------------------------------------------------------------------------
-- Identity
-- ---------------------------------------------------------------------------
create unique index if not exists app_users_email_norm_uq
  on users (lower(btrim(email, E' \\t\\r\\n\\f')));

create table if not exists app_credentials (
  user_id integer primary key references users(id),
  password_hash text,
  verified boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists app_sessions (
  id bigserial primary key,
  token_hash text not null unique,
  user_id integer not null references users(id),
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);
create index if not exists app_sessions_user on app_sessions(user_id);

create table if not exists app_links (
  id bigserial primary key,
  kind text not null,
  token_hash text not null unique,
  user_id integer references users(id),
  email_norm text,
  organization_id integer references organizations(id),
  role text,
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  used_at timestamptz,
  invalidated_at timestamptz
);
create index if not exists app_links_lookup on app_links(kind, user_id);

-- ---------------------------------------------------------------------------
-- Events: columns the new platform needs alongside the old ones
-- ---------------------------------------------------------------------------
alter table events add column if not exists off_sale_local timestamp;
alter table events add column if not exists off_sale_fold smallint not null default 0;
alter table events add column if not exists presale_local timestamp;
alter table events add column if not exists presale_fold smallint not null default 0;
alter table events add column if not exists presale_code text;
alter table events add column if not exists last_rescheduled_at timestamptz;

-- ---------------------------------------------------------------------------
-- Orders and tickets
-- ---------------------------------------------------------------------------
create sequence if not exists app_order_id_seq as bigint start with 1000001;
create sequence if not exists app_ticket_id_seq as bigint start with 2000001;

create table if not exists app_orders (
  id bigint primary key default nextval('app_order_id_seq'),
  event_id integer not null references events(id),
  buyer_user_id integer not null references users(id),
  status text not null,
  facility_fee_cents integer not null default 0,
  created_at timestamptz not null default now(),
  hold_expires_at timestamptz,
  ended_at timestamptz,
  paid_at timestamptz,
  checkout_session_id text,
  checkout_url text,
  payment_intent_id text,
  amount_paid_cents integer,
  pay_started_at timestamptz,
  session_expire_pending boolean not null default false
);
create index if not exists app_orders_event on app_orders(event_id);
create index if not exists app_orders_buyer on app_orders(buyer_user_id);
create index if not exists app_orders_pending on app_orders(status, hold_expires_at);
create unique index if not exists app_orders_session on app_orders(checkout_session_id)
  where checkout_session_id is not null;

create table if not exists app_order_seats (
  order_id bigint not null references app_orders(id),
  seat_id integer not null references seats(id),
  face_cents integer not null,
  primary key (order_id, seat_id)
);
create index if not exists app_order_seats_seat on app_order_seats(seat_id);

create table if not exists app_promo_codes (
  id bigserial primary key,
  event_id integer not null references events(id),
  code text not null,
  kind text not null,
  value integer not null,
  min_subtotal_cents integer not null default 0,
  max_redemptions integer,
  created_at timestamptz not null default now()
);
create unique index if not exists app_promo_codes_uq on app_promo_codes(event_id, code);

create table if not exists app_order_codes (
  order_id bigint not null references app_orders(id),
  promo_code_id bigint not null references app_promo_codes(id),
  kind text not null,
  primary key (order_id, promo_code_id)
);
create unique index if not exists app_order_codes_kind on app_order_codes(order_id, kind);

create table if not exists app_tickets (
  id bigint primary key default nextval('app_ticket_id_seq'),
  order_id bigint not null references app_orders(id),
  event_id integer not null references events(id),
  seat_id integer not null references seats(id),
  holder_email text not null,
  holder_name text not null,
  status text not null,
  face_cents integer not null,
  discount_cents integer not null,
  service_fee_cents integer not null,
  facility_fee_cents integer not null,
  tax_cents integer not null,
  total_cents integer not null,
  token_version integer not null default 1,
  created_at timestamptz not null default now()
);
create index if not exists app_tickets_event on app_tickets(event_id);
create index if not exists app_tickets_order on app_tickets(order_id);
create index if not exists app_tickets_holder
  on app_tickets(lower(btrim(holder_email, E' \\t\\r\\n\\f')));
create unique index if not exists app_tickets_live_seat on app_tickets(event_id, seat_id)
  where status in ('valid','refund_pending');

-- Overlay for old-platform tickets: their rows are never modified, so changes
-- made here (transfers) live in this table.
create table if not exists app_legacy_ticket_state (
  ticket_id integer primary key references legacy_tickets(id),
  holder_email text not null,
  holder_name text not null,
  token_version integer not null default 0,
  updated_at timestamptz not null default now()
);
create index if not exists app_legacy_state_holder
  on app_legacy_ticket_state(lower(btrim(holder_email, E' \\t\\r\\n\\f')));

-- ---------------------------------------------------------------------------
-- Check-in
-- ---------------------------------------------------------------------------
create table if not exists app_admissions (
  ticket_id bigint primary key,
  event_id integer not null references events(id),
  scanned_at timestamptz not null,
  gate text not null,
  device_id bigint,
  created_at timestamptz not null default now()
);
create index if not exists app_admissions_event on app_admissions(event_id);

create table if not exists app_devices (
  id bigserial primary key,
  event_id integer not null references events(id),
  label text not null,
  key_hash text not null unique,
  revoked boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists app_devices_event on app_devices(event_id);

create table if not exists app_scan_records (
  id bigserial primary key,
  event_id integer not null references events(id),
  scan_id text not null,
  token text not null,
  gate text not null,
  scanned_at timestamptz not null,
  result text not null,
  reason text,
  ticket_id bigint,
  created_at timestamptz not null default now()
);
create unique index if not exists app_scan_records_uq on app_scan_records(event_id, scan_id);

-- ---------------------------------------------------------------------------
-- Refunds
-- ---------------------------------------------------------------------------
create table if not exists app_refunds (
  id bigserial primary key,
  ticket_id bigint,
  order_id bigint not null references app_orders(id),
  event_id integer not null references events(id),
  kind text not null,
  amount_cents integer not null,
  idempotency_key text not null unique,
  payment_intent_id text,
  provider_refund_id text,
  status text not null,
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_error text,
  notify text not null default 'refund',
  created_at timestamptz not null default now(),
  completed_at timestamptz
);
create index if not exists app_refunds_ticket on app_refunds(ticket_id);
create index if not exists app_refunds_pending on app_refunds(status, next_attempt_at);
create index if not exists app_refunds_provider on app_refunds(provider_refund_id);

-- ---------------------------------------------------------------------------
-- Waiting lists
-- ---------------------------------------------------------------------------
create table if not exists app_waitlist_entries (
  id bigserial primary key,
  event_id integer not null references events(id),
  section_id integer not null references sections(id),
  user_id integer not null references users(id),
  quantity integer not null,
  status text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists app_waitlist_entries_section
  on app_waitlist_entries(event_id, section_id, status);

create table if not exists app_waitlist_offers (
  id bigserial primary key,
  entry_id bigint not null references app_waitlist_entries(id),
  token_hash text not null unique,
  status text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  order_id bigint
);
create index if not exists app_waitlist_offers_open on app_waitlist_offers(status, expires_at);

create table if not exists app_waitlist_offer_seats (
  offer_id bigint not null references app_waitlist_offers(id),
  seat_id integer not null references seats(id),
  primary key (offer_id, seat_id)
);

-- ---------------------------------------------------------------------------
-- Outgoing mail (queued so that each message is sent exactly once)
-- ---------------------------------------------------------------------------
create table if not exists app_emails (
  id bigserial primary key,
  dedupe_key text not null unique,
  to_email text not null,
  to_name text not null,
  subject text not null,
  body text not null,
  status text not null default 'queued',
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  last_error text
);
create index if not exists app_emails_queue on app_emails(status, next_attempt_at);

-- ---------------------------------------------------------------------------
-- Webhook de-duplication and one-time form keys
-- ---------------------------------------------------------------------------
create table if not exists app_webhook_events (
  provider_event_id text primary key,
  type text,
  received_at timestamptz not null default now()
);

create table if not exists app_reminder_keys (
  key_hash text primary key,
  event_id integer not null references events(id),
  user_id integer not null references users(id),
  created_at timestamptz not null default now(),
  used_at timestamptz
);

-- ---------------------------------------------------------------------------
-- One view over both platforms' tickets. Old rows are read through it with the
-- overlay table applied; they are never rewritten.
-- ---------------------------------------------------------------------------
drop view if exists app_all_tickets;
create view app_all_tickets as
  select
    t.id                      as ticket_id,
    t.order_id                as order_id,
    t.event_id                as event_id,
    t.seat_id                 as seat_id,
    false                     as legacy,
    t.status                  as status,
    t.status                  as raw_status,
    t.holder_email            as holder_email,
    t.holder_name             as holder_name,
    t.face_cents, t.discount_cents, t.service_fee_cents,
    t.facility_fee_cents, t.tax_cents, t.total_cents,
    t.token_version           as token_version,
    null::text                as barcode,
    o.buyer_user_id           as buyer_user_id,
    u.email                   as buyer_email,
    u.full_name               as buyer_name,
    o.paid_at                 as purchased_at,
    null::timestamp           as purchased_local,
    0::smallint               as purchased_fold,
    null::timestamp           as legacy_checked_in_local,
    0::smallint               as legacy_checked_in_fold,
    null::text                as legacy_checked_in_gate,
    0                         as legacy_refunded_cents,
    o.payment_intent_id       as payment_intent_id
  from app_tickets t
  join app_orders o on o.id = t.order_id
  join users u on u.id = o.buyer_user_id
  union all
  select
    lt.id, lt.order_id, lo.event_id, lt.seat_id, true,
    case when lt.status = 'refunded' then 'refunded' else 'valid' end,
    lt.status,
    coalesce(st.holder_email, lt.holder_email),
    coalesce(st.holder_name, lt.holder_name),
    lt.face_cents, lt.discount_cents, lt.service_fee_cents,
    lt.facility_fee_cents, lt.tax_cents, lt.total_cents,
    coalesce(st.token_version, 0),
    lt.barcode,
    null::integer,
    lo.buyer_email, lo.buyer_name,
    null::timestamptz,
    lo.placed_local, lo.placed_fold,
    lt.checked_in_local, lt.checked_in_fold, lt.checked_in_gate,
    lt.refunded_cents,
    null::text
  from legacy_tickets lt
  join legacy_orders lo on lo.id = lt.order_id
  left join app_legacy_ticket_state st on st.ticket_id = lt.id;

create table if not exists app_singletons (
  name text primary key,
  value text,
  updated_at timestamptz not null default now()
);
`;

async function apply(pool) {
  await pool.simpleQuery(DDL);
  // Keep the shared id sequences clear of the old platform's ids.
  await pool.simpleQuery(`
    do $$
    declare m bigint;
    begin
      select coalesce(max(id), 0) into m from legacy_orders;
      if m >= nextval('app_order_id_seq') then
        perform setval('app_order_id_seq', m + 1000000);
      end if;
      select coalesce(max(id), 0) into m from legacy_tickets;
      if m >= nextval('app_ticket_id_seq') then
        perform setval('app_ticket_id_seq', m + 2000000);
      end if;
      perform setval('events_id_seq', greatest((select coalesce(max(id),1) from events), 1));
      perform setval('venues_id_seq', greatest((select coalesce(max(id),1) from venues), 1));
      perform setval('sections_id_seq', greatest((select coalesce(max(id),1) from sections), 1));
      perform setval('seats_id_seq', greatest((select coalesce(max(id),1) from seats), 1));
      perform setval('users_id_seq', greatest((select coalesce(max(id),1) from users), 1));
      perform setval('organizations_id_seq', greatest((select coalesce(max(id),1) from organizations), 1));
    end $$;
  `);
}

module.exports = { apply, DDL };
