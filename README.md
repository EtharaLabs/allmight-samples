<p align="center"><img src="images/hero.svg" alt="allmight" width="720"></p>

# allmight: samples

<p align="center"><b>The allmight samples lane: 5 of 5 Harbor task bundles.</b></p>

<p align="center"><a href="#task-overview"><img src="https://img.shields.io/badge/bundles-5_of_5-845EF7" alt="bundles: 5 of 5"></a> <a href="#task-overview"><img src="https://img.shields.io/badge/sealed-5-845EF7" alt="sealed: 5"></a> <a href="#task-overview"><img src="https://img.shields.io/badge/measured-5_of_5%2C_5_unattested-845EF7" alt="measured: 5 of 5, 5 unattested"></a> <a href="#task-overview"><img src="https://img.shields.io/badge/grandfathered--advisory-1-845EF7" alt="grandfathered-advisory: 1"></a></p>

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
| Registrations | sample (5) |
| Audit verdicts | none (5) |
| Harbor schema | 1.4 (5) |

Pass rates are measured by the trials recorded in each bundle, not by a signed pilot, and no tier is claimed.

A model marked unattested counts trials the bundle held when it was sealed, and no execution attestation binds them.

| Bundle | Model | Trials | Successes | pass@1 | pass@5 |
| --- | --- | --- | --- | --- | --- |
| a7ebbe8d-9704-5963-9d6e-5db98c20ddae | gpt-6.1-sol (unattested) | 1 | 0 | 0.00 | - |
| c367a300-5590-5c16-9f93-8d984f08c0d0 | claude-opus-5 (unattested) | 1 | 0 | 0.00 | - |
| 7e37315d-27b9-57ad-af02-a25f19d7e55f | claude-opus-5 (unattested) | 1 | 0 | 0.00 | - |
| 7f5fde55-edd1-58b4-8238-42bb0ff5031a | claude-opus-5 (unattested) | 1 | 0 | 0.00 | - |
| a2e3c546-4f55-5fe9-8914-6e2cf2dcb050 | claude-opus-5 (unattested) | 1 | 0 | 0.00 | - |

```mermaid
%%{init: {"theme":"base","themeVariables":{"primaryColor":"#131a33","primaryTextColor":"#e8ecff","primaryBorderColor":"#845EF7","lineColor":"#22d3ee","fontFamily":"monospace"}}}%%
xychart-beta
    x-axis ["claude-opus-5 (unattested)", "gpt-6.1-sol (unattested)"]
    y-axis "pass@1" 0 --> 1
    bar [0.00, 0.00]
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
| a7ebbe8d-9704-5963-9d6e-5db98c20ddae | none | `b34efb444a24f8774717f15f37f82f3da6237c7adb2cb69eef4b989cbc93b4c1` | forge-shivansh-rai-ethara-ai-20261129t164314z-538793 |
| c367a300-5590-5c16-9f93-8d984f08c0d0 | none | `a68b8ddac19fbaaf42a0cbbe88fb14965284aa0d17d9cdca3d1391983bbc509e` | forge-shivansh-rai-ethara-ai-20261218t054654z-14979b |
| 7e37315d-27b9-57ad-af02-a25f19d7e55f | none | `5530fc22de12f922f4fbff76aa22e06ccb3d4325fb35e76be0909492b975b8dd` | forge-shivansh-rai-ethara-ai-20261218t054654z-14979b |
| 7f5fde55-edd1-58b4-8238-42bb0ff5031a | none | `d6377052df4a514f81d150bdeb21faf7795888e2fe893e91223094e66985a4d7` | forge-shivansh-rai-ethara-ai-20261218t054654z-14979b |
| a2e3c546-4f55-5fe9-8914-6e2cf2dcb050 | none | `d7f44d79ea4fe13d20d50b27cb0027b381f3120e02024b47eb999401bd581f26` | forge-shivansh-rai-ethara-ai-20261218t054654z-14979b |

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
| [`a7ebbe8d-9704-5963-9d6e-5db98c20ddae`](a7ebbe8d-9704-5963-9d6e-5db98c20ddae/) | `ethara/dd267972-4223-4439-afe5-095fe11a34f2` | authorization, concurrency, csrf, dst, email, idempotency, llm-judge, overtime, payroll, postgresql, rewardkit, time-zones, web-application, zero-to-one | sample | 2026-11-29T16:43:30Z |
| [`c367a300-5590-5c16-9f93-8d984f08c0d0`](c367a300-5590-5c16-9f93-8d984f08c0d0/) | `ethara/7f1ed91c-e8cd-477b-a44c-b2fe4b09b4bd` | authorization, capital-gains, concurrency, corporate-actions, csrf, csv-import, email, fx, idempotency, postgresql, retirement-accounts, role-based-access, tax-lots, tax-reporting, wash-sale, web-application, zero-to-one | sample | 2026-12-21T09:55:22Z |
| [`7e37315d-27b9-57ad-af02-a25f19d7e55f`](7e37315d-27b9-57ad-af02-a25f19d7e55f/) | `ethara/7cce0d38-d0ac-45f8-b277-db41d60db768` | authorization, concurrency, csrf, dst, email, idempotency, llm-judge, multi-tenant, payments, postgresql, rewardkit, stripe-compatible, ticketing, time-zones, web-application, webhooks, zero-to-one | sample | 2026-12-21T09:56:34Z |
| [`7f5fde55-edd1-58b4-8238-42bb0ff5031a`](7f5fde55-edd1-58b4-8238-42bb0ff5031a/) | `ethara/8afcb304-47f7-47d5-9a47-ac3ccadd0ca9` | authorization, availability, booking, concurrency, csrf, dst, email, payments, physiotherapy, postgresql, refunds, scheduling, time-zones, waitlist, web-application, webhooks, zero-to-one | sample | 2026-12-21T09:57:15Z |
| [`a2e3c546-4f55-5fe9-8914-6e2cf2dcb050`](a2e3c546-4f55-5fe9-8914-6e2cf2dcb050/) | `ethara/c5e57df8-355f-4931-8167-b8c9ace8a425` | authorization, concurrency, csrf, dst, email, fefo, held-karp, idempotency, llm-judge, payments, pick-path, postgresql, refunds, rewardkit, stripe, time-zones, warehouse, web-application, webhooks, zero-to-one | sample | 2026-12-21T09:57:38Z |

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
