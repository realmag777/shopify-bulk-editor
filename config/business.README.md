# config/business.json — the service owner's settings

Rostislav edits this file himself, without changing code (AUTOPILOT §4). Everything here is about money and the behaviour of the service, not about how the code is built.

- **There are no secrets here and there never will be.** Keys and passwords go only in `.env`.
- **The file lives in the repository** (`config/business.json`) — it is edited through git, like any other file of the project.
- **The file is validated at startup** — by web and by the worker. An error in a value, a missing or unknown key (a typo) — the service does not start and says which key and what is wrong. This is better than quietly running on a wrong price or number of points.
- **After an edit, restart web and the worker:** the file is read only at startup.
- The mark **"temporary, Rostislav decides"** — the value is set by default until you decide; the choice by default is the safest for money (fewer points).
- **A switch has only the needed options** (the Director's remark C-3, you approved it on 16.10). These are:
  - the safe default;
  - the one recommended by the engineer and the Revizor;
  - the one you have already decided.
- The rest is not built. If the safe and the recommended one coincide, there is no key — the rule is in the code and in DECISIONS (I-152). An unbuilt option is marked in QUESTIONS-ROSS as "not built; choose it and I will add it". An old key in the file — refusal to start, with a reference to the question.
- Keys that no longer exist:
  - `trial.on_resume` — always "the remainder of the trial", Q-070;
  - `leave_to_free.on_trial_cancel` — a cancellation during the trial is always cut, Q-068;
  - `free_cycle.spent_counts` — everything spent since the start of the Free month counts as spent in it, on any plan; Q-068 (a);
  - `plan_check.direct_on_bulk_confirm` — when a bulk operation is confirmed, the shop's plan is always asked from Shopify directly; D-124 item 3, Q-065 (R-52).

## The main switch — `billing` (D-129)

| key | what it means | now |
|---|---|---|
| `billing.enabled` | plans and points at all. `false` — the open edition: everything is free and unlimited, points are not spent or reserved, the plan is not asked from Shopify (neither directly, nor by the Partner API feed, nor by the daily sweep), the interface says nothing about points. `true` — everything below in this file works as at stage 7 | `false` |

The code of plans and points is not deleted: every place where the switch bypasses it is marked in the code with the comment `BILLING - off in the open edition (D-129)`. The tests check plans with billing on — on their own copy of this file (`tests/helpers/global-setup.js`, the variable `SBE_TEST_BUSINESS_FILE`).

## Plans — `plans`

| key | what it means | now |
|---|---|---|
| `plans.default` | the plan of a shop that has no subscription in Shopify | `free` |
| `plans.handles.<handle>` | the plan by its `handle` in Shopify — the one you set for the plan in the Partner Dashboard. Mintwort learns a shop's plan from the `handle` from the Partner API (S-90, D-090 item 5) | `free`, `paid` — **temporary**: the real `handle`s will appear when you create the plans (Q-064). **Then rename the keys here the same way as in the Partner Dashboard** — otherwise a paying shop will get the points of Free |
| `….points` | points per month on this plan | Free — 500, Paid — 5,000 (D-124 item 1, foundations §3.2) |
| `….tools` | which tools are open: `"*"` — all except lab ones; or a list of core tool ids. A lab tool in the list is an error: it is open on all plans once the shop has enabled it | `"*"` for both (D-124 item 4) |
| `….price_note` | the price for reference; the real price lives in Shopify (foundations §3.2). Whether to show it to the merchant in the interface will be decided at step 5 of stage 7: AUTOPILOT §4 says "for reference and the interface", while the plan selection page is shown by Shopify — the discrepancy is recorded (R-37) | `$0`; `$17.77/month or $177/year` |

A shop with a plan whose `handle` is not here is counted on the default plan, and the log gets a warning: it means a plan was created in the Partner Dashboard but not entered here.

## Trial — `trial` (Q-066)

| key | what it means | now |
|---|---|---|
| `trial.own_cycle` | the trial is its own points cycle (`true`: points at the start of the trial and again at the start of the first paid cycle) or the trial and the first paid cycle are one cycle (`false`) | `false` — **temporary, Rostislav decides** |
| `trial.points` | how many points on the trial; `null` — as on the plan | `null` — **temporary, Rostislav decides** |

A trial of the same plan has resumed (reinstall, renewal) — the remainder of the trial's points: granted minus spent (Q-070). There is no key (C-3).

## Leaving for Free in the middle of a paid cycle — `leave_to_free` (Q-068, Q-069)

A cancellation during the trial is always a cut: the remainder down to the points of Free minus what was spent and held in the Free month. Spent — everything spent since the start of the Free month on any plan. There are no keys (C-3).

| key | what it means | now |
|---|---|---|
| `leave_to_free.on_paid_end_early` | removing the app on a paid plan: `cut` — a cut, as above; `keep_until_cycle_end` — the remainder until the end of the paid cycle, then a cut (recommendation of the Revizor and the engineer) | `cut` — **temporary, Rostislav decides** |
| `leave_to_free.on_paid_cycle_end` | the paid plan ended by itself while the Free month is still running (Q-069): `fresh` — the points of Free at once (recommendation); `cut` — as in the cut above | `cut` — **temporary, Rostislav decides** |

## The rest

| key | what it means | now |
|---|---|---|
| `low_points_warning_percent` | at what remainder (as a percentage of the cycle's points) to show the red banner "N points left, renewed DD.MM" | 10 (D-124 item 5) |
| `plan_check.copy_max_age_minutes` | a copy of the plan older than this — when the app is opened, ask Shopify again | 60 (D-124 item 3) |
| `plan_check.feed_interval_seconds` | how often to read the Partner API event feed for the whole app | 60 — **temporary, Rostislav decides** (Q-065) |
| `plan_check.direct_on_cell_edit` | before a cell edit — a direct request for the shop's plan (D-124 item 3 verbatim). Careful: the Partner API allows 4 requests per second for the whole app | `false` — **temporary, Rostislav decides** (Q-065) |
| `overdraft.enabled` | overdraft above the plan (buying extra points) is on | `false` — **not built** (D-124 item 7); the file will not accept `true` |
| `overdraft.price_per_1000_points` | the price per 1,000 points of overdraft — Rostislav decides | `null`; the file will not accept another value for now |
| `overdraft.default_monthly_cap` | the default monthly cap on overdraft | 0 |
| `lab.exit_notice_days` | how many days ahead to warn that a tool is leaving the lab | 10 (minimum — foundations §1.5 item 5) |
