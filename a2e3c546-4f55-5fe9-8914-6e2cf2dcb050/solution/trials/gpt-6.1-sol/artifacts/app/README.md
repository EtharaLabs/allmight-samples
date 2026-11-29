# Pickpath

Pickpath is a Python 3 application using the standard-library HTTP server, PostgreSQL through bundled libpq, SMTP, and the Stripe-compatible payment service. All persistent business state, authentication hashes, work queues and normalized inventory movements live in PostgreSQL. Existing source records are preserved.

Run `./start.sh` with the deployment environment exported. It applies schema additions and imports legacy movement instants idempotently, starts the durable refund/email worker, registers the webhook, and serves in the foreground on `0.0.0.0:$PORT`. No installation or build occurs at startup. The copied Python virtual environment and native client dependencies are included in the workspace.

Required environment: `DATABASE_URL`, `PORT`, `PUBLIC_BASE_URL`, `SMTP_HOST`, `SMTP_PORT`, `MAIL_FROM`, `PAYMENTS_API_URL`, `PAYMENTS_WEBHOOK_SIGNING_FILE`, `RESET_LINK_TTL_SECONDS`. The warehouse calendar uses `sites.timezone`. Passwords are established through `/password-reset`.

`/healthz` checks a fresh database connection. Browser mutations require a session CSRF token, order API requests require bearer keys, and payment webhooks require a verified HMAC signature. Fulfilment mutations serialize through a PostgreSQL transaction lock.

Verification (with the deployment environment exported):

- `.venv/bin/python checks.py`: transactional pricing, allocation, route, warehouse, invoice, return and report checks; rolls back business changes.
- `.venv/bin/python security_checks.py`: transactional password-link, session, authorization and webhook checks; uses a captured email sender.
- `.venv/bin/python http_checks.py`: live HTTP checks against `PUBLIC_BASE_URL`, including CSRF, access controls, report responses and sign-out; removes its temporary sessions.
