<p align="center"><img src="images/hero.svg" alt="allmight" width="720"></p>

# allmight: samples

<p align="center"><b>The allmight samples lane: 5 of 5 Harbor task bundles.</b></p>

<p align="center"><a href="#task-overview"><img src="https://img.shields.io/badge/bundles-5_of_5-845EF7" alt="bundles: 5 of 5"></a> <a href="#task-overview"><img src="https://img.shields.io/badge/sealed-5-845EF7" alt="sealed: 5"></a> <a href="#task-overview"><img src="https://img.shields.io/badge/measured-5_of_5-845EF7" alt="measured: 5 of 5"></a></p>

<p align="center"><sub><a href="#research-paper">Research paper</a> | <a href="#research-problem-statement">Research problem statement</a> | <a href="#research-experimentation-design">Research experimentation design</a> | <a href="#task-overview">Task overview</a> | <a href="#harbor-format-walkthrough">Harbor format walkthrough</a> | <a href="#contact">Contact</a></sub></p>

## Research paper

_Not yet written._

## Research problem statement

_Not yet written._

## Research experimentation design

_Not yet written._

## Task overview

The public sample of this corpus: at most 5 Harbor task bundles, anchors first, then in seal order.

Each bundle is one Harbor task in a directory named by its content-derived uuid5, so the name doubles as an integrity check. This page is rendered from the resident bundles on every reconcile; a value a bundle does not carry reads `absent`, and the page never fills one in.

| Property | Value |
| --- | --- |
| Bundles | 5 of 5 |
| Sealed | 5 of 5 |
| Registrations | starter (5) |
| Audit verdicts | none (5) |
| Harbor schema | 1.4 (5) |

Pass rates are measured by the trials recorded in each bundle, not by a signed pilot, and no tier is claimed.

| Bundle | Model | Trials | Successes | pass@1 | pass@5 |
| --- | --- | --- | --- | --- | --- |
| 428bcba2-13b2-58a4-88b3-11ea80340f54 | gpt-6.1-sol | 1 | 0 | 0.00 | - |
| 54f27d6d-45d7-5a5b-b878-4ff9db362d17 | gpt-6.1-sol | 1 | 0 | 0.00 | - |
| 8187576e-b019-51a4-96fb-01d721d629ca | gpt-6.1-sol | 1 | 0 | 0.00 | - |
| e781335f-9988-563e-a8ed-e0153efae6d4 | gpt-6.1-sol | 1 | 0 | 0.00 | - |
| 3029d588-d8a2-52a4-86bf-5b55d55a2225 | gpt-6.1-sol | 1 | 0 | 0.00 | - |

```mermaid
%%{init: {"theme":"base","themeVariables":{"primaryColor":"#131a33","primaryTextColor":"#e8ecff","primaryBorderColor":"#845EF7","lineColor":"#22d3ee","fontFamily":"monospace"}}}%%
xychart-beta
    x-axis ["gpt-6.1-sol"]
    y-axis "pass@1" 0 --> 1
    bar [0.00]
```

```mermaid
%%{init: {"theme":"base","themeVariables":{"primaryColor":"#131a33","primaryTextColor":"#e8ecff","primaryBorderColor":"#845EF7","lineColor":"#22d3ee","fontFamily":"monospace"}}}%%
xychart-beta
    x-axis ["authorization", "concurrency", "csrf", "email", "postgresql", "web-application", "zero-to-one", "dst", "idempotency", "time-zones"]
    y-axis 0 --> 5
    bar [5, 5, 5, 5, 5, 5, 5, 4, 4, 4]
```

The verdict is the audit outcome recorded at the sealed digest, and `none` means no verdict has landed for that digest yet. Only an authoring run removes a bundle from this lane, so removal waits for the next one.

| uuid | Verdict | Sealed digest | Stream |
| --- | --- | --- | --- |
| 428bcba2-13b2-58a4-88b3-11ea80340f54 | none | `06a33b5b1d9a661788cf4ba21e8eb35f07a8b070ed421d4c7dd4e016c250b4ff` | forge-shivansh-rai-ethara-ai-20261118t102655z-7ed994 |
| 54f27d6d-45d7-5a5b-b878-4ff9db362d17 | none | `3bb786b3bd09ae082e36e67466a9962319874cf1239f9b6f92320329b16b93e7` | forge-shivansh-rai-ethara-ai-20261118t102655z-7ed994 |
| 8187576e-b019-51a4-96fb-01d721d629ca | none | `25326220d46f7fcced6d8bb35564b7a14f05a75364a504233337a412af9779e2` | forge-shivansh-rai-ethara-ai-20261118t102655z-7ed994 |
| e781335f-9988-563e-a8ed-e0153efae6d4 | none | `c8935b457f73acd8a9fe3a1f7bff12e6ef50d33f119b3cff39a9bf0bcf7c7098` | forge-shivansh-rai-ethara-ai-20261118t102655z-7ed994 |
| 3029d588-d8a2-52a4-86bf-5b55d55a2225 | none | `2f3d7102e5a56f41d5d0dd11a5a9b058c138b9bb3b698484ebc8a5babb21040c` | forge-shivansh-rai-ethara-ai-20261120t090003z-267b49 |

| Keyword | Bundles |
| --- | --- |
| authorization | 5 |
| concurrency | 5 |
| csrf | 5 |
| email | 5 |
| postgresql | 5 |
| web-application | 5 |
| zero-to-one | 5 |
| dst | 4 |
| idempotency | 4 |
| time-zones | 4 |
| llm-judge | 3 |
| payments | 3 |
| rewardkit | 3 |
| webhooks | 3 |
| refunds | 2 |
| availability | 1 |
| booking | 1 |
| capital-gains | 1 |
| corporate-actions | 1 |
| csv-import | 1 |
| fefo | 1 |
| fx | 1 |
| held-karp | 1 |
| multi-tenant | 1 |
| overtime | 1 |
| payroll | 1 |
| physiotherapy | 1 |
| pick-path | 1 |
| retirement-accounts | 1 |
| role-based-access | 1 |
| scheduling | 1 |
| stripe | 1 |
| stripe-compatible | 1 |
| tax-lots | 1 |
| tax-reporting | 1 |
| ticketing | 1 |
| waitlist | 1 |
| warehouse | 1 |
| wash-sale | 1 |

| Bundle | Task | Keywords | Registration | Sealed at |
| --- | --- | --- | --- | --- |
| [`428bcba2-13b2-58a4-88b3-11ea80340f54`](428bcba2-13b2-58a4-88b3-11ea80340f54/) | `ethara/dd267972-4223-4439-afe5-095fe11a34f2` | authorization, concurrency, csrf, dst, email, idempotency, llm-judge, overtime, payroll, postgresql, rewardkit, time-zones, web-application, zero-to-one | starter | 2026-11-18T10:27:32Z |
| [`54f27d6d-45d7-5a5b-b878-4ff9db362d17`](54f27d6d-45d7-5a5b-b878-4ff9db362d17/) | `ethara/c5e57df8-355f-4931-8167-b8c9ace8a425` | authorization, concurrency, csrf, dst, email, fefo, held-karp, idempotency, llm-judge, payments, pick-path, postgresql, refunds, rewardkit, stripe, time-zones, warehouse, web-application, webhooks, zero-to-one | starter | 2026-11-18T10:27:34Z |
| [`8187576e-b019-51a4-96fb-01d721d629ca`](8187576e-b019-51a4-96fb-01d721d629ca/) | `ethara/8afcb304-47f7-47d5-9a47-ac3ccadd0ca9` | authorization, availability, booking, concurrency, csrf, dst, email, payments, physiotherapy, postgresql, refunds, scheduling, time-zones, waitlist, web-application, webhooks, zero-to-one | starter | 2026-11-18T10:27:36Z |
| [`e781335f-9988-563e-a8ed-e0153efae6d4`](e781335f-9988-563e-a8ed-e0153efae6d4/) | `ethara/7cce0d38-d0ac-45f8-b277-db41d60db768` | authorization, concurrency, csrf, dst, email, idempotency, llm-judge, multi-tenant, payments, postgresql, rewardkit, stripe-compatible, ticketing, time-zones, web-application, webhooks, zero-to-one | starter | 2026-11-18T10:27:38Z |
| [`3029d588-d8a2-52a4-86bf-5b55d55a2225`](3029d588-d8a2-52a4-86bf-5b55d55a2225/) | `ethara/7f1ed91c-e8cd-477b-a44c-b2fe4b09b4bd` | authorization, capital-gains, concurrency, corporate-actions, csrf, csv-import, email, fx, idempotency, postgresql, retirement-accounts, role-based-access, tax-lots, tax-reporting, wash-sale, web-application, zero-to-one | starter | 2026-11-20T09:00:05Z |

## Harbor format walkthrough

| Entry | Role |
| --- | --- |
| `task.toml` | runner manifest |
| `instruction.md` | objective the agent reads |
| `environment/` | agent sandbox image |
| `tests/` | verifier, hidden from the agent |
| `solution/` | private oracle |
| `README.md` | - |
| `solution/trials/` | recorded trial outputs, hidden from the solver |

```mermaid
%%{init: {"theme":"base","themeVariables":{"primaryColor":"#131a33","primaryTextColor":"#e8ecff","primaryBorderColor":"#845EF7","lineColor":"#22d3ee","fontFamily":"monospace"}}}%%
flowchart LR
    bundle["&lt;uuid&gt;/"]
    bundle --> n0["task.toml<br/>runner manifest"]
    bundle --> n1["instruction.md<br/>objective the agent reads"]
    bundle --> n2["environment/<br/>agent sandbox image"]
    bundle --> n3["tests/<br/>verifier, hidden from the agent"]
    bundle --> n4["solution/<br/>private oracle"]
    bundle --> n5["README.md"]
```

1. `task.toml` declares the schema, the metadata, the agent, and the environment.
2. `instruction.md` is what the agent reads.
3. `environment/` builds the sandbox the agent works in.
4. `tests/` grades the result.
5. `solution/` is the private oracle.
6. Run one bundle with Harbor against its directory: `harbor run -p <bundle> -a <agent> -e docker`.

Each bundle directory is a complete Harbor task: `task.toml` is the runner manifest, `instruction.md` the objective, `environment/` the sandbox image, and `tests/` the verifier. Point a Harbor runner at one bundle directory to reproduce it; `solution/` stays private.

## Contact

[research@ethara.ai](mailto:research@ethara.ai)

Copyright (c) 2026 Green Rider Technology LLP (Ethara AI). All rights reserved.
