# Harborview Physio

A server-rendered Python 3.12 application using the standard library, PostgreSQL through bundled libpq, SMTP, and the supplied Stripe-compatible payment service. The copied Python virtual environment and PostgreSQL client libraries are included; no package installation, download, or build is performed at startup.

Run `./start.sh` with deployment environment variables exported. It applies additive, idempotent database schema updates, registers the payment webhook, runs a persistent background job loop, and listens in the foreground on `0.0.0.0:$PORT`.

Required runtime variables: `DATABASE_URL`, `PORT`, `PUBLIC_BASE_URL`, `SMTP_HOST`, `SMTP_PORT`, `MAIL_FROM`, `PAYMENTS_API_URL`, `PAYMENTS_WEBHOOK_SIGNING_FILE`, `RESET_LINK_TTL_SECONDS`, `HOLD_TTL_SECONDS`, `OFFER_TTL_SECONDS`, `MIN_NOTICE_MINUTES`, and `BOOKING_HORIZON_DAYS`. They are read from the process environment. The service configuration file is not loaded by the application.

Existing data remains in its original tables. Appointments share the original sequence and retain local wall time plus fold. Added `hv_*` tables persist hashed sessions and reset/offer tokens, password hashes, webhook deduplication, mail delivery records, waitlist entries, and retryable refunds. Schedule calculations use IANA zone data and compare UTC instants. A database transaction advisory lock serializes booking and staff mutations to protect room capacity and daily limits. Payment events are durably queued on receipt; only verified completion events confirm a booking. Refunds and expiry calls retry in the background with persistent records. `/healthz` probes a fresh database connection on each request.

All pages use escaped HTML, session-bound CSRF forms, no-store caching, and anti-framing headers. Staff can set their first password using `/password-reset`. No initial passwords or accounts are provisioned.

Verification scripts in `tests/` use the configured services. `smoke.py` creates isolated test fixtures and checks authorization, CSRF, concurrent booking, signed webhook deduplication, rescheduling and export. `payment_waitlist.py` runs after it and exercises a hosted test-card payment, waitlist acceptance and a real provider refund. `accounts.py` checks account normalization, reset lifecycles and session revocation. `time_rules.py` checks the worked schedule examples and DST conversion rules with rolled-back fixtures. The integration scripts add their own records and never modify the imported appointments.
