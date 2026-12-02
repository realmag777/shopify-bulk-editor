# PERF — stage 4, test catalogue and load

Summary of stage 4, final copy, 2026-09-26. Sources of the numbers: S-60…S-64, S-61 (shift), I-098…I-100. Time is UTC.

## Environment and caveats

- **Shop** — dev shop `bulk-editor-rwtej8o7`, Shopify developer plan. Admin GraphQL 2026-07, budget restore rate 100 points/s, bucket about 2,000 (S-60).
- **Machine** — laptop, Windows 10, i7-11390H (3.4 GHz, 8 logical cores). MariaDB 12.3 and Redis 8 run in Docker Desktop; web and worker run on Node 26 on Windows.
- **Two CPU modes — do not mix the numbers:**
  - evening of 25.09 (generation, two full syncs by tick, webhook flood) — **throttling, 5% of nominal** (`% Processor Performance`). It could not be turned off; it went away after a reboot. These numbers are "dev on a throttled machine";
  - night of 25→26.09 (list, full sync by button, 100 edits, lab) — **normal CPU**, 116–119% under load. **Use these for conclusions.**
- **The webhook path in dev** is longer than in prod: Shopify → Cloudflare → `cloudflared` → `shopify app dev` proxy → web. The proxy is single-threaded. In prod it does not exist.

## Result against the PLAN acceptance items

| acceptance item | result |
|---|---|
| Report with numbers for the three measurements | full sync — 37–45 s for 10,035; list — below; 100 edits — 1.45 edits/s after I-100 |
| List at 10,000 — p95 ≤ 300 ms | **21.7 ms** — 7% of the budget (50 passes, n = 900); through the running web with token check — 23.8 ms, 8% |
| Not a single rate-limit error without a retry | throttled 0 in all runs; no 429 from Shopify. One connection drop (`UND_ERR_CONNECT_TIMEOUT`) — passed on retry |
| Event loop while parsing a large export | live 10,035 — maximum 41 ms; lab, 300 MB — maximum 36 ms, memory exactly 158 MB; `stalled` — none |

## 1. Test catalogue

- `scripts/seed-products.js` (I-098): **10,000 products, 24,831 variants**, 30% with 2–10 variants, all drafts with the tags `sbe-test`, `sbe-seed`, `seed-20260925`.
- One bulk `productSet` mutation through JSONL (S-60), 6.0 MB:
  - upload — 1.6 s; mutation — 366 s, 27 products/s on average, up to 34 in the middle;
  - **about 84 points for everything.** 10,000 separate `productSet` calls — about 110,000 points, that is ~18 min of a fully busy budget (S-60);
  - `userErrors` — none.
- **Edit without a webhook:** 7 s…27 min after creation Shopify changes every product once more (`updatedAt`) and sends no `products/update` for it. The mirror learns about it from reconciliation (S-62).

## 2. Full sync — 10,035 products, 24,899 variants

| run | CPU | total | export at Shopify | our part | points | event loop, maximum |
|---|---|---|---|---|---|---|
| tick 17:55, reconciliation → full | 5% | 321 s | — | — | 27 | 177 ms |
| tick 18:55, reconciliation → full | 5% | 263 s | < 33 s | ~229 s | 28 | 227 ms |
| **button, 20:05** | **normal** | **44.5 s** | **~32 s** | **12.5 s** | **28** | **41 ms** |
| button over HTTP, 20:27 | normal | 38.6 s | — | — | 27 | — |
| button over HTTP, 20:28 | normal | 36.6 s | ~34 s | — | 27 | — |

- **On the normal CPU — 36.6–44.5 s, median 38.6.** Requests — 9–10 per run, throttled 0. The `productsCount` count 10,035 = parsed 10,035, EXACT (D-044). Extra rows — 0.
- **Progress on the Diagnostics page.** The acceptance of stage 1 postponed this to stage 4. Checked through the page's API: `POST` and `GET /api/system/sync` over HTTP, with a session token.
  - The page sees `queued` → "export started" → "exported N objects": 0 → 13,868 → 27,919 of 34,934, step ~11 s → `done`.
  - With eyes in a browser — no.
- **The bottleneck is the export itself at Shopify:** ~32 of 44.5 s. Our part — download, parse and write — is 12.5 s for 10,035 products, ~800 products/s.
- Reconciliation → full sync worked through the real path: "changed 10,020 > 250". The last-tick rule (D-084) was confirmed: the second one — at 18:55 because of the edit without a webhook, at 19:55 — none.

## 3. List `/api/products` — 10,035 products

- Measured as in S-45: the real router and the list query, without token check, `measure-list-live.mjs`, 50 passes over 18 kinds of queries.
- **Total: median 12.3 ms, p95 21.7 ms, maximum 73.8 ms.**

| kind | median, ms | p95, ms |
|---|---|---|
| by title, page 1 / 100 / last (201) | 6.0 / 11.1 / 15.2 | 7.2 / 13.9 / 19.6 |
| by modified date, page 1 / 100 | 6.1 / 11.4 | 8.8 / 15.9 |
| by price, page 1 / last | 8.1 / 18.0 | 9.1 / 21.5 |
| 100 rows per page | 6.8 | 9.4 |
| search: common word (1,009 matches) / rare / two words | 9.0 / 18.8 / 18.0 | 13.0 / 22.6 / 22.3 |
| search: part of a word / number / start of SKU / whole SKU / nothing | 9.2 / 19.0 / 21.7 / 20.6 / 16.8 | 13.2 / 22.1 / 25.9 / 26.9 / 18.4 |
| product variants (10) | 3.5 | 4.8 |

- The worst kind — whole SKU, p95 26.9 ms = 9% of the budget. **The `price_min` index is not needed** (D-054): sort by price on the last page — p95 21.5 ms.
- The synthetic mirror of S-45 gave 11.3 / 23.7 / 38.7 — the live one agrees.
- **Through the running web** — the page's path without a tunnel: a token is issued for every request and checked, then the shop, the context, the router (`measure-list-http.mjs`, 50 passes, 12 kinds). **n = 600: median 15.6 ms, p95 23.8, maximum 32.8 — 8% of the budget.** The token check and the web stack add ~2–3 ms.

## 4. Write — 100 edits in a row

`scripts/perf-edits.js` (I-099): the real HTTP API → change journal → queue → worker → Shopify. Variant prices +10%, `sbe-seed` products, author `perf-script`. The `POST /api/changes` response — median 10 ms, p95 13–15: for a person the edit is "accepted" at once, with any queue.

**The measurement found a bottleneck, and it was fixed before stage 5** (D-086, I-100):
- **Before.** One job per batch. A batch holds the shop lock for ~0.74 s, and the second job (concurrency 2) meets it and is postponed by 2 s. An edit took 1.72 s, 57% of it bounce-backs.
- **After.** One job per shop. It writes the shop's open batches from oldest to newest under one lock, a turn is up to 5 s or 10 batches, then the job goes to the end of the queue. Shops go round in a circle: an edit of the second shop waits one turn, not the whole stream of the first. This is checked by a test on a real queue.

| 100 edits in a row | before (S-63) | after (S-64) |
|---|---|---|
| all — `applied` | yes | yes |
| whole run | 172.4 s | **69.2 s** |
| throughput | 0.58 edits/s | **1.45 edits/s** |
| from creation to `applied` — median / p95 / maximum | 65 / 161 / 171 s | **35 / 65 / 68 s** |
| job per batch — median / p95 / maximum | 738 / 2,581 / 3,679 ms | 663 / 850 / 943 ms |

| step, after | median, ms | p95, ms |
|---|---|---|
| read (`nodes` at Shopify) | 198 | 285 |
| mutation (`productVariantsBulkUpdate`) | 442 | 616 |
| mirror | 7 | 9 |
| prepare, journal, hooks, settle | 1–6 | 2–8 |

- **The ceiling of one shop is Shopify's responses:** 1 / 0.663 s = 1.51 edits/s. Got 1.45 — 96%. Further gains only come from fewer requests per edit, for example one mutation for several edits of a product.
- **Budget:** 50 points requested, 16 charged per edit, in all runs. It is not a limit: 100 / 16 ≈ 6 edits/s per shop.
- **How many shops write in parallel.** At the time of the measurement `WRITE_CONCURRENCY` was 2, so two; since 28.09 — 8 and set from the environment (D-087, I-104). The process will sustain far more:
  - CPU — ~23 ms per edit together with its webhook, 3.3% of a core per slot, ~30 slots per core;
  - database — pool 20, a batch holds a connection ~3% of the time;
  - at Shopify each shop has its own budget.
  - Proposal — 8 and set from the environment (S-64). **Done on 28.09** (I-104).
- Retry before an edit — 139 edits, 0.70 edits/s. 10 title edits (`productUpdate`) — the same ~0.75 s per batch and 50 / 16 points.
- **Webhooks of our own edits:** no retries — the response makes it within 5 s. From receipt to write — median 16 ms.

## 5. Webhooks under a flood (evening, CPU at 5%)

- 10,000 `products/create` from generation: Shopify sent up to 11/s.
- Our 200 response did not make it within Shopify's 5 s (S-33) — the `shopify app dev` proxy was at 115% of a core. Hence **5,335 retries of already accepted ones**, in waves after ~8, ~30 and ~60 min. The protection by `X-Shopify-Webhook-Id` let through not a single duplicate.
- The worker (queue `webhook`, concurrency 1) went at 1.6 jobs/s, ~450 ms per job: on a probe with the normal CPU — 26 ms, × 20 = 520. The queue reached 4,714. The full sync by tick made the mirror complete before the queue was cleared. The rest of the jobs are "older" skips.
- At night, on the normal CPU, 110 webhooks of edits — without a single retry.

## 6. Event loop while parsing a large export (I-030)

- Live runs on 10,035: normal CPU — **maximum 41 ms**, p99 32. At 5% — maximum 177 and 227 ms. `stalled` events in the worker log for the day — none.
- **Lab, 300 MB** (`eventloop-lab.mjs`):
  - the real full-sync code reads a synthetic export in the format of a real one — fixture rows with new ids, 311,860 products, 476,965 variants, 788,825 rows. The file is served by a fake Shopify, the write goes to a throwaway database;
  - **199 s**, ~1,566 products/s with variants, count EXACT;
  - **event loop — maximum 36 ms, p99 25** (resolution 20 ms); by the measurement with resolution 10 ms — maximum 24.7, p99 14.1;
  - **memory — peak 158 MB**, as on a 5 MB file (160): parsing is streaming, memory does not depend on the export size.
- The BullMQ job lock lives 30 s and is renewed every 15 s. 15,000 / 36 ≈ 400: a job will not become stalled from parsing even on an export 30 times larger than ours.

## 7. What else was asked to be measured at stage 4

All on throwaway copies of the live shop's tables, the databases deleted.

- **A `changes` journal row** (D-071, item 1, estimate 300 B): 200,000 rows — clones of live price and title edits.
  - Data — 102 B, indexes — 168 B, **total 271 B**.
  - A long title adds its bytes twice — old and new value.
  - An operation on 10,000 products — about 2.7 MB of journal.
- **A bulk operation chunk** (D-071, item 7): 500 products under a lock in ascending id order, one read of active edits, insert of 500 rows, READ COMMITTED.
  - A chunk — **median 14.7 ms, maximum 53.6**.
  - 20 chunks, 10,000 products — **0.4 s**. The D-071 estimate was tens–hundreds of ms and 1–2 s: it came out faster.
  - The operation code does not exist yet (stage 5): the statements named by the design were measured.
- **The picker of forgotten edits** (I-089, IDEAS) on 200,000 batches, 200 of them open — **1.1–1.4 ms** per shop per minute.
  - The index `idx_batches_status (status, created_at)` exists since `tenant/001` — the IDEAS note "no index" was a mistake, corrected.
- **Reconciliation, a full page** — tick 20:55 UTC after 249 price edits.
  - Count: 10 points.
  - A page of 249 products: **442 points requested, 68 charged**, 910 ms; the whole reconciliation — 2.0 s.
  - The requested 442 is exactly the S-37 estimate: 22% of the bucket. The bucket is held by the requested amount, the refund arrives afterwards.
  - A page of 1 product — 52 requested, 18 charged, 1.4 s.

## 8. The `updatedAt` shift after 12 hours (S-61)

Shopify shifts a product's `updatedAt` 12 h after an edit — without a webhook. Only the hourly reconciliation sees the shift, and after a bulk edit these are thousands of "changed" at once. Checked on thousands of products, Shopify's clock with Shopify's clock:

| how it was edited | products | shift after 12 h |
|---|---|---|
| bulk creation, `productSet` in a bulk mutation | 10,000 + 20 probe | **none** |
| title through `productUpdate` (script and Mintwort) | 11 | **all 11**, 12 h + 1…3 s after their edit |
| only a variant price, `productVariantsBulkUpdate` | 349 | **none** |

- **There are no webhooks for the shift:** `webhook_log` for 08:50–09:05 UTC is empty, as it was for the Akappela shift on 25.09.
- **So the morning measurement "full sync after a shift of 10,000" did not happen:** there was no shift. The full sync on 10,035 has been measured five times anyway, section 2.
- **What this means for stage 5:**
  - a bulk price edit — nothing for reconciliation;
  - a bulk title edit — after 12 h one shift per product, reconciliation hands the work to the full sync: ~40 s and ~28 points per 10,000;
  - bulk creation — a second wave of edits in the first ~30 min, which reconciliation also catches (S-62).

## 9. Bottlenecks and proposals — without implementation

Two items are fixed under D-086, the rest are proposals.

1. ~~**Write ran into the 2 s delay on a busy lock**~~ — **fixed (I-100):** one job per shop, turns with a quota, end of the queue. 0.58 → 1.45 edits/s.
   - Of the three options "the shop's job processes its batches in a row" was chosen, with a quota. Why not "wake up when the lock is released" and not "shorter delay" — I-100.
2. ~~**`WRITE_CONCURRENCY` = 2** — two shops write at the same time~~ — **done on 28.09 (D-087, I-104):** 8 by default, `WRITE_CONCURRENCY` from the environment. The process will sustain ~30 slots per core (S-64).
3. **The `webhook` queue with concurrency 1** holds ~38 jobs/s on the normal CPU — 26 ms per job. The generation flood is 11/s, there is headroom, but on a slow machine it runs out (S-62). A candidate for prod — concurrency 2–4; the order of a product's edits is held by the version rule (Q-037). It did not hold deletion: a write running at the same time as the deletion of the same product returned the product to the mirror (Q-039). **Fixed on 28.09** (I-103); the `webhook` concurrency is still 1, raising it is a separate decision (D-087).
4. **An edit without a webhook after bulk creation** gives work to reconciliation: thousands of "changed" → a full sync an hour later, then another one — because of the 15 min margin. This is the price of the missing webhook, not an error. For stage 5: after a bulk operation, expect the same second wave.
5. ~~**The daily count went off by an hour** at a difference of milliseconds~~ — **fixed (I-102):** margin 5 min.
6. **Webhook entry in dev** — the `shopify app dev` proxy. Under the flood it did not make Shopify's 5 s and got 5,335 retries (S-62). In prod there is no proxy, our web answers in milliseconds. This must be remembered for load experiments in dev.
7. **The `sync` queue with concurrency 1 — how many shops it will reconcile per hour.** Added on the evening of 26.09, after the final copy, from the worker log of the day.
   - An hourly reconciliation of a shop — 16 runs: 1.73 s on average. Of this 0.92 s is the token refresh (it is in every reconciliation), 0.81 s is count, page and write. Almost all of it is waiting for Shopify.
   - One slot: 3,600 / 1.73 ≈ 2,080 reconciliations per hour. The tick enqueues the reconciliations of all shops at once, so with 1,000 shops the last one finishes 1,000 × 1.73 ≈ 29 min after the tick.
   - A full sync occupies a slot for ~40 s — that is ~23 reconciliations of other shops.
   - Proposal — the `sync` concurrency as an environment setting, like `WRITE_CONCURRENCY`. Memory: 158 MB is the peak of the whole process during a full sync (section 6), so four at once — no more than ~630 MB, this is the upper bound. **Done on 28.09** (I-104): `SYNC_CONCURRENCY`, default 1.

## 10. Journal at 2 million rows — hot-path queries (stage 5, D-105 item 2, 01.10)

**How it was measured.**
- **Throwaway database `sbe_t_960`:** a copy of the live `sbe_t_1` — 10,035 products, 24,899 variants, journal 108 thousand. On top — a synthetic history:
  - 80 operations on all variants over 90 days: 70 `done`, 6 stopped, 4 "with errors";
  - 4 rollbacks, 10,000 cell edits, 511 discrepancies.
  - In total **2,209,249 journal rows, 593 MB**. Each variant has ~85 history rows — the worst realistic case: an operation on the whole catalogue every day.
- **For comparison — `sbe_t_961`:** a copy of the live one, 108 thousand rows, ~3 history rows per value.
- **Both databases were deleted on 02.10 at 13:07 local** — at the end of the acceptance of stage 5, under D-111. No shop referred to them. To repeat the measurement, build the databases again the same way.
- **The list of queries — from the code of eight paths:** product webhook, write, edit API, preview and drafts, the strip and "Details", history, reconciliation and full sync, product list. About 70 functions of the database layer; the map is in the journal of 01.10.
- **The script** calls the `src/core/db/` functions with real arguments from the database and catches every SQL in knex. For each — EXPLAIN and time, median of 5. This is a measurement by script, not proof that the code works.
- **Separately** — 100,000 packs of cell edits (1,000 per day over 90 days) and 100,000 discrepancies.

**Result.**
- **There is no full scan of the journal on any hot path at 2.2 million.**
  - The only one — `operations.counts` of operation 390 at 108 thousand: there it is 23% of the journal. At 2.2 million the same operation is 1.1%, and the plan is the index `(batch_id, status)`.
  - The time is the same — it depends on the size of the operation.
- **Three queries read the whole history of a value**, and their time grows with its depth (table below).
- **The 90-day retention period (D-073) is not done** — history is never cleaned. Without cleaning, the depth and the time grow without limit — Q-051.

| path | query | 108 thousand | 2.2 million | plan at 2.2 million | what it depends on |
|---|---|---|---|---|---|
| product webhook | the rule: `writtenOf` + `lastOf`, 3 values | 1.6 ms | 3.1 ms | index, ~300 rows | **history depth** |
| product webhook | mirror write, a product with 3 variants | 6.3 ms | 6.9 ms | PRIMARY | — |
| reconciliation, full sync | the rule on 100 products in the window | 14 ms | 55 ms | index, ~30 thousand rows | **history depth** |
| full sync | `writeProducts`, 100 products | 71 ms | 68 ms | — | — |
| strip, every 2.5 s | `operations.counts` of a running operation, 24.9 thousand rows | 71 ms | 58 ms | index `(batch_id, status)` | operation size |
| "Details" | `items`, page 1 / page 400 | 6 / 39 ms | 6 / 46 ms | index | OFFSET |
| preview | 10,035 products | 1.42 s | 1.42 s | — | — |
| confirmation | `dispatch`: rows for 10,035 products | 1.18 s | 1.34 s | indexes | — |
| rollback preview | an operation on 10,000 | 1.43 s | 1.89 s | index, `latestInForce` | **history depth** |
| stop | `discardPending`, 24.8 thousand rows | 1.56 s | 1.12 s | index | — |
| product list | journal overlay on the page | 1.2 ms | 1.1–2.1 ms | index only | history depth, weakly |
| history | 20 operations | 1.4 ms | 2.2 ms; at 100 thousand packs — 2.8 ms | index `(kind, status, id)` | — |
| picker, every minute | `open`, `forgotten`, `runningWithRows` | 1.1 ms | 1.3 ms | indexes | — |
| warning before an operation | `discrepancies.recent` | 1.7 ms | 1.5 ms; 44 thousand discrepancies over 30 days — 61 ms | index `(source, detected_at)` | number of discrepancies over 30 days, `LIMIT 10000` |

**What grows and by how much.**
1. **`discrepancies.lastOf` — the discrepancy rule.** It reads every history row of a value to take the last "our" value and the write time.
   - Webhook: 3 ms.
   - A reconciliation page (250 products) in the window: 2.5 × 55 ≈ 140 ms.
   - A full sync after an operation on the whole catalogue: 101 packs × 55 ms = 5.6 s per run of 46–58 s = 10–12%.
   - Without cleaning, after a year of daily operations — 365 rows per value: 55 × 365 / 85 ≈ 236 ms per pack, 101 × 0.236 ≈ 24 s per run of ~50 s = ~48%.
2. **`operations.latestInForce` — preview and start of a rollback.** The preview of a rollback of an operation on 10,000: 1.43 → 1.89 s (+32%). For comparison, the preview of a bulk edit — 1.42 s at any depth.
3. **`changes.latestForEntities` — journal overlay on the list.** 1–2 ms per page, reads only the index.
4. **Not the journal:**
   - `operations.counts` — depends on the size of the running operation. 58 ms every 2.5 s — 2.3% of a database core for each person who has the page open while the operation runs;
   - `discrepancies.recent` — depends on the number of discrepancies over 30 days, bounded by `LIMIT 10000`.

**What can be done** — Q-051, Rostislav decides:
- cleaning the journal by retention period (D-073) bounds the history depth;
- a lower bound of the history in the rule (`lastOf` with `id >=` the row of the observed operation):
  - on a fresh operation 43.1 → 7.4 ms (×5.8), the rule stops depending on depth;
  - rests on an assumption: for one value Shopify's time grows together with id.

**Not the journal, but the size of the catalogue** — for 10,035 products within the limits of stage 4, section 3:
- `products.list`: COUNT and sort with LIMIT; sort by price — a full scan of `products` with a sort, 5.9 ms;
- `mirror.staleProductIds`: a full scan of `products` once per full sync, 2 ms;
- `mirror.counts` — once a day.

**`sbe_core.webhook_log`** — 40,278 rows since 22.09. Cleaning once an hour — a range by `received_at`; recording the outcome — by the unique `webhook_id`.

## 11. Journal cleaning — 1 million rows under load (stage 5, D-106 item 1, 01.10)

**How it was measured.**
- The database `sbe_t_960` (section 10) and **a retention period of 45 days instead of 90**: ~1 million rows come due.
- The product `cleanJournal` (`core/changes/retention.js`) cleans, with production chunks: 1,000 rows per statement in READ COMMITTED, a 20 ms pause. Without the 20 s budget — to measure everything at once.
- Three streams run at the same time through the same database-layer functions:
  - "webhook" — a write of a product mirror and the discrepancy rule on it, 10 per second;
  - "write turn" — a cell edit, send, outcome, `settle`, 4 per second;
  - "strip" — `active`, `latestOver` and `counts` of an operation on 24.9 thousand rows, once per second.
- Latency — 20 s before cleaning, during, and 10 s after.
- This is a measurement by script, not the real path. The real path is the live check S-78.

**Result.**
- 1,039 batches came due, 1,050,743 rows out of 2,234,151.
- The cleaning took **90.5 s**:
  - 42 operations and rollbacks marked, 997 cell edits deleted entirely, 250 discrepancies;
  - 2,047 statements; time of one — p50 14.4 ms, p95 36.5, p99 100, max 183 ms;
  - speed 11,607 rows/s including pauses: 41 s of pauses + 49.5 s of deleting.
- Errors in the streams 0.

| stream | p50, ms | p95, ms | p99, ms | max, ms |
|---|---|---|---|---|
| webhook: before / during / after | 12.3 / 9.5 / 9.8 | 20.7 / 37.1 / 15.7 | 35.8 / 83 / 56.5 | 46.7 / 199 / 56.5 |
| write turn: before / during / after | 12.8 / 12.2 / 11.8 | 24.2 / 30.9 / 24.5 | 28.8 / 122 / 30.9 | 28.8 / 179 / 30.9 |
| strip: before / during / after | 58.9 / 79.2 / 60.7 | 82 / 110 / 65 | — | 82 / 197 / 65 |

**What this means.**
- **The median of the webhook and of the write did not change.** The tail grew — by one chunk: max 199 ms with the longest chunk of 183 ms. This is by design: a row that falls under a chunk waits one chunk, not the whole cleaning.
- **Write turn:** p95 24.2 → 30.9 ms, +6.7 ms. A mutation in Shopify takes 0.5–2 s, so +6.7 ms is 0.3–1.3% of the write time.
- **Webhook:** p95 20.7 → 37.1 ms, +16.4 ms. Shopify does not call a webhook here, so the comparison is with the rate:
  - 10 webhooks/s — one every 100 ms, and p95 37 ms < 100 ms: the queue does not build up;
  - 10/s × 37 ms = 0.37 s of work per second for one handler of the `webhook` queue — headroom of more than half. (Corrected under D-108: the report of 13:47 said "+7 ms to p95" without the name of the stream — that is the increase of the write turn, not of the webhook.)
- **In prod:**
  - the first cleaning of a shop with a million old rows — no more than 20 s per run, that is ~232 thousand rows (20 s × 11,607). A million will go in ~5 hourly runs;
  - after that — the rows of one day: an operation on 10,000 products gives ~25 thousand rows, ~2.2 s once a day.
