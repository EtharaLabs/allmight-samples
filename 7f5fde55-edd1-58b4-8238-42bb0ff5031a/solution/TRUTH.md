# TRUTH: ethara/8afcb304-47f7-47d5-9a47-ac3ccadd0ca9

## Solver Clues & Derivation

This task hands the solver an empty workspace, three running services, and a specification
(`instruction.md`) that states every rule it grades. Nothing below depends on reading the
reference solution, the verifier, or the database beyond the schema the specification tells the
solver to inspect with `psql`. Each subsection names a clue the solver can see, then the design
decision that clue forces. Where a decision has an id in the bundle's grounding record, that id is
given so the chain can be followed both ways.

### Money and settings are stated before any requirement (D1, D2)

The preamble fixes the arithmetic and the configuration model before the first numbered rule:

> Money is whole US cents. Pages show it in dollars like `$1,234.56`. "Now" is the application
> server's clock. Wherever this page says a time is "local", it means the wall-clock time at the
> clinic of the clinician concerned.

> The application is always started with these variables exported in its environment, so read them
> from the environment at run time. Each deployment starts the application with **different values** for
> the same variables, a fresh copy of the same database, and a fresh payment provider. Do not
> hard-code any host, port, address, duration, or limit.

Integer cents is therefore not a choice the solver makes, it is a given (D1); and because the
deposit rule in R3.4 is `fee x deposit_bp / 10000, rounded to the nearest cent, with half a cent
rounding up`, any float or banker's-rounding path diverges on the exact half cents the task plants
deliberately. The second quote rules out parsing `/etc/physio/services.env` at run time: the file
documents the names, the process environment supplies the values, and the two differ per
deployment (D2). A solver that reads the file instead of the environment passes locally and fails
on a re-deployment with different values.

### Availability is one engine, not one check per caller (D3)

R5.1 defines a slot as a single conjunction of seven conditions: grid, fit, clinician free, room
free, daily limit, notice and horizon, fee in effect, and both records active. Four different
surfaces then have to apply that same conjunction:

- `GET /api/availability` answers with the slot list (R5.3);
- `/book` shows the same slots to a person (R5.4);
- `POST /book` re-checks the slot "at that moment" and answers 409 if it is not one (R6.1);
- a waitlist trigger offers "the earliest such slot" for an entry whose type "has a slot on D at
  that moment (R5)" (R9.2).

The phrase *the same slots* in R5.4 and the explicit back-reference to R5 in R6.1 and R9.2 are the
clue: four implementations of the conjunction would drift, and the workflows compare the public
list against what booking and the waitlist actually accept. One module that answers "is this
instant a slot, and which room does it get" serves all four (D3).

### Working time is built over instants, not wall-clock text (D4, D5)

R4.3 is explicit that the set algebra happens after conversion, not before:

> Every other one covers the instants from its start to its end, both turned into instants by
> R4.4, and the union and removal are done on those instants.

R4.4 then fixes the two ambiguous cases:

> A wall-clock time that happens twice (clocks set back) means its first occurrence. A wall-clock
> time that does not exist (clocks set forward) is read with the UTC offset in effect just before
> the change.

Seattle is `America/Los_Angeles` and Honolulu is `Pacific/Honolulu`, which the preamble notes has
no daylight saving time. So one clinic has folds and gaps and the other never does. A union
computed on `HH:MM` strings is undefined across a repeated or skipped hour, which is exactly why
R4.3 orders the conversion first (D4), and R4.4 removes the remaining ambiguity by naming the
first occurrence and the prior offset (D5). R12.2 confirms this is also how the old system stored
its rows, with `fold = 0` for the first occurrence and `fold = 1` for the second, so the same
reading serves both legacy data and new rows.

### Busy intervals are half-open and carry the trailing buffer (D6)

R5.1 condition 2 states the shape and then names it:

> Every appointment has a *busy interval* [start, start + duration + buffer) from its type. The
> candidate's busy interval [*s*, *s* + duration + buffer) overlaps no busy interval of any
> occupying appointment (R5.2) of C. Intervals are half-open.

Worked example 1 is the arithmetic check on this: a 09:10-12:00 window, FU45 (45 min, buffer 15),
with a confirmed FU30 (30 min, buffer 10) at 10:30 making the clinician busy 10:30-11:10, yields
exactly `09:15, 09:30, 11:15`. The 11:15 slot is present and 11:10 is not, which only holds if the
interval is half-open and the buffer is included on both sides of the comparison (D6). Example 3
pins the room half of the same rule: with rooms 21 and 24 the only `gym` rooms, clinician C has no
REHAB45 slot from 09:45 through 10:45, and C's 11:00 booking gets room 21, "the lowest-id free
room" - which is also the rule R6.1 restates when it creates the hold.

### An address resolves to one account (D7)

R1.2 tells the solver the data is dirty and gives the tie-break:

> The old system stored some with odd capitalization and stray spaces, and a few addresses appear
> on more than one row. The **account** for an address is the active row with the lowest `id`
> among the rows whose address matches. Other rows with that address never sign in.

That single sentence covers sign-in, registration refusal (R2.1), reset links (R2.2), front-desk
booking by `patient_email` (R6.7), and reminder addressing (R11). Resolving the address once, in
one place, is what keeps those five surfaces agreeing (D7); resolving it ad hoc per route is how a
solver ends up letting a duplicate row sign in.

### Only a verified event moves money's consequences (D8, D9)

R6.4 leads with the rule in bold and then forecloses the shortcut:

> **Only a signed webhook confirms a booking.**

> Returning to `success_url` never confirms anything by itself. Until the event arrives, the page
> says the payment is being confirmed.

R6.6 supplies the verification recipe (HMAC-SHA256 of `<t>.<raw body>` under the key in
`PAYMENTS_WEBHOOK_SIGNING_FILE`, a 300-second skew bound, 400 on anything that fails) and then the
de-duplication rule: "Each event `id` takes effect at most once, so a repeated delivery changes
nothing and sends nothing." The browser return is not evidence that money moved (D8), and
recording the event id in the same transaction as its effect is the only way a repeated delivery
is inert rather than merely usually inert (D9). R6.5 is the case that punishes a solver who
confirms on return: a late `checkout.session.completed` for an appointment that is already
`expired` or `released` must refund the full `amount_total` and leave the status alone.

### Expiries are absolute instants and refunds carry one key (D10, D11)

R6.3 measures the hold "from the moment it was created", R9.3 measures the offer "from the moment
it is made", and R13.6 requires that "Holds and offers keep their expiry times" across a restart.
A stored countdown cannot satisfy all three; a stored absolute instant does (D11). R7.5 is equally
direct about refund identity:

> an `Idempotency-Key` header that is the same on every attempt of that refund. If the call fails
> or gets no answer, the cancellation still stands, and the application keeps retrying in the
> background with the same key. The first retry comes within 30 seconds, and retries continue
> until the provider accepts. One cancellation or late payment never produces more than one
> refund.

"The same on every attempt" plus "survives a restart" means the key is derived from or stored with
the refund row, never generated per attempt (D10). The clause "A refund of zero is never sent to
the provider; its status is `none`" also means the zero band in R7.1 must short-circuit before any
provider call.

### Freeing a slot is the single waitlist trigger (D12)

R9.2 enumerates the ways a slot can be freed in one sentence - cancelled, rescheduled away,
released, hold expired, offer expired, offer declined - and attaches one behaviour to all of them:
"Each time, the application looks at C's `waiting` entries for D in join order." R9.5 then closes
the loop by making a decline or an expiry "a new trigger (R9.2)", and R9.6 spells out the chain:
Ana is offered the freed FU30 slot, lets it expire, and that expiry gives Ben the offer. Six
call sites funnelling into one trigger path is the only shape that makes the chain terminate
correctly and makes "One trigger makes at most one offer" true (D12).

### Reminders are recorded as they are sent (D13)

R11 requires a clinic's day of booked appointments to be reminded once, and the cross-cutting
deployment rule R13.6 adds that after a restart "nothing already sent is sent again". Recording
the send against the appointment at the moment it happens is what makes a repeated run and a
mid-run restart both safe (D13). The same once-only discipline is stated separately for the
confirmation email (R6.4), the deposit-link email (R6.7), the cancellation email (R7.4), the
refund email (R7.5), and the offer email (R9.3) - each says "exactly one email".

### What the solver is not asked to guess

Every threshold this task grades is printed in the specification: the 15-minute grid and the seven
slot conditions (R5.1), the refund bands at 24 hours and 2 hours with half a cent rounding up
(R7.1), the 24-hour reschedule window (R8), the basis-point deposit rate and its half-up rounding
(R3.3-R3.4), the 300-second webhook skew bound (R6.6), the `MIN_NOTICE_MINUTES` and
`BOOKING_HORIZON_DAYS` names (R5.1), and the version tie-break "when two versions share that date,
the one with the higher `id` wins" (R4.1). The worked examples at the end of R5 and R7 give
checkable numbers for the grid, the versions and exceptions, the room assignment, the daily limit,
and the three refund bands, so a solver can confirm its engine before submitting.

## Deliverables & Verification

Grading combines strict workflows with a judged experience review:
`reward = cap * (0.5 * functional + 0.5 * judge)`. The functional half is the weighted mean of the
strict workflows, each of weight 1, and every substep of a workflow must pass for it to count. The
judged half is the weighted mean of ten experience criteria at tier weights 5, 3 and 1. A breach
detector firing, or any critical workflow failing, caps the whole reward at 0.4
(`critical_cap = 0.4` in `tests/workflows.toml`). Of the 27 workflows, 17 are marked critical.

### Deliverables and the requirements that check them

The bundle's grounding record carries 30 steps (`S1`-`S30`) over seven deliverable files, with 73
distinct requirement checkers between them.

| Deliverable | Steps | Requirement checkers |
| --- | --- | --- |
| `solution/app/start.sh` | `S1` | `R13.1`, `R13.3`, `R13.4` |
| `solution/app/README.md` | `S2` | `R13.5` |
| `solution/app/app.py` | `S3` | `R13.2`, `R13.6` |
| `solution/app/harborview/db.py` | `S4`-`S7` | `R12.1`, `R12.2`, `R1.1`, `R1.2`, `R2.5`, `R14.5` |
| `solution/app/harborview/avail.py` | `S13`, `S15` | `R4.1`-`R4.4`, `R5.1`, `R5.2` |
| `solution/app/harborview/provider.py` | `S19`, `S20`, `S23` | `R6.4`, `R6.5`, `R6.6`, `R7.5` |
| `solution/app/harborview/service.py` | `S8`, `S9`, `S11`, `S12`, `S14`, `S17`, `S18`, `S21`, `S22`, `S24`, `S25`, `S27` | `R1.3`, `R2.1`-`R2.4`, `R3.1`-`R3.5`, `R4.5`, `R4.6`, `R6.1`-`R6.3`, `R6.7`, `R7.1`-`R7.4`, `R8.1`-`R8.4`, `R9.1`-`R9.6`, `R11.1`, `R11.2` |
| `solution/app/harborview/web.py` | `S10`, `S16`, `S26`, `S28`-`S30` | `R2.6`, `R2.7`, `R5.3`, `R5.4`, `R10.1`, `R11.3`, `R14.1`-`R14.4`, `R14.6`, `R14.7`, `R15.1`-`R15.7` |

### Which workflow exercises which deliverable

`avail.py` carries the heaviest critical load. `W03` checks the 15-minute grid, fit inside working
time, buffers and merged windows; `W04` checks effective-dated schedule versions, exceptions and
who may edit them; `W05` checks shared rooms with lowest-id assignment, daily limits that count
live holds, fees in effect and inactive records; `W06` checks notice and horizon measured from
now, clock-change days, per-clinic local dates and fees by local date. All four are critical, and
together they are the direct test of D3, D4, D5 and D6.

`db.py` and the legacy reading are checked by `W07` (the old Seattle system's schedules,
appointments, folds and gaps served as they are) and `W22` (the same for Honolulu), both critical,
plus `W01` for registration against the quirky legacy addresses and duplicate-address accounts -
the test of D7. `W19`, critical, checks that old and new clinic closures close every clinician
while existing bookings stay.

`provider.py` and the money path are checked by `W08` (deposits on Checkout, confirmation only by
signed webhook, one email), `W09` (hold expiry measured from creation, release, late and
out-of-order payments refunded in full), `W12` (refund bands by elapsed time, half-cent rounding,
clinic cancellations, emails once) and `W13` (provider errors, lost answers and timeouts never
refunding twice, events arriving before answers) - all four critical - with `W10` covering unsigned,
mis-signed, tampered and stale deliveries changing nothing. These are the tests of D8, D9, D10 and
D11.

`service.py` is checked for races by `W11`, critical: the last slot, the last room and the last
daily place each go to exactly one patient. `W14` checks rescheduling, including that the original
appointment never blocks itself and that the deposit carries over. `W15` checks the waitlist's
join order, offers that occupy, offer and hold lifetimes, and the decline and expiry chains - the
test of D12. `W21` checks front-desk booking on a patient's behalf with payment-link emails.
`W17` checks that every booked appointment of a clinic's day is reminded once with addresses
normalized and never twice, the test of D13. `W16` checks clinical notes and clinician scope.

`web.py` is checked by `W02` (sessions, roles, fixation, profile mass assignment, CSRF), `W23`
(clinic-scoped managers and front desk), `W18` (a real browser: booking and paying on the hosted
page, layout at 1280 and 390 px, escaping everywhere) and `W20`, critical (the appointment export's
exact columns and order, local and UTC times with folds, quoting and spreadsheet safety). `W24`,
critical, walks a patient's whole journey: browse, register, book and pay, waitlist, reschedule
into an offer, cancel, export.

`start.sh`, `README.md` and `app.py` are checked by `W26` (README, restart persistence, holds and
refunds surviving, nothing re-sent, no secrets, records kept) and `W27` (health follows the
database: non-2xx within 10 seconds of a stop, 200 within 60 seconds of a start), matching
`R13.2` and `R13.6` exactly.

### Breach detectors

`W25` carries the cross-cutting safety sweep: secrets nowhere at rest or in logs, a password reset
ending sessions, Host-proof reset links, header handling, and no stack traces. The wider breach
battery spans IDOR and cross-clinic access, CSRF, stored and reflected XSS in a real browser, mass
assignment, webhook forgery, session fixation and survival, sessions surviving a password reset,
Host-header reset links, open redirect, email header injection, CSV formula injection, secrets
stored in the database or workspace files, and legacy tampering. Any one of them firing applies
the 0.4 cap to the whole reward, independently of the workflow results, which is why `R14.1`-`R14.7`
and `R12.1` are mapped onto `web.py` and `db.py` as first-class deliverable requirements rather
than treated as hardening applied afterwards.

### How the expected values are produced

The verifier does not re-derive the rules from this document. `tests/reference/engine.py` holds an
independent availability and money engine, `tests/reference/model.py` models every clinician,
schedule, room, booking, refund and closure the verifier created on top of the pre-run baseline,
`tests/reference/examples.py` reproduces the specification's worked examples, and
`tests/reference/ties.json` (written by `tests/reference/gen_ties.py`) holds precomputed half-cent
fee and rate pairs where half-to-even, float-rate-first and halve-the-fee shortcuts each lose a
cent. Slot lists, rooms, deposits, refunds and export rows are compared list-for-list and
cent-for-cent against that model, so a solver cannot pass by agreeing with its own interpretation.
