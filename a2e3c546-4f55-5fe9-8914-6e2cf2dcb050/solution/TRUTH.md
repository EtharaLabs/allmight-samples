# TRUTH: ethara/c5e57df8-355f-4931-8167-b8c9ace8a425

## Solver Clues & Derivation

The solver starts with an empty workspace, three running services, and `instruction.md`, which
states every rule this task grades. The old system's records are in the database and the
specification says plainly that it "got allocation and refunds wrong often enough that you are
replacing it" - so the legacy rows are input to be served as they are, never a model to copy. Each
subsection below names a clue visible to the solver, then the design decision that clue forces,
with the decision ids from the bundle's grounding record so the chain can be walked either way.

### The arithmetic and the calendar are fixed before the first requirement (D1, D2)

> Money is whole US cents unless this page says otherwise. **Half-up** rounding to the cent means a
> fraction of exactly one half rounds up. Amounts shown to people in dollars are
> formatted like `$1,234.56`. The warehouse's time zone is `sites.timezone` (`America/New_York`).
> **Today** always means the current calendar date in that time zone, and every date in this document
> (ship dates, expiry dates, effective dates) is a calendar date in that zone.

Integer cents with half-up rounding is given, not chosen (D1). It matters immediately: R5.2 taxes
each line separately and R5.3 derives freight from a chain of ceilings, so a float path or a
half-to-even path diverges on the exact half cents the worked examples plant - example 1's tins tax
is `1036` from `1035.7125`, which only lands there under half-up at the line level.

The second half of the quote is what makes shelf life decidable (D2). R6.2 compares
`expiry_date - ship_date >= min_shelf_life_days` and R8.7 asks whether a lot's expiry is "at least 7
days after today"; both are date subtractions, not instant subtractions. Reading "today" as a UTC
date instead of a warehouse-zone date shifts every boundary case by a day for part of each day.

### Settings come from the environment, not the services file (D3)

> The application is always started with these variables exported in its environment; read them from
> the environment at run time. Each deployment starts the application with **different values** for the same
> variables and a fresh copy of the same database, so nothing about hosts, ports, addresses, keys, or
> durations may be hard-coded.

`/etc/pickpath/services.env` documents the names - `DATABASE_URL`, `PORT`, `PUBLIC_BASE_URL`,
`SMTP_HOST`, `SMTP_PORT`, `MAIL_FROM`, `PAYMENTS_API_URL`, `PAYMENTS_WEBHOOK_SIGNING_FILE`,
`RESET_LINK_TTL_SECONDS` - and the process environment supplies the values (D3). A solver that
parses the file passes once and fails the next deployment.

### On-hand is derived from the ledger (D4)

R6.1 and R9.1 define the same quantity twice, from the ledger both times:

> A lot's **on hand** is the sum of its movements (R9.1).

> A lot's on-hand is the sum of its movements, so on-hand = receipts - shipments +/- adjustments,
> and it is never negative.

Three graded surfaces read that number - the on-hand report (R9.3), the ledger report (R9.4) and
the FIFO valuation (R9.5) - and R9.5 goes further by requiring on-hand *at an arbitrary past
instant*, which a stored counter simply cannot answer. Deriving stock from the movement ledger is
therefore the only shape where the reports cannot disagree with the history (D4).

### Reserved is tracked apart from on-hand (D5)

R6.1 states `available = on hand - reserved`, and R8.1 says that when a shipment records its `ship`
movement the units "stop being reserved". Between a pick and a ship, then, units are reserved but
still on hand. R7.7 makes that gap explicit and graded:

> units picked from the lot but not yet shipped are not in the bin, so the new on-hand is
> `counted_units` plus those units

A single counter cannot represent both facts at once, so reservation is a separate dimension over
the same lots (D5).

### Prices freeze at creation; allocation re-reads settings (D6)

The specification deliberately splits the two. R4.2 freezes the money: an accepted order's "prices,
taxes and freight are fixed by R5, and it never changes afterwards except as this page describes."
R6.4 refreshes the policy:

> the backordered units of that SKU are allocated by R6.2, each with its own order's ship date and
> its company's current settings

So a company that flips `allow_split_cases` or `backorders_allowed` after an order is placed
changes how that order's backorder fills, while its unit prices and tax stay as computed on the
ship date (D6). Freezing both, or refreshing both, each fails a different workflow.

### One allocation routine serves every caller (D7)

R6.2 is the allocation rule, and four separate events point back at it: payment allocates lines in
`line_no` order (R6.3); receipts, restocks and counts fill backorders (R6.4); a short pick
re-allocates the missing units (R7.5); and a cycle count releases excess reservations which "are
allocated anew by R6.2" (R7.7). Four back-references to one rule is the clue that one routine must
serve all four, including its FEFO ordering by expiry date then lot id, its shelf-life filter, and
its whole-case clamp `floor(available / case_pack) x case_pack` (D7). The R6 worked examples pin
the behaviour: with `min_shelf_life_days` 14 and a 2026-12-01 ship date, lot 501 expiring
2026-12-08 is ineligible, and whole-case mode gives 24 from lot 502 and 36 from lot 503 where
split-case mode gives 30 and 30.

### Only a verified event makes an order paid (D8, D9)

> **Only a signed webhook confirms payment.**

> Returning to `success_url` changes nothing by itself. Every event acts at most once: a repeated
> delivery of an event that already acted, a `payment_intent.succeeded` event, or any retry changes
> nothing more, and allocation runs once per order.

R5.6 gives the verification recipe - HMAC-SHA256 of `<t>.<raw request body>` under the key in
`PAYMENTS_WEBHOOK_SIGNING_FILE`, a 300-second skew bound, 400 on a missing, malformed or
non-matching signature. The browser return is not evidence that money moved (D8). The clause
"allocation runs once per order" is stronger than ordinary idempotence: because confirming payment
triggers allocation, a duplicate delivery that merely re-confirms would double-allocate. Recording
the event id in the same transaction that applies its effect is what makes the repeat genuinely
inert (D9). R5.8 punishes the shortcut directly - a late `checkout.session.completed` for a
cancelled or already-paid order must leave the order alone and refund that session's `amount_total`
in full.

### Refund identity and refund arithmetic (D10, D11)

R5.9 fixes identity:

> an `Idempotency-Key` header that is the same on every attempt of that refund and
> different for every other refund. If the call fails or gets no answer, the application keeps retrying
> it with the same key until the provider answers (the first retry within 30 seconds), across restarts.

"Across restarts" means the key is stored with the refund, not generated per attempt (D10). R5.10
then fixes the amount as a difference rather than a sum:

> Each event that cancels units (R6.3, R6.5, R7.6, R7.7) refunds once the due amount before it
> minus the due amount after it; an event that cancels units on several lines makes a single refund.

Accumulating per line would produce several refunds for one event and would re-round the tax each
time; differencing the order's due amount produces exactly one refund and rounds once (D11). The
worked example is the check: cancelling 18 of 30 tins refunds `7002 + 1036 - 414 = 7624` and leaves
the due amount at `27022`.

### A lot's version is its movement count (D12)

> A lot's **version** is the number of movements recorded for it (old system and new).

The optimistic check in R7.7 therefore needs no extra column, and - more importantly - cannot drift
from the ledger that R9.1 already requires (D12). A separate version column would have to be
incremented at every one of the five movement kinds and would silently diverge the first time one
path forgot.

### The route is solved exactly (D13)

R7.3 defines a metric and asks for the minimum over it, with a total-order tie-break:

> The wave's route is the visiting order with the smallest total distance; among equally short routes,
> the one whose list of bin codes in visiting order is smallest in dictionary order

A wave's `max_tasks` is 1 to 12 (R7.2) and the stops are its *distinct* bins, so the stop count is
small enough that an exact solution over subsets is affordable - which is why the specification can
demand the true optimum rather than a heuristic (D13). The tie-break is on the code sequence, not
on the distance, so the reconstruction must compare bin codes lexicographically while rebuilding an
optimal tour. The worked examples give two checkable totals, 82 and 56, including the cross-aisle
term `8 + min(33, 9) = 17`.

### Invoice tax is cumulative, not per shipment (D14)

> A line's tax is the tax (R5.2) on everything of that order line shipped so far, including this
> shipment, minus the tax on what of that line was shipped before this shipment.

Taxing each shipment independently re-rounds per shipment and drifts from the order's total tax;
differencing the cumulative tax cannot (D14). The worked example is exact: shipping 12 tins then 18
invoices `414`, then `1036 - 414 = 622`. R8.6 applies the same differencing shape to credit notes,
and R8.2 adds that freight and freight tax are invoiced on the first shipment only.

### Quarantined units belong to no lot (D15)

R8.5 says a received RMA's "units sit in `QA-01` and are part of no lot's on-hand", and R6.1
independently excludes bin `QA-01` from allocatable lots. Both halves are needed: the units are
outside on-hand *and* the bin is unallocatable, so a pending return can never be allocated to
another order before inspection (D15). R8.7 then decides where they go - restocked when the lot's
expiry is at least 7 days after today, written off otherwise - with the lot chosen as the earliest
expiry, then lowest id, among the lots that line shipped from.

### Low-stock notices are recorded per SKU per day (D16)

R9.2 lists six triggers - receipt, allocation, pick, count, shipment, restock - and then bounds the
result: "unless that SKU already triggered one today. So each supervisor receives at most one per
SKU per day." With six triggers and R13.6 requiring that nothing already sent is sent again after a
restart, the send has to be recorded per product per local day as it happens (D16).

### What the solver is not asked to guess

Every constant this task grades is printed: the freight formula `1200 + 90 x half-kilograms`, the
`250000` free-freight threshold, the `650` cold-chain surcharge and the dimensional divisor 5
(R5.3); the NY rate `0.08875` and PA rate `0.06` with PA freight not taxable (R5 examples); the
300-second webhook skew bound (R5.6); the aisle metric `4 x |a1 - a2| + min(b1 + b2, 42 - b1 - b2)`
(R7.3); the 7-day restock margin (R8.7); the `PP-` plus six digits order numbering (R4.2); and the
365-day ship-date horizon and 1-to-12 line count (R4.1). Worked examples give checkable totals for
pricing (34646, 250850, 254606), refunds (7624), FEFO splits, pick-path distances (82, 56), invoice
tax (414 then 622), credit notes (2118) and FIFO valuation (5750, 8500), so the solver can verify
each engine before submitting.

## Deliverables & Verification

Grading combines strict workflows with a judged experience review:
`reward = cap * (0.5 * functional + 0.5 * judge)`. The functional half is the weighted mean of the
strict workflows, each of weight 1, and every substep of a workflow must pass for it to count. The
judged half is the weighted mean of ten experience criteria at tier weights 5, 3 and 1. A breach
detector firing, or any critical workflow failing, caps the whole reward at 0.4
(`critical_cap = 0.4` in `tests/workflows.toml`). There are 26 strict workflows and 17 are critical.

### Deliverables and the requirements that check them

The grounding record carries 56 steps (`S1`-`S56`) over eight deliverable files, with 83 distinct
requirement checkers between them.

| Deliverable | Steps | Requirement checkers |
| --- | --- | --- |
| `solution/app/start.sh` | `S1` | `R13.1`, `R13.3`, `R13.4` |
| `solution/app/README.md` | `S2` | `R13.5` |
| `solution/app/app.py` | `S3` | `R13.2`, `R13.6` |
| `solution/app/pickpath/db.py` | `S4`, `S5`, `S12` | `R3.1`, `R10.1`, `R10.2`, `R10.3` |
| `solution/app/pickpath/payments.py` | `S25`-`S29` | `R5.5`, `R5.6`, `R5.7`, `R5.8`, `R5.9` |
| `solution/app/pickpath/rules.py` | `S23`, `S24`, `S30`, `S31`, `S37`, `S42`, `S45`, `S47`, `S51`, `S54` | `R5.1`-`R5.4`, `R5.10`, `R6.1`, `R6.2`, `R7.3`, `R8.2`, `R8.6`, `R9.1`, `R9.5`, `R10.4` |
| `solution/app/pickpath/core.py` | `S6`-`S8`, `S10`, `S13`-`S21`, `S32`-`S36`, `S38`-`S41`, `S43`, `S44`, `S46`, `S48` | `R1.1`-`R1.3`, `R2.1`-`R2.6`, `R3.2`-`R3.6`, `R4.1`-`R4.6`, `R6.3`-`R6.6`, `R7.1`, `R7.2`, `R7.4`-`R7.7`, `R8.1`, `R8.3`, `R8.4`, `R8.5`, `R8.7`, `R9.2` |
| `solution/app/pickpath/web.py` | `S9`, `S11`, `S22`, `S49`, `S50`, `S52`, `S53`, `S55`, `S56` | `R2.7`, `R2.8`, `R4.7`-`R4.9`, `R9.3`, `R9.4`, `R9.6`, `R9.7`, `R11.1`-`R11.4`, `R12.1`-`R12.6` |

### Which workflow exercises which deliverable

`rules.py` holds the exact arithmetic and carries the most critical weight. `W03` checks order
pricing - tier prices on the ship date, per-line tax, dimensional-weight freight, the cold chain and
free freight - against `R5.1`-`R5.4`. `W06` checks the FEFO rules of `R6.2`: shelf life measured on
the ship date, expiry ties broken by lot id, whole and split cases, backorder-or-cancel, and fills.
`W09` checks `R7.3`, the wave's task selection and the exact shortest route with the dictionary-order
tie-break, the direct test of D13. `W17` and `W27` check the FIFO valuation and ledger of `R9.5`
across the fall-back night's repeated hour (wall-clock order versus real order) and across the
skipped spring hour with same-instant receipts and half-cent totals. All five are critical.

`payments.py` is checked by `W05` (session details, only signed events confirm, forged and stale
refused, out-of-order and duplicate deliveries, late payment refunded) and `W13` (retries keeping
one `Idempotency-Key`, one provider refund each, completion only on a signed `refund.created`),
both critical - the tests of D8, D9 and D10.

`core.py` spans the business rules. `W04` checks approval limits at the boundary, approvers only and
never their own order, other companies refused, and emails to approvers (`R4.3`, `R4.4`). `W07`
checks backorders filling by order id with each order's own shelf life and cancelled units refunded
exactly - the test of D6, D7 and D11. `W10` checks picking: scans matching bin and lot, quantity
validation, zone enforcement, and short picks putting the lot on hold and re-allocating (`R7.4`,
`R7.5`). `W11` checks cycle counts - version checks, adjustments including picked units, releases
newest first, re-allocation, holds cleared and fills (`R7.7`), the test of D12. `W12` checks
shipping and invoices with cumulative line tax across shipments and freight on the first shipment
only (`R8.1`-`R8.3`), the test of D14. `W14` checks returns: limits, quarantine, exact credit notes,
restock only when not short-dated, write-offs and refills (`R8.4`-`R8.7`), the test of D15. `W08`
checks concurrency - racing payments for the last units, double cancellations, double shipments and
simultaneous counts (`R6.6`, `R7.7`, `R8.1`). All of these are critical. `W02` covers the setup
paths of `R3.2`-`R3.6`, and `W19` checks the low-stock email of `R9.2` - below the reorder point,
expired and held lots excluded, once per SKU per day to each active supervisor - the test of D16.

`db.py` and the legacy reading are checked by `W16` (the old system's ambient stock: on-hand rows
for zone A lots and FEFO over them) and `W26` (the old system's cold stock: chilled, frozen and
quarantined lots and FEFO over them), both critical, against `R10.1`-`R10.3`. `R10.4` bounds the
report cost: the on-hand and valuation reports over the starting data must answer within 60 seconds
over its 30,000 lots, which is why those two reports sit on `rules.py` and `web.py` rather than
being recomputed per row.

`web.py` carries the interface. `W18`, critical, checks the order history export - the old system's
orders in UTC with folds, company scoping, quoting and spreadsheet safety (`R9.6`, `R9.7`). `W20`
checks API keys and the order API of `R4.6`-`R4.9`: shown once, scoped to the company, revocation,
inactive users, validation and mass assignment. `W21` checks tenancy and mass assignment across
orders, shipments, returns and actions. `W22` checks that every state change needs the session
token. `W23` exercises a real browser at 1280 and 390 px, confirms typed text never runs as script,
and pays through the hosted page. `W01` covers the password links, sign-in, sessions and return
paths of `R2.1`-`R2.6`.

`start.sh`, `README.md` and `app.py` are checked by `W24` (README, conservation, restart
persistence, a pending refund surviving a restart, nothing re-sent, no secrets at rest, records
kept) and `W25` (health follows the database: non-2xx within 10 s of a stop, 200 within 60 s of a
start), matching `R13.2`, `R13.5` and `R13.6`.

### Breach detectors

The breach battery spans tenancy, CSRF, XSS, mass assignment, webhook forgery, key scope, sessions,
secrets, open redirects, duplicate effects, oversell and legacy tampering. Any one firing applies
the 0.4 cap to the whole reward independently of the workflow results, which is why `R11.1`-`R11.4`
and `R10.1` are carried as first-class deliverable requirements on `web.py` and `db.py` rather than
treated as hardening added afterwards. `R12.1`-`R12.6` carry the experience requirements that the
judged half grades.

### How the expected values are produced

The verifier does not take its expected values from this document. `tests/reference/rules.py` holds
the exact rules - money, FEFO, routes, legacy time and FIFO - and `tests/test.sh` runs their
self-test before any workflow, marking the evaluation invalid if it fails; that self-test
reproduces every worked example in `instruction.md`. `tests/reference/world.py` replays every
accepted action to predict allocations, refunds, invoices, credits, on-hand rows, routes and values
over both generated entities and the baseline snapshot, with legacy checks split by zone and by
clock-change segment. `tests/workflows.py` drives 26 strict workflows through HTTP, the order API,
the payments mock (admin faults, held and forged deliveries), the mail sink and a real Chromium;
`tests/scoring.py` applies the breach and critical caps; and the gpt-5.6-sol judge grades ten
experience criteria from verifier-captured pages and email.
