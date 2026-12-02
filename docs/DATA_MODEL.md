# DATA_MODEL — SBE

All tables are InnoDB, `utf8mb4_unicode_ci`. Time is `DATETIME(3)` in UTC. JSON fields use the MariaDB `JSON` type (this is LONGTEXT with a `JSON_VALID` check).

**MariaDB server requirement: the binlog is off, or in ROW or MIXED format, not STATEMENT** (D-072, S-58).
- Edit transactions and mirror writes run in READ COMMITTED (I-092, I-096). InnoDB does not write such a transaction to a STATEMENT-format binlog: every INSERT, UPDATE and DELETE gets `ERROR 1665`.
- Web and the worker check this at start and do not start against such a server (I-093). If the server breaks the requirement, see TROUBLESHOOTING item 30.

Below is the target schema for stages 0–4. Types and indexes may be refined, but every deviation is recorded in DECISIONS.

## 1. Central database `sbe_core`

### shops
| field | type | description |
|---|---|---|
| id | BIGINT UNSIGNED PK AUTO_INCREMENT | internal id; the database name `sbe_t_<id>` comes from it |
| shop_domain | VARCHAR(255) UNIQUE | `xxx.myshopify.com` |
| shopify_shop_id | BIGINT UNSIGNED NULL, index | the shop's number in Shopify — N from `shop { id }` of the Admin API (`gid://shopify/Shop/N`). The Partner API answers about the subscription by it (S-90), and the event feed names the shop by it. Written by the same query as `currency`. After `app/uninstalled` it **stays** (the token is deleted, but a deleted shop still has to be asked about); `shop/redact` zeroes it. Stage 7, step 4b, migration `core/008` (R-106 a, R-119 d) |
| status | ENUM('installing','active','uninstalled','redacted') | |
| auth_state | ENUM('ok','needs_reauth') DEFAULT 'ok' | `needs_reauth` — access to the Admin API is lost and will not recover by itself: refresh was rejected, the refresh token expired, or a repeated 401 after a forced refresh. The worker defers jobs of such a shop (D-033) |
| db_host_key | VARCHAR(32) DEFAULT 'default' | which DB server holds the shop's database |
| db_name | VARCHAR(64) | filled in after provisioning |
| plan | VARCHAR(32) NULL | **not used** (stage 7): the shop's plan is a copy of the subscription in `shop_plans`. The column is only passed into the shop context and is not read anywhere; remove it per D-116: code first, then the migration |
| shopify_plan | VARCHAR(64) NULL | the shop's Shopify plan (for diagnosing limits) |
| currency | VARCHAR(8) NULL | the shop's currency — `Shop.currencyCode` from Shopify, three capital letters (S-46). Written at install, at the start of a full sync, and once a day with the reconciliation count; `NULL` until Shopify has been asked. Shown next to the prices in the product table (D-060) |
| first_installed_at | DATETIME(3) NULL | the very first install — the moment the row was created. Set once and never changed again (D-053, migration `core/003`) |
| installed_at | DATETIME(3) NULL | start of the **current** install — the moment of the transition to `active`. Set at every such transition: at the first activation (a few seconds after `first_installed_at` — token exchange and provisioning lie between them) and at every return after an uninstall (D-053) |
| uninstalled_at | DATETIME(3) NULL | the last app uninstall (`app/uninstalled`). On reinstall it is **kept**: `shop/redact` is decided by comparing it with `installed_at` (D-053) |
| last_id_token_iat | DATETIME(3) NULL | `iat` of the newest verified ID token — when the app was opened. **Shopify's clock**, not ours: compared only with `X-Shopify-Triggered-At` of `app/uninstalled`. Written on open, `/api/system/status`, and only forward. A late uninstall issued before this mark is not applied (Q-025, option 2; D-086, migration `core/004`) |
| revived_at, revived_count | DATETIME(3) NULL, INT DEFAULT 0 | return from `redacted`: when it last happened and how many times in total (D-040, migration `core/002`) |
| updated_at | DATETIME(3) | set by MariaDB (`ON UPDATE CURRENT_TIMESTAMP(3)`) — the DB server's clock; it takes part in no comparison (D-050) |

The three install marks are set by MariaDB — `NOW(3)` in the query itself. The `shop/redact` rule compares `installed_at`, which web writes at activation, with `uninstalled_at`, which the worker writes on `app/uninstalled`. These are different processes, possibly on different servers, and only marks of one clock may be compared (D-050, I-069).

### shop_tokens
| field | type | description |
|---|---|---|
| shop_id | BIGINT UNSIGNED PK, FK shops.id | |
| access_token_enc | VARBINARY(1024) | AES-256-GCM: iv + tag + ciphertext |
| scopes | VARCHAR(512) | granted scopes |
| expires_at | DATETIME(3) **NOT NULL** | expiry of the access token. We always request expiring offline tokens (`expiring: true`); the lifetime comes from `expires_in` of the response, usually an hour (D-033, S-05). Counted from MariaDB's clock — `NOW(3)` plus the lifetime — and compared with the same clock: one process obtains the token, any process checks its freshness (I-069) |
| refresh_token_enc | VARBINARY(1024) **NOT NULL** | AES-256-GCM, same format. Every refresh returns a new refresh token; both values are overwritten (D-033) |
| refresh_token_expires_at | DATETIME(3) **NOT NULL** | expiry of the refresh token, from `refresh_token_expires_in`, usually 90 days. After it a full token exchange is needed (D-033). MariaDB's clock, like `expires_at` |
| created_at, updated_at | DATETIME(3) | |

### db_hosts
| field | type | description |
|---|---|---|
| host_key | VARCHAR(32) PK | key of an additional DB server. `key` is a reserved word in MariaDB, so the column is called `host_key` (D-024) |
| host, port | VARCHAR(255), INT | |
| user_env, pass_env | VARCHAR(64) | NAMES of the environment variables holding the login/password, not the values themselves |

The `default` host is **not stored** in this table: its config is read directly from `.env`, otherwise it would be impossible to connect to `sbe_core` to read the table itself. At start the table is empty (D-023).

### webhook_log
| field | type | description |
|---|---|---|
| id | BIGINT UNSIGNED PK AUTO_INCREMENT | |
| webhook_id | VARCHAR(128) UNIQUE | `X-Shopify-Webhook-Id` — the **deduplication key**. Unique per delivery; a redelivery of the same webhook arrives with the same value (D-032) |
| event_id | VARCHAR(128) NULL, index | `X-Shopify-Event-Id` — links deliveries produced by one merchant action. For diagnostics only, **not** unique (D-032) |
| shop_domain | VARCHAR(255) | |
| topic | VARCHAR(64) | |
| status | ENUM('queued','done','ignored','failed') | |
| compliance_action | VARCHAR(32) NULL, index (`compliance_action`, `received_at`) | trace of a legal requirement: `shop_redact` — redact was performed (D-041), `shop_redact_skipped` — not performed, the shop was reinstalled (D-053). Cleanup does not touch rows with this mark (migration `core/002`) |
| error | TEXT NULL | error text of a failed delivery; for a skipped redact — the note `skipped: shop reinstalled at <time>` (D-053) |
| received_at, processed_at | DATETIME(3) | both set by MariaDB, `NOW(3)`: `received_at` is written by web, `processed_at` by the worker, and the cleanup boundary is computed in the same place, in SQL (I-069, D-050) |

Cleanup: the hourly reconciliation tick deletes records older than 30 days (I-067), **except** rows with `compliance_action` (D-041) and failed deliveries of the three mandatory topics — `shop/redact`, `customers/redact`, `customers/data_request` (D-052). On `shop/redact` all records of the shop are deleted at once, except the row of this very delivery (D-025, D-041); for a reinstalled shop redact is not performed at all (D-053).

### Plans and points — numbers only (stage 7, step 1; D-090 item 8, D-124; `core/005`)

Everything here is numbers and Shopify's facts about the subscription, **without people**: who spent — the history in the shop's database (`points_ledger`). These rows **survive `shop/redact`** (D-090 items 6, 8): a reinstall returns neither the Free month nor the points. A change of the numbers and a history row are one transaction in `src/core/db/points.js` (I-144): `sbe_core` and the shop database are two schemas of one server, one `default` pool. The reserve model — I-143; months — I-141, I-142; trial — I-145.

**Two clocks, and they are not compared** (D-050): Shopify's clock — `trial_ends_at`, `cycle_start_at`, `cycle_end_at`, `paid_cycle_start`, `cursor_at` — only among themselves; the database's clock — `checked_at`, `failed_at`, `free_cycle_started_at`, `paid_anchor_at`, `created_at`, `settled_at`, `started_at`, `first_seen_at`, `polled_at` — `NOW(3)` in the query itself or derived from such a value.

#### shop_plans — copy of the subscription, one row per shop
| field | type | description |
|---|---|---|
| shop_id | BIGINT UNSIGNED PK, FK → shops | |
| handle | VARCHAR(64) NULL | `items[].handle` from `activeSubscription` (S-90, D-090 item 5). `NULL` — no subscription: the default plan from `config/business.json`. Written **only by a Partner API response** — `plan_handle` from the return address is not signed and does not get here (D-125); hence the column name |
| status | ENUM('none','trial','active','frozen') | |
| billing_period | VARCHAR(32) NULL | `ANNUAL` or `EVERY_30_DAYS` (S-90) |
| trial_ends_at, cycle_start_at, cycle_end_at | DATETIME(3) NULL | **Shopify's clock**; during a trial `cycle_*` is `NULL` (S-90) |
| pending_handle | VARCHAR(64) NULL | the plan from the next cycle (`pendingUpdate`) |
| cancel_at_end_of_cycle | TINYINT(1) | |
| frozen, frozen_event_at | TINYINT(1) DEFAULT 0, DATETIME(3) NULL | the subscription is frozen by Shopify. Set and cleared only by the feed (`SUBSCRIPTION_FROZEN` / `_UNFROZEN`) in `occurredAt` order; `frozen_event_at` is Shopify's clock, only against `occurredAt`. A direct response does not touch the mark. While frozen, the default plan applies and new cycles are not accrued (Q-073, option 1). The `frozen` status is no longer written. Stage 7, step 4c, `core/009` (R-108) |
| checked_at, checked_via | DATETIME(3), VARCHAR(16) | when the request that produced the copy was sent (the database's `NOW(3)` **before** the request — `requestMoment`; since stage 7, step 4a, R-56 a), and by which path: `return`, `open`, `daily`, `feed`, `confirm`, `accrual`, `install`. A response is written only if its request is later than the copy's `checked_at`; a failure is marked the same way. "The copy is older than an hour" — by `checked_at` and `NOW(3)` (D-124 item 3) |
| failed_at, failure | DATETIME(3) NULL, VARCHAR(64) NULL | the last failed check — **a code only** (`http_429`, `network`): the body and headers carry the Partner API token. The copy stays the previous one (D-090 item 2); a successful check clears them |

#### shop_points — the shop's numbers, one row per shop (all numbers SIGNED)
| field | type | description |
|---|---|---|
| shop_id | BIGINT UNSIGNED PK, FK → shops | |
| balance, reserved | INT | free points and points held for unfinished spends. The reserve is **subtracted from `balance`** (I-143); `balance + overdraft_allowed` can be spent. `CHECK (balance + overdraft_allowed >= 0)`, `CHECK (reserved >= 0)` |
| overdraft_allowed | INT DEFAULT 0 | permitted overdraft beyond the plan — 0 for now (D-124 item 7) |
| cycle_kind, cycle_key, cycle_handle | | the current cycle: `free`, `trial` or `paid`; the key (as in `point_cycles`); the plan |
| cycle_allotted, spent_in_cycle | INT | the cycle's points and what was spent in it. On Free — the month's ceiling: the Free points plus manual movements in it (I-150); the reserve of the plan that was left may return up to it (R-35, I-148). `spent_in_cycle` on a Free segment after a cut — what was spent in the month (all spends since its start, C-3); on a trial piece and on a paid cycle merged with the trial — what the whole trial spent over all pieces (R-48) |
| carry_key, carry_balance, carry_points, carry_reserve_id | VARCHAR(255) NULL, INT NULL, INT NULL, BIGINT UNSIGNED NULL | what a trial piece remembers about the cycle it left (I-153): its key; the balance then (B*) and the piece's points (T*) — both grow when a reserve opened before the piece is settled; the shop's last reserve then |
| carry_free_index, carry_free_allotted, carry_free_spent | INT NULL | if Free was left — its month, ceiling and what was spent in the month: the reserve of the plan that was left returns into the Free picture up to this ceiling. A new cycle and entering Free zero all `carry_*`; a top-up and a merge keep them; a new piece writes them anew (core/006, core/007; `carry_absorb` I-151 removed) |
| free_cycle_index, free_cycle_started_at | INT, DATETIME(3) | the Free month is calendar-based from `shops.first_installed_at`, at the same time of day in UTC (I-141); it runs on a paid plan too (without accrual, R-36) |
| free_cycle_spent | INT | spent since the start of the Free month on any plan — Q-068 (a). `free_only_spent` ("on Free only", option (b)) was removed in core/007: the option was not built (C-3, I-152) |
| paid_cycle_start, paid_anchor_at, paid_month_index | | paid: the Shopify cycle's `startTime` (Shopify's clock — only "same cycle or a new one"), the anchor `NOW(3)` of the first direct response, and the month within the annual plan (I-142) |
| leave_at, leave_rule | DATETIME(3) NULL, ENUM('cut','fresh') NULL | the scheduled leaving for Free: from which moment (our clock) and how (`enterFree`). Set by a response with no live subscription after a live one, executed by `catchUpWithin` in time order, cleared by any live response. Stage 7, step 4c, `core/009` (R-116; I-158) |

The row appears at install and lazily — before the first read or spend (step 3). With no row, the primitives refuse with the code `no_points`, not "not enough".

#### point_reserves — held points
`shop_id`, `db_generation` (= `shops.revived_count`: after redact and a return, the database is created anew and `batches.id` starts from 1 again — R-22), `ref_kind` (`operation`, `edit`), `ref_id` (the id of the batch or edit in the shop's database — a number, not a person), `points`, `cycle_key` and `free_cycle_index` of its time, `created_at`, `settled_at`, `spent`. Unique `(shop_id, db_generation, ref_kind, ref_id)`; a repeat of an open one with the same points is "already exists", of a closed one or with other points — the refusal `reserve_conflict`. Settlement happens once: what was recorded (`applied`) is spent, no more than was held. The sum of the unclosed ones = `shop_points.reserved`. The remainder after a cycle change is as if the reserve had been settled before it (R-38, I-148…I-151). `free_cycle_index` NULL — the reserve was opened when Free started anew (`fresh`): it counts toward no Free month (core/006).

#### point_cycles — accruals
`(shop_id, cycle_key)` is the primary key: a cycle is accrued **once**. `cycle_kind`, `handle`, `allotted`, `joined_with`, `started_at`. Keys: `free:<k>` (Free month); `free:<k>:cut:<key of the cycle that was left>` and `free:<k>:fresh:<key of the paid cycle>` — a Free segment after leaving a plan: by a cut (Q-068) or anew after the natural end of the paid cycle (Q-069), I-148; `trial:<handle>:<trialEndsAt>:<n>` (a trial piece, n is its number among the pieces of this trial: the same `trialEndsAt` after a cancel is a new piece, I-153); `paid:<startTime>:m<k>`; `<key>:up:<handle>` (a top-up on an upgrade — it does not change the shop's current cycle); `<paid key>:back:<n>` (a return to the same paid cycle after leaving for Free, n is the number of the return; `allotted` is the balance the return set: the plan's points minus what the cycle spent and held; stage 7, step 4b, R-105, R-128 b). `after_trial` (migration `core/008`, R-56 b) — the key of the trial piece that ended before this first paid cycle, both with `join` and with its own cycle: by it a late copy of the same trial does not open a new piece. `allotted = 0` — recorded without accrual: merged with the trial (`joined_with`, Q-066), a Free month that passed on a paid plan (R-36), or a cut segment. The key is up to 255 characters; it holds at most one `handle` (up to 64, `PLAN_HANDLE` in `src/core/points/business.js`; Shopify does not document the length — an assumption until Q-064, R-37).

#### shop_plan_trials — trial by plan (§3.6, I-145)
`(shop_id, handle)`, `first_seen_at` — "tried the plan": a fact, **not a ban**. `points_credited`, `points_spent` — the trial points of this plan over all pieces: in full — once, the next piece — what remains of the trial (Q-070, the only built option — C-3).

#### partner_feed — cursor of the Partner API event feed (Q-065)
One row per app: `cursor_at` (Shopify's clock — the `occurredAt` of the last one read), `seen_ids` (JSON — ids of events at this mark, for the window overlap and filtering repeats; the only JSON column of `sbe_core`, the round-trip check is `tests/points-store.test.js`), `polled_at`, `failed_at`, `failure` (code).

### schema_versions
`component VARCHAR(64), version INT, applied_at DATETIME(3), PRIMARY KEY(component, version)`

## 2. Shop database `sbe_t_<id>`

### products — confirmed state of Shopify products
| field | type | description |
|---|---|---|
| id | BIGINT UNSIGNED PK | Shopify's numeric id (from the GID) |
| gid | VARCHAR(64) | `gid://shopify/Product/...` |
| title | VARCHAR(255) | |
| handle | VARCHAR(255) | |
| status | VARCHAR(16) | ACTIVE / UNLISTED / DRAFT / ARCHIVED (`UNLISTED` — since stage 9, S-94, S-95) |
| vendor | VARCHAR(255) NULL | |
| product_type | VARCHAR(255) NULL | |
| tags | TEXT NULL | comma-separated, as in Shopify |
| variants_count | INT | |
| price_min, price_max | DECIMAL(18,4) NULL | for the price column of multi-variant products |
| image_url | VARCHAR(1024) NULL | the main image (the preview in the table) |
| has_description | TINYINT(1) NULL | whether the description contains words: 1, 0 — empty, NULL — unknown (`tenant/018`; stage 8, step 3, I-164). Reading — `description(truncateAt: 1)`, webhook — `body_html` without tags and whitespace entities. A source that did not say does not erase what is known. Not a table column and not an editable field — for the empty-descriptions check |
| raw | JSON NULL | the full node from the export: fields not yet moved into columns |
| updated_at_remote | DATETIME(3) | `updatedAt` from Shopify. Shopify's clock, one-second precision |
| remote_event_at | DATETIME(6) NULL | `X-Shopify-Triggered-At` of the last applied webhook, to the microsecond. **Only** for ordering two webhooks of one product at equal `updated_at_remote`; not compared with our marks or with export results (D-050). `NULL` — the row was last written by an export or a re-query that changed the second. Migration `tenant/003` |
| synced_at | DATETIME(3) | when the mirror was last updated. MariaDB's clock: compared with the start of a full sync, and the product could have been written by another process (I-069) |

Indexes: `title` (for search we use FULLTEXT on `title` + a regular index), `status`, `vendor`, `product_type`, `updated_at_remote`.

**Writing a product under concurrent writes** (Q-037, D-072, I-096). Three queues write the mirror of one shop at once: webhooks, sync and mutation responses.
- The write transaction is READ COMMITTED: it does not lock index gaps.
- A product the mirror already holds is read with `FOR UPDATE`, and versions are compared in code (`compareVersions`); until the end of the transaction other writers of this product wait.
- A product the mirror does not hold has nothing to lock. The version rule for it is in the upsert itself — a condition in `ON DUPLICATE KEY UPDATE`: a row of another writer who got there first is replaced by ours only if ours is newer. Then the row is read back; if it is not ours, this product's variants are not written.
- Products are written in ascending `id` order, so that two writers of overlapping pages do not wait for each other in a cycle.
- If the server still rolled the transaction back because of a lock (1213, 1020), it is retried: up to 3 attempts, pauses of 20–100 ms (`src/core/db/retry.js`). The edit transaction is retried the same way.

### variants
| field | type | description |
|---|---|---|
| id | BIGINT UNSIGNED PK | Shopify's numeric id |
| gid | VARCHAR(64) | |
| product_id | BIGINT UNSIGNED, index | |
| title | VARCHAR(255) | `Default Title` for a simple product |
| sku | VARCHAR(255) NULL, index | |
| barcode | VARCHAR(255) NULL | |
| price | DECIMAL(18,4), index `(price, product_id)` | the index serves the "price from–to" filter (stage 9, `tenant/022`, S-96) |
| compare_at_price | DECIMAL(18,4) NULL | |
| position | INT | |
| selected_options | JSON NULL | the variant's options (size, colour) |
| inventory_item_id | BIGINT UNSIGNED NULL | for stock levels in future stages |
| raw | JSON NULL | |
| updated_at_remote | DATETIME(3) | |
| synced_at | DATETIME(3) | |

Deleting a product deletes its variants (done in code in one transaction; we do not use foreign keys in tenant databases so as not to hinder bulk loads — the decision can be revisited through DECISIONS).

**Money going out — in the digits of the shop's currency** (D-109, I-121). The mirror stores a price as `DECIMAL(18,4)` and it is read as "499.3600". Everything that leaves the mirror and the journal — API, preview, report, "Use", rollback, writing to Shopify — leaves as "499.36"; in yen — "1200".
- One rule does the conversion, `outgoingValue` in `core/fields/validate.js`.
- One layer applies it — `core/db/tenant.js`, through which the database is read.
- Validation of an edit value accepts digits beyond the currency's precision if they are zeros, and returns the value in the currency's digits. So a value the app has given out can be returned as is.

### product_tombstones — deleted products (D-049)
| field | type | description |
|---|---|---|
| product_id | BIGINT UNSIGNED PK | Shopify's numeric id, the same key as `products.id` |
| deleted_at | DATETIME(3), index | when we learned of the deletion: `products/delete` was processed or a full sync did not find the product. MariaDB's clock: compared with the start of a read taken by another process (I-069) |

Any write of a product from a webhook body for an id in this table is dropped: deletion in Shopify is irreversible, and webhooks arrive out of order and repeat for up to four hours (S-33). An authoritative read (export, a GraphQL product query) started **after** the tombstone removes it — meaning the tombstone itself was wrong (I-039). Retention is 7 days; cleanup happens along the way at every deletion (I-041). Migration `tenant/002`.

A mirror write reads the tombstones twice: before the write — with a regular read, after the products are written — with a locking read (`LOCK IN SHARE MODE`). The second read catches a deletion happening at the same moment: it sees a committed one and waits for an uncommitted one. A product found deleted is removed by the write itself, together with its variants (Q-039, I-103).

### batches — one operation of a user or an agent
| field | type | description |
|---|---|---|
| id | BIGINT UNSIGNED PK AUTO_INCREMENT | |
| kind | VARCHAR(32) | `inline_edit` — a cell edit (stage 3); `bulk_edit` — a bulk operation (stage 5); `rollback` — a rollback of a bulk operation (stage 5, step 6; `tenant/009`): in everything else also an operation — queue, bar, stop, discrepancy window, queue pause; later `mcp` |
| tool_id | VARCHAR(64) NULL | the registry tool that made the batch (D-090 item 9, I-106): `catalog.edit.inline` for a cell edit, `catalog.bulk.edit` for a bulk operation, `catalog.bulk.rollback` for a rollback — price 0, it is not rolled back itself (D-101 item 5, D-102 item 1). Tool usage and, since stage 7, points are counted by it; the worker checks it before writing. A new batch is not created without it; `NULL` — only for batches before migration `tenant/005`, which set `catalog.edit.inline` for all `inline_edit`. Index `(tool_id, created_at)` |
| source | ENUM('ui','mcp','ext','system') | |
| actor | VARCHAR(64) NULL | the staff member's id or the extension's name |
| total, applied, failed, conflicts | INT | |
| products_applied | INT UNSIGNED | the number of distinct `product_id` among the batch's edits in `applied` with a non-empty `remote_applied_at` — products written by us (D-090 item 9; the basis of stage 7 points, Q-045). Computed on every `settle`. For batches before `tenant/005` it is 0: whose write it was cannot be reconstructed (I-106) |
| status | ENUM('queued','pending','running','done','done_with_errors','cancelled') | `queued` — a bulk operation waits in the shop's queue: one running per shop, the rest by `id` (D-071 item 3, D-098; `tenant/007`). A stopped one ends as `cancelled`. Index `(kind, status, id)` |
| created_at, finished_at | DATETIME(3) | MariaDB's clock, `NOW(3)` (D-064) |
| started_at | DATETIME(3) NULL | **added at stage 3**, by migration `tenant/004` (D-048; 002 and 003 are already taken — D-049, D-050). MariaDB's clock, `NOW(3)`, like `created_at`: `created_at` is written by web, `started_at` by the worker, and their difference is the time spent waiting in the queue. They may be compared only on the same clock (D-050, D-064). Separate from `created_at`: without two marks, run time cannot be told from wait time |
| description | JSON NULL | a bulk operation: what was launched — field, action, parameters. The bar row and the history row (`tenant/007`) come from it |
| products_total | INT UNSIGNED | N in "written X of N" — the products the operation changes as confirmed; X is `products_applied` (`tenant/007`) |
| stop_requested_at, stopped_by | DATETIME(3) NULL, VARCHAR(64) NULL | when and who asked to stop, the database's clock. Unsent rows are then `discarded`, a row in flight is completed (D-097 item 4; `tenant/007`) |
| stop_reason | VARCHAR(32) NULL | why the worker, not a person, stopped the operation: the code of the access check that refused the author on a portion — `no_right`, `shopify_scope`, `not_registered`, `unknown_tool`, `tool_retired` (stage 6, step 3; D-114 item 3; `tenant/013`); since stage 7 — `not_in_plan`, `lab_off` (step 2) and `no_reserve`: the bulk operation has no open points reserve (step 3, I-155). For a human's Stop it is `NULL`, who — in `stopped_by`. A row in flight that Shopify did not write is not completed on such a refusal, but fails with the reason |
| queue_held_at, queue_released_at, queue_released_by | DATETIME(3) NULL, DATETIME(3) NULL, VARCHAR(64) NULL | an operation with discrepancies holds the shop's queue: set when it ends with them, and again by an "after write" discrepancy that arrives after the end. The queue stands while there is an operation with `queue_held_at` and an empty `queue_released_at`; "Continue queue" writes when and who. The database's clock (D-071 item 5; stage 5, step 5; `tenant/008`) |
| queue_released_for | BIGINT UNSIGNED NULL | why the pause was lifted: empty — "Continue queue"; a rollback's id — the pause was lifted by the confirmation of that operation's rollback, `queue_released_by` is who confirmed it (D-101 item 5; `tenant/009`) |
| rollback_of | BIGINT UNSIGNED NULL | for a rollback — the operation it rolls back. Index `(rollback_of)`: which rollbacks an operation had (`tenant/009`) |
| purged_at | DATETIME(3) NULL | for an operation and a rollback older than the journal's retention — when their rows left the journal. The batch row stays: history and "Details" show it and say that rollback is unavailable (D-107; `tenant/011`) |

`batches` is the operation's key, `changes` is the row-by-row register of its products (D-048). The status of each row is written right after its mutation, and a re-run of a batch touches only rows in `pending` and `sending`.

**A batch's status is derived from its edits and from nothing else** (D-065):
- while any of them is `pending` or `sending`, the batch is not finished;
- `cancelled` — only if **all** its edits are `discarded`. One edit out of 500, replaced by hand, does not cancel the batch;
- otherwise — by the rest: `done_with_errors` if there is a `failed` or `conflict`, else `done`.

The counters `applied`, `failed`, `conflicts` also come from the edits. `finished_at` is `NOW(3)`.

**An unfinished batch with no job in the queue** older than a minute by the database's clock is picked up by the write picker once a minute and enqueued again (D-066, I-089). This happens when an edit answered `queued: false` or a job exhausted its attempts.

**Journal retention is 90 days** (`JOURNAL_KEPT_DAYS`; D-073, D-071 item 1, D-106 item 1, D-107; `core/changes/retention.js`). Once an hour the `journal_cleanup` job of the `sync` queue, one per shop, removes batches finished before the retention limit by the database's clock:
- a cell edit goes entirely — batch and rows;
- for an operation and a rollback, the rows go and the batch stays with `purged_at`. The mark is set before the first deleted row;
- not touched:
  - a batch whose row is the last edit of a field in `conflict` or `failed`, resolved by no one (there is no newer edit of the same field);
  - an operation that holds the queue;
- `discrepancies` older than the limit by `detected_at` and `events` older than the limit by `updated_at` go too, open events together with them. Except those whose operation holds the queue.

Deletion is in portions of 1,000 rows, each in its own short READ COMMITTED transaction, with a 20 ms pause; no longer than 20 s per run, the remainder goes to the next hour. Measurement — PERF, section 11.

**JSON columns** here and in all tables are read one way: connections return them as text (`jsonStrings`), and `readJson` (`src/core/db/json.js`, I-086) parses them.

### changes — change journal (the basis of future rollback)
| field | type | description |
|---|---|---|
| id | BIGINT UNSIGNED PK AUTO_INCREMENT | |
| batch_id | BIGINT UNSIGNED, index | |
| entity | ENUM('product','variant') | |
| entity_id | BIGINT UNSIGNED | id in the mirror |
| product_id | BIGINT UNSIGNED | for grouping mutations by product |
| field | VARCHAR(64) | the key from the core field registry |
| old_value | JSON | the value the user saw |
| new_value | JSON | the value after the `change.value` filter. Money — a string in the currency's digits: "12.00" for a typed "12" (D-109). Rows before D-109 store operations' "was" in the mirror's form, "77.5400" — outward they leave in the currency's digits |
| status | ENUM('pending','sending','applied','failed','conflict','discarded') | |
| replaced_by | BIGINT UNSIGNED NULL | the edit that closed this one. Non-empty on `discarded` means "replaced" (D-064, migration `tenant/004`) |
| after_id | BIGINT UNSIGNED NULL | the edit of the same field that this one waits behind in the queue. Written when the edit is created (D-064, `tenant/004`) |
| error | TEXT NULL | |
| remote_value_at_conflict | JSON NULL | what was in Shopify at the moment of the conflict |
| created_at, applied_at | DATETIME(3) | MariaDB's clock, `NOW(3)` |
| remote_applied_at | DATETIME(3) NULL | **when Shopify wrote our edit, by Shopify's clock** (I-106, migration `tenant/005`). Not compared with `applied_at` and our other marks (D-050). Set on `applied`: the mutation went through — the product's `updatedAt` from its response; the response was lost, a retry read our value — the `updatedAt` of the node read (for a variant field — the variant's; Q-045). `NULL` on `applied` — "already was": the new value was already in Shopify, we sent nothing. Such an edit is free and is not counted in `products_applied` |

Indexes:
- `(entity, entity_id, status)` — for showing unsent edits over the mirror;
- `(entity, entity_id, field, status)` — active edits of one field, read by every new edit under a lock (`tenant/004`, D-064);
- `(batch_id, status)`.

**The field edit rule** (D-064) — for one pair `(entity, entity_id, field)`:
- **No more than two active edits per field:** one is being sent, one waits behind it.
- **If the field already has a waiting edit** (`pending`), any new edit — from anyone, from the same staff member too — closes it:
  - the waiting one → `discarded`, `replaced_by` = the new one. The staff member who made it sees "replaced";
  - the new one takes its place: the same `after_id` and the same `old_value`. The intermediate value does not go to Shopify.
- **If the field has only a sending edit** (`sending`), the new one goes behind it: `after_id` = the sending one.
- **The expected value** — what the value in Shopify is compared with before sending — is determined at send time, not at creation:
  - the edit ahead is `applied` → its `new_value`;
  - `failed`, `conflict` or `discarded` → what it expected itself, and so on down the chain to the first one's `old_value`;
  - another `pending` or `sending` ahead → the edit waits.

  Otherwise the second edit would get a false conflict with its own first one.
- **Example** (D-064): 10 → 12 is sending, 15 waits, then 18 → 15 is closed as replaced, 18 waits behind 12. Only 12 and 18 go to Shopify.
- **Two edits of one field at one moment** line up on the lock of the product row in `products`: every product edit takes it first (I-085).
- **Edits of different products do not wait for each other.** The edit transaction runs in READ COMMITTED (I-092).
  - Under REPEATABLE READ the locking read on the index `(entity, entity_id, field, status)` also locked an index gap. Two edits of different products that fell into one gap got a deadlock.
  - On MariaDB since 11.6.2 such a read also raised `ER_CHECKREAD`.
  - READ COMMITTED does not lock gaps. The rows found stay locked until the end of the transaction.

A row in `sending` status that survived a worker crash is resolved by **reading from Shopify**, not by sending again (D-048): the current value equals `new_value` → `applied` without a repeated mutation; equals `old_value` → send; otherwise → `conflict`.

**Leaving a conflict and an error** (ARCHITECTURE, section 8; I-087, I-088). Each status has two actions:
- `conflict`:
  - "take Shopify's value" — the edit becomes `discarded`, `replaced_by` is empty;
  - "overwrite" — a new edit with `old_value` = `remote_value_at_conflict`, the conflict becomes `discarded` with `replaced_by` = the new one. `remote_value_at_conflict` stays: it shows that there was a conflict.
- `failed`:
  - "dismiss" (`dismiss`) — the edit becomes `discarded`, `replaced_by` is empty, `error` stays;
  - "retry" (`retry`) — a new edit with the same `new_value` and `old_value` = the current value in the mirror, the failed one becomes `discarded` with `replaced_by` = the new one.
- "Overwrite" and "retry" — only while the edit remains the last edit of its field. An old intention does not cancel a new one.

**Over the mirror** the table gets, for each field, its last edit while it is open: `pending`, `sending`, `conflict` or `failed` (I-087).

### operation_drafts — draft of a bulk operation (stage 5, step 2; Q-048, D-095; `tenant/006`)

The frozen selection between preview and confirmation.

| field | type | description |
|---|---|---|
| id | BIGINT UNSIGNED PK AUTO_INCREMENT | |
| tool_id | VARCHAR(64) | the registry tool: `catalog.bulk.edit` or `catalog.bulk.rollback` — a rollback draft (stage 5, step 6). The author has their own draft per tool |
| actor | VARCHAR(64) | the author — `sub` of the session token. **UNIQUE (actor, tool_id):** the author has one draft per tool, a new preview replaces the previous one |
| field, action | VARCHAR | a registry field and an action from its `bulk_ops` |
| params | JSON | the action's parameters, as `checkAction` returned them |
| selection | JSON | how it was selected: `{kind: 'ids' \| 'search' \| 'operation', search?, ids?, filters?, count, missing}` (`operation` — a rollback draft, `{operationId}`). The list itself is in the rows. `filters` — the table's filters, if there were any (stage 9, I-174): a variant filter has already narrowed the variant rows in the draft. `ids` — the marked rows in full, only for a draft built in the background (D-128, I-179): the job reopens the selection; they are not given outward (`draftView`) |
| status | ENUM('building','ready','failed') | `building` while rows are being written; only `ready` can be confirmed. `failed` — the background build gave up (`tenant/023`, D-128) |
| progress_products, progress_total | INT UNSIGNED NULL | background build (D-128, `tenant/023`): products passed and M — the job's own count at its start |
| progress_at | DATETIME(3) NULL | when the background build last moved, the database's clock (D-050). With no movement for 60 s (before the first portion — from `created_at`), the page says the preview is waiting for background work (R-258) |
| failure | VARCHAR(64) NULL | why `failed`: `internal` — a job error, `not_queued` — the job was not put in the queue |
| products, products_changing, items, items_change, items_same, items_invalid | INT UNSIGNED | preview totals. The number `products_changing` is what is confirmed |
| reasons | JSON NULL | "invalid" by reasons: `{reason: how many}` |
| notes | JSON NULL | marks without refusal, by kind: `{at_or_below_price: how many}` — compare-at not above the price (stage 9, step 2b, I-173; `tenant/021`); for a row — its `reason` when the outcome is `change` |
| created_at, expires_at | DATETIME(3) | the database's clock (D-050): `expires_at` = `NOW(3)` + 1 hour. An expired one is not confirmed, the shop's hourly reconciliation deletes it |
| batch_id | BIGINT UNSIGNED NULL | the operation the draft was confirmed into: it holds its frozen selection until the start, the journal rows are made at the start (D-071 item 7). Such a draft has no hour: `expires_at` is empty (`tenant/007`) |
| open_key | TINYINT, computed | 1 for an unconfirmed one, `NULL` for a confirmed one. **UNIQUE (actor, tool_id, open_key)** instead of the former `(actor, tool_id)`: a new preview replaces the author's open draft, but not the selection of an operation in the queue (`tenant/007`) |

### operation_draft_items — rows of the draft

| field | type | description |
|---|---|---|
| draft_id, seq | BIGINT, INT — PK | the row number in preview order, continuous across portions |
| product_id | BIGINT UNSIGNED | product |
| variant_id | BIGINT UNSIGNED NULL | variant — for a variant field (price); `NULL` for a product field |
| outcome | ENUM('change','same','invalid') | will change; the same value; invalid. For a rollback: `change` — will be restored; `same` — already "was"; `invalid` — the product is gone (`gone`). `later` and `outside` (`tenant/009`) were removed by `tenant/019` (D-127) |
| old_value, new_value | JSON NULL | "was" — from the mirror at the moment of the preview; "becomes" — after the field check and `change.value`. `new_value` is empty for `invalid` |
| reason, extension | VARCHAR(64) NULL | the reason for "invalid" — a word; the extension that refused through `change.value` |
| source_change_id | BIGINT UNSIGNED NULL | for a rollback row — the row of the operation being rolled back that it restores (`tenant/009`) |

**A rollback draft** (stage 5, step 6; D-127): `selection` is `{kind: 'operation', operationId}`, `action` is `rollback`, `params` is `{operationId}`. For a row, `old_value` is what stands now by the mirror, `new_value` is the operation's "was"; money — in the currency's digits, as the journal stores them ("77.54", not the mirror's "77.5400"). Journal rows at the start of a rollback come from `change` and `same`, by the journal rule (D-064), as for an operation: `pending`, a waiting cell edit is replaced, behind a sending one — `after_id`. The write goes over any value in Shopify; if it was not the row's `old_value`, `old_value` becomes the one read before sending. Rows of rollbacks before D-127 with `discarded` and `error = 'later'` are shown as "replaced by a later edit".

Index `(draft_id, outcome, seq)` — paged viewing by outcome. Written and deleted in portions: a draft of the whole catalogue is hundreds of thousands of rows (S-72: 10,035 products — 24,899 rows, ~1.4 MB of values). At step 3, the batch and the `changes` rows are born from the `change` rows on confirmation.

### discrepancies — discrepancies with changes made outside Mintwort (stage 5, step 5; D-071 items 5–6; `tenant/008`)

The value of a field that a bulk operation writes and that another program changed. Not history and not the edit journal.

| field | type | description |
|---|---|---|
| id | BIGINT UNSIGNED PK AUTO_INCREMENT | |
| batch_id | BIGINT UNSIGNED | the operation. Index `(batch_id, id)` — the report |
| change_id | BIGINT UNSIGNED | the operation's journal row for this value |
| product_id, variant_id | BIGINT UNSIGNED, BIGINT UNSIGNED NULL | product; variant — for a variant field |
| field | VARCHAR(64) | the field registry key |
| our_value, their_value | JSON NULL | "ours" and "theirs". Before the write: "ours" is the row's "was" that the preview showed; "theirs" is what stood in Shopify. After the write: "ours" is the last value we wrote from any batch; "theirs" is from the webhook. Money — a decimal string |
| source | ENUM('before_write','after_write') | before the write — the comparison before writing found another value, the product was not written (the row went to `conflict`, in the same transaction); after the write — a `products/update` webhook brought another value later than our write and within the operation's window. A rollback has no "before write": it writes over (D-127). The value `preview` (`tenant/010`) was removed by `tenant/019` |
| detected_at | DATETIME(3) | when found, the database's clock. Index `(source, detected_at)` — the warning before an operation |
| shopify_updated_at, written_at | DATETIME(3) NULL | after the write: the webhook's `updated_at` and when Shopify wrote our last value — **Shopify's clock, compared only with each other** (D-050). The difference is how long after our write the other program came (D-071 item 6) |
| dedupe_key | VARCHAR(128) UNIQUE | `before:<row>` or `after:<row>:<updated_at>`: a redelivery of the webhook does not add a row |

- **Observation window** — by Shopify's clock: from the operation's write of the product to its last write plus 60 min (`DISCREPANCY_WINDOW_MINUTES`). For a running operation the window is open. Which operations to look at is cut off by the database's clock: running ones and those that ended no earlier than 60 min + 4 h of delivery retries + 15 min ago.
- **Not a discrepancy:** a webhook of our own write; a value that matched our last one (an edit through Mintwort after the operation is ours); a webhook while the row is still waiting to be sent; a shift of `updatedAt` without a change of values; the same "theirs" value arriving in the product's next webhook.
- An operation that ended with discrepancies holds the queue (`batches.queue_held_at`).

### events — events for the shop's staff (`mintwort-platform-foundations.md`, §5; `tenant/008`)

The Inbox model of stage 8. The first producer is the operation's discrepancy report.

| field | type | description |
|---|---|---|
| id | BIGINT UNSIGNED PK AUTO_INCREMENT | |
| source | VARCHAR(64) | a registry tool or `platform` |
| type | VARCHAR(64) | `operation.discrepancies` |
| severity | ENUM('info','warning','critical') | importance |
| dedupe_key | VARCHAR(191) UNIQUE | the duplicate-protection key: `operation:<id>:discrepancies` |
| status | ENUM('open','snoozed','applied','delegated','dismissed','resolved') | how an event rises again — by the producer's `reopen` (stage 8, step 1; I-162): `always` — opens the previous one again, a new notification (discrepancies); `when_more` — only if `data.count` is greater than `reacted_count`, and at 0 an open or snoozed one closes itself — `resolved` (`tenant/017`, R-152). A snoozed one whose `snoozed_until` has passed counts as open — by the database's clock, without a job |
| reacted_count | INT NULL | the number (`data.count`) at the moment of the person's reaction — dismissed or snoozed. "Grew" for `when_more` is counted from it; while the event is closed it is not overwritten downward. NULL — there was no reaction (`tenant/017`, R-152 a) |
| reactions | JSON | which reactions the event offers: from `apply`, `delegate`, `snooze`, `dismiss`. For discrepancies only `dismiss` for now: resolution tools — a separate decision (D-071 item 5) |
| data | JSON | the event's data: for discrepancies `{batchId, values, before, after}` |
| created_at, updated_at | DATETIME(3) | the database's clock; `updated_at` is the last notification. Index `(status, updated_at)` |
| snoozed_until, resolved_at | DATETIME(3) NULL | until when it is snoozed; when it was closed |
| resolved_by | VARCHAR(64) NULL | who closed it |

### sync_state — key-value
`state_key VARCHAR(64) PK, state_value JSON, updated_at DATETIME(3)`
Keys:

- `full_sync` — run status, the bulk operation's id, `runStartedAt`, the file's reconciliation numbers, `complete` and `mirrorCurrent` (D-044, D-046, I-038);
- `deletion_watch` — when a deletion was last resolved and how many drifts in a row (D-046);
- `webhooks_ignored` — product webhooks skipped for a non-`active` shop (D-047);
- `reconcile` — the reconciliation mark X (Shopify's clock) and where it came from, `lastRunAt` (MariaDB's clock, I-069), the outcome of the last run, when the daily count was and with which numbers, the run's actual cost (D-051, I-058, I-061);
- `sync_runs` — the 20 latest runs of full sync and reconciliation, newest first: kind, time, outcome, duration, what started it and the actual cost `{requested, actual, requests, throttled}` (I-061);
- `description_backfill` — when the catalogue checks last queued a full sync to learn the descriptions: `{queuedAt, unknown, times}` (MariaDB's clock). No more than once a day while not all are known (stage 8, step 3; I-164).

`full_sync` also has its own actual cost of the last run — the `cost` field.

The earlier planned `last_reconcile_at` and `products_count_remote` went into `reconcile` as `lastRunAt` and `lastCount`.

### options — shop settings
`option_key VARCHAR(64) PK, option_value JSON, updated_at DATETIME(3)`
Keys at the start: `extensions.enabled` (an array of slugs of optional extensions). Since stage 6 — `access.configured` (`{by}`, when — `updated_at`): the owner saved the settings on the Access page; before that, rights come from Shopify (Q-057, D-114).

### user_prefs — staff member's settings
`user_id VARCHAR(64), pref_key VARCHAR(128), pref_value JSON, updated_at, PRIMARY KEY(user_id, pref_key)`
This stores the positions and widths of table columns (a replacement for `botoscope_set_table_col_positions` from the plugin).

### people — the shop's people (stage 6, step 2; D-112, D-115; `tenant/012`, `tenant/015`, `tenant/020`)
`user_id VARCHAR(64) PK, email VARCHAR(320) NULL, first_name, last_name VARCHAR(255) NULL, locale VARCHAR(32) NULL, account_owner TINYINT(1), collaborator TINYINT(1), shopify_scope VARCHAR(1024), shopify_edits_products TINYINT(1) NULL, shopify_edits_prices TINYINT(1) NULL, shopify_edits_inventory TINYINT(1) NULL, shopify_probed_at DATETIME(3) NULL, exchanged_at DATETIME(3), first_seen_at DATETIME(3), last_seen_at DATETIME(3)`

- Every staff member who opened the app — by the online token exchange (S-86). `user_id` is the `sub` of the session token, the same as `associated_user.id`.
- **Email — only with `email_verified`** (D-090 item 7). **Name and `locale`** are not documented by Shopify: for display only, no logic depends on them (D-115 item 1). Display: the name, otherwise the email, otherwise "User #id". Two people with the same name — a verified email next to the name, otherwise "User #id" (message of 07.10, 11:35; I-136).
- `shopify_scope` — `associated_user_scope` of the last successful exchange: the app's scopes that the person's rights in Shopify allow. `write_X` includes `read_X`, Shopify sends the single `write_products` (D-115 item 2). `exchanged_at` — when this exchange was.
- **What a person can edit in Shopify — by a probe** (D-121, S-88; `tenant/015`). The probe runs right after every successful exchange, with the person's online token (`core/access/edit-probe.js`):
  - `shopify_edits_products` — "edits products": a `productUpdate` probe with title, status, vendor, productType, tags (since stage 9 — all product fields the worker writes, D-122 item 2);
  - `shopify_edits_prices` — "edits prices": a `productVariantsBulkUpdate` probe with price and compare-at price (D-122);
  - `shopify_edits_inventory` — "edits SKUs and barcodes": a `productVariantsBulkUpdate` probe with `inventoryItem.sku` and `barcode` (stage 9, step 2a, I-172; `tenant/020`);
  - a probe's verdict closes a field only when the field's probe is confirmed by the roles experiment: for the new stage 9 fields the registry has `probe_confirmed: false` — until experiment M9-2 only the owner writes them (D-121 item 2, I-169);
  - values: 1 — can, 0 — cannot (`ACCESS_DENIED` or a response we did not understand), `NULL` — not checked yet, a non-owner does not write such a field;
  - Shopify did not answer the probe (no connection, 5xx, 429, THROTTLED) — the column stays as it was. `shopify_probed_at` — when it last answered.
- **Exchange** — no more than once an hour (a mark in Redis for an hour) and necessarily before a bulk operation starts (D-115 item 3). A failed exchange changes nothing: the last saved state remains.
- Personal data: erased together with the database on `shop/redact` (D-090 item 8). Email and names are not written to logs.

### access_subjects, access_rights, access_changes — rights (stage 6; D-089 §2, D-114; `tenant/012`)
- `access_subjects`: `subject_kind ENUM('person','agent','test'), subject_id VARCHAR(64), allow_all TINYINT(1), updated_by, updated_at; PK(subject_kind, subject_id)` — the subject of rights and the main "allow all" checkbox. Agents — later, with MCP (§2.4).
  - `test` — the development test subject, `perf-script` of measurement and check scripts (D-117 item 2; `tenant/014`). Not a person: no exchange, no row in `people`, rights are only its own rows, without the Shopify cap. In `access_rights` and `access_changes` — the same ENUM.
- `access_rights`: `subject_kind, subject_id, tool_id VARCHAR(64), level ENUM('read','read+write'), granted_by, granted_at; PK(subject_kind, subject_id, tool_id)`. No row — `none`.
- `access_changes`: `id, changed_by, subject_kind, subject_id, what ('allow_all' | 'tool' | 'configured'), tool_id, level_before, level_after, changed_at` — who, to whom, what it was, what it became (Q-059). **Journal cleanup by retention does not touch it** (D-114): there are few rows.
- **They are read by a single access check** (stage 6, step 3; `core/access/rights.js`, `rightsOf`): the person's row from `people`, their `access_subjects` and `access_rights`, the option `access.configured`. Once per request in web, once per portion in the worker.
  - While the option `access.configured` does not exist, the rights rows have no effect. The owner can do everything. The others — what Shopify lets them edit (Q-057, D-121): prices — if `shopify_edits_prices = 1`, titles — if `shopify_edits_products = 1`, otherwise view only. And that only if `people.shopify_scope` gives access to products. `write_products` alone does not give write access (S-87).
  - With settings — they apply, and probes only narrow them: a field that Shopify does not give the person is not written (a per-field cap, `fieldRefusalOf`).
- **They are filled in by the Access page** (stage 6, step 4; `PUT /api/access` → `repo.access.save`) — in one transaction:
  - every change gets an `access_changes` row;
  - only the tools named in the request change, the person's other rows are not touched;
  - the first save — by the owner — sets the option `access.configured` (`{by}`) and a row with `what = 'configured'`. With it the rights rows take effect.
- The journal on the page is `repo.access.changes`, 50 at a time, newest on top.

### schema_versions
As in the central database. Components: `tenant`, `ext:<slug>`.

### points_ledger — the shop's points history (stage 7, step 1; D-090 item 8; `tenant/016`)

Every movement of points is a row written by **the same transaction** that changes the numbers in `sbe_core.shop_points` (`src/core/db/points.js`, I-144). People are here — who spent — so the table is in the shop's database, and `shop/redact` erases it together with the database; the numbers in `sbe_core` stay.

| field | type | description |
|---|---|---|
| id | BIGINT UNSIGNED PK AUTO_INCREMENT | |
| kind | ENUM('accrual','manual','reserve','spend','release','lapse','cut','overdraft') | accrual — a cycle, a top-up on an upgrade, a trial piece, a merge, entering Free (explained in `note`); manual from us — with a reason (§3.5); a hold for a spend; settlement — `spend` (recorded) or `release` (nothing recorded); `lapse` — a burned remainder of a reserve (the previous cycle, §3.1, or above the Free ceiling, R-35); `cut` — a cut on leaving for Free (Q-068, Q-069); `overdraft` — overdraft beyond the plan, later (D-124 item 7) |
| balance_delta, reserved_delta | INT | how the free and held points shifted |
| balance_after, reserved_after | INT | the numbers right after — as the same transaction saw them |
| cycle_key | VARCHAR(255) | the cycle the movement is in |
| tool_id, batch_id, change_id | | the registry tool, the operation, the cell edit — what spent it (§1.5 item 7: accounting by tools) |
| subject_kind, subject_id | ENUM('person','agent','system'), VARCHAR(64) NULL | who: a person (the session token's `sub`; the development test subject is also `person`), an agent or the system |
| note | VARCHAR(255) NULL | the reason for a manual movement, an explanation of an accrual and a cut |
| created_at | DATETIME(3) | the database's clock, `NOW(3)` |

The retention period is not set yet — the history is visible to the owner (§3.5); to be decided at step 5 of stage 7.

### lab_tools, lab_tool_changes — the shop's lab (stage 7, step 1; foundations §1.5; `tenant/016`)

`lab_tools` — whether a lab tool is on in the shop: `tool_id` (PK), `enabled`, `changed_by`, `changed_at`. No row — off (§1.5 item 2). `lab_tool_changes` — who switched it and when: `tool_id`, `enabled`, `changed_by`, `changed_at`. The code is `ctx.repo.lab` (step 2): `enabled()` is read by a single check through the shop's registry, once per context; `set(tool, enabled, by)` — only for a tool with `stage = lab`, the row and the history in one transaction (READ COMMITTED and retry).

### Extension tables
The name is strictly `ext_<slug>_<table>`. Created only by the extension's migrations. Core migrations do not touch them. Deleting the shop database deletes them too.

## 3. Redis — key namespaces

The prefix of all keys and queues is `REDIS_PREFIX`, by default `sbe:`; queues are under it, `<prefix>bull`. Tests have their own, `sbe-test:`: Redis is shared with the running app, and a job enqueued by a test must not reach the live worker (D-064). Below are the names with the default prefix.

- `sbe:lock:install:<shop_domain>`
- `sbe:lock:token:<shop_id>` — both token exchange and refresh go under it. The documentation forbids doing them at the same time for one shop (D-033)
- `sbe:lock:write:<shop_id>`
- `sbe:lock:sync:<shop_id>` — full sync and reconciliation: one lock for both, so they do not run at the same time. A full sync is deferred if the lock is taken, a reconciliation is skipped (I-068). A product re-query does not take it (I-047)
- `sbe:cache:<shop_id>:*`
- `sbe:budget:<shop_id>` — the shop's request bucket from Shopify's last response: `{maximumAvailable, restoreRate, at}`, TTL a day. Written by the worker's GraphQL client after every response (`onBudget`), read by the time estimate in the bulk operation preview — web does not go to Shopify for it (stage 5, step 2; I-109)
- `sbe:person:seen:<shop_id>:<user_id>` — the person's online exchange younger than an hour, TTL an hour (stage 6, step 2; D-115 item 3). No key — the person's next request exchanges again
- `sbe:lock:person:<shop_id>:<user_id>` — one online exchange of a person at a time. The online exchange does not take the shop's token lock (I-125)
- `sbe:person:failed:<shop_id>:<user_id>` — Shopify did not answer the person's exchange less than a minute ago: no connection, 10 s timeout, 5xx, 429. TTL a minute (stage 6, step 3; D-117 item 1). While the key exists, the next exchange waits, rights are the last saved; the one required before a bulk operation starts goes anyway
- `sbe:person:refused:<shop_id>:<user_id>` — Shopify refused the exchange less than a minute ago: another 4xx or a response about another person. TTL a minute (D-117 item 1). While the key exists, the person's requests are refused with `shopify_refused`; an exchange that yielded a token removes the key
- BullMQ queues: prefix `sbe:bull`

Every lock has a TTL. No keys without expiry.
