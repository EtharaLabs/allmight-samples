# Seatwise

Reserved-seat ticketing built with Python 3.12's standard library, PostgreSQL (bundled libpq), and server-rendered responsive HTML. No runtime package downloads, builds, or external assets are needed.

Run `./start.sh` with the deployment environment exported. The executable uses the workspace virtual environment, bundled shared libraries and IANA timezone data; it runs the HTTP application in the foreground on `0.0.0.0:$PORT`.

Runtime variables: `DATABASE_URL`, `PORT`, `PUBLIC_BASE_URL`, `SMTP_HOST`, `SMTP_PORT`, `MAIL_FROM`, `PAYMENTS_API_URL`, `PAYMENTS_WEBHOOK_SIGNING_FILE`, `HOLD_TTL_SECONDS`, `WAITLIST_OFFER_TTL_SECONDS`, `ACCOUNT_LINK_TTL_SECONDS`, `TICKET_SIGNING_KEY`.

Startup creates the additive `seatwise_app` JSONB state table idempotently and imports the legacy records without changing them. New state, hashes, email jobs, refunds and scan history persist in PostgreSQL. A worker expires checkout sessions, retries refunds, makes waiting-list offers, and sends durable email jobs. Payment completion and refund completion require verified provider webhooks. The health endpoint opens a fresh database connection with short connection and statement timeouts.

Existing organization members establish their password with `/password-reset`. Attendees create and verify an account with `/signup`.
