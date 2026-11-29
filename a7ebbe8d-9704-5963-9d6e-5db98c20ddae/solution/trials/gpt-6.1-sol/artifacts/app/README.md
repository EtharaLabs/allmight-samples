# Shiftbook

Shiftbook uses Python 3.12, the standard-library threaded HTTP server, PostgreSQL through a bundled libpq client, and SMTP. Python and its standard library are provided by the machine; the copied virtual-environment interpreter, PostgreSQL client libraries, and IANA timezone database are included in this workspace. No installation, build, or download occurs at startup.

Run `./start.sh` with the service variables exported. It applies additive, idempotent database schema changes, then runs the server in the foreground on `0.0.0.0:$PORT`. It reads `DATABASE_URL`, `PORT`, `PUBLIC_BASE_URL`, `SMTP_HOST`, `SMTP_PORT`, `MAIL_FROM`, `RESET_LINK_TTL_SECONDS`, and `LOGIN_LOCKOUT_SECONDS` at runtime. It contacts only PostgreSQL and SMTP.

Start at `/password-reset` to set a password for an active employee. Managers review team weeks under `/approvals`; payroll administrators can add staff, rates and clocks, and create and finalize two-week runs under `/payroll`. Clock secrets appear once on creation and authenticate `POST /api/punches`.

All application records, session hashes, reset hashes, approval overrides, immutable finalized runs, and email delivery claims persist in PostgreSQL. Existing legacy records are read without modification. The health endpoint opens a fresh database connection on each request so it recovers after database restarts.

Validation: `python -m unittest -v test_pay` covers overtime, blended rates, breaks, rounding, daylight-saving folds, midnight/week boundaries, and invalid shifts. With service variables exported, `python test_auth.py` and `python test_workflow.py` exercise authentication and a complete payroll workflow using disposable records; `python test_http.py` checks the running app. The workflow check verifies stale-draft rejection, simultaneous finalization, CSV quoting, approval invalidation, and a subsequent payroll adjustment.
