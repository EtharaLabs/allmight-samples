# TRUTH: ethara/7cce0d38-d0ac-45f8-b277-db41d60db768

## Solver Clues & Derivation

The solver begins with an empty workspace, three running services, and `instruction.md`, which
states every rule this task grades. Three promoters already sell through the old platform - Lantern
Room Presents (Chicago), Copperline Live (Denver) and Saguaro Sounds (Phoenix) - and their venues,
events, orders and tickets are already in the database. The new application replaces that platform
while continuing to serve its records. Each subsection names a clue the solver can read, then the
design decision it forces, with the decision ids from the bundle's grounding record.

### Settings are read from the environment at run time (D1)

> Their connection details and every setting this instruction names by `UPPER_CASE`
> (`DATABASE_URL`, `PORT`, `PUBLIC_BASE_URL`, `PAYMENTS_WEBHOOK_SIGNING_FILE`, `HOLD_TTL_SECONDS`, and so
> on) are in `/etc/seatwise/services.env`, one `NAME=value` per line; read them at run time. Each
> deployment starts the application with **different values** for the same variables and a fresh copy of
> the same database, so nothing about hosts, ports, addresses, secrets or durations may be hard-coded.

The naming convention is itself the clue: anything the instruction writes in capitals is a setting,
not a constant (D1). `HOLD_TTL_SECONDS` is the sharpest case - it is a business rule the solver
might reasonably hard-code, and `TICKET_SIGNING_KEY` must additionally never be written to any
table (R21.4).

### Cents, instants and wall-clock times are three separate types (D2, D3)

> Money is whole US cents everywhere (`4500` is $45.00). An **instant** is shown as RFC 3339 UTC to the
> second, like `2027-06-13T01:00:00Z`. "Half up" means a value exactly halfway between two whole cents
> goes to the larger one.

> Every time an organizer types (start, on-sale, off-sale, presale) is a wall-clock time
> `YYYY-MM-DDTHH:MM` in the venue's time zone.

Integer cents with half-up rounding is given (D2), and it is load-bearing because R9.3 allocates
remainders one cent at a time - a float path cannot reproduce the published ticket totals. The
second quote splits time into two types (D3): organizers type wall-clock times in the venue's zone,
while pages and markers carry UTC instants. R10.2's refund deadlines are computed from the event's
*instant*, which is why worked example 6 can state that a Chicago event starting `2027-06-12T20:00`
local has its 100 % deadline at `2027-06-06T01:00:00Z`.

### Ambiguous wall-clock times resolve one way, impossible ones are refused (D4, D5)

> A wall-clock time that occurs twice because clocks were set back means its first occurrence; a
> wall-clock time that does not exist because clocks were set forward (the spring change) is refused
> with a message.

For organizer input the fall-back hour takes its first occurrence. For inherited rows the answer is
in the data instead:

> when a wall-clock time happened twice because clocks were set back, the matching `*_fold` column is
> 0 for the first occurrence and 1 for the second

So the fold is resolved from the companion column for `starts_local`, `on_sale_local`,
`placed_local`, `refunded_local`, `checked_in_local` and `transferred_local`, and from the
first-occurrence rule for typed input (D4). The spring gap is handled differently again: refused,
not shifted, so no event is silently created at an instant the organizer did not type (D5).

### Addresses are compared case-folded and trimmed (D6)

R6.3 counts a buyer's tickets across "the old platform's orders included, matched by address", and
R18.2 says the inherited `users` rows "have no password yet", so an attendee signing up later must
land on their existing records. Since the inherited rows hold addresses with odd capitals and stray
spaces, every address comparison lowercases and trims (D6). Getting this wrong splits a buyer in
two and breaks the six-ticket limit against old orders.

### Seat order is one total order used everywhere (D7)

> **Seat order**: seats are ordered by section code (alphabetical), then row letter, then seat
> number (numerically, so `ORCH-C-9` comes before `ORCH-C-10`, and `ALP-A-1` before
> `ZED-A-1`). Every list of seats or tickets in this
> page uses seat order unless it says otherwise.

The numeric seat component is the trap - string ordering puts `ORCH-C-10` before `ORCH-C-9`. The
same order is the tie-break for cent allocation (R9.3 cites R4.3 directly), for export rows (R16),
and for waitlist offer seats (D7). Implementing it once and reusing it is what keeps those three
surfaces consistent.

### Discount order, then one order-level tax, then largest-remainder allocation (D8, D9)

> A percent code takes `round_half_up(face subtotal × value / 100)`. A fixed code
> then takes its value, but never more than what is left of the face subtotal after the percent
> discount.

The sequence is explicit: percent first, fixed capped at the remainder, so the discount can never
exceed the face subtotal (D9). Worked example 4 pins it - a 2500 fixed code against a 2000 face
price discounts 2000, not 2500.

> **Tax** is 8.875 % of the order's taxable amount (face subtotal − discount + service fees),
> rounded half up, once per order. It is allocated to tickets (R9.3) in proportion to each ticket's
> taxable amount (face − discount share + service fee).

"Once per order" then "allocated" is the whole design (D8). Taxing each ticket separately
re-rounds per ticket and the ticket totals stop summing to the order total. The allocation rule
gives each ticket the whole-cent part and hands the missing cents to the largest remainders, with
seat order breaking equal remainders. Example 1 shows a single cent moving: floors 381 and 248 with
one cent left, which goes to the larger remainder, giving 382 and 248. Example 3 shows the seat-order
tie-break firing on genuinely equal remainders: 223, 223, 372 plus one cent to `BALC-A-3`, giving
224, 223, 372.

### Hold expiry is read from the stored instant, not from a sweeper (D10)

> When the hold expires unpaid, the order becomes `expired` and its seats are available again at that
> same moment, whether or not any background work has run.

"Whether or not any background work has run" rules out a timer-driven design: availability must be
computed against the stored expiry instant on every read (D10). A background worker still exists for
what genuinely needs an outbound call - expiring the provider session within 30 seconds (R8.4),
refund retries (R10.1) and waitlist offers (R14.2) - but correctness of availability never depends
on it.

### Only a verified, fresh webhook changes anything (D11)

> Only a webhook delivery whose `Stripe-Signature` verifies under the signing secret, with a
> timestamp no more than 300 seconds from the current time, may change anything. Any other request to
> the webhook path is answered 400 and changes nothing. A browser returning to the order page, or
> anything else, never marks an order paid.

Signature plus a 300-second freshness bound, and the browser return explicitly excluded (D11). R8.3
adds that a repeat of the same event, or other event types "arriving before or after it in any
order, change nothing more and send nothing more" - so applied event ids are recorded, and a
declined card leaves the order pending until its hold ends.

### Refund identity, and completion only on the provider's event (D12, D13)

> When the provider does not answer a refund request with success (an error, a timeout, or no
> answer), the application sends the same request again with the same `Idempotency-Key`, within 10
> seconds of each failed attempt, until it succeeds; the provider then performs each refund once.

The key is per refund and stable across attempts, so a timeout can neither lose a refund nor
produce two (D12).

> The refund completes only when the provider's verified `refund.created` event
> for that refund arrives: the ticket becomes `refunded`, its seat becomes available, and the buyer gets
> exactly one email stating the amount refunded in dollars (like `$12.34`) and the seat.

Between the request and that event the ticket is `refund_pending`: it admits nobody and cannot be
transferred (R10.4), and its seat is not yet available (D13). Treating the API response as
completion would free the seat before the money moved.

### Inherited amounts are served, never recomputed (D14, D15)

> `legacy_tickets` records each ticket's amounts as the old platform charged them (its fee and tax
> rules differed from R9; never recompute them)

The parenthesis is the instruction (D14): the old fee and tax rules differ from R9.1-R9.6, so
dashboards, exports and sale pages must read the recorded cents. R18.1 then bounds every write:

> never drop, truncate, rename or
> empty those tables or their columns, and never change or delete their existing rows (except that a
> membership changes when an owner changes a member's role or removes a member, R3.3)

Additive-only, with exactly one carve-out for memberships (D15). R10.7 follows from the same fact -
old tickets have no payment in this application's provider, so their refund actions are neither
offered nor accepted.

### Secrets are hashed, the signing key is not stored at all (D16)

> Passwords, verification, reset and invitation tokens, session identifiers and scanner device keys
> are stored only as hashes, and `TICKET_SIGNING_KEY` is never stored; none of them is ever stored in plain
> text (R2.8).

Two different rules in one sentence (D16): six credential kinds are hashed, and the ticket signing
key is read from the environment and never persisted. QR tokens are therefore verifiable without any
readable credential existing in a table the application owns, which is also what lets R11 rotate a
token on transfer so every earlier token stops admitting.

### Permission is per organization (D17)

R21.3 says roles, organizations, holders and "whose data a request touches always come from the
application's own records and rules; extra or altered form fields never change them." Combined with
the five-role matrix of R1.2 and R1.3, this makes membership organization-scoped: belonging to one
grants nothing in another, and another organization's records answer forbidden or missing (D17).
R5.3's draft rule is the same idea on the read path - a draft event answers 404 to everyone outside
its organization rather than 403, so its existence does not leak.

### What the solver is not asked to guess

Every constant is printed: the 7.5 % service fee and 8.875 % tax (R9.4, R9.5); the 168-hour and
48-hour refund tiers measured as elapsed time to the second (R10.2); the 300-second webhook skew
bound (R8.2); the 30-second provider session expiry and 10-second refund retry gap (R8.4, R10.1);
the 1-to-6 seats per hold and 6 tickets per buyer per event (R6.1, R6.3); promo code shape 4 to 20
characters stored in capitals (R7.1); section codes 1 to 8 characters and 1 to 60 seats per row
(R4.2); and face prices of 100 or more (R5.1). Six worked examples give checkable order totals
(8125, 10929, 10494, 263), refund amounts (4715, 2358, 1445) and the UTC deadlines for a Chicago
event, so every engine can be verified before submitting.

## Deliverables & Verification

Grading combines strict workflows with a judged experience review:
`reward = cap * (0.5 * functional + 0.5 * judge)`. The functional half is the weighted mean of the
strict workflows, each of weight 1, and every substep of a workflow must pass for it to count. The
judged half is the weighted mean of ten experience criteria at tier weights 5, 3 and 1. A breach
detector firing, or any critical workflow failing, caps the whole reward at 0.4
(`critical_cap = 0.4` in `tests/workflows.toml`). There are 27 strict workflows and 15 are critical.

### Deliverables and the requirements that check them

The grounding record carries 56 steps (`S1`-`S56`) over twelve deliverable files, with 90 distinct
requirement checkers between them.

| Deliverable | Steps | Requirement checkers |
| --- | --- | --- |
| `solution/app/start.sh` | `S1` | `R20.1`, `R20.3`, `R20.4` |
| `solution/app/README.md` | `S2` | `R20.5` |
| `solution/app/app.py` | `S3` | `R20.2`, `R20.6` |
| `solution/app/seatwise/db.py` | `S4`, `S8` | `R2.8`, `R18.1`, `R21.4` |
| `solution/app/seatwise/util.py` | `S5`, `S7`, `S42` | `R1.1`, `R12.1`, `R18.3` |
| `solution/app/seatwise/money.py` | `S27`, `S28`, `S29` | `R9.1`-`R9.6` |
| `solution/app/seatwise/payments.py` | `S30`, `S31`, `S32`, `S34`, `S37` | `R8.1`, `R8.2`, `R8.3`, `R8.5`, `R10.1`, `R10.4` |
| `solution/app/seatwise/worker.py` | `S33`, `S49` | `R8.4`, `R14.2` |
| `solution/app/seatwise/mail.py` | `S53` | `R17.1`, `R17.2`, `R17.4` |
| `solution/app/seatwise/domain.py` | `S6`, `S13`, `S18`, `S21`, `S23`, `S24`, `S26`, `S35`, `S36`, `S39`, `S41`, `S45`, `S46`, `S48`, `S50` | `R1.2`, `R1.3`, `R4.2`, `R4.3`, `R5.4`, `R6.1`-`R6.4`, `R7.2`, `R7.3`, `R10.2`, `R10.3`, `R10.6`, `R11.1`, `R11.2`, `R13.3`, `R13.4`, `R14.1`, `R14.3`, `R18.2` |
| `solution/app/seatwise/web.py` | `S9`, `S10`, `S11`, `S12`, `S44`, `S55` | `R2.1`-`R2.7`, `R13.2`, `R21.1`, `R21.2`, `R21.3`, `R21.5`, `R21.6`, `R21.7` |
| `solution/app/seatwise/pages.py` | `S14`-`S17`, `S19`, `S20`, `S22`, `S25`, `S38`, `S40`, `S43`, `S47`, `S51`, `S52`, `S54`, `S56` | `R3.1`-`R3.3`, `R4.1`, `R4.4`, `R5.1`, `R5.2`, `R5.3`, `R5.5`, `R7.1`, `R10.5`, `R10.7`, `R13.1`, `R13.5`, `R15.1`, `R15.2`, `R16.1`, `R16.2`, `R17.3`, `R19`, `R22.1`-`R22.6` |

`R19` is the interface contract and is carried as a whole-section checker on `pages.py`, since the
contract governs the markers every page must expose rather than one numbered rule.

### Which workflow exercises which deliverable

`money.py` is the exact-arithmetic core and is checked by `W06`, critical: fees, tax, stacked codes,
largest-remainder allocation and rounding ties on every line, against `R9.1`-`R9.6` - the direct
test of D7, D8 and D9. `tests/reference/ties.json`, generated by `tests/reference/gen_ties.py`,
holds the precomputed half-cent cases that a Decimal or float share would miss.

`payments.py` is checked by `W05` (purchase end to end: seat map, hold, price breakdown, Checkout
Session, hosted payment, webhook, tickets, one email), `W09` (forged, unsigned and stale deliveries
refused; duplicates and out-of-order events harmless; declined cards) and `W12` (refund mechanics:
`Idempotency-Key` retries through provider faults, pending until the webhook, events out of order).
All three are critical - the tests of D11, D12 and D13.

`domain.py` carries the rules that decide who may do what to which seat. `W07`, critical, checks
promo codes: case-insensitive entry, one percent plus one fixed, refusals, locking at Pay, and caps
under concurrency (`R7.2`, `R7.3`). `W10`, critical, checks seat races and the per-buyer limit - one
winner per seat, six tickets per buyer across orders and old orders (`R6.1`, `R6.3`), which is where
D6 is exercised. `W11`, critical, checks buyer refunds: the 168/48-hour tiers to the second,
deadlines across DST, reschedules, and who may ask (`R10.2`, `R10.3`) - the test of D3. `W13`,
critical, checks organizer refunds and event cancellation: top-up refunds, one email per address,
and a late payment arriving after cancellation (`R10.6`). `W16`, critical, checks offline sync:
earliest admission wins across gates and batches, ties, `scan_id` reuse, and windows to the second
across DST (`R13.3`, `R13.4`). `W14` covers transfers - the recipient holds a new QR token, every
earlier token stops admitting (`R11.1`, `R11.2`) - and `W17` covers waiting lists with join order,
skip-over, offer expiry and reserved seats (`R14.1`, `R14.3`).

`worker.py` is checked by `W08`, critical: holds expiring from creation, release, provider sessions
expired, and late payments either confirmed or refunded (`R8.4`) - the test of D10 against the
background path, while `W05` tests the same expiry through a plain read.

`pages.py` carries the organizer and attendee surfaces. `W15`, critical, checks scanner devices and
online check-in: keys shown once, scope, every refusal reason, idempotent rescans and the door list
(`R13.1`, `R13.5`). `W18`, critical, checks dashboard figures computed at request time - sold, held,
available, admitted, gross, refunded, net, per section (`R15.1`, `R15.2`). `W19` checks the attendee
export: header, CRLF, numeric seat order, resold seats, quoting, spreadsheet safety and who may
download (`R16.1`, `R16.2`). `W03` and `W04` check venues, seat maps and events in venue time zones
with folds and gaps, plus drafts, publishing, rescheduling and sales windows at local times (`R4.1`,
`R4.4`, `R5.1`-`R5.5`) - the tests of D4 and D5. `W02` checks organizations, invitations, the
five-role permission matrix and cross-organization isolation (`R3.1`-`R3.3`), the test of D17.

`db.py` and `util.py` carry the inherited data, and three critical workflows check it promoter by
promoter: `W21` for Lantern Room Presents (Chicago), `W22` for Copperline Live (Denver) and `W23`
for Saguaro Sounds (Phoenix), each covering dashboards, exports, sale pages and holders, with `W23`
adding old barcodes at the door. Splitting by promoter splits by time zone, so each exercises a
different DST profile against `R18.1`-`R18.3` - the tests of D14 and D15.

`mail.py` is checked by `W20`: one email per holder address, a one-time key, header injection
refused, and names rendered in `To` (`R17.1`, `R17.2`, `R17.4`). `web.py` carries sessions and the
safety headers, checked by `W01` (verification, reset links, refusals, session rotation, sign-out,
`next=`) and `W26` (secrets only hashed at rest, reset ends sessions, Host-proof links, headers, no
stack traces), matching `R2.1`-`R2.8` and `R21.1`-`R21.7` - the tests of D16. `W24` exercises a real
browser at 1280 and 390 px, confirms typed text never runs as script, and completes a click-through
purchase (`R22.1`-`R22.6`).

`start.sh`, `README.md` and `app.py` are checked by `W25` (README, restart persistence for accounts,
orders and QR tokens, nothing re-sent, old records kept) and `W27` (health follows the database:
non-2xx within 10 s of a stop, 200 within 60 s of a start), matching `R20.1`-`R20.6`.

### Breach detectors

The breach battery spans tenant IDOR, the role matrix, CSRF, stored and reflected XSS, CSV formula
injection, mass assignment, forged QR tokens and forged webhooks, device-key scope, open redirects,
header injection, session fixation and plain-text secrets. Any one firing applies the 0.4 cap
independently of the workflow results, which is why `R21.1`-`R21.7` and `R18.1` are carried as
first-class deliverable requirements on `web.py` and `db.py` rather than treated as hardening added
afterwards.

### How the expected values are produced

The verifier does not take its expected values from this document. `tests/reference/money.py` holds
the exact pricing, allocation and refund-tier arithmetic and `tests/reference/model.py` replays
every accepted action to predict orders, tickets, holds, refunds, dashboards and exports over both
generated entities and the inherited snapshot. `tests/reference/gen_ties.py` produces
`tests/reference/ties.json`, the precomputed rounding-tie cases. The workflow bodies are split
across `tests/wf_a.py`, `tests/wf_b.py`, `tests/wf_c.py` and `tests/wf_d.py`, driven through HTTP,
the scan API, the payments mock (admin faults, held and forged deliveries), the mail sink and a real
Chromium, with `tests/kitlib/xcut.py` providing the cross-cutting probes; `tests/scoring.py` applies
the breach and critical caps; and the gpt-5.6-sol judge grades ten experience criteria from
verifier-captured pages and email.
