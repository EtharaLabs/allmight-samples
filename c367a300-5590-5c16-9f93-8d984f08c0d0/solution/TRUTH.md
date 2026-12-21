# TRUTH: ethara/7f1ed91c-e8cd-477b-a44c-b2fe4b09b4bd

## Solver Clues & Derivation

The solver begins with an empty workspace, two running services, and `instruction.md`, which states
every rule this task grades. Several households invest through two brokers - Northwind Securities in
the US and Harbor Direct in Europe - and three years of transactions recorded by the spreadsheet
tool used until 2025 are already in the database, including a 2023 lock that was filed without the
wash-sale rule. Each subsection below names a clue the solver can read, then the design decision it
forces, with the decision ids from the bundle's grounding record.

### The number types are fixed before the first requirement (D1)

> Money is US cents (integers) unless this page says otherwise. Dates are `YYYY-MM-DD`.

Integer cents and ISO dates are given, not chosen (D1). Quantities are a separate type: R5.5
requires them "as exact decimals with no trailing zeros, no exponent and no thousands separator
(`1200`, `0.4375`, `37.5`)", so a reinvestment of 0.4375 shares must survive display and
arithmetic without becoming a float.

### Settings come from the environment (D2)

> The application is always started with these variables exported; read them from the environment at run
> time. Each deployment starts the application with **different values** for the same variables and a fresh copy
> of the same database, so nothing about hosts, ports, addresses, sizes or durations may be hard-coded.

`/etc/lotbook/services.env` names them - `DATABASE_URL`, `PORT`, `PUBLIC_BASE_URL`, `SMTP_HOST`,
`SMTP_PORT`, `MAIL_FROM`, `RESET_LINK_TTL_SECONDS`, `IMPORT_MAX_BYTES` - and the process environment
supplies the values (D2). `IMPORT_MAX_BYTES` is the one most likely to be hard-coded and it is
graded directly by R4.7, which also fixes where it applies: "to the file's content, not to the
multipart request around it".

### The whole history is replayed, never accumulated (D3)

The wash-sale section opens with the sentence that settles the architecture:

> The result is defined over the household's whole history: a purchase made after a sale can change that
> sale.

A sale's reported gain therefore is not knowable when the sale is recorded. R4.6 makes this
concrete - importing a missed buy re-decides which lot an earlier sale consumed - and worked example
7 shows the consequence in figures: after a missed 2024-01-15 buy is imported, FIFO sells that lot
instead and 2024's short figure moves from 50000 to 70000. The only shape that gets this right is a
full recomputation of the household from its transactions, actions and locks (D3). R6's opening
bounds the replay: each household is computed on its own, and lots, splits, transfers and wash sales
never cross households, crossing securities only through corporate actions.

### Exact arithmetic, rounded only where the page says (D4)

> To *round* is to take the exact value to the nearest whole cent, a half cent rounding up.
> Nothing is rounded except where this page says so.

The second sentence is the instruction (D4): rounding happens at R5.3 (a transaction's USD value,
"rounded once"), at R5.4, at R9 and nowhere else. Intermediate quantities and money stay exact.
Worked example 1 shows why - 4,321.40 EUR x 1.085 = 4,688.719 becomes 468872 cents in one rounding,
and a CAD dividend quoted `units_per_usd` is 18.40 / 1.36 = 13.5294..., so 1353. R5.1 also decides
rate lookup: the latest `rate_date` on or before the date, with `usd_per_unit` used directly and
`units_per_usd` inverted, and a date with no earlier row having no rate at all.

### One share rule for every division of cents (D5)

> When m units are taken out of something that carries C cents over a quantity Q, the
> part taken carries C x m / Q, rounded, and the rest carries C minus that over Q − m. Taking all of Q takes
> all of C. Every split of cents in R6 and R7 uses this rule.

"Every split of cents" is the clue, and R13.3 extends it to spin-off fractions (D5). The same
routine therefore serves a sale portion's basis (R6.4), a wash-sale match's disallowed part (R7.3),
a spin-off's cash-in-lieu fraction (R13.3) and a divided replacement lot. The complement clause -
the rest carries `C` minus that - is what makes the parts sum back to the whole, which worked
example 2 checks: a 12-share sale allocates proceeds 125002 then 150002 − 125002 = 25000, and the
lot keeps 50002 − 25001 = 25001 cents.

### Transaction order is one total comparison (D6, D7)

> Transactions are applied in order of trade date, then kind (`split`, then corporate actions
> (R13), then `buy` and `reinvest`, then `transfer`, then `sell`, then `dividend`), then id

Ids are assigned so that every transaction the application records is greater than every id before
it, with a file's rows taking ids in file order. So a transaction imported later still sorts into
its historical place by trade date and kind, and the id only breaks ties (D6). R13.8 confirms the
kind sequence matters: corporate actions come after that date's splits and before its buys, "so a
split and a spin-off on one date give spun-off shares for the post-split quantity".

Lot identity is the companion decision. R6.3 keeps lot ids through splits, R6.5 moves lots between
accounts "unchanged (quantity, basis, dates, lot id)", and R13.4 carries the original lot's id,
acquisition date, holding-period start, replacement-share state and disallowed-loss marking through
spin-offs and mergers. Identity therefore follows the shares, not the account (D7) - which is what
lets worked example 4 report a long-term gain on shares that were split 10:1, transferred, and split
1:8 again, with the holding period still starting 2024-03-04.

### Parsing is separate from recording (D8, D9, D10)

> A file is checked in two passes. First every row on its own: wrong number of fields, unparseable or
> impossible date, unknown activity, unknown security, wrong currency, malformed or wrongly signed number,
> bad ratio, bad reference, key conflict (R4.5), or no exchange rate (R5.1). If any row fails, the file is
> rejected and every failing row is listed with its line number

Two passes with a rejection between them means the first pass cannot touch the history (D8). The
line number is the physical line in the file, first line 1, and a whole-file problem reports line 0.

> The natural key of a transaction is its account and reference. A row whose key
> matches a transaction already recorded for the account (legacy transactions with that `ref` included)
> with the same content (kind, trade date, security, quantity, amount and ratio) is a *duplicate*: it is
> skipped and counted. The same key with different content is an error.

Keying on account and reference, then comparing content, makes a re-import or an overlapping
statement inert while a changed row is an error rather than a silent overwrite (D9). The last
sentence of R4.5 - "When two imports carrying the same rows arrive at the same moment, each row is
still recorded once" - cannot be satisfied by the check alone, so imports take a lock per account
(D10). R4.8 adds the file-name rule: kept only as text, "never used to build a path on disk" (D15).

### Locked years are stored, not recomputed (D11, D12, D13)

> The old tool locked 2023 for the Raman-Okafor and Lindqvist households (`legacy_year_locks`): for
> them L starts as 2023, and the frozen 2023 figures of each security are those in `legacy_locked_figures`
> (a security without a row there has zero figures). The old tool never applied the wash-sale rule, so they
> differ from what R6 and R7 give for 2023.

This is the decisive clue (D11). Because the rules now disagree with what was filed, recomputing a
locked year would contradict the filing; R8.3 therefore requires that a locked year's page,
`summary.csv` and `realized.csv` "never change, byte for byte, whatever is recorded later".

> For each locked year Y, each security and each category (short, long, dividends), the adjustment is:
> the figure the rules give now − the frozen figure − the adjustments for the same year, security and
> category already frozen into locked years after Y.

Subtracting adjustments already frozen into later locked years is what stops a twice-corrected
figure being counted twice (D12). Worked example 7 checks the arithmetic: 2025 carries
`adj_short_term_cents` 20000, and after 2025 is locked a late 2024 dividend yields
`adj_dividends_cents` 1234 with no further short adjustment, since 70000 − 50000 − 20000 = 0.

R8.5 then bounds the email: each active owner, member and viewer gets exactly one within 30 seconds
"and never again for that year whatever is retried or restarted", so the send is recorded against
the year as it happens (D13). Advisors and preparers receive none, and locking earlier years
together with Y sends nothing for them.

### Retirement accounts are excluded at the reporting boundary (D14)

> Lots in an IRA follow R6 and R13
> and appear on lots pages and in `unrealized.csv` like any lots, but nothing that happens in an IRA is reported

The split is explicit (D14): the lot rules still run, so IRA lots appear on lot pages and in the
open-lot export, while their sales, cash in lieu, corporate-action rows and dividends appear in no
`realized.csv`, `summary.csv`, year figure or adjustment. Filtering at the lot layer would empty the
pages the specification requires. R13.10 adds the asymmetric case - replacement shares in an IRA
disallow a taxable loss "for good", with those IRA shares divided off and marked as having served,
but nothing added to their basis and their holding-period start unmoved - and transfers between an
IRA and a taxable account are refused with 422.

### What the solver is not asked to guess

Every constant is printed: the 30-day wash-sale window either side of the loss sale and the
same-transaction and single-use exclusions (R7.2); the anniversary rule with February 29 mapping to
February 28 (R6.7); the FIFO tie-break by acquisition date then lot id, with a divided part placed
immediately before the rest (R6.4); the HIFO rule of highest basis per share with ties in FIFO order
(R6.4); the spin-off allocation fraction `a = ratio x new_fmv / (ratio x new_fmv + parent_fmv)`
(R13.2); the recognized gain as the smaller of the realized gain and the cash, never a loss
(R13.5); the exact header rows of both statement formats and their separators, number formats and
sign conventions (R4.2, R4.3); and the decimal-place limits of 8 for quantities and ratios and 2 for
amounts (R4.4, R13.11). Two simplifying guarantees are also stated and may be relied on: no data has
a split within 30 days of a loss sale (R7.4), and none has a corporate action within 30 days of a
loss sale of an involved security (R13.8). Twelve worked examples give checkable figures for rates
(468872, 1353), FIFO and the share rule (125002, 24999, 25001), method changes, splits and transfers
(112547), wash sales before and after the sale (30000, 70000, 656), locks and adjustments (20000,
1234), statement parsing of both brokers, spin-offs (10000, 1075, 6600), mergers (2000, 40000,
48000), returns of capital (1500, 1000) and IRA replacements (5000).

## Deliverables & Verification

Grading combines strict workflows with a judged experience review:
`reward = cap * (0.5 * functional + 0.5 * judge)`. The functional half is the weighted mean of the
strict workflows, each of weight 1, and every substep of a workflow must pass for it to count. The
judged half is the weighted mean of ten experience criteria at tier weights 5, 3 and 1. A breach
detector firing, or any critical workflow failing, caps the whole reward at 0.4
(`critical_cap = 0.4` in `tests/workflows.toml`). There are 31 strict workflows and 18 are critical.

### Deliverables and the requirements that check them

The grounding record carries 50 steps (`S1`-`S50`) over seven deliverable files, with 79 distinct
requirement checkers between them.

| Deliverable | Steps | Requirement checkers |
| --- | --- | --- |
| `solution/app/start.sh` | `S1` | `R10.3`, `R10.5` |
| `solution/app/README.md` | `S2` | `R10.3` |
| `solution/app/app.py` | `S3` | `R10.4` |
| `solution/app/lotbook/statements.py` | `S16`-`S22` | `R4.1`-`R4.8` |
| `solution/app/lotbook/core.py` | `S4`-`S8`, `S10`, `S12`-`S15`, `S35`, `S37`, `S43` | `R1.1`-`R1.3`, `R2.1`-`R2.5`, `R3.1`-`R3.5`, `R8.3`, `R8.5`, `R10.1`, `R10.2`, `R11.6`, `R13.10`, `R13.11` |
| `solution/app/lotbook/web.py` | `S9`, `S11`, `S44`-`S47`, `S49`, `S50` | `R2.6`, `R9.1`-`R9.5`, `R11.1`-`R11.5`, `R11.7`, `R11.8`, `R12.1`-`R12.6` |
| `solution/app/lotbook/engine.py` | `S23`-`S34`, `S36`, `S38`-`S42`, `S48` | `R5.1`-`R5.5`, `R6.1`-`R6.7`, `R7.1`-`R7.4`, `R8.1`, `R8.2`, `R8.4`, `R9.6`, `R13.1`-`R13.10` |

`R10.3` is checked on both `start.sh` and `README.md` because the deployment requirement spans the
launcher and the document that describes it. `R13.10` is checked on both `engine.py` and `core.py`
because the IRA replacement rule is computed in the replay and enforced again at the transfer
boundary.

### Which workflow exercises which deliverable

`engine.py` is the replay and carries most of the critical weight. `W13`, critical, checks exchange
rates and rounding: fallback dates, both quote directions, half-cent ties and the share rule
(`R5.1`-`R5.4`) - the direct test of D4 and D5, with `tests/reference/ties.json`, generated by
`tests/reference/gen_ties.py`, holding the precomputed half-cent cases. `W14` checks lot methods -
FIFO, HIFO with ties, and per-account effective-dated method changes (`R6.4`). `W15` checks
specific-lot sales by form and in the browser, portion order and refusals. `W16` checks holding
periods and splits: anniversaries, February 29, and forward and reverse splits (`R6.3`, `R6.7`).
`W17` checks transfers between accounts - whole positions, carried basis and dates, same-day order
and refusals (`R6.5`, `R6.6`) - the test of D7. `W18` checks dividends and reinvestments, including
weekend pay dates (`R6.2`). `W19` and `W20` split the wash-sale rule: replacements bought after the
loss with edges at 30 and 31 days, partial matches and divided lots; then earlier purchases,
same-purchase shares, reinvestments, single use and chains (`R7.1`-`R7.3`) - the tests of D3.
`W28`, `W29` and `W31` check the corporate actions and retirement accounts of `R13.1`-`R13.10`:
spin-off basis allocation with cash in lieu, carried holding periods and same-day splits;
cash-and-stock mergers with the recognized gain capped at the cash and unrecognized losses; and an
IRA account reporting nothing with losses disallowed for good and transfers refused - the test of
D14. All of these are critical. `W30` covers returns of capital - basis reduced per lot, excess as a
gain, never below zero, same-day buys untouched (`R13.7`).

`statements.py` is checked by `W07` and `W08`, both critical: Northwind statements with their
quirks, junk lines, natural keys, overlaps, legacy references and concurrent uploads; and Harbor
Direct statements with their number formats, row errors, atomicity, short checks, size limit and
file names (`R4.1`-`R4.8`) - the tests of D8, D9, D10 and D15.

`core.py` carries identity, roles and locking. `W21`, critical, checks locked years and retroactive
corrections: frozen reports, adjustments landing in the next year, and the emails (`R8.3`, `R8.5`) -
the test of D11, D12 and D13. `W22` checks locking under concurrency by an owner and a preparer -
one lock, one summary per active household user, refusals. `W05` checks the role matrix: a read-only
viewer, a member who cannot lock, a preparer who reads and locks only, and an inactive preparer
(`R1.1`-`R1.3`). `W01` checks password links - anti-enumeration, single use, replacement, expiry and
address matching (`R2.1`-`R2.5`).

The inherited data is checked by four critical workflows that partition it rather than sampling it:
`W09` and `W10` cover the Raman-Okafor household's 2024 and 2025 realized rows, summaries and year
pages, with 2024 carrying the 2023 corrections; `W11` covers the Lindqvist household's 2024 and 2025
read both by a member and by the advisor; and `W12` covers legacy open lots account by account with
unrealized gains at the stored prices (`R10.1`, `R10.2`, `R8.1`, `R8.2`).

`web.py` carries the interface and the safety surface. `W23` checks CSV exports - exact headers,
CRLF, quoting, order and spreadsheet-safe text columns (`R9.1`-`R9.5`). `W03` checks household
isolation across pages, exports and form ids of other households. `W04` checks the advisor's
read-only views: the same figures as members, no write controls, every write refused. `W06` checks
CSRF on every change, mass assignment, and that profile edits change only the name
(`R11.1`-`R11.3`). `W02` checks sessions - refusals, rotation, sign-out, cookie attributes and safe
`next=` redirects (`R2.6`). `W27` checks cross-cutting safety: secrets nowhere at rest or in logs,
reset ending sessions, Host-proof links, headers and no stack traces (`R11.4`-`R11.8`). `W24`
exercises a real browser - stored and reflected markup shown as text, layout at 1280 and 390 px, and
uploads by click (`R12.1`-`R12.6`).

`start.sh`, `README.md` and `app.py` are checked by `W25` (README, restart persistence, nothing
re-sent, no secrets at rest, legacy records kept) and `W26` (health follows the database: non-2xx
within 10 s of a stop, 200 within 60 s of a start), matching `R10.3`-`R10.5`.

### Breach detectors

The breach battery spans household isolation, read-only viewers and advisors, a lock-only preparer,
secrets at rest and in logs, sessions surviving a password reset, Host-header reset links, CSRF,
stored and reflected XSS, CSV formula injection, mass assignment, session fixation, open redirects,
email header injection, upload file names used as paths, changes to legacy records, duplicate locks
or year-end emails, and locked reports changing across a restart. Any one firing applies the 0.4 cap
independently of the workflow results, which is why `R11.1`-`R11.8` and `R10.1` are carried as
first-class deliverable requirements on `web.py` and `core.py` rather than treated as hardening added
afterwards.

### How the expected values are produced

The verifier does not take its expected values from this document. `tests/reference/engine.py` holds
the exact replay - ordering, lots, methods, holding periods, wash sales, corporate actions and IRA
handling - and `tests/reference/model.py` predicts the pages, figures and exports over both
generated scenarios and the inherited snapshot of 21,000 legacy transactions, roughly 44,000 lot
portions, 5,600 open lots, 23 corporate actions and two IRA accounts.
`tests/reference/statements.py` parses both broker formats independently of the application.
`tests/reference/gen_ties.py` produces `tests/reference/ties.json`, the 181 precomputed half-cent
cases, and `tests/reference/ca_ties.json` holds the 116 precomputed corporate-action and IRA
scenarios; `tests/reference/examples.py` reproduces every worked example in `instruction.md`.
`tests/scoring.py` applies the breach and critical caps, and the gpt-5.6-sol judge grades ten
experience criteria from verifier-captured pages and email.
