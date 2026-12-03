# DECISIONS — decision log

## Accepted decisions (Rostislav + Claude, September 2026)

- D-001. The product is a catalogue data processing service. The core knows nothing about Shopify; Shopify is attached by a connector.
- D-002. Node.js, ESM, Express 5. The frontend is native JS with no frameworks and no bundler. From Shopify we use only their official tools, where we cannot do without them: `@shopify/shopify-api`, App Bridge, Shopify CLI.
- D-003. The Shopify React Router template is not used.
- D-004. MariaDB. Prisma and ORMs are not used; knex as a query builder on top of mysql2.
- D-005. A central database `sbe_core` + a separate database per shop `sbe_t_<id>`. One connection pool; the shop database is addressed through `withSchema`. The routing table `db_hosts` is laid down from the start, for moving large customers out in the future.
- D-006. Our own migration runner with `schema_versions` in every database.
- D-007. Queues are BullMQ on Redis (not RabbitMQ): delayed jobs, retries and progress out of the box; Redis is needed for locks too.
- D-008. Modularity through hooks and extensions after the BEAR model. Customization for a customer is an extension `ext/custom_<slug>`, its own tables only with the prefix `ext_<slug>_`, the core schema is the same for everyone.
- D-009. Write-path hooks run before the change is saved (before the preview). A filter error rejects the edit.
- D-010. The mirror stores the confirmed state of Shopify; unsent edits are in `changes` on top.
- D-011. Protection against overwriting is compare-and-set on the field value, not on the product's `updatedAt`.
- D-012. Dev environment: MariaDB and Redis in Docker, the app and the worker on the host through Shopify CLI. Full Docker is for staging/prod and tests.
- D-013. The dev shop is on the Basic plan, to see the real API limits.
- D-014. The interface is built on the UI library from the Botoscope WP plugin (blue theme); the page skeleton is after the site engine.
- D-015. The REST Admin API is not used, only GraphQL.

## Decisions on the questions of stage 0 (Rostislav's answers, 2026-09-22)

Below are the closed questions Q-001…Q-012 and the accompanying remarks. The wording of the decision is Rostislav's answer.

- **D-016** (answer to Q-001, donor sources). The archives from `reference/` are unpacked by Claude into `reference/botoscope-engine/`, `reference/botoscope/`, `reference/new-wolf-site/`, `reference/woo-bulk-editor/`. The `.git` folder from `botoscope.zip` is not unpacked. The file `new-wolf-site/.env` is **not deleted**: the variable names are kept, all values are replaced with empty strings. The values are not printed and not used anywhere. The ZIP archives stay in place after unpacking. `reference/` as a whole goes into `.gitignore`.
  **The path is cancelled by decision D-035:** the donors now live outside the project, in `D:\projects\_claude\sbe-reference\`. The other conditions of this item remain in force.
- **D-017** (answer to Q-002, git). `git init` in the project folder, main branch `main`.
- **D-018** (answer to Q-003, runtime). We work on **Node 26**. `Dockerfile` based on `node:26`. In `package.json` the field `engines.node = ">=26"`. Rostislav installs Node on the host. Until it is reinstalled, code and tests are not run, only written.
- **D-019** (answer to Q-004, internet access). Network access is allowed only for the domains: `shopify.dev`, `help.shopify.com`, `npmjs.com`, `github.com/Shopify`, `mariadb.com/kb`, `docs.bullmq.io`. Each result of a check is recorded in the section "Check against the documentation" with a link to the specific page.
- **D-020** (answer to Q-005, Shopify app). We create a new app named **SBE Dev**. This is a dev app; the public name will belong to a separate app or will appear by renaming later.
- **D-021** (answer to Q-006, ports). Outside the containers: MariaDB **3320**, Redis **6380**. Inside the compose network the ports are standard (3306, 6379).
- **D-022** (answer to Q-007, DB rights). There is no contradiction: in MariaDB a right on databases by mask also gives `CREATE DATABASE` / `DROP DATABASE` for names that fit the mask. The app user is granted `ALL PRIVILEGES ON \`sbe_core\`.*` and `ALL PRIVILEGES ON \`sbe\_t\_%\`.*`. **The app user has no global rights.** The initial creation of the user and the `sbe_core` database is done by the MariaDB init script with root rights: `docker/mariadb/init/*.sql`, run by the container on first start. Only docker-compose knows the root password; the app does not see it. In `provision.js` there is a test: creating and dropping `sbe_t_999` passes, creating a database with a name outside the mask is rejected by the server.
- **D-023** (answer to Q-008, DB routing). The host `default` is taken from `.env` (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`) and is **not stored** in the table `db_hosts`. `db_hosts` contains only the additional servers. `getPool('default')` reads its config from `.env`, `getPool(<other key>)` from `db_hosts`.
- **D-024** (answer to Q-009, schema). The column `db_hosts.key` is renamed to `db_hosts.host_key` (a reserved word in MariaDB). The value `default` is not stored in the table (see D-023).
- **D-025** (answer to Q-010, GDPR `shop/redact`). The shop row in `sbe_core.shops` stays as a **tombstone**: `status = 'redacted'`, `db_name = NULL`. These are physically deleted: the shop database `sbe_t_<id>`, the `shop_tokens` row, the `webhook_log` records of this shop. On reinstall the row returns to the status `installing` and gets a new database. ARCHITECTURE, section 9, corrected.
- **D-026** (answer to Q-011, enabling extensions in dev). An extension with `dev_only: true` under `NODE_ENV=development` is considered enabled for all shops automatically, with no entry in `options.extensions.enabled`. HOOKS_AND_EXTENSIONS, section 3, extended.
- **D-027** (answer to Q-012, extension migrations). An extension is enabled for a shop **only** through the function `enableExtension(ctx, slug)`: first the extension's migrations run for this shop's database, then the flag in `options.extensions.enabled` is set. If a migration failed, the flag is not set. `npm run migrate` applies ext migrations only to databases where the extension is enabled, plus the extensions with `core: true` and `dev_only: true` (in dev) — to all databases. ARCHITECTURE section 5 and HOOKS_AND_EXTENSIONS extended.
- **D-028** (answer to R-03, MariaDB settings). This is Rostislav's work laptop (15.8 GB RAM, 8 threads). In the dev profile `innodb_buffer_pool_size = 1G`, the other parameters are as proposed: `innodb_file_per_table=1`, `innodb_open_files=8000`, `open_files_limit=16000`, `table_open_cache=4000`, `table_definition_cache=4000`, `character-set-server=utf8mb4`, `collation-server=utf8mb4_unicode_ci`, `innodb_flush_log_at_trx_commit=2` (dev only), `max_connections=200`. The values for prod are recorded in a separate comment in `my.cnf` itself.
- **D-029** (change to SOURCES.md, section 3). **The site engine `new-wolf-site` is not a reference but the skeleton of the web process.** The transfer mode changes to ADAPT as a base: the engine is taken whole, and only what is needed exclusively by the public site is thrown out. The detailed list "what we take / what we throw out" is in SOURCES.md, section 3. Everything transferred is converted to ESM, global variables are removed under the CLAUDE.md rules. The Botoscope UI library (stage 2) is attached through this skeleton.
- **D-030** (change to SOURCES.md, section 3). The minified critical CSS in the engine header (`criticalCSS` from `style.min.css`) is not transferred. CSS is attached with ordinary `<link>` tags from files (`public/css/style.css` and onward), with no minification and no inlining.
- **D-031** (answer to R-02, Docker). Claude starts Docker Desktop on its own when it is needed.
- **D-032** (answer to Q-013, webhook deduplication). The deduplication key is `webhook_id` (`X-Shopify-Webhook-Id`), UNIQUE: a repeated delivery of the same webhook arrives with the same value. `event_id` (`X-Shopify-Event-Id`) is stored next to it with an ordinary index, **without** UNIQUE, for diagnostics only: it shows which deliveries were produced by one merchant action. DATA_MODEL and the tests corrected.
- **D-033** (answer to Q-014, token lifecycle). We do it in stage 0. Requirements:
  1. A single point for getting a token — `getAccessToken(shopId)` in `connectors/shopify/auth.js`. No other code reads the token from the database.
  2. If less than **5 minutes** remain until `expires_at` — refresh under the lock `sbe:lock:token:<shop_id>`. Whoever did not get the lock waits for it to be released and re-reads the token from the database; it does not make a second refresh. The token exchange at install runs under the same lock.
  3. GraphQL client on 401: one forced refresh and one retry of the request. A second 401 — the shop gets the flag `needs_reauth`.
  4. If the refresh token has expired or the refresh was rejected — also `needs_reauth`. In this state the worker does not take the shop's jobs (it postpones them); in the interface, on opening the app, a new token exchange is performed by the session token, the flag is cleared, the jobs continue; if access could not be restored, the interface shows a clear message.
  5. The fields `expires_at`, `refresh_token_enc`, `refresh_token_expires_at` are NOT NULL. `shops` gets `auth_state ENUM('ok','needs_reauth') DEFAULT 'ok'`.
  6. Tests: with two simultaneous calls of `getAccessToken` an expiring token is refreshed **once**; 401 → refresh → retry; double 401 → `needs_reauth`; the jobs of a shop with `needs_reauth` are postponed.
  7. Described in ARCHITECTURE, section 4, subsection "Token lifecycle".
- **D-034** (2026-09-22, API version). The Admin GraphQL API version stays **2026-07**. The move to 2026-10 (released 2026-10-01) is a separate decision later, recorded in IDEAS.
- **D-036** (2026-09-22, entry point). **The root `/` returns 302 to `/app`**, not `application_url` with the path `/app`. Reason: with `automatically_update_urls_on_dev = true` the CLI on every start points the app URL at the tunnel root — the path written in the toml does not reach the dev shop (in our file `application_url` stayed a stub, the CLI did not rewrite it, but changed the URL on the app side). A path in the toml would also mean different configuration in dev and in prod. The redirect works in both cases and does not depend on what the CLI does with the URL.
  Redirect condition: `shop` is a real `*.myshopify.com` domain **and** `embedded` or `host` is present. Otherwise — a short fixed response with no details.
  The query string is carried over whole, **except** `id_token`, `hmac`, `signature`, `session`, `access_token`. The deviation from the literal wording "keep the whole query string" is deliberate: the ID token is a live bearer key, carrying it through a redirect would put it into the browser history, the `Location` header, the logs of intermediate proxies and our access log, and the benefit is zero — nobody reads it from the URL, the page takes a fresh token from App Bridge. The other parameters, including unfamiliar ones, pass straight through, so that a new Shopify parameter does not require a code change.
- **D-037** (2026-09-22, response security). **No response reflects the request.** Neither the path, nor the query string, nor the headers, nor the body. Error pages return only fixed text and, for 4xx/5xx from the error handler, a short `errorId` for searching the log. In addition: the shop domain is removed from the 409 response; parsing of broken JSON answers `400 invalid_json` without quoting the body; the redirect is sent through `location().end()`, because `res.redirect()` writes "Redirecting to &lt;url&gt;" into the body together with the query string. The logger gained scrubbing of secrets **inside strings** (`id_token=…`, `hmac=…` and the like): redaction by key names did not save us from a URL that landed in a message or in error text.
- **D-042** (2026-09-22, product name). The product (marketing) name is **Mintwort**. The internal project codename stays **SBE** (Shopify Bulk Editor).
  **Nothing internal is renamed:** the database prefixes `sbe_core` / `sbe_t_<id>`, the Redis namespaces `sbe:*`, the package name `sbe`, the containers `sbe-mariadb` / `sbe-redis`, folders, environment variables, the global page object `window.SBE`, file names and identifiers in code. The reason is simple: the product name may change once more, and a database name is something that would have to be migrated for every shop.
  **Mintwort is used only on the storefront side:** the app name in the App Store, the domain, the merchant-facing interface, marketing materials.
  The boundary runs along whether the merchant sees the string: **merchant-facing interface strings (`languages/*.json`) carry the name Mintwort; SBE remains only in internal identifiers.**
  Applied: `languages/en.json`, `app.name = "Mintwort"` — the page title and the App Bridge menu item label come from there. `shopify.app.toml` with `name = "SBE Dev"` we do not touch: it is the service name of the dev app in Partners, and it is convenient for telling it apart from the future public one. The public name will belong to a separate app or will appear by renaming, as recorded in D-020.
- **D-040** (answer to Q-016, revival after redact). A shop in the status `redacted` **revives** when the app is opened: for an embedded app, opening with a verified ID token is the install, and refusing would break the merchant's return. We do not require a confirmed install. But the revival stops being invisible: a record at level **warn** is written and it is stored in `sbe_core.shops` — the fields `revived_at` and `revived_count` (migration `core/002`). Specifically in the central database, not in the shop database: the record must survive the next erasure.
- **D-041** (answer to Q-017, the trace of redact). The record of the `shop/redact` delivery itself is **kept**: `deleteWebhookLogForShop` got the parameter `exceptWebhookId`, and the handler excludes its own delivery. The row is marked `compliance_action = 'shop_redact'` and gets the status `done`. The trace is then served by the fields already on the row: the topic, the shop domain, `received_at` and `processed_at` — what was demanded, for which shop and when it was carried out. The scheduled cleanup of `webhook_log` (older than 30 days) **skips** such rows: the proof of fulfilling a legal requirement must not disappear on a timer. `finishWebhook` now returns the number of updated rows, and zero is written to the log as a warning — before, this silently happened on every redact.
- **D-039** (2026-09-22, CSP for embedding). `frame-ancestors` is assembled from the shop domain, taken in this order of trust: (1) `req.ctx` — the shop from the verified ID token, (2) the `?shop` parameter, (3) the `?host` parameter (base64 of the admin address, from which the domain is extracted). If none of them gave a real `*.myshopify.com` — **the fallback is `frame-ancestors https://admin.shopify.com https://*.myshopify.com`**, not `'none'`.
  The middleware is mounted **globally, before everything that can respond**: before static files, before the redirect from the root, before the page router and the 404.
  Why not `'none'`: it protects nothing — all shop data is behind the ID token check, and a page embedded without a valid token shows nothing. But it makes the app impossible to load, which is what happened (S-20).
  **The fallback is exactly `frame-ancestors https://admin.shopify.com`, with no mask** (Rostislav's answer to Q-015): an embedded app is always embedded by the admin, and the storefront does not embed it, so `https://*.myshopify.com` would allow embedding by any Shopify shop without closing a single real scenario. If a real case is found where the domain cannot be determined by any means and the shop domain is needed, it comes back together with the proof.
- **D-038** (2026-09-22, diagnostics of session token rejections). The reason for a rejection is logged as **one word**: `missing`, `expired`, `not_yet_valid`, `wrong_api_key`, `bad_signature`, `malformed`, `no_dest_claim`, `bad_dest_claim`, `unknown`. The client still gets only `401 invalid_session_token`. The classification and the measurement of the clock discrepancy are in `connectors/shopify/session-token.js`.
  Separately: **the library's message never reaches the log.** `@shopify/shopify-api` builds it as `Failed to parse session token '<the whole token>': <reason>`, so code that logged `error.message` wrote a live key to the log. Now the message is classified and thrown away, and `scrubString` of the logger gained cutting out bare JWTs (three base64url segments starting with `eyJ`), because scrubbing by parameter names did not catch such a case.
  A time-based rejection is logged at level **warn** with the measured discrepancy and a hint about `w32tm /resync`: it rejects all requests in a row and reloading the page does not help, so this is not something to hide in debug.
- **D-035** (2026-09-22, folder structure). **The donor sources are moved outside the project**, into `D:\projects\_claude\sbe-reference\`. They are no longer inside the repository, and must not be put there. The rule: **the project folder must not contain a single `package.json` except the root one.** Cancels the placement from D-016 as to the path; everything else in D-016 (which archives, do not unpack `.git`, zero the values in `.env`) stays in force. The reason and analysis are below, in the section "Check", item S-16.

## Decisions on the questions of stage 1 (Rostislav's answers, 2026-09-22)

- **D-043** (answer to Q-018, product webhooks and variants). **A webhook never deletes a variant because it is absent from the body.** The body of a product webhook may arrive truncated, and the rule "not in the body means deleted" would erase live variants from the mirror.
  A sign of truncation is either of two: the number of variants in the body equals the limit, or the mirror has **more** variants for this product than arrived. In that case a **targeted refetch** job for the product is queued; the truth is the GraphQL response, not the webhook body.
  The refetch is performed by a **queue job**, not synchronously in the handler: a webhook has five seconds for the whole request, and a trip to the Admin API inside it means a failed delivery at the first throttling.
  **Protection against an avalanche:** if an unexecuted refetch job already stands for the product, a second one is not created. Implemented by a deterministic `jobId` (`refetch:<shopId>:<productId>`) — BullMQ drops a repeat with the same id until the job is executed.
- **D-044** (answer to Q-019, deletion during full sync). Products that disappeared from the export are deleted **only** if the bulk operation finished with the status `COMPLETED` **and** the number of parsed products matched the expected one (`productsCount`, see S-25 about the `limit` argument).
  Otherwise the run is marked **incomplete**: nothing is deleted, a **warn with both numbers** goes to the log (how many parsed, how many expected), and the same is visible on the Diagnostics page.
  **The job is then considered unsuccessful** (`failed`), not quietly finished: a retry must be a conscious decision, and a count discrepancy a visible event, not the norm.
- **D-045** (2026-09-22, switch for turning off product handlers). To check "a missed webhook is fixed by reconciliation" we need a way to temporarily not process product webhooks. A key in the shop's `options`, toggled from the Diagnostics page.
  **Works only in dev:** the `NODE_ENV` check stands **in the handler code**, not only in the UI — a value in the database that accidentally ended up in prod turns nothing off.
  While the switch is on, every skipped webhook is written to the log at level **warn**: a forgotten switch must look like a forgotten switch, not like broken sync.
- **D-046** (answer to Q-020, count drift during full sync). Two ways of not matching are two different things:
  - **`file_short`** — fewer were parsed than Shopify put into the file, or there are orphan rows. This is a **defect**: the run is `failed`, nothing is deleted, both numbers are in the log.
  - **`count_drift`** — the file is internally consistent, but `productsCount` speaks of a different catalogue size. This is the **ordinary work of the merchant during the export**. The mirror is correct (everything from the file is written), so the run is **successful**, but deletion is skipped. Status `done_no_deletion`, an honest label: "catalogue synchronized, deletion postponed: the catalogue changed during the export", with no red.
  Plus three clarifications from Rostislav:
  - **(a) `productsCount` is requested right after `COMPLETED`**, before reading the file, not at the start of the run. The drift window shrinks from the duration of the export (minutes on a large catalogue) to the second between two calls.
  - **(b) The main deletion path is the `products/delete` webhook.** Deletion during full sync is a **safety net** against missed webhooks, not the main mechanism. So skipping deletion in a single run is not a loss: the event about a real deletion will arrive by webhook.
  - **(c) The deletion bookkeeping** lives in `sync_state` under the key `deletion_watch` (separate from `full_sync`, which is rewritten by every run): `lastDeletionAt` — when deletion was last actually performed, `consecutiveDrifts` — how many drifts in a row. If there was no deletion for more than **7 days** or a drift happened **3 times in a row** — a calm notice on Diagnostics with this date. A notice, not an alarm: a catalogue that changes all day is a healthy catalogue.
  D-044 is not weakened in the main point: **in any doubt, nothing is deleted**. Only the question changed of whether an ordinary change of the catalogue counts as a breakdown.
- **D-047** (2026-09-22, the window between reinstall and first opening). Shopify has no "app installed" signal (S-31), so a shop revives with us only on the first request with a verified ID token. Between the reinstall and the opening of the page the shop is alive in Shopify and still `uninstalled` with us.
  - **Product webhooks for a non-`active` shop are ignored.** There is nowhere to write them: the database may have been deleted, and if it is intact, the mirror in it is stale by exactly the length of the downtime, and a partial update is worse than an explicitly old one.
  - **A shop's transition to `active` ALWAYS starts a full sync** — from `uninstalled`, from `redacted`, from `installing`, regardless of whether `sync_state.full_sync` is empty. The old mirror after downtime is not considered current. This is what makes dropping the webhooks safe: the hole is closed by one run, not event by event.
  - **Ignored events are counted:** a debug-level log and a counter in `sync_state` under the key `webhooks_ignored` (`count`, `lastAt`, `lastTopic`, `shopStatus`), visible on Diagnostics. Counting is best-effort: a `redacted` shop has no database, and the counter is never a reason to fail a webhook delivery.
  Implementation: `shopAcceptsCatalogueEvents` and `recordIgnoredCatalogueWebhook` in `workers/shop-guard.js`; the sync start is a core listener of the action `shop.installed` in `workers/sync.js`, registered in `server.js` before the extensions are loaded.
- **D-048** (2026-09-22, requirement for stage 3; **not implemented** in stage 1). The write journal is arranged as in BEAR: **`batches` is the key of an operation, `changes` is the row-by-row register of its products** (the donor's `wp_woobe_history_bulk` + `wp_woobe_history`, `sbe-reference/woo-bulk-editor/ext/history/history.php`). In the donor a row holds only the previous value; for us a row holds both old and new and the status — so our register is wider, and not only rollback but also resume rests on it.
  - **`batches.started_at` separately from `created_at`.** The creation of a batch and the start of its execution are different moments: between them the job stands in the queue, and without two stamps "how long the operation ran" cannot be told from "how long it waited". In the donor these are `started` and `finished` in the batches table; we already have `created_at`, `started_at` is added (the next free `tenant` migration number in stage 3; 002 and 003 are already taken — D-049, D-050).
  - **The row status is written right after its mutation**, not in a bunch at the end of the batch. A worker that fell in the middle must leave behind an exact picture: what was sent, what was not.
  - **Resume resolves rows in the status `sending` by reading from Shopify**, not by blindly resending. The current field value is compared with the recorded ones:
    - equals `new_value` → the mutation went through before the fall: the row becomes `applied` **without resending**;
    - equals `old_value` → it did not go through: send;
    - neither → someone else touched the field: `conflict`.
    This is the same compare-and-set as in an ordinary write (ARCHITECTURE, section 8), only applied to the unknown outcome of an interrupted send.
  - **A repeated run of a batch touches only `pending` and `sending`.** Rows in `applied`, `failed`, `conflict` and `discarded` are already decided outcomes, and a repeat must neither overwrite them nor send them again.
- **D-049** (2026-09-22, a deleted product does not rise from the dead). Deleting a product in Shopify is irreversible (S-33), and webhooks arrive with no ordering guarantee and are repeated for up to four hours. So `products/update` may arrive **after** `products/delete` of the same product, and a handler doing an upsert would return the deleted product to the mirror. The rule is ensured by code, not by hoping for order:
  - the table **`product_tombstones`** in the shop database: the product id and the time when we learned of the deletion (migration `tenant/002`);
  - **any `create`/`update` for an id from the tombstones is ignored** with a debug log;
  - retention **7 days**. Calculation: the delivery retry window is 4 hours (S-33, and not 48 — that was the earlier behaviour); 168 h / 4 h = a margin of 42 times;
  - test: `delete`, then `update` of the same id — the product does not appear in the mirror.
  Implementation and the engineer's clarifications — I-039…I-041.
- **D-050** (answer to Q-021 and the rule about clocks, 2026-09-22).
  **The rule: never compare stamps of different clocks.** Shopify's clock (`updated_at`, `X-Shopify-Triggered-At`) is compared only with itself, our server's clock (`runStartedAt`, the start of a snapshot, the time the tombstone was received, `synced_at`) only with itself. Reason: in stage 0 the Windows clock lagged behind Shopify by 13 s (S-19), and any cross-clock comparison would break on short races.
  **Q-021:** the column `products.remote_event_at DATETIME(6)` with the time from `X-Shopify-Triggered-At` — **only** for ordering two webhooks of **one** product at **equal** `updated_at`. This field is not compared with our server's time or with the results of an export or refetch.
  Implementation (migration `tenant/003`, the function `compareVersions` in `core/db/tenant.js`): strictly newer by `updated_at` — applied, strictly older — not; at equality, and only if both sides are webhooks, the event time decides. If at least one side lacks it (the row was written by an export or a refetch, or the header did not arrive), equality is applied, as in ARCHITECTURE. An authoritative write keeps `remote_event_at` while `updated_at` stays within the same second, and zeroes it as soon as the second changes: the event time makes sense only next to its own second.
  **Check by code — all time comparisons, whose clock is on both sides:**

  | where | what with what | left | right | verdict |
  |---|---|---|---|---|
  | `compareVersions` | `updated_at` of the incoming version ↔ `updated_at_remote` of the mirror | Shopify | Shopify | clean |
  | `compareVersions` | `X-Shopify-Triggered-At` of the webhook ↔ `remote_event_at` | Shopify | Shopify | clean; only at equal `updated_at` and only webhook with webhook |
  | `tombstoneVerdicts` | `deleted_at` of the tombstone ↔ `snapshotAt` (start of an export or a refetch) | ours | ours | clean |
  | `staleProductIds` | `synced_at` ↔ `runStartedAt` | ours | ours | clean |
  | tombstone cleanup | `deleted_at` ↔ now − 7 days | ours | ours | clean |
  | `deletionNotice` | `lastDeletionAt` ↔ now | ours | ours | clean |
  | `auth.isFresh`, `refreshTokenUsable` | `expires_at` ↔ now | ours | ours | clean: `expires_at` = our `Date.now()` + `expires_in`; only the duration comes from Shopify |
  | waiting for an export, throttling, locks | intervals | ours | ours | clean |
  | `webhook_log`: cleanup and "how long the delivery was processed" | `received_at` ↔ `processed_at`, ↔ now − 30 days | **MariaDB clock** (`DEFAULT CURRENT_TIMESTAMP`) | process clock | **mixed, fixed**: `received_at` is now set by the process (I-054) |
  | session token check (library) | `exp`/`nbf` ↔ now | Shopify | ours | cross-clock by the very nature of JWT; not our code, the tolerance of 10 s is built into the library; the discrepancy is measured and written to the log (D-038, S-19) |
  | S-32, "delivery latency" | time of queueing ↔ `X-Shopify-Triggered-At` | ours | Shopify | **error in the report, fixed**: the number included the clock discrepancy (S-32, item 4) |

  Tests with a 15 s discrepancy — `tests/clock-skew.test.js`: each builds a race in which a cross-clock comparison gives a wrong answer, checks that the trap is reproduced, and that the code answers correctly.
  A caveat about "our" clock: in prod these are several app hosts and a DB server, synchronized by NTP. The rule assumes they agree much more precisely than a second; stamps are taken in the app processes, and no comparison relies on DB default values (`CURRENT_TIMESTAMP`). In stage 3 this concerns `batches.created_at` and `started_at` from D-048: set both stamps from the process, otherwise the difference "waiting / running" would again be cross-clock. **Refined by D-064:** both are MariaDB `NOW(3)`. They are written by different processes, web and worker, and under the refinement of D-050 such stamps are taken from the database clock.
  **For step 8 (reconciliation):** Shopify's filter `updated_at:>X` compares with its own clock, so `X` is taken from Shopify's clock, not from our time of the last reconciliation. Our time of the last reconciliation is good only for the question "is it time to start the next one" — it is compared with our "now".
  **Refined by D-051:** here it said "`X` is from `updated_at_remote` of the mirror products". Read as "the maximum over the mirror", this loses missed webhooks: the maximum is moved by delivered webhooks, and a missed edit ends up below the mark forever. `X` is the largest `updatedAt` of the last authoritative read minus 15 minutes.

  **Refined by Rostislav 2026-09-23, after the acceptance of stage 1: "our clock" is the MariaDB clock.** "Web and worker are on one machine, the clock is shared" is an assumption of the dev environment. In prod these are different processes, possibly on different servers.

  **The rule.** A stamp written by one process and compared by another — with another stamp or with its own "now" — is taken from the MariaDB clock, `NOW(3)`. It is compared also only with `NOW(3)`, and of the same MariaDB. One clock for everyone.
  - **The process clock remains** for durations inside one process (a run, waiting for the bucket, polling an export) and for stamps that are only displayed.
  - **Connection sessions work in `time_zone = '+00:00'`**, so `NOW(3)` is UTC, like all `DATETIME(3)` (DATA_MODEL). Without this `NOW(3)` on a server with a local time zone would diverge from the columns by the size of the zone.
  - **If there are several database servers** (`db_host_key`), only stamps of one server are compared. For now every comparison goes inside one database anyway: for `shops`, `shop_tokens` and `webhook_log` it is `sbe_core`, for the mirror and `sync_state` — the shop database.

  **Check of the code by this rule** (2026-09-23): all pairs where one process writes and another compares. Processes in prod: web, the webhook worker, the sync worker. For now both workers are one process, but they can be separated.

  | stamp | who writes | compared with what, who compares | threshold | was | became (I-069) |
  |---|---|---|---|---|---|
  | `shops.installed_at` ↔ `shops.uninstalled_at` | web on activation / worker on `app/uninstalled` | with each other; the worker on `shop/redact` (D-053) | seconds–minutes | process clocks | `NOW(3)` |
  | `products.synced_at`, `variants.synced_at` ↔ `runStartedAt` | any mirror writer: webhooks, export, refetch, reconciliation / the sync worker | `staleProductIds` — **deleting** products at the end of a full sync | seconds | process clocks | MariaDB clock |
  | `product_tombstones.deleted_at` ↔ `snapshotAt` | the webhook worker (`products/delete`) and the sync worker / the sync worker | `tombstoneVerdicts` — whether to return a deleted product | seconds | process clocks | MariaDB clock |
  | `product_tombstones.deleted_at` ↔ now − 7 days | the same / the process that deletes products | tombstone cleanup | 7 days | process clocks | MariaDB clock |
  | `webhook_log.received_at` ↔ `processed_at`; ↔ now − 30 days | web / worker; tick | display; journal cleanup (I-067) | 30 days | process clocks (I-054) | `NOW(3)` |
  | `shop_tokens.expires_at`, `refresh_token_expires_at` ↔ now | whoever exchanged or refreshed the token — web or worker / any process that needs the token | `isFresh`, `refreshTokenUsable` | 5 minutes | process clocks | MariaDB clock |
  | `sync_state.reconcile.lastRunAt` ↔ now | worker / web on opening the app | is it time for reconciliation (I-060) | 1 hour | process clocks | MariaDB clock |
  | `sync_state.reconcile.countCheckedAt` ↔ now | worker / worker, in prod possibly another | the daily count | 24 hours | process clocks | MariaDB clock |
  | `sync_state.deletion_watch.lastDeletionAt` ↔ now | worker / web, the Diagnostics page | the D-046 notice | 7 days | process clocks | MariaDB clock |
  | BullMQ job stamps (`timestamp`, `finishedOn`) ↔ now | the process that queued or finished the job / tick (cleanup of failed), web (the "per day" counter) | a week for cleanup (D-052); a day for the counter | 24 hours, 7 days | process clocks | **not converted — an exception, accepted by Rostislav** |

  **Not pairs:**
  - durations inside one process;
  - stamps only for display: `full_sync.startedAt` / `finishedAt`, `sync_runs[].startedAt`, `webhooks_ignored.lastAt`, `revived_at`. `revived_at` was converted to `NOW(3)` anyway — for uniformity of the `shops` row;
  - locks and deduplication are a TTL on the Redis side, one clock of the Redis server;
  - `exp` and `nbf` of the session token — Shopify's clock against ours, checked by the library (S-19, D-038).

  **Exception to the rule — BullMQ stamps. Accepted by Rostislav 2026-09-23.** BullMQ sets the stamps of jobs itself, from `Date.now()` of the process that added or finished the job; a different clock cannot be given to it. These stamps are compared only with thresholds of a day and of a week. For a difference in server clocks to flip a decision, it would have to be comparable with a day, and under NTP it is milliseconds: 10 ms / 86 400 000 ms ≈ 10⁻⁷. The worst outcome is a failed job deleted those milliseconds earlier or later than a week. The exception concerns only these two comparisons. A new comparison of BullMQ stamps with a threshold shorter than a day is again a question for the rule.
- **D-051** (answer to Q-022, the design of reconciliation, 2026-09-23).
  1. **A fork through the count.** Reconciliation starts with `productsCount(query: "updated_at:>X", limit: null)` — 10 points (S-37) — and gets K, the number of changed products.
  2. **The threshold is by budget, not by time.** Reconciliation is background, its duration does not matter to the merchant. What matters is the bucket: pages spend it together with the merchant's writes (stage 3), while an export costs 10 points at any volume. **K ≤ 250 → one page** (no more than 442 points of requested cost = 22% of a bucket of 2 000, restored in 442 / 100 = 4.4 s). **K > 250 → full export.**
     My threshold by time (K* ≈ 57 × T_full) is rejected. For a catalogue of 10 000 it would send 3 400 changes by pages: 14 × 442 = 6 188 points, three full buckets while the merchant's write waits. An export of the same volume is 10 points.
     There is no reason to take two pages. Two pages are 2 × 442 = 884 points = 44% of the bucket, 8.8 s to restore, against 10 points of an export; by budget the second page buys nothing.
  3. **The mark X** is the largest `updatedAt` from the last authoritative read (full sync or reconciliation) minus 15 minutes. Webhooks do not move it. A test on the example from Q-022: webhook A at 10:00 is missed, webhook B at 10:05 arrives — reconciliation finds A.
  4. The connection cost formula in S-37 is marked as empirical, with discrepancies against the documentation; 442 is the requested cost, not the actual one. For the decision "will the query fit into the bucket" the requested one matters.
  How it is implemented and what was clarified during implementation — I-058…I-060; the live run — S-38.
- **D-052** (answer to Q-023, failed jobs, 2026-09-23). Both options, with an exception:
  1. **Context next to the failed-jobs counter** on Diagnostics: the time and reason of the last failure and how many failed over a day.
  2. **Failed jobs older than 7 days are deleted** — **except the jobs of the mandatory webhooks** `shop/redact`, `customers/redact`, `customers/data_request`. A failed `shop/redact` means the shop's data is not erased: such a job cannot be deleted silently. These jobs are not cleaned, are shown on Diagnostics separately and prominently, in red, until resolved by hand.
  3. Check that failed mandatory webhooks really land in `failed` and are not lost some other way. Tests for the cleanup and for the exception.
  What the check found — S-41; implementation — I-064.
- **D-053** (answer to Q-024, `shop/redact` after a reinstall, 2026-09-23).
  1. **Redact is not performed** — the database is not erased — **only if the shop was reinstalled after the uninstall to which this redact belongs:** `status = active` **and** `installed_at > uninstalled_at`. In this case a record with `compliance_action` and the note "skipped: shop reinstalled at <time>" is written to the journal, so that the trace of fulfilling the requirement remains. **In all other cases redact is performed as now.** A test for both variants.
  2. **The `shops` columns change meaning**, otherwise the rule does not work (analysis below):
     - `installed_at` — the start of the **current** install, set on every transition to `active`;
     - `uninstalled_at` is **kept** when the shop returns;
     - the date of the very first install is not lost — a new column **`first_installed_at`**, set once and never changed again.
  3. **Manual editing of the two dates** of shop 1 after the reinstall of step 10 — allowed: this reinstall goes through the old code, and the rule must cover it. Record in S-*.
  4. **Observe for 48 hours** whether a redact arrives after our reinstall (about 2026-09-25 13:45 UTC), and record the result in S-*.
  **The analysis of the columns, from which items 2 and 3 grew** (by code and by the live row of shop 1, 2026-09-23):
  - `installed_at` was set only at the very first insert of the row (`ensureShop`). For shop 1 it is still 2026-09-22 17:16:20 — although at 18:11 the same day it returned after a redact;
  - `uninstalled_at` was **zeroed** when the shop returned (`ensureShop`: `uninstalled_at: null`). The uninstall at 17:56 left no trace, and today's, at 13:45:36.823Z, the old code will erase on opening.
  - The result: a reinstalled shop has `uninstalled_at = NULL`, and `installed_at` is older than any uninstall. The condition `installed_at > uninstalled_at` would always be false, and redact would erase the database of a working shop.
  Both stamps are set by our process (`new Date()`), so they can be compared (D-050).
  **Applied 2026-09-23**, after the reinstall — the code was not touched during it, at Rostislav's request; the edits were written out in advance in `docs/drafts/q-024.md`. Implementation — I-066; the live reinstall and the manual editing of the dates — S-42; observation of redact — S-43, about 2026-09-25 13:45 UTC.

## Decisions on the plan of stage 2 (Rostislav's answers, 2026-09-23)

- **D-054** (plan of stage 2, 2026-09-23).
  1. **The plan of stage 2 is accepted together with step 0.** Step 0 is items 3–4 of the task about stubs in tests. The plan is in STATUS.
  2. **Sorting by price for a multi-variant product is by `price_min`.** For a product with one variant `price_min` equals that variant's price: aggregates are computed for every product (`applyVariantAggregates`). So sorting goes by one column for all products. Price is added to the sorts from PLAN — to title and modification date. There is no index on `price_min` in `tenant/001`. Whether it is needed will be shown by measuring the list on 10 000 products (step 7 of the plan). If needed — migration `tenant/004` with a record in DECISIONS: DATA_MODEL allows refining indexes.
  3. **The product name in the interface is Mintwort.** This is already decided in D-042 and applied: `app.name` in `languages/en.json`. Internal names stay under the same D-042. The service name of the dev app in the admin, "SBE Dev", also stays: Mintwort will belong to a separate public app (confirmed by Rostislav 2026-09-23).

## Decisions on step 1 of stage 2 (Rostislav's answers, 2026-09-23)

- **D-055** (answer to Q-026 and three requirements for steps 2 and 4, 2026-09-23). Step 1 is accepted; the finding with `innerHTML` is the main one.
  1. **Search — each word as a substring plus SKU by prefix** (variant C4 from S-44): each word of the query is contained in the title, in any order, case-insensitive; or the whole query is the start of the SKU of some variant. **We do not touch the FULLTEXT index.** Implementation — step 4.
  2. **Bring S-44 to one number.** "The middle of the SKU is 46% of the budget" does not match the table: 114 ms / 300 = 38%.
     - Facts for the correction: in the final run (10 passes, n = 370) p95 of S-SUB (SKU by substring separately) is 139.2 ms, that is 46%; of C3 (title by substring or SKU by substring) it is 113.5 ms, that is 38%.
     - In Q-026 variant 3 is written as "C3, S-SUB … 114–139 ms — 46%", that is, two variants are mixed.
     - The correction: name one variant and give the percent of its p95.
     - **Done 2026-09-23.** In S-44 and in Q-026 C3 is named: 113.5 / 300 = 38%. It also says that C3 is the closest of the measured ones: the combination "each word by substring or SKU by substring" was not measured. S-SUB remained a row of the measurement table.
  3. **LIKE — escape user input.** Escape `%`, `_` and the escape character itself, otherwise "50%" or a SKU with an underscore becomes a pattern. Set the escape character explicitly in the query (`ESCAPE`). A test for both cases: "50%" searches literally for "50%", `A_B` does not find `AXB`. Step 4.
  4. **Protection against `innerHTML` — in the table itself**, a security fix in the donor's code. Allowed despite "TAKE as is".
     - In `cell.js` ordinary text is output through `textContent`, and HTML only if the column explicitly declared `html: true`. The same for the sidebar title.
     - Record the deviation in SOURCES (section 2) and in DECISIONS when the fix is made.
     - **The second layer is on our side, in `format_data` of the products page: merchant data goes into the cell as text nodes, not as a string** (I-078). Refined by Rostislav 2026-09-23, after step 5; the first edition said "escaping" here. Literal escaping with `textContent` would show entities: `Fish & Chips` would read as `Fish &amp; Chips`. A text node stays text under any `cell.js`, even with the donor's `innerHTML` — so the second layer does not depend on the first. A test checks this.
     - Test: the title `<img src=x onerror=alert(1)>` is output as text.
     - Step 2, when the table is transferred.

## Decisions for step 2 of stage 2 (Rostislav's answer, 2026-09-23)

- **D-056** (2026-09-23, the live security check in the acceptance of stage 2). An item is added to the acceptance of stage 2: **a product in Shopify with the title `<img src=x onerror=alert(1)>` is output as text in the table and in the sidebar, nothing fires in the browser console.**
  - The Node test on an element stub (D-055, item 4) stays, but the proof is the live browser. The stub checks which property the code writes the value to, not that the browser executed nothing.
  - The product is created by Rostislav when the table works. I tell him when.
  - The engineer's clarification: the sidebar opens only for a product with several variants (PLAN, stage 2, task 3), so such a product has at least two variants. The test product has the tag `sbe-test` and is deleted after the check.
  - PLAN, stage 2, "Acceptance" — the item is added.
- **D-057** (answer to Q-027, Q-028, Q-029; 2026-09-23). **Step 2 is accepted.** The security fix with a check in both directions and the refusal of a cache in `localStorage` are right.
  1. **Q-027 — as recommended.**
     - `Link`, `Select`, `message()` and `textarea` — by the same rule as `cell.js`. `message()` matters most: in stage 3 the notifications will contain product titles.
     - For `Helper.create_element` — not a fix but a rule in SOURCES and CLAUDE.md: **merchant data is never passed to `create_element` as a string.**
     - The guard: a test that our code (`public/app/`) passes nothing to `create_element` except literal markup.
  2. **Q-028 — Nunito from npm**, the package `@fontsource/nunito`.
     - Take from it only the font files — woff2, the needed styles, latin — into `public/ui/fonts` and attach through `@font-face` in `base.css`.
     - Do not add the package as a dependency.
     - State the OFL license in Origin and SOURCES.
  3. **Q-029 — in stage 2 only column positions**, the API accepts widths right away. Correct the PLAN item so that it does not require what we do not do.

  A remark on a number in I-073: "231 selectors" does not match 42 + 30 + 40 + 8 + 108 = 228. Fixed in the same place. Implementation of the decisions — I-074.
- **D-058** (2026-09-23; step 3 accepted, together with `create_html_select` and the license file from I-074; the strict DOM stub after the error with `.some` is the right move).
  1. **The font — add the latin-ext subset** from the same package, the same four styles, through `unicode-range`, as in the package's CSS. latin does not cover Polish, Czech, Hungarian, Turkish, and for Shopify these are a noticeable part of merchants: titles would mix two fonts.
  2. **A broad edit of `src/` — with the worker stopped, not with the queue paused.**
     - A pause does not save us: nodemon restarts the worker on every save and interrupts running jobs, `webhook` included.
     - The worker is stopped entirely for the whole time of the edit. Webhooks lie in Redis and will be processed after the start.
     - Web is restarted too. Shopify deliveries in these seconds will get an error and will be repeated.
     - The stop and the start are announced to Rostislav: he watches the windows.
  Implementation — I-076. The rule in CLAUDE.md and TROUBLESHOOTING item 19 corrected per item 2.
- **D-059** (answer to Q-030; step 4 accepted, 2026-09-23). The repeated check of the specification after the extension filter and `base.css` only on the products page are right decisions.
  1. **The "Updated" column goes last, with sorting.**
  2. **The time is stored in UTC and shown in the time zone of the merchant's browser:** date and time to the minute.
  3. **Sorting is by `updated_at_remote`.** This is Shopify's clock, and it is the only date that makes sense here for the merchant.

  PLAN, stage 2, task 3 extended with the column. Implementation — I-078.
- **D-060** (answer to Q-031; step 5 accepted, 2026-09-23).
  1. **The shop currency is `shop { currencyCode }`:** at install, at the start of a full sync and once a day together with the reconciliation count. Stored in `sbe_core.shops.currency`.
  2. **It is given once in the metadata of the list response** and shown next to the price through `Intl.NumberFormat` with this currency.
  3. **Together with it — four remarks on the page, in one stop of the worker:**
     - the products page at the full width of the iframe with a small margin; the home page and Diagnostics — as is;
     - text columns — Title, Vendor, Type, SKU, Status — aligned left, price right, date left;
     - the price range on one line, the link to variants as a small button or a badge under the price, in the ordinary font size;
     - the table of the variants sidebar has the donor's footer, the repeat of the header at the bottom; remove it.
  The live check D-056 is passed (S-47). The measurement S-45 and the deletion of `sbe_t_990` are accepted. Implementation — I-079.
- **D-061** (answer to Q-032; the live check of the D-060 fixes is passed, S-48; 2026-09-24).
  1. **The locale of price and date is `shopify.config.locale` from App Bridge**, that is, the language the staff member chose for the admin (S-50).
     - If there is no App Bridge, the browser language is taken.
     - An invalid tag is dropped, and the browser language is taken too.
  2. **One locale for both the price and the "Updated" date.** The time zone stays the browser's (D-059).
  3. **The shift of Updated on two products — analyze by facts before fixing anything.** If it is our bug — first a test that catches it. Analyzed in S-49: the shift is made by Shopify itself, our code has nothing to do with it.
  4. **Optional:** show the footer of the main table, that is, the repeat of the header, only if there are more than ~10 rows.
  Implementation — I-080. Next — step 8, the final acceptance table of stage 2.
- **D-062** (answer to Q-033; **stage 2 accepted**, 2026-09-24). The live check of the footer passed: the full list has a footer, the search "sku-managed" does not. The analysis S-49 is accepted.
  1. **Q-033 — fix now, first of all, before stage 3.**
     - `needs_reauth` is set only on an explicit refusal by Shopify: 401, 400 invalid_grant and the like.
     - A network error while refreshing the token — a retry with a delay: the job is postponed, `auth_state` does not change.
     - A test for both cases. An edit of `src/` — with the worker stopped, announce the stop and the start.
  2. **Check of the webhook for the 12-hour shift (S-49).**
     - On 2026-09-25 at about 05:00 UTC Rostislav changes the price of one product and writes the exact time.
     - The shift is expected at about 17:00 UTC — inside the redact observation window. `shopify app dev` and the worker run until 18:00 UTC.
     - See whether `products/update` arrived at T + 12 h, and record in S-*: the load after bulk edits in stage 3 depends on it.
  3. **The Updated column stays for now under D-059.** In IDEAS — a question for stage 3: perhaps show the time of the last edit through our app.
  4. **After Q-033:** update STATUS for the closed stage 2 and make the plan of stage 3 with a list of files. Create nothing for stage 3 until OK.
  Implementation of item 1 — I-082; item 3 — IDEAS.
- **D-063** (2026-09-24, together with D-062). **The "rows per page" switch** — 10, 25, 50, 100, by default 50.
  - The choice is saved for the staff member in the same prefs.
  - Rostislav wants to see pagination live on his 15 products.
  - The edit is in `public/` and prefs; if it touches `src/`, do it together with Q-033, in one worker stop.
  Implementation — I-081. It touched `src/http/routes/api-prefs.js` and `languages/en.json`, so it was done in the same stop.
- **D-064** (answer to Q-034 and Q-035; **the plan of stage 3 accepted**, 2026-09-24). Q-033 accepted; the second path to a false flag is "a good find".
  1. **Q-034 — option 1**, Redis prefixes from the environment, tests have their own. This is the first step of stage 3: a test already queued a job into the live queue, and in stage 3 that would be a write to a shop.
  2. **Q-033, addition:** 408 Request Timeout is also a temporary failure, along with 429 and 5xx.
  3. **Q-035:**
     1. `NOW(3)` for `created_at` and `started_at` — yes.
     2. **No to option (b).** Rostislav's example: it was 10, an edit to 12 went to sending, then an edit to 15. If the second has `old_value` = 10 from the mirror, and the first wrote 12, then when sending the second Shopify will show 12 ≠ 10 — a false conflict on our own edit.
        - The rule: the second edit of the same field waits for the end of the first — a queue per field.
        - The expected value of the second is determined at sending: the first `applied` → its `new_value`; the first `failed`, `conflict` or `discarded` → the original `old_value` of the first.
        - A test for all three outcomes.
     3. Yes: edit A → `discarded`, B has its own change with its own author. If A is already being sent, B stands behind it under item 2. Staff member A sees the status "replaced", not a disappearance.
     4. The write pause on Diagnostics, only in dev — yes.
     5. Correct the documents.
  4. **Do not touch the Updated column** until the journal works live.
  5. **The rows switch is checked live:** 10 rows give two pages, the choice is kept after a reload. Two remarks — only `public/`, first, before Q-034:
     - (a) the pagination button must be clickable over its whole area: fix in the donor's pagination, record the deviation in SOURCES, say whether the same exists in the Botoscope plugin;
     - (b) the panel: search on the left, the switch on the right, pagination at the very edge; without pagination the switch is also on the right; the label does not push the panel apart and does not wrap.
  Implementation: item 5 — I-083; items 1–2 — I-084; item 3.2–3.3 — step 1 of the plan (the journal), storage — Q-036; item 3.5 — I-084.
  6. **Answer to Q-036** (2026-09-24; the page fixes and step 0 accepted, `REDIS_PREFIX` as one variable — agreed).
     - Both columns — yes, in `tenant/004`, NULL by default: `changes.replaced_by`, `changes.after_id`.
     - Plus an index — for finding the pending edit of a field.
     - **The rule.**
       - For one field at a time no more than two active edits: one is being sent, one waits behind it.
       - If a field already has a waiting edit, a new edit closes it as `discarded` with `replaced_by` = the new one. The new one is queued with `after_id` = the same one being sent.
       - Intermediate values are not sent to Shopify, only the last one goes.
     - **An example for the test:** 10 → 12 (being sent), 15 (waits), 18 → 15 is replaced by 18. Only 12 and 18 go to Shopify.
     - **How I read it** — the rule is general: a waiting edit is closed by any new edit of the field, including one by the same staff member. The earlier "the same staff member changes `pending` in place" from Q-035, option (a), is replaced by it. Every edit has its own row and its own author.
  Implementation of item 6 — step 1, the journal (I-085).
- **D-065** (2026-09-24; **step 1 of stage 3 accepted**). The interpretation of the rule D-064, item 6, is confirmed: a waiting edit is closed by any new one, by the same staff member too. Two fixes — before step 2:
  1. **Double JSON parsing — now and across the whole project, not in IDEAS.**
     - The error is silent: a title turns into `null`, "10.00" into 10, and not a word in the log. Stage 3 will add string values to the JSON columns.
     - One way of reading JSON for the whole project: one helper or one driver setting. Replace all places with `parseJsonColumn`.
     - A guard test: the string "10.00", the string "null", the string "true", a number, an object and an array pass writing and reading unchanged in all tables with JSON columns. Check by reverse experiment.
  2. **The batch status is derived from its edits.** `cancelled` only if all its edits are `discarded`, otherwise `done` or `done_with_errors` by the rest. Otherwise on bulk operations a batch of 500 edits would become cancelled because of one manual replacement. Test: a batch of three edits, one replaced — the batch is not `cancelled`.

  Edits of `src/` — with the worker stopped. Then step 2. Implementation — I-086.
- **D-066** (2026-09-24; **step 2 of stage 3 accepted**, the JSON fix too). All five decisions of I-087 are accepted, with additions:
  1. **A failed edit must have a way out.** `failed` is shown on top of the mirror, so two actions are needed in the same `resolve`:
     - `retry` — a new edit with the same `new_value` and `old_value` = the current value from the mirror;
     - `dismiss` — close as `discarded`.

     Tests for both.
  2. **The title length limit** — check against the Shopify documentation for 2026-07 and reject with 400 in our API, not catch the error at sending. The length is in characters, not in bytes.
  3. **The picker of forgotten edits is mandatory at step 3** and is explicitly included in its plan: an edit with the response `queued: false` or a `pending` batch without a job in the queue for longer than a minute.

  OK for step 3. Implementation of items 1–2 — I-088, the check of item 2 — S-53.
- **D-067** (2026-09-24; **the additions to step 2 and step 3 of stage 3 accepted**, both deviations of I-089 too). The refusal of a blind retry of a mutation and the live check of the title limit — "excellent". In IDEAS — three requirements for the stage of bulk operations, not to be done now:
  1. a light path of the mirror after a mutation: only the changed fields in the response, or the mirror by webhook. A full product in the response is about 50 points per edit, on 500 products that is more than 4 minutes of restoring;
  2. any arithmetic over prices — percents, rounding — only decimal, no float;
  3. when the bulk operation lock is busy — a growing pause with a ceiling: 2 s is fine only for short edits.

  OK for step 4.
- **D-068** (2026-09-24; **step 4 of stage 3 accepted**). The fixes about float and about requested versus actual cost — "you are right on both". The manual check of step 4 — S-55. Next:
  1. **Price input — by the admin language, without guessing.** Replacing a comma with a dot (`normalizeMoneyInput`, I-090) is ambiguous: "1.234,50" in German and "1,234" in English (thousands) are different numbers, and for a three-decimal currency "1,234" would now pass as 1.234.
     - Parse the input by the admin language — `shopify.config.locale`, as for display (D-061).
     - The thousands separator and the decimal one — from `Intl.NumberFormat` of this locale.
     - An ambiguous input — a refusal with a hint, not a guess.
     - Tests for en, de, fr and for currencies with 0 and 3 digits after the point.
     - The edit is in `public/` (`changes.js`, `products.js`) and in the strings — together with step 5.
  2. **OK for step 5:** the filter "price 0" in `ext/diagnostics` (`change.value`) and the write pause on the Diagnostics page, dev only (D-064, item 3.4).
  3. **The variants sidebar — the option name together with the value.** The Variant column shows only the value ("$10"), and on the demo card this looks like an old price. Show "Denominations: $10", with several options — "Size: M / Color: Red". The data is from `selected_options`, already in the mirror. A small thing, together with step 5.
- **D-069** (2026-09-24, after a context compaction; **start step 5**). The retelling of the state and the reading of step 5 — "all correct", the price editor in the language's format — "a good find". Confirmed:
  - the write pause — like the webhook pause D-045: a key in the shop's `options`, the write worker checks it only in development and, while paused, postpones the job. For this `src/workers/write.js` is also edited, which was not in the file list of the step;
  - a price is accepted only in the format of the admin language: en "1,234" = 1234, "12,50" — refusal; de "1.234,50" = 1234.50, "12.50" — refusal; fr "1 234,50" — with a space of any kind; with a three-decimal currency en "1,234" = 1234, de "1,234" = 1.234. The hint contains an example in the language's format and with the currency's number of digits;
  - the price editor opens with the price in the same format, without a thousands separator, and "not changed" is compared by value.

  Additions:
  1. **A job postponed by the pause stays in the queue.** The picker must not consider it lost and queue a second one. Test: pause → edit → wait longer than the picker's threshold → lift the pause → the edit is `applied` exactly once, one write to Shopify.
  2. **Morning of 2026-09-25:** Rostislav brings the environment up by 05:30 UTC, to catch the shift of the S-55 edits at about 05:40, and changes the price of his product between 05:00 and 05:30 UTC.
- **D-070** (2026-09-24; **step 5 of stage 3 accepted**). The control batch in the pause test — "right, my variant of the test would have passed even without the pause".
  - Rostislav's manual check — all four items, as described in STATUS:
    - price 0 — a refusal in the extension's words;
    - "12,50" — a refusal with a hint, "12.50" — an edit;
    - the sidebar — "Denominations: $10";
    - the write pause holds the edit in "waiting", after lifting it the edit goes out one, "✓".
  - The write pause is off. The check against the journal — S-56.
  - **OK for step 6.**
- **D-071** (2026-09-24; **the principles of bulk operations — recorded, not implemented**). Rostislav called them "principles for stage 4"; in PLAN bulk operations come after stage 4. On Q-038 D-073 decided: this is **stage 5**, and stage 4 is the load per PLAN. The proposals below were accepted by the same D-073. Below are his wordings, condensed, and under each a check against the journal model (D-048, D-064, D-065, I-085…I-092): what already holds, what to add.
  1. **The change journal is both intentions and history.** Active rows (`pending`, `sending`) are intentions, closed ones are history for rollback and audit. Closed ones are not deleted at once; cleanup by retention period, in the future the history depth by plan.
     - **Already.** `changes` is arranged exactly so: `pending` and `sending` are active (D-064), `applied`, `failed`, `conflict`, `discarded` are closed. Every row has the old and the new value (D-048) — enough for rollback. There is no cleanup at all: for now history is never deleted.
     - **To add.** Cleanup by period in the hourly tick, as for `webhook_log` (I-067).
       - Deleted is the **whole batch**, together with its rows: rollback goes by batch, and half a batch is useless for it.
       - Condition: the batch is finished and its `finished_at` is older than the period by the database clock.
       - Exception: among the batch's rows there is the last edit of a field in `conflict` or `failed` that nobody resolved. The table shows it on top of the mirror (I-087), and it must not disappear silently.
     - **The period — I propose 90 days**, by plan later, for example 30 days for the free one.
       - A `changes` row with a price or title is about 300 bytes together with three indexes. This is an estimate, to be measured in the load stage.
       - An operation on 10 000 products: 10 000 × 300 B = 3 MB. A shop with such an operation every day: 3 MB × 90 = 270 MB over the period — an upper estimate. An ordinary shop has a few operations a week, that is tens of MB.
       - 90 days cover a quarter: the question "who changed the price and when" and the rollback of a recent operation.
       - The description field (HTML, kilobytes) will increase a row several times over — recalculate when it becomes editable.
  2. **"The last wins" — by order on the server**: the row id or the database clock, never the browser time — managers have different clocks (D-050).
     - **Already.** Edits of one field go in turn under the lock of the product row (I-085, I-092), and their order is the order of `changes.id`. The browser sends no time at all: the body of an edit is `{entity, entityId, field, oldValue, newValue}` (I-087). `created_at` is the database's `NOW(3)` (D-064). The replacement rule D-064 is exactly "the last wins" in this order.
     - **To add.** The rows of a bulk operation are created by the same rules and under the same locks (item 7). Then their order with manual edits is also the order of `id`. `NOW(6)` is not needed: only edits of one field of one product are compared, and they already go in turn.
  3. **One bulk operation per shop at a time.** The others are in a FIFO queue with the status `queued`. The current operation and the queue are visible to all staff members of the shop. The one who started it, when it is put into the queue, gets "your operation is queued, position N".
     - **Already.** The lock `lock:write:<shop_id>` does not let two batches of a shop write at the same time (I-089). There are batch statuses, and the picker queues forgotten batches again (D-066).
     - **Not there:**
       - the status `queued`;
       - FIFO order: a waiting job returns every 2 s (I-089), and the freed lock is taken by whoever got there first;
       - a list of operations for staff members and notifications.

       And most important — **there is one lock for everything**: a manual edit waits while a batch holds the lock, and for a bulk operation that is minutes (D-067, item 3).
     - **To add:**
       - `queued` in the batch statuses (a migration). The position is the number among the `queued` of this shop by `id`, that is, in server order (item 2);
       - a dispatcher: a bulk operation starts only when the shop has no `running` bulk one. The queue is moved by it, not by a race for the lock;
       - **a lock per portion, not per operation.** An operation writes in portions, for example by the products of one mutation, and releases the lock between them; manual edits pass in the gaps (item 4);
       - an API of the shop's operations — the current one and the queue, for all staff members — and a notification when queued.
  4. **Manual edits during a bulk operation.** The result: a manual value entered later always wins, but a manual edit does not wait for the end of the whole operation.

     | case | what should be | what already exists |
     |---|---|---|
     | a field the operation does not touch | sent at once, does not wait | the rules of D-064 are on the pair "entity, field", so they do not touch such edits. The lock per portion (item 3) is missing |
     | the same field of a product not yet processed by the operation | the manual edit replaces the operation's value for this product, the operation skips it | **already D-064**, if the operation's row exists and is `pending`. The manual one closes it (`discarded`, `replaced_by`) and takes its place with its `old_value`. The worker touches only `pending` and `sending` (D-048) — the product is skipped. Correct when rows are created in advance (item 7) |
     | the same field that the operation is writing now | the manual one stands behind it (`after_id`) and goes right after | **already D-064**: the expected value is decided at sending |

     - The reverse is also true, by server order: an operation row created later than a waiting manual edit replaces it.
     - **To add.** Creating the operation's rows by the same rules, but in batches (item 7): now `createEdit` makes one edit per transaction. And tests for all three cases.
  5. **Discrepancies with changes outside Mintwort** — a separate table: not history and not the change journal.
     - Fields: operation (`batch`), product, variant, field, our value, their value, the moment by the database clock, source.
     - **Sources.** "Before the write" — compare-and-set before writing, the product is not written. "After the write" — the `products/update` webhook for a product the operation has already written: the value differs from the written one, and Shopify's `updatedAt` is later than in the response to our mutation. Shopify's clock is compared with Shopify's clock (D-050).
     - **Foreign from our own** is told apart by value: our webhook carries our value.
     - **The observation window** — from the start of the operation to its end plus a margin.
     - **When the operation ends**, if there are discrepancies:
       - the shop's bulk operation queue is paused;
       - to all staff members — "operation finished, N discrepancies found";
       - a report only on the products with discrepancies: title, SKU, id, field, our value, their value, time;
       - for now only a report and a button "continue the queue", the resolution tools — a separate decision.
     - Shopify does not report who changed the product: the report says "changed outside Mintwort".

     The check against the model:
     - **Already.** "Before the write" is our `conflict`: compare-and-set before writing (D-048, I-089), the Shopify value lies in `remote_value_at_conflict`, the product is not written. The `products/update` webhooks write the mirror by the version rule on Shopify's clock (D-049, D-050).
     - **Not there:** the table, "after the write", the window, the queue pause, the report.
     - **To add:**
       - the table `discrepancies` (a migration): `batch_id`, `product_id`, `variant_id`, `field`, `our_value`, `their_value`, `detected_at` (`NOW(3)`), `source` (`before_write` or `after_write`), and for "after the write" also `shopify_updated_at` — Shopify's clock;
       - "before the write": on a conflict of a bulk operation row the worker also writes a discrepancy row;
       - "after the write" needs the moment of our write **by Shopify's clock** — the product's `updatedAt` from the mutation response. Now it goes only to the mirror, and the next webhook overwrites it. Add it to the journal row, for example `changes.remote_applied_at`;
       - a rule in the `products/update` handler: the product was written by an operation, the change falls into the window; the field value in the webhook ≠ our **last written** value of this field; the webhook's `updated_at` > `remote_applied_at` of this write;
       - **"ours" is the last written value of the field from any batch, not only from the operation.** Otherwise a manual edit through Mintwort made in the window after the operation would be recorded as foreign. The shift of `updatedAt` after 12 hours (S-49) does not change fields — also not a discrepancy.
     - **The window margin — I propose 60 minutes after the end of the operation.**
       - Price and stock synchronizers usually run on a schedule — every 5, 15, 30 or 60 minutes. 60 minutes catch all of them except the daily ones; for the daily ones there is the warning of item 6.
       - The window is measured by the webhook's `updated_at` — when it was changed in Shopify — not by the delivery time. Shopify retries a failed delivery for up to 4 hours (S-33), and the webhook of a change made in the window may arrive later than the window.
     - **To clarify with Rostislav.** "After the write" discrepancies that arrived after the end of the operation but within the window margin:
       - I propose adding them to the report of the same operation with a new notification;
       - if the next operation is running by that time — pause after it, not in the middle;
       - otherwise the queue would stand for 60 minutes after every operation.
  6. **A warning before starting a bulk operation.** If price or stock synchronization programs work in the shop, it is better to turn them off for the time. If the shop's past operations had "after the write" discrepancies — say it specifically: how many values and how many minutes after the operation.
     - **To add** — all of it, the data comes from the discrepancies table. The minutes are counted as the webhook's `updated_at` − `remote_applied_at` of our write: Shopify's clock with Shopify's clock (D-050).
  7. **The rows of a bulk operation: in advance for the whole selection or as processing goes.**
     - **In advance, for the whole selection:**
       - item 4 fits D-064 with no new rules. For an unprocessed product the operation's row is `pending` — the manual one replaces it. For a product in work the row is `sending` — the manual one stands behind it;
       - item 5, "before the write": `old_value` is fixed when the rows are created — what the staff member saw in the preview. If a synchronizer changed the price before the product was processed, compare-and-set will see it;
       - resume after a fall (D-048) and rollback go by the existing rows, progress and result are the status counters (D-065);
       - **cost.** 10 000 rows are created in portions of 500 products in a transaction: 10 000 / 500 = 20 transactions. In each — a lock of 500 `products` rows in ascending `id`, so that two operations do not catch on each other, one read of active edits and one insert. The estimate is tens to hundreds of milliseconds per portion, 1–2 s overall. Measure in the load stage.
     - **As processing goes:**
       - item 4, the second case, does not fit D-064: there is no row yet, and the manual edit has nothing to replace. A new rule is needed — "skip the product if the field has an edit newer than the operation's start", by `id`;
       - item 5 "before the write" loses its reference point. The expected value is taken at processing, and a synchronizer's change between the start and the processing is not seen: the operation will silently overwrite it. Only a snapshot of the values of the whole selection at the start saves us — that is, the same rows, only in another place;
       - resume is by cursor, the result is known only at the end.
     - **I choose "in advance", but at the moment the operation starts, not when it is queued.** Only the description lies in the queue: the selection and the action. The rows are created when the operation leaves the queue. Otherwise a waiting operation would, under D-064, replace the `pending` rows of the running one, and cancelling the waiting one would not return those rows.
  - **Scenario tests of the bulk operations stage.** Six are Rostislav's, 7–10 are my additions:
    1. two bulk operations from two managers — the second is `queued`, position 1, starts after the first; both managers see the current operation and the queue;
    2. a manual edit of a product from the selection of a running operation:
       - before its processing — the operation's row is `discarded` with `replaced_by`, the manual value is in Shopify, the operation skips the product;
       - during processing — the manual one stands behind the operation's row and goes right after;
    3. a manual edit of a product outside the selection does not wait: it is written while the operation is still running;
    4. two managers edit one field almost simultaneously — the later one by server order wins;
    5. a foreign program changes the value after our write within the observation window — a discrepancy "after the write" in the report, the queue paused, a notification to all; "continue the queue" lifts the pause;
    6. our own webhook is not counted as a discrepancy;
    7. a manual edit of another field of a product from the selection does not wait either;
    8. a manual edit through Mintwort in the window after the operation's write is not a discrepancy: it is our last value;
    9. the shift of `updatedAt` after 12 hours without a change of fields (S-49) is not a discrepancy;
    10. a synchronizer changes the value before the product is processed — "before the write": the product is not written, the row is in the discrepancies table. The warning before the next operation names the number and the delay of past "after the write" discrepancies.
- **D-072** (2026-09-24; **stage 3 step 6 accepted**). "An end-to-end test that found a deadlock on two edits in a row is the best finding of the stage. Counting attempts in the throttle test is right."
  1. **Q-037 — as recommended:**
     - READ COMMITTED for the mirror write transactions;
     - version comparison inside the upsert itself;
     - retry the transaction on `ER_LOCK_DEADLOCK` (1213) and `ER_CHECKREAD` (1020) with a short pause.

     **The first step of stage 4, after stage 3 is accepted.**
  2. **Production requirement.** READ COMMITTED transactions are incompatible with `binlog_format=STATEMENT`: InnoDB will refuse the write. ROW or MIXED is allowed. Checked on MariaDB 12.3 — S-58.
     - Check at web and worker start: binlog enabled and format STATEMENT — a loud error and a refusal to start. A test.
     - Record it in DATA_MODEL and TROUBLESHOOTING. Implementation — I-093.
  3. **Principles of bulk operations** — D-071, do not implement now.
  4. **Step 7 — 2026-09-25 in the daytime**, while the environment is running anyway because of redact. The order of the six items is in STATUS.
- **D-073** (2026-09-24; answer to Q-038 and to the check of D-071).
  1. **Accepted:**
     - the binlog check by experiment (S-58);
     - the check of D-071 and all proposals in it: history — 90 days; observation window — the operation plus 60 minutes by `updatedAt`; "our value" — the last one written from any batch; the operation's rows are created at its start; late discrepancies go into the report of the same operation; queue pause — after the current operation.
  2. **Q-038 — as recommended.** Stage 4 follows PLAN: load, and Q-037 is its first step. Bulk operations are the next stage, the fifth. PLAN corrected.
  3. **Fix before the morning of 2026-09-25 — unavailable database at start** (to I-093).
     - Do not exit the process after 10 s. A worker under nodemon is not restarted after a crash ("waiting for file changes"): if in the morning it starts before MariaDB, the 05:40 UTC shift will be silently skipped.
     - **Rule:** the database does not answer — wait and retry, writing to the log every 10 s. Do not start work until the check passes.
     - Exit with code 1 only for an unambiguously wrong configuration: binlog enabled, and the format is neither ROW nor MIXED.
     - A test for both cases. A `src/` edit — with the worker stopped, announce the time. Implementation — I-094.
  4. **The order of step 7 is accepted.** Rostislav will write the start time tomorrow.
- **D-074** (2026-09-24, after step 7; the step ran the same evening, 20:13–20:17 UTC).
  1. **Step 7:** all five of Rostislav's items are done, "everything worked as described". The conflict was caught correctly: Shopify showed $155.00, the edit was $144.00, both buttons in place. Write pause is off. Find the values of item 4 and the conflict of item 5 in the journal, check item 5 of PLAN, record in S-* — this is S-59.
  2. **Look of the conflict panel and, likewise, of the error panel:**
     - a gap between the buttons, equal width, button text on one line. Rostislav's remark: the buttons stood flush, and "Keep Shopify's value" wrapped to two lines, which made the buttons different widths;
     - the conflict buttons carry values, not generic words: "Keep $155.00" and "Use $144.00", in the admin language's format, as in the cell. The staff member sees at once what they are choosing and does not re-read the row above. On the error panel "Try again" and "Dismiss" stay;
     - the button that keeps Shopify's value is primary, filled; the other is outlined.
  3. **`public/` only, do not touch the worker.** Check on a narrow cell and at phone width. Implementation — I-095.
  4. **Then — the stage 3 acceptance summary in STATUS.**
- **D-075** (2026-09-24; **stage 3 accepted**, "excellent work on all steps"). Before context compaction — documents only: do not touch `src/`, do not stop the worker; at night and in the morning it must be running.
  1. **We start stage 4 on 2026-09-25 after the morning checks** — with the work plan and the list of files, as always. First item, next to Q-037 (D-072) and moving the "Keep {0}" and "Use {0}" strings into `en.json` (I-095):
     - **analyse the 8.4 s delay of edit 133** (S-59) from the BullMQ jobs: `processedOn`, `attemptsMade`, delays;
     - **Rostislav's hypothesis:** after the pause is lifted, three jobs — 122, 125, 133 — compete for the shop lock, and the losers are postponed by 2 s; 122 and 125 take the lock and find that their edits have been replaced;
     - **if so** — a job whose edits are all already `discarded` finishes before trying to take the lock.
  2. **To IDEAS:** denied access to the database (`ER_ACCESS_DENIED`) is also an exit with code 1; wait only on network unavailability (to I-094).
  3. **Tomorrow's observations, refined:**
     - product 8297716514885 ("Akappela maserratti 23") was edited both at 17:40 UTC (S-55) and at 20:13–20:17 UTC (step 7). If the shift counts from the last edit, there will be none at 05:40 UTC: at 05:40 expect only the "Gift Card" variant, and for Akappela — about 08:13–08:17;
     - Rostislav's morning edit is on a different product, The Videographer Snowboard, through the Mintwort table. Take the time from the journal.
- **D-076** (2026-09-24, about 20:57 UTC; **morning of 2026-09-25 and an addition to task 0 of stage 4**). We do nothing more today. The computer stays on: Docker, `shopify app dev` and the worker keep running.
  1. **In the morning between 05:00 and 05:30 UTC** (07:00–07:30 for Rostislav) — his price edit of The Videographer Snowboard through the Mintwort table. Time T — from the journal.
  2. **Right after it — stage 4:** the plan and the list of files, then OK. We do not wait for the observations.
  3. **Observations** — 05:40 UTC Gift Card, about 08:15 UTC Akappela, 13:45 UTC redact, T + 12 h Rostislav's edit — check against the webhook log in the background, as work goes on.
  4. **While the observations run, we do not touch these three products in tests and manual checks:** The Videographer Snowboard, Akappela maserratti 23, Gift Card.
  5. **Worker stops in stage 4 — as usual** (D-058): Shopify will retry a missed webhook within 4 hours (S-33).
  6. **Into task 0 of stage 4 — web and worker logs to a file with rotation:** by day, keep N days, in addition to the console. Reason: the analysis of the 8.4 s delay showed that without a file the evidence lives only in the window buffer, and in production there will be no window.
  7. Rostislav passed on the worker window lines — from his start at 20:07 to 20:17 UTC — for the analysis of the delay. First read — STATUS, "Where we stopped"; the lines themselves — `scratchpad/worker-window-step7.txt`.
- **D-077** (2026-09-25, about 05:20 UTC; **stage 4 started; the UI plan, a competitor on the dev shop, monetisation**). The price of The Videographer Snowboard was changed at 05:14 UTC — edit 15. The stage 4 plan is in STATUS, waiting for OK.
  1. **Into the UI plan — stage 5 or a separate task, do not do now:**
     1. horizontal scroll inside the table; the header sticks on vertical scroll;
     2. a hint row above the table, as in BEAR: on hovering a row or opening a cell for editing — the product title, SKU and variant, so that while scrolling it is visible what the cell belongs to;
     3. pinning columns at the staff member's choice: pinned ones stand on the left and do not take part in dragging, the others move; stored in prefs;
     4. a question for research before the App Store release: the requirements of the Built for Shopify badge for the UI (Polaris, admin style) — is BEAR's blue theme compatible or will it have to change.
  2. **The app BL Bulk Product Edit is installed on the dev shop** — a competitor, with write access to products. Until the observations end, Rostislav edits nothing with it. Afterwards it is the "foreign program" for testing the discrepancy report (D-071, item 5; stage 5).
  3. **Monetisation.** Replaces the earlier variant "free up to 50 products"; it was not written in the project documents, so there is nothing to strike out. Implementation — at the billing stage; for now only check that the architecture does not get in the way.
     - **⚠ Replaced by D-089** (2026-09-28, `docs/mintwort-platform-foundations.md` version 2). What changed and what stayed — in D-089, item 5. The text below is history.
     1. Free for everyone, with no limit on catalogue size or features: N credits per month (guideline 5,000), refilled every 30 days, the remainder does not accumulate.
     2. A credit is one changed product (not a variant) in an operation. Charged only for what was actually written (`applied`). Conflicts, errors, replaced edits — free. Rollback is always free. AI features (descriptions, alt texts, etc.) — a separate price in credits, later.
     3. Before an operation — a pre-calculation: how many products will change and how many credits will go. Not enough — the operation does not start; options: narrow the selection, the refill date, enable the trial.
     4. The paid plan — $17.77 per month or $177 per year, with no credits and no limits. The trial — 17 days of full access.
     5. The trial — once per shop: the fact and the date are stored in the shop row in `sbe_core` and survive app deletion and `shop/redact`, like `first_installed_at` — the fact only, no shop data.
     6. Inactive free shops: pause the reconciliation and delete the mirror after 90 days without opening (IDEAS) — applies here too.

  **Check against the architecture** (2026-09-25, from the code and the live journal). **Does not get in the way.** What is missing is below, all for the billing stage; subscription and trial are the Shopify Billing API, the check against the documentation is there too.
  - **Already there.**
    - An operation is a batch: `batches.kind` (now `inline_edit`), counters, status from the edits (D-065). A rollback will get its own `kind`, and whether it is free is decided by that.
    - Every `changes` row carries `product_id`, a variant edit too: in the live journal edit 15 has `entity` = `variant`, `product_id` = 8297716580421. The operation's credits are `COUNT(DISTINCT product_id)` of its rows in `applied`. Conflict, error and replacement are `conflict`, `failed`, `discarded`; they do not enter the count by themselves.
    - The `sbe_core.shops` row survives both deletion and redact. Redact leaves it with status `redacted` and erases only the database, the Shopify plan and the currency (`markShopRedacted`), and a returning shop revives in the same row (D-025, D-053). The trial columns next to `first_installed_at` will stay in the same way.
  - **Missing.**
    1. **"Written by us" separately from "already was".** If Shopify already holds the new value, the worker marks the edit `applied` without sending a mutation (`write.js`, the compare-and-set step). By item 3.2 that is free, and the journal currently does not tell such an edit from a written one. A mark for a write by our mutation is needed. `changes.remote_applied_at` fits — the product's `updatedAt` from the mutation response: D-071, item 5 already introduces it for "after write" discrepancies. One column for both cases.
    2. **Pre-calculation — from the mirror, not from the journal.** The operation's rows are created at its start (D-071, item 7); before launch they are not in the journal. The pre-calculation is part of the stage 5 preview: the number of distinct products in the selection whose new value differs from the mirror. For "+10%" and roundings — decimal arithmetic only (IDEAS, requirement D-067, item 2), otherwise "will it change or not" will be wrong by cents.
    3. **Credit reserve.** The pre-calculation is an estimate, and an operation may wait in the queue (D-071, item 3) while another spends the credits. I propose: when queued — a check for the message to the merchant; at start — a reserve by the estimate, made by the dispatcher, one operation per shop at a time; at the end — spend by the actual `applied` and return of the reserve remainder.
    4. **Where the account lives.** I propose `sbe_core`: a row per operation — shop, batch, products charged, moment — unique by batch, so that resuming after a failure (D-048) does not charge twice. The start of the 30-day period — in the shop row. The moment of charging and the start of the period — on the `sbe_core` clock (D-050): the shop database may live on another server (`db_hosts`). Deleting the mirror of an inactive shop does not touch credits — the account is not in its database.
  - **Questions for the billing stage:**
    - a manual cell edit is also a batch: does it count as an "operation" and does it spend a credit;
    - an edit that the worker resolved by a read after a lost response (`sending` → `applied`, D-048): there is no mutation response — count it as written by us or not;
    - credits run out in the middle of an operation (if manual edits are also paid) — finish the operation or stop it.
- **D-078** (2026-09-25, about 09:00 UTC; **answers to four questions of the stage 4 plan**).
  1. **The "100 edits in a row" measurement — through the real HTTP API, the script signs the session token itself.** Conditions:
     - the script refuses to run unless `NODE_ENV=development` and the shop is a dev shop;
     - the token is short-lived and is never printed;
     - the author of the edits in the journal is a separate conditional staff member `perf-script`, so that the measurement differs from live edits.

     How to carry out: the author is taken from `sub` of the verified session token (`session.js`), `batches.actor` is `VARCHAR(64)`, so `sub` = `perf-script` provides the author. The token — as in App Bridge, lifetime 60 s, re-signed on expiry. "Dev shop" — by Shopify's answer, not by our setting: `shop.plan.partnerDevelopment`, check against the 2026-07 documentation (S-*) before writing the script.
  2. **Leave the `sbe-seed` products until the end of stage 5** — they are needed there for bulk operations. After stage 5 delete them with a bulk operation: this is also its test. **Replaced by D-093 (28.09):** a one-off script for the dev shop only deletes them, not a registry tool. All generator products are drafts, not visible on the storefront.
     - That is why the generator has no `--delete`.
     - To the stage 5 plan: deletion in Shopify is irreversible (S-33, D-049), the journal rollback will not bring it back. Deletion as a kind of operation needs its own confirmation and its own rules — decide in the stage 5 plan.
  3. **Logs.** A `logs/` folder in the root, in production the path is `LOG_DIR`. Retention — `LOG_RETENTION_DAYS`: by default 14 days in development and 30 in production. **No tokens or secrets in the logs; of data only the shop domain and ids.**
     - How to carry out: an audit of all log lines against this rule. Already found: database errors go into the log whole, and for knex the error text contains SQL with values (titles, prices), and the text of a MariaDB duplicate error contains the value itself. Such errors are written by code and number, without text. A test — on the formatter.
  4. **The summary line of a write job — INFO, one per job.** If the job took longer than 3 s — the same line at WARN level, so that slow writes are visible at once.
- **D-079** (2026-09-25, about 09:00 UTC; **OK on the stage 4 plan** with the D-078 corrections — start with task 0).
  1. **Observation windows today** — about 13:45 UTC (redact) and about 17:00–17:30 UTC (Videographer shift). Do not launch the generation of 10,000 `sbe-seed` products near them and do not stop the worker.
  2. **12 h after generation** all 10,000 will get their `updatedAt` shift. If Shopify sends webhooks for it, a stream of 10,000 `products/update` will arrive at night — a load test in itself. Write down in advance what to measure and how if it comes: STATUS, stage 4 plan, step 2.
  3. **Creating products:** check against the 2026-07 documentation the bulk mutation path through JSONL — `bulkOperationRunMutation` with `productCreate` or `productSet` — instead of 10,000 separate requests. Compare cost and time by a one-line calculation, choose and explain.
- **D-080** (2026-09-25, about 10:10 UTC). **Task 0, part 1 (I-096) and `productSet` through JSONL (S-60) accepted.** "A test with a real mutual lock — great that you did not trust the green test that caught nothing."
  1. **Morning observations** — check in `webhook_log` whether `products/update` arrived for Gift Card and Akappela, including repeat deliveries: `X-Shopify-Triggered-At` against `received_at`. If not — was there anywhere for Shopify to deliver: the 4 h window, the tunnel address after the restart. Record in S-* — this is S-61.
     - Rostislav remembered that the laptop fell asleep at about 05:30 UTC. By the Windows log the sleep ran from 07:04:36 to 08:42:48 UTC, and the background checks at 05:42 and 06:42 passed on time (S-61).
  2. **A line for every request to Shopify — DEBUG, not INFO.** Totals per job — INFO. Otherwise, with a night stream of webhooks the log will grow by tens of thousands of lines.
  3. **Run the generation of 10,000 products after 17:30 UTC**, when the Videographer shift check has passed. Write down in advance what we measure if a stream of webhooks for the shift arrives 12 h after the generation: STATUS, stage 4 plan, step 2.
- **D-081** (2026-09-25, about 12:00 UTC). **S-61 accepted:** the Akappela shift without a webhook while the tunnel was alive is strong evidence that Shopify does not send `products/update` for the shift.
  1. **The shift model is not "12 h after the last edit".** Rostislav's hypothesis: the count starts from the first edit of the product in a series, and edits of the variant only (`productVariantsBulkUpdate`) give no shift. Then the morning price edit of Videographer through Mintwort is a variant edit, and at 17:14 there may be no shift at all: "no webhook" will mean "there was no shift", not "Shopify does not send". Tell them apart by the product's `updatedAt` in Shopify. Check how the price of "Hola mundo" was edited on 23.09 — from the admin? Record the hypothesis in S-61.
     - Checked: on 23.09 Rostislav changed the price and the title of this product in the admin (S-36). "Hola mundo" is the same product as Akappela. Everything is collected in S-61.
  2. **A trial on 20 products — yes, 12:00–12:30 UTC.** For generator products a shift is expected: `productSet` is a product edit. This is one more check of the hypothesis.
- **D-082** (2026-09-25, about 12:10 UTC). S-61 and the trial accepted. **Tomorrow, 2026-09-26, the environment runs from 05:30 to 07:00 UTC** — for the shift of the generator's 10,000 products. This is the second confirmation of the hypothesis, now on thousands of products.
- **D-083** (2026-09-25, about 12:55 UTC; after a reboot). The environment is brought up correctly.
  1. **Generation duration.** Rostislav's estimate from the trial: 20 products in 6–11 s is 10,000 in 50–92 min, if linear. The end — about 18:20–19:05 UTC, the full sync after generation — at the 18:55 or 19:55 tick. The window "environment until 19:10 UTC" may not be enough. As soon as the real speed is visible from the progress every 5 s, recalculate and write until what time today the laptop is needed.
  2. **Tomorrow's window** recalculate from the first and last `createdAt`: the shifts will stretch over the whole generation duration, plus a reconciliation after the last one.
  3. **The screen no longer goes dark on mains power** — Rostislav changed the setting: Modern Standby may drop the network (TROUBLESHOOTING item 31).
- **D-084** (2026-09-25, about 12:50 UTC). The calculation from Shopify's marks (about 30 min per 10,000) and the last-tick rule (the last full sync — at the last tick earlier than L + 75 min) accepted.
  - **Allowed:** if the generation ends after 18:40 UTC, 15 min after the last product, request the full sync yourself, by the same path as the button on Diagnostics, and do not wait for the 19:55 tick. The natural sync at the tick will already have been measured by then.
  - How to carry out:
    - **path** — `requestFullSync(config, ctx, {reason: 'manual'})`, the same one `POST /api/system/sync` calls. The shop — `findShopByDomain`, the context — `createTenantContext`, as in `session.js`. Bypassing only HTTP and the session token (script `request-full-sync.mjs run`). The worker executes the job in the same way as the button's job;
    - **when** — counted on the database clock (D-050): `received_at` of the last `products/create` of the generation + 16 min. If at that moment a full sync from the tick is running, the request is not queued (deduplication) — queue it after it ends;
    - **check afterwards** — on Shopify's clock: `createdAt` of the manual sync's export minus the last product `createdAt` ≥ 15 min. The outcome is the next tick: `no_changes` or a one-page reconciliation, not a full sync.
- **D-085** (2026-09-25, 21:57 by the computer's time = 19:57 UTC; after the second reboot).
  1. The machine is rebooted, **there is no throttling any more**. `shopify app dev` was started by Rostislav, Docker and the worker — by the engineer.
  2. **The night — independently:** do not idle. Tests and measurements — the engineer's choice. Watch the shift of the trial and the rest by plan.
  3. **Time in communication — by the computer's clock** (now UTC+2), not UTC in brackets: Rostislav gets lost in two timelines.
     - How to carry out: in messages to Rostislav — local time only.
     - Logs, the database and documents — still UTC: they hold the D-050 clocks and all earlier entries. In documents local time may be added in brackets.
- **D-086** (2026-09-26, about 08:00 local = 06:00 UTC; "an excellent night, I accept the measurements").
  1. **Q-025 — option 2.** In one line: `shops` stores `iat` of the newest verified ID token; an `app/uninstalled` with `X-Shopify-Triggered-At` earlier than it is a late one from a previous installation and is not applied. Implement.
     - Rostislav's clarification: the token's `iat` and `Triggered-At` are both on Shopify's clock, D-050 is respected.
  2. **The 2 s delay on write — fix now, before stage 5.** Choose the best of the variants in `PERF.md`, explain the choice. Then repeat the 100 edits and show before / after.
     - **In a second message — fairness between shops.** Continuing the batches of one's own shop is the right idea, but with a quota: ~5 s or N batches, then release the lock and, if anything is left, put yourself at the end of the queue. Otherwise one active shop will occupy the write worker and other shops' edits will stand waiting.
     - Check the concurrency of the `write` queue: a lock per shop, so different shops can write in parallel — estimate how many.
     - A test: two shops, one has a stream of edits, the other a single edit — the second does not wait until the first finishes its whole stream.
  3. **The daily reconciliation count — fix.**
  - All three — in one worker stop, outside the 08:10 and 11:00 local checks.
  - After the 11:00 check — the stage 4 summary into STATUS and `PERF.md` in final form; Rostislav will accept the stage.
  - Rostislav left until late evening: work on your own, keep the environment checks, test, read the documents and save the journals often — auto-compaction is ahead.
- **D-087** (2026-09-28, about 12:10 local = 10:10 UTC; after the machine was turned off for Sunday).
  1. **Documents.**
     - The pasted instructions of the previous message are Rostislav's.
     - `mintwort-platform-foundations.md` version 2 (28.09) — in `docs/` instead of version 1, a link in CLAUDE.md. Done, `03a7ff0`.
     - The brief `mintwort-infra-brief.md` — in `docs/`, with a note in the first line "a vision, not a task; where it differs from platform-foundations, platform-foundations is right". The file is not received yet.
  2. **Q-039 — fix now, before raising the `webhook` concurrency.**
     - Before the code — an experiment with Rostislav's variant: after inserting or updating a product row, in the same transaction, re-read the tombstones with a locking read and, on a tombstone, remove your own row.
     - His logic: in READ COMMITTED a locking read before the insert does not cover a product that is not in the mirror — there is nothing to lock, there are no gap locks. After the insert it does: it sees a committed deletion, waits for an uncommitted one, and a mutual wait ends with 1213 and a retry.
     - Check that deletion has a retry on 1213 or a job retry. Choose by experiment and explain. The cleanup in the tick may stay as insurance.
     - Implementation — I-103.
  3. **Concurrency.**
     - `WRITE_CONCURRENCY` — by default 8, from the environment. `sync` — from the environment, by default 1. `webhook` — 1 until Q-039 is closed.
     - Before the edit calculate: the sum of concurrencies against the knex pools and MariaDB `max_connections` — are there enough connections with 8 writes.
     - Implementation — I-104.
  4. **Stage 4 acceptance.** Send the table "Stage 4 acceptance" from STATUS as text, as it is; accept after the check. Say where 1.45 and 1.51 edits/s come from and which one goes to stage 5.
  5. **The failed `sync` job 11 (22.09)** — write the cause in the journal, remove the job from the queue: "failed 0" in the checks must mean 0.
  6. **After Q-039 — §7 of the version 2 document**, analysis and plan only.
     - The stage 5 plan — together with §7, not separately: bulk operations are the first tool in the registry.
     - In the plan explicitly: what we write to Shopify with — a bulk JSONL mutation or batches of ordinary mutations. With figures. By Rostislav's notes the generation of 10,000 by bulk mutation on 25.09 took about 6 min, 19:34:37–19:40:31 Madrid time; check against your own record. Ordinary mutations — ~1.5 edits/s, about 1 h 50 min per 10,000.
     - What we lose in each variant: a bulk mutation has no comparison of the value before writing, batches have it. How a manual edit proceeds in each variant while a bulk operation runs.
  7. **Default rights** — the answer is in §2.6 of version 2: until the rights module the current behaviour stays, the module must appear before the public launch.
  8. **Laptop power — Rostislav:** screen on mains — "never", he will check the cable and the charger. The engineer does not touch power settings.
- **D-088** (2026-09-28, about 13:10 local = 11:10 UTC). **Stage 4 accepted.**
  1. In the "Worst case" row of the acceptance table — add which measurement the figure comes from.
  2. The brief `mintwort-infra-brief.md` — in `docs/`, first line a note "a vision, not a task; where it differs from platform-foundations, platform-foundations is right". Done.
  3. **Two questions** — answer at the start of the next report, do not interrupt §7 because of them:
     - "One connection break to Shopify went through with a retry (S-63)" — a read or a mutation? If a mutation and it was resent without a read check, this violates the rule "we do not retry a mutation blindly": open a question and fix before stage 5.
     - The knex pool "20 per process" — one for all shop databases or its own for each `sbe_t_<id>`? If its own — count connections for 1,000 shops against `max_connections` 200.
     - Worst case 20 of 20: if a path inside a transaction takes a second connection, with 10 jobs the pool will lock on itself and wait for the timeout. Either check by search that inside transactions there are no queries bypassing `trx`, or raise the worker's `DB_POOL_MAX` to 30 — whichever is cheaper, choose yourself.
  4. Then — §7 of the version 2 document together with the stage 5 plan.
- **D-089** (version 1 — 2026-09-27, version 2 — 2026-09-28; `docs/mintwort-platform-foundations.md`). **Platform foundations: tools, rights, plans and points, events.**
  - These are the customer's decisions and architectural rules, not a task to write code.
  - Where the document differs from DECISIONS or from the brief `mintwort-infra-brief.md`, the document is right.
  - Everything accepted about the core stays: the journal, rollback, queues, D-050, the real verification path, D-071. Implementation — only by a plan accepted by Rostislav.
  1. **Tools — the registry.**
     - Any action of the product is a tool. Described once: `id`, `title` and `description`, `stage`, `levels`, `plans`, `cost`, `preview`, `reversible`, `mcp`, `input` and `output`.
     - From the description come the panel button, the MCP tool, the rights, the price and the availability by plan.
     - Tools work only through the core: they read the mirror, write through the journal and the write queue. They do not go to Shopify themselves.
     - A tool outside the plan is visible: what it does and on which plan it is available.
  2. **The lab** — stages `lab` → `tier` → `retiring` → `retired`.
     - A lab tool is available on all plans, Free included. The shop enables it itself — the owner or someone with "access management". Off by default.
     - The tool carries a yellow badge, the text is in the registry.
     - A write from the lab costs points, as everywhere.
     - Leaving the lab and retiring a tool — with a warning no less than 10 days ahead: an Inbox event and a badge.
     - Usage tracking for every tool. The tool's `id` is written into the change journal and into the points ledger.
  3. **Rights** — subject (a person or an agent) × tool: `none` / `read` / `read+write`.
     - A new person has `none` on everything.
     - The main checkbox "allow everything" extends to future tools too; to lab tools — after the shop has enabled them.
     - Only `read+write` spends points. Rights act within the plan; on a move to a lower plan they are not deleted but stop acting.
     - The owner has full access and does not block themselves. Managing rights is also a tool.
     - An agent does not get more rights than its creator; each of its calls goes into the journal with the author.
     - One check function — subject, tool, plan, is the lab tool enabled, are there enough points — for the panel, the API, MCP and the workers.
     - **Until the rights module the current behaviour — any staff member who opened the app edits — stays. The rights module must appear before the public launch** (§2.6).
  4. **Plans and points.**
     - Inside a plan there are no functional limits — only points and the set of tools. Technical speed limits are the same for everyone.
     - Points reset every month; the annual plan also gets them monthly.
     - Start: Free, $0 — 500 points, the basic set and the lab; Paid, $17.77 per month or $177 per year — 5,000 points, the basic and extended set and the lab; higher plans — later.
     - Prices live at Shopify. We hold the mapping "Shopify plan → points per month and tools", as data, not code.
     - **1 point = 1 changed product** in an operation, not a variant. It applies to any write through Mintwort, including a manual cell edit and a write from the lab. Charged only for `applied`; rollback, reading and preview are free.
     - Before an operation — a pre-calculation and a reserve. Not enough points — the operation does not start. At the end the actual amount is spent, the remainder of the reserve is returned.
     - A ledger of movements with a source: monthly accrual, top-up (later), manual accrual, spend (who, with which tool, for which operation), reserve and return. The history is visible to the owner.
     - Refill: paid plans — by the billing cycle; for Free and for a mid-month plan change the engineer proposes the rule. Time — from one source (D-050).
  5. **Payment — Shopify App Pricing, not the Billing API.**
     - The plan choice page is shown by Shopify; our transition buttons lead to it.
     - The trial — a Shopify mechanism: 17 days on a paid plan, separately for each plan. Our mark in `sbe_core` is for statistics and support, not for prohibition.
     - We want a points top-up; check the mechanism, do not build now.
     - **Replaces D-077, item 3:**
       - "a paid plan without credits and limits" → the paid plan also has points, 5,000 per month;
       - "free, ~5,000 credits per month" → Free — 500 points;
       - "a trial once per shop, the fact in `sbe_core`" → the Shopify mechanism for each plan, our mark is statistics only;
       - "subscription and trial — the Billing API" → Shopify App Pricing.
     - **Stays from D-077, item 3:** 1 point = a changed product, only for `applied`, rollback is free; pre-calculation from the mirror; "written by us" separately from "already was" (`remote_applied_at`); reserve at operation start; the account in `sbe_core`, on its clock.
       - The D-077 question "is a manual cell edit an operation" is closed: yes, 1 point.
     - **Replaces in the brief** (§8 of the document): one paid plan €29–49 and Free with a limit of 50 products per operation; the roles `viewer` / `editor` / `pricing_master` / `admin` — replaced by rights per tool; the brief's "first stage" §9.4 — is not one stage.
  6. **Shop state that the system always knows:**
     - the plan and subscription, including the trial — a copy, the truth is at Shopify; updated by the subscription webhook and a check at sign-in;
     - the balance, reserves, the refill date;
     - the mark "was with us / tried a plan" in `sbe_core`;
     - enabled lab tools;
     - rights.
     - Where to store the rest — the engineer decides and explains (§7).
  7. **Events (Inbox)** — lay down the model now, fill it later.
     - Fields: source, type and importance, a duplicate key, status, reactions — apply, assign to an agent, postpone, dismiss. The panel and MCP work with one Inbox.
     - The first producers: the discrepancy report D-071, lab announcements, internal catalogue checks. Competitor intelligence — later.
  8. **Do not do now:** competitor intelligence, a Chrome extension, Telegram, Android, an AI provider — only a place in the registry and the interfaces; a points top-up; functional plan limits; tools bypassing the registry and the core; points and plan compositions in code.
  9. **From the engineer (§7):** analysis and a plan without code; checks against the Shopify 2026-07 documentation — the shop owner, the list of people, a staff member's access to the app, App Pricing (trial, webhook, current plan), top-up; the stage 5 plan — together with the analysis. Implementation — after the customer's OK.
- **D-090** (2026-09-28, about 14:20 local = 12:20 UTC). **The §7 plan accepted, answers to Q-040…Q-046, stage 5 started.**
  1. **Stages 5–8 — in the proposed order.** Rights and points — before the public launch.
  2. **Q-040 — yes.**
     - An error in the document: "subscription webhook". Since 28.04.2026 there are no webhooks; we take the state from the return parameters after the plan choice and from the Partner API. Fix in `docs/` with a reference to S-66.
     - **Clarified by D-125 (16.10):** the return parameters only trigger a Partner API request; the plan — only by its answer (`plan_handle` is not signed).
     - **For stage 7 the plan must have:**
       - when we update the plan cache: return from the plans page; opening the app, if the cache is older than N; a daily sweep; before accruing points for a new cycle;
       - Historical Events API: if it is one feed of subscription changes across the whole app, we learn all plan changes for a period with one request instead of asking each shop;
       - Partner API limits; if it is unavailable — keep the last known plan;
       - the Partner API key is an organisation-wide secret: only in `.env`, never in logs;
       - is SBE Dev suitable for the Active Subscription API (it says: public apps only) and how to test plans on a dev shop.
     - Rostislav will create the Partner API client for stage 7, on the engineer's signal.
  3. **Q-041 — yes, batches.**
     - Condition: a bulk operation does not take the shop's whole request budget — a reserve remains for manual edits, reconciliation and webhook re-fetches. The engineer proposes the share.
     - In the operation preview — a time estimate by the shop's plan.
     - Write out the 17–28 min estimate on Standard in the plan: how many points per product (read and write) and where the figure comes from.
  4. **Q-042 — yes:** rollback is in stage 5.
  5. **Q-043 — yes.** The mapping key is the plan identifier returned by the Partner API, not the name.
  6. **Q-044 — yes, with three clarifications:**
     - the paid plan's cycle is taken from Shopify — the current cycle in the Partner API; we do not count our own dates;
     - cancellation during the trial: there was no paid cycle, so Free right away;
     - Free is counted from `first_installed_at` in `sbe_core`, and the counter of what was spent in the current cycle is also stored in `sbe_core`. Otherwise deletion and reinstallation would reset the 500 points.
  7. **Q-045 — yes. Q-046 — yes;** we trust the email only when `email_verified = true`.
  8. **Storage.** In `sbe_core` — numbers only: balance, reserve, cycle start, spent — and the mark "was with us", without people. The history of spends with who spent is in the shop database: it is personal data, `shop/redact` erases it.
  9. **Stage 5:** for every operation already save `tool_id` and the number of products in `applied` and call the access check function — which for now allows everything. Then stage 7 will connect points without reworking stage 5.
  10. **Start stage 5.** In the first message — the list of stage 5 steps from STATUS, then step 1 at once. What is wrong in the list — correct on the go.
- **D-091** (2026-09-28, 15:39 local = 13:39 UTC; text — `docs/journal/2026-09-28.md`). **Stage 5 step 1 accepted. Q-047 — option 1.**
  1. Rework `api.addFields` the same way as `addTool` — a `fields.registry` filter with enable gates — with a test.
  2. **Before step 2 — a time estimate of a bulk operation:**
     - Shopify's processing of one `productVariantsBulkUpdate` (`processing` from `serverTiming`, median and p95 from the 26.09 log) — separately from the network;
     - does Shopify execute the alias mutations of one request one after another. If so, one thread gives ~1 / processing products/s, and the Standard budget will not be reached;
     - how many parallel requests per shop are needed and how that combines with I-100, the compare before write and manual edits;
     - recalculate the plan estimates with a budget reserve (Q-041), round the upper bound up.
  3. This has to be decided before the step of the bulk write itself. If the answer changes the stage 5 plan — propose the change and wait for OK; if not — take step 2.
  - Work on items 1–3 was stopped by D-092 until the next instructions on step 1.
- **D-092** (2026-09-28, 15:42 local = 13:42 UTC; text — `docs/journal/2026-09-28.md`). **The recording rule.**
  - The rule is in CLAUDE.md, at the very beginning:
    - an instruction — verbatim into the day's journal `docs/journal/YYYY-MM-DD.md` before work;
    - items with statuses, findings — at once into the journal and STATUS, a commit after each item;
    - on interruption it is visible what changed, whether tests ran, whether the worker is up;
    - the report — into the journal before sending, the last line "Recorded: …, commit …";
    - decisions — still into DECISIONS;
    - after compaction or restart — first read, then the message "There was a compaction…", and only then work.
  - Right after its introduction — a check after the 15:05 compaction: is everything on step 1 and the work before it in the repository. Do not start step 2: the next message will bring instructions on step 1.
- **D-093** (2026-09-28, 15:58 local = 13:58 UTC; text — `docs/journal/2026-09-28.md`). **The 15:39 instruction (D-091) stands; scratchpad; corrections to the stage 5 step list.**
  1. **Carry out D-091 item by item:** Q-047, processing from the 26.09 log, a live experiment with aliases and parallel requests, requests in flight and recalculation of estimates. Rostislav's guideline: processing 305 ms → one thread ≈ 3.3 products/s ≈ 51 min per 10,000; 18–27 min is reached only with ≥ 2 requests in flight — confirm by experiment.
  2. **Move from scratchpad** into the journal or `docs/` everything needed for work. **From now on working notes — only in the repository.**
  3. **Corrections to the stage 5 step list:**
     - **step 2:** the selection is frozen at the moment of preview — a fixed list of ids; the operation writes exactly these products; the confirmation by number equals the size of the frozen selection; those matching the filter after the preview do not enter the operation;
     - **stopping a running operation:** a "stop" button — unwritten rows are not written, written ones stay and are rolled back by step 6; visible progress "written X of N, ~T left". Say in which step;
     - **step 6, rollback:** through compare before write — "was" is returned only where our "became" stands now; a foreign change is not touched by the rollback but is written to discrepancies. Confirm;
     - **step 7, deletion:** instead of a tool for shops — a one-off script for the dev shop only, modelled on `seed-products.js`, with the same partner dev shop check. Bulk deletion for shops — later, as a separate decision, with a copy of the products being deleted. If the engineer agrees — correct step 7; if there is a reason to make it a tool — write, Rostislav decides;
     - **D-071:** the observation window +60 min by Shopify's `updated_at` and the second reconciliation wave after the operation (PERF, section 9) — in which steps; if nowhere — into step 5;
     - **step 4** — finalise the wording after the experiment.
  4. **Order:** first items 1 and 2, then item 3. Do not start step 2 — wait for OK.
- **D-094** (2026-09-28, 16:27 local = 14:27 UTC; text — `docs/journal/2026-09-28.md`). **The stage 5 plan accepted: estimates, steps 2–8 and three new acceptance items of PLAN. Step 2 — take it.**
  1. **A correction to S-70 and the plan.** With a light response the Standard budget ceiling is reached with 6 requests in flight, not 5: one request in flight gives ~1.75 products/s, 5 → ~8.75 products/s, and the ceiling at 10 points per product is 10/s. It does not affect the work, the number in flight is adjusted automatically.
  2. **The light mutation response** contains all the fields that the operation writes (title, SKU, etc.). The response field set is taken from the field registry, not hard-wired for price. In step 4 a test for a non-price operation confirms this.
- **D-095** (2026-09-28, 16:55 local = 14:55 UTC; text — `docs/journal/2026-09-28.md`). **Q-048: the draft is in the shop database; no selection limit; rounding.**
  1. **Q-048 — option 1:** tables in the shop database, `tenant/006`.
     - An author has one active draft per tool. A new preview replaces the previous one, so that ten previews in a row while tuning a percentage do not leave ten drafts.
  2. **The number of products that will change is confirmed.** "Same" and "invalid" are visible in the preview but do not enter the operation.
  3. **There is no selection limit.** Inside a plan there are no functional limits (platform-foundations, §3.1), Rostislav sees no technical reason for a ceiling.
     - The draft and the operation rows are written in batches, the whole catalogue is not held in memory.
     - The browser preview shows totals (will change / same / invalid) and a paged view of rows, not all rows at once.
     - The time estimate — for any volume: 100,000 products on Standard ≈ 2.8–3.5 h. For a background operation with progress and a "stop" button this is normal.
     - If there is a real technical reason for a limit — write it with figures, Rostislav decides.
     - **In PLAN — a task before the public launch:** a measurement on a catalogue larger than 10,000. If products have to be created for this — check Shopify's limit on creating variants in large shops.
  4. **Only its author can confirm a draft**, and only while the draft has not expired.
  5. **Rounding:**
     - to the currency's digits — always, half up: 21.989 → 21.99. This is not a rule but the precision of the price: Shopify does not store a third digit;
     - by a rule (to a whole number, to 0.05 / 0.10, ending .99 and the like) — only if the person ticked the box and chose the rule themselves. Without the tick — no rounding except to the currency's digits. Check and lock in with a test;
     - **the chosen rule rounds up, not below the calculated price:**
       - an ending — the nearest price with this ending, not below the calculated one: 12.34 → 12.99 for .99; 12.99 → 13.09 for .09;
       - to 0.05 and 0.10 — up;
       - to a whole number — up: 12.01 → 13;
       - tests for each kind, including an ending smaller than the current cents.
     - Replaces the roundings of I-109 item 1 — there it was as in BEAR: to a whole number half up, and an ending could lower the price.
  6. **Next** — the draft tables, the preview and confirmation routes, checkboxes in the table and the bulk edit panel.
- **D-096** (2026-09-28, 20:20 local = 18:20 UTC; text — `docs/journal/2026-09-28.md`). **The step 2 UI is not accepted. The UI is verified in the real admin through Playwright.**
  - What Rostislav saw: the checkboxes are not visible — the checkbox column stands last and is cut off by the frame; "Bulk edit" does not open the panel, hard reload does not help; it is unclear where to choose the action.
  1. **Find the cause** of why "Bulk edit" does not open the panel: the iframe console, a missing frame element, the panel outside the visible area, z-index — anything. Write the cause.
  2. **The checkbox column — always first on the left**, with any saved column order.
     - Narrow, does not move, does not scroll away.
     - In the header — a "select page" checkbox.
     - A column that is not in the saved settings never disappears from view.
  3. **A bar above the table**, as soon as at least one row is selected: "Selected N", a button with the "Bulk edit" icon, "Clear selection".
     - The button opens the side panel in the visible area.
     - If nothing is selected, "Bulk edit" offers to apply to all found and shows their number.
  4. **Horizontal scroll** — visible, if the table is wider than the window.
  5. **Column "Preview" → "Image"**, so that it is not confused with the "Preview" button in the panel.
  6. **Verification — in the real admin through Playwright**, at window width ~1333 px and 1920 px, with Rostislav's saved column order, resetting nothing.
     - Screenshots: the page right away, after selecting 3 rows, the open panel, the "+10%" preview, the preview with .99 rounding, the "−200%" preview (invalid rows).
     - Look at them yourself. A report — only if everything is visible and clear to a person opening the page for the first time. Paths to the screenshots — in the report.
     - Do not press confirm in the preview: step 2 does not write to Shopify, writing is verified in step 3.
  7. **A rule in CLAUDE.md:** a step with a UI is not considered done until it is verified in the real admin through Playwright with screenshots. Tests on a fake DOM are needed but not sufficient ("Analysis rules", item 6).
  8. **Sign-in:** a persistent browser profile so that the sign-in is kept. If the sign-in runs into two-factor or a captcha — Rostislav signs in himself, once, in the Playwright window. Logins and passwords — nowhere into the repository, journal and logs.
  9. **Do not start step 3** until the UI is accepted.
  - A consequence for D-095 (the engineer, I-111): "−200%" is not a refusal of the whole operation but a preview with invalid rows. A decrease percentage is accepted up to 1000, a price below zero is an "invalid" row (`negative`).
- **D-097** (2026-09-28, 22:49 local = 20:49 UTC; text — `docs/journal/2026-09-28.md`). **The step 2 UI accepted. The UI of a running operation. Steps 3 and 4.**
  1. **The step 2 UI accepted.** Rostislav checked it himself in the admin, in his Chrome, on code `e6eedc5`: checkboxes first, "Selected: 100", the panel opens, the "+100%" preview with .89 rounding is correct. **Rounding — as is.**
  2. **Small things of step 2:** the red close cross of the panel overlaps the search field; the green notification covers the preview rows.
  3. **The UI of a running operation.** A person has paid for the operation with points — they must see that it is running.
     1. **The operation bar** appears at the top of the page right after "Confirm" and does not scroll with the table. In it:
        - what is running: "Price +100%, rounding .89 — 100 products";
        - status: "Queued (#2)" / "Running" / "Stopped" / "Finished" / "Finished, with discrepancies";
        - a filling progress bar, "37 of 100 (37%)", "~T left";
        - the buttons "Details" and "Stop".
     2. The bar is visible **on all tabs** of the app (Products, Home, Diagnostics) and **survives a reload**: the state is taken from the server, not from browser memory. It refreshes itself every 2–3 s.
     3. **"Details"** — the operation's products with the status of each:
        - written, "was → became";
        - waiting;
        - skipped because of a foreign edit (discrepancy);
        - error;
        - cancelled by the stop.
        - A filter by status; it is visible on which products it has already been done.
     4. **"Stop"** — with confirmation. After the stop: "Stopped: written 37 of 100", the rest is not written. Next to it — "Roll back what was written": until step 6 shown inactive, with a hint.
     5. **Operation history** — a separate tab: date, author, tool, what was changed, how many products, status. Any one can be opened — the same "Details" list. Rollback from history — step 6; the rollback itself runs as an operation, with the same bar and progress.
     6. Two operations: the second is visible as "Queued, #2".
     7. After finishing the bar shows "Finished: 100 of 100, discrepancies 0" with a link to details, and it can be closed.
     8. Points — stage 7. Until then, "products written" instead.
  4. **Order.**
     - Step 3 — the operation, the queue, the stop and all this UI: the bar, details, history.
     - Step 4 — writing to Shopify in batches.
     - Each step with its own report. After step 4 "Confirm" really starts the operation, and Rostislav checks everything by hand as a whole.
     - Rollback — step 6.
  5. **Verification by D-096:** every bar state (queued, running, stopped, finished), "Details" and history — in the real admin through Playwright, with screenshots. Look at them yourself, and only then report.
  6. **Playwright runs on the old code** — when Rostislav signs in to the window. Write down why the panel did not open on `1f05659`. Rostislav's guess: it opened beyond the right edge because of the table width of 103%.
- **D-098** (2026-09-28, 23:24 local = 21:24 UTC; text — `docs/journal/2026-09-28.md`). **Q-050 — yes. One operation per shop. The bar — for everyone. Intersection with the queue. Steps 3 and 4 in a row.**
  1. **Q-050 — yes on all three items:** `tenant/007`; the draft of a confirmed operation holds the selection until the start; until step 4 the operation does not write to Shopify.
  2. **D-071:** in a shop **one** bulk operation runs at a time — for all staff, not per person. The others wait in the queue.
  3. **The bar is visible to all staff** who opened the app, and shows who started the operation. "Details" can be opened by any staff member. "Stop" is available to everyone for now; from stage 6 — only to those with the write right for this tool.
  4. **Intersection with the queue.** If the new selection contains products whose same field is already being changed by an operation in the queue or running, "Confirm" does not create the operation and says: "N products from the selection are already in operation #1 (field Price). Wait for it to finish and make the preview again".
     - Reason: the "was → became" of the new operation are calculated from the values before operation #1, and after it all these products will be filtered out by the compare before write.
     - Products or fields do not intersect — into the queue as usual. A test for both cases.
  5. **Bar polling:** while an operation runs or is queued — every 2–3 s; without operations — less often.
  6. **The cause on `1f05659`** — in one run, when Rostislav signs in. If it is not found — the question is closed: the new code works in the admin. Open the Playwright window when Rostislav writes "signing in".
  7. **Steps 3 and 4 — in a row**, without OK between them. A report after each, as usual; stop only on questions where Rostislav's decision is needed.
     - Rostislav will check everything as a whole by hand after step 4: selected products → "Confirm" → bar and progress → prices in Shopify really changed.
     - Verification in the admin through Playwright — as soon as he signs in to the window.
- **D-099** (2026-09-29, 14:57 local = 12:57 UTC; answer to the engineer's question, text — `docs/journal/2026-09-29.md`, section "14:55"). **Verification in the admin — in Rostislav's Chrome through the extension. The question about `1f05659` is closed.**
  1. One cannot sign in to the Playwright window: the Shopify sign-in goes through Google, and Google does not let in a browser controlled by a program. The engineer cannot bypass this protection.
  2. **Verification of steps 3–4 in the real admin (D-096)** — in Rostislav's Chrome, where he is already signed in, through the Claude in Chrome extension:
     - the engineer opens the app in a new tab and takes screenshots of the bar in its states, "Details" and history at 1333 and 1920 himself;
     - looks at the screenshots himself;
     - does not touch Rostislav's tabs.
  3. **The cause of why "Bulk edit" did not open the panel on `1f05659` is not found.** Running the old code is possible only in the Playwright window: substituting the old commit's files works only there. The question is closed by D-098 item 6 — the new code works in the admin, Rostislav sees it on his side.
- **D-100** (2026-09-29, 17:22 local = 15:22 UTC; text — `docs/journal/2026-09-29.md`, section "17:22"). **Step 4 accepted. Q-049 — option 2. Delete the Playwright profile. Drafts — only in the repository. OK on step 5.**
  1. **Stage 5 step 4 accepted**, figures checked. Rostislav's manual check — everything works.
  2. **Q-049 — option 2:** the UI check scripts in `scripts/ui-check/`, Playwright is a dev dependency, screenshots in a folder from `.gitignore`.
  3. **The Playwright profile into which one cannot sign in — delete** (signing in through Google is impossible in it, D-099).
  4. **Drafts — only in the repository** ("Recording rule", item 7). S-73 lay in scratchpad — do not do that any more.
  5. **OK on step 5.**
- **D-101** (2026-09-29, 20:18 local = 18:18 UTC; text — `docs/journal/2026-09-29.md`, section "20:18"). **Step 5 accepted. Do not start step 6 today. Three things for today. Requirements for step 6.**
  1. **Stage 5 step 5 accepted.** Step 6 — not on 29.09.
  2. **The discrepancy rule — on re-fetch data too** for a product whose webhook body is truncated: it holds the full current values and Shopify's `updatedAt`, and clothing with hundreds of variants is not rare. Done on 29.09 — I-116 item 11.
  3. **A lost webhook:** a foreign edit in the operation window will be picked up by reconciliation, but it will not become a discrepancy — into the known limitations (I-116 item 8). Only propose a cheap check in the reconciliation (same place).
  4. **A rule in CLAUDE.md:** stopped the worker for an edit — start it again before any long wait or a pause for the limit. On 29.09 it stood 17:42–19:33.
  5. **Step 6 — rollback**, the requirements verbatim:
     > - A rollback is the same kind of operation: a preview ("N will return, M we will not touch — changed after"), confirmation by number, bar, progress, "Stop", "Details", history, queue and the intersection rule.
     > - Compare before write: we return "was" only where our "became" stands now. Changed by another program — we do not touch, we write to discrepancies. Changed later through Mintwort — we do not touch, status "changed later in Mintwort".
     - **REPLACED BY D-127 (17.10):** the lines "Compare before write…", "we will not touch M — changed after" and everything about conflicts and "Changed later" on rollback. A rollback always returns the operation's "was", overwriting what was changed after; done on 27.10 — I-167.
     > - A rollback of a stopped operation — only the written rows.
     > - Buttons: "Roll back" in history and "Roll back what was written" in the bar.
     > - If we roll back an operation that holds the queue on pause because of discrepancies, launching the rollback lifts the pause; record who and why.
     > - A rollback is free: the tool catalog.bulk.rollback with price 0 in the registry.
     > - Rollback of a rollback: propose whether to allow it as an ordinary operation or not.
     > - A live check on sbe-seed, including the case when one product was changed after the operation by "another program".
     - **The engineer's proposal about rollback of a rollback — do not allow** in step 6: a rollback in history has no "Roll back" button, the row says "rollback of operation #N". To return an operation's values — run it again, as an ordinary operation. Why:
       - a rollback is free. A rollback of a rollback, if done with the same tool, is also free: one paid operation could be switched on and off endlessly — for example, promotional prices;
       - if allowed, then as a paid ordinary operation, but by mechanics it is a rollback: rows are taken from what the rollback wrote, the comparison waits for its "became". This is a second path into the code for a rare case.
       - The decision is Rostislav's; one can return to it when shops ask for it. — **Accepted: we do not allow (D-102 item 1).**
- **D-102** (2026-09-29, 20:34 local = 18:34 UTC; text — `docs/journal/2026-09-29.md`, section "20:34"). **A rollback of a rollback is not allowed. The discrepancy check on the reconciliation page — we do it, on 30.09, after step 6.**
  1. **A rollback of a rollback is not allowed** — the engineer's reason accepted (D-101 item 5): a rollback is free, and a rollback of a rollback would let one switch a paid operation on and off for free. To return the values, a person runs the operation again.
     - In step 6: a rollback in history has no "Roll back" button, and the API does not accept a rollback of a rollback.
     - D-127 does not change this: there is still no rollback of a rollback. D-127 replaced only what was said about conflicts and "Changed later" on rollback (D-101 item 5).
  2. **The discrepancy check on the reconciliation page — we do it** — the engineer's proposal to I-116 item 8: the "after write" rule also for the reconciliation page's products written by operations in the window. When — 30.09, after step 6.
- **D-103** (2026-09-30, 17:04 local = 15:04 UTC; text — `docs/journal/2026-09-30.md`, section "17:04"). **Context compaction comes without warning. Save state yourself, periodically; recognise compaction yourself.**
  1. Rostislav no longer warns about compaction and no longer reminds to save. The engineer saves himself, all the time: the day's journal, STATUS "Where we stopped", a commit — after each item and finding, before any long operation or wait.
  2. The engineer recognises compaction himself — the conversation begins with a retelling of the earlier one — and recovers by item 6 of the "Recording rule" without a reminder.
  - The rule is in CLAUDE.md, "Recording rule", item 8.
- **D-104** (2026-09-30, 17:22 local = 15:22 UTC; text — `docs/journal/2026-09-30.md`, section "17:22"). **Step 6 and the reconciliation check accepted. The pause after a rollback — only from new discrepancies. The discrepancy rule — on full sync too. Steps 7 and 8 — swapped.**
  1. **Rostislav's manual check of steps 4–6 — everything works:**
     - operation 421: +100% on 10 products;
     - his edit in Shopify — $450 on Alpine Backpack 00976;
     - the "Queue paused" bar;
     - the rollback preview "9 products will return";
     - rollback 422 "Finished: 9 of 9, discrepancies 1", 00976 kept $450;
     - he saw the warning before the operation.
  2. **Step 6 and the check on the reconciliation page accepted.** I-117 items 2 and 3 — agreed.
  3. **I-117 item 1 changes:**
     - a discrepancy already visible in the rollback preview ("we will not touch — changed by another program") does not put the queue on pause again: the person saw it and confirmed the rollback;
     - only new discrepancies pause — found while writing the rollback;
     - a test for both cases; the bar honestly shows whether the queue is stopped or not.
  4. **The "after write" discrepancy rule — on full sync too**, for products written by operations in the window.
     - Why: after an operation of more than 250 products the next reconciliation goes into a full sync — our own writes move `updated_at`. For large operations — the main case — the insurance against a lost webhook otherwise never works.
     - If it comes out expensive — figures to Rostislav, he decides.
     - **Done on 01.10 — I-119** (code `7b342ea`), live check — S-77. Cost: outside windows ~0%; a window on the whole catalogue — 2.4–2.8 s on a 58 s run (4.8%); live, a window on 260 products — 197 ms on 37.8 s (0.5%).
  5. **Steps 7 and 8 — swapped.** First acceptance: the ten D-071 scenarios, the registry, BL Bulk Product Edit as "another program". Deleting the test catalogue — last: if acceptance finds something to remeasure on 10,000, the catalogue will still be in place.
  6. **00976** — return the price from before operation 421 with a script, verify against Shopify. Done on 30.09 at 17:24: "Use" of the conflict of rollback 422 through the API, 165.58; all 26 values of 421 stand at "was" per Shopify.
- **D-105** (2026-10-01, 12:19 local = 10:19 UTC; text — `docs/journal/2026-10-01.md`, section "12:19"). **The report on D-104 accepted. Hot-path queries — check systematically on a journal of 2 million rows. OK on step 7.**
  1. **Items 1–5 of the 00:37 report accepted** — D-104 items 3 and 4 (I-119, S-77), 00976, the pause of rollback 422, steps 7 and 8 swapped. Rostislav called the `lastOf` finding (I-119 item 4) very valuable.
  2. **A systematic check of hot-path queries — part of step 7 acceptance:**
     - the list of queries: product webhook, write progress and operation batch, preview, "Details", history, reconciliation and full sync, the discrepancy rule;
     - a disposable database with a journal of ~2 million rows. Why so many: an operation on 10,000 products gives ~25,000 rows; daily operations with 90-day retention give millions;
     - EXPLAIN and the time of each query. A full scan or growth with the journal — fix, or show Rostislav with figures.
  3. **`shopify app dev` restarted by Rostislav** — check that webhooks arrive again.
  4. **OK on step 7 — acceptance:** the ten D-071 scenarios, the registry, BL Bulk Product Edit as "another program".
     - If the BL scenario needs Rostislav's hands in the admin — describe step by step what to press, in simple words, as for a person who sees the app for the first time.
- **D-106** (2026-10-01, 13:06 local = 11:06 UTC; text — `docs/journal/2026-10-01.md`, section "13:06"). **Q-051 decided: journal cleanup — in stage 5, no lower bound of history. The manual acceptance parts confirmed.**
  1. **Journal cleanup by D-073 — in stage 5, before the end of acceptance:** once an hour, the whole batch; do not touch batches with an unresolved last edit of a field. Plus:
     - delete in small portions — do not hold locks, do not slow webhooks and writing. A measurement on `sbe_t_960`: how long the cleanup of ~1 million rows takes and what the webhook and write-progress latency is meanwhile;
     - `discrepancies` and `events` — the same 90-day term. What to do with open events older than the term — the engineer's proposal;
     - history and rollback: for operations older than 90 days say directly in text that rollback is unavailable. They must not vanish silently.
     - **Done on 01.10 — I-120**, measurement — PERF, section 11, live check — S-78.
  2. **We do not make a lower bound of history in the discrepancy rule** (Q-051 item 2).
  3. **Both manual acceptance parts confirmed** — BL as "another program" and two managers.
     - In part 2 Solar Snowboard 00067 must not enter the engineer's operation of 1,000 products: otherwise his Confirm will get a refusal by intersection (D-098 item 4), not "Queued (#2)". Check the selection before "go".
  4. Rostislav will write "Ready for BL" when he sits down at the admin.
- **D-107** (2026-10-01, 13:13 local = 11:13 UTC; text — `docs/journal/2026-10-01.md`, section "13:13"). **The engineer's proposals on journal cleanup accepted.**
  1. **Open events older than the term** are deleted together with the discrepancy reports. The exception — an event of an operation that still holds the queue: it stays until the queue is continued.
  2. **The operation's and rollback's record stays** with a mark "purged" (`purged_at`); only the journal rows go. In history and in "Details" — a clear text that rollback is unavailable. The departure from D-071 item 1 ("the whole batch") accepted.
  3. A reminder: the D-106 item 1 measurement — cleanup of ~1 million rows in portions on `sbe_t_960`, its time and the latency of the webhook and write progress meanwhile.
- **D-108** (2026-10-01, 13:42 local; text — `docs/journal/2026-10-01.md`, section "13:42"). **Journal cleanup accepted. Figures must add up.**
  1. The journal cleanup (D-106 item 1, D-107; I-120, S-78) accepted.
  2. In the 13:47 report "+7 ms to p95" — but the webhook p95 went 21 → 37 ms, +16. Correct in PERF, section 11, and in S-78. Done: the increase is named by stream — webhook +16.4 ms, write progress +6.7 ms; the comparison with a Shopify mutation — for writing only.
  3. Continue step 7.
- **D-109** (2026-10-01, 14:06 local = 12:06 UTC; text — `docs/journal/2026-10-01.md`, section "14:06"). **The 13:57 report accepted. Money — in the currency's digits, systematically.**
  1. The 13:57 report accepted: figures by stream, step 7 without Rostislav.
  2. A question: "Found a bug: `tool_id` is wrongly bound to `rollback_of…`" in the course of the reverse experiment — an error in the product code or in the corruption script? If in the code — a fix, a commit and a test.
  3. A value with four digits ("499.3600") breaks an edit a second time: the rollback (S-75), now the price return. **Fix systematically, in one place, not in each path separately:** money that leaves the mirror and the journal outward — API, preview, report, "Use", rollback — always in the currency's digits.
  4. **The value check accepts "499.3600" as "499.36"** if the extra digits are zeros.
  5. **A test for every path** where a value from the database can go into an edit.
- **D-110** (2026-10-01, 15:58 local = 13:58 UTC; text — `docs/journal/2026-10-01.md`, section "15:58"). **Q-052 — option 1: each operation has its own pause.**
  1. **The "Continue the queue" button on a row lifts the pause of its own operation only.** The queue moves on when no pauses are left — the same as with a rollback. For each operation it is recorded who accepted its discrepancies.
  2. **An operation waiting in the queue because of pauses says which operations exactly hold it** ("waiting: the queue is held by operations #447 and #450") — so it is clear where to press.
  3. **A test for two cases:** two pauses — the first button lifts only its own, the queue stands; the second button — the queue moves. And a check in the admin with a screenshot.
  4. The rest as planned: in the morning the second wave, deleting the disposable databases, the final report of stage 5 acceptance.
- **D-111** (2026-10-01, 16:26 local = 14:26 UTC; text — `docs/journal/2026-10-01.md`, section "16:26"). **D-110 accepted. That is all for today.**
  1. A pause per operation (I-122, S-82) — accepted.
  2. Before the end of the day: everything committed, the worker running, no background tasks, at the top of STATUS what to do in the morning.
  3. In the morning — the second wave, deleting the disposable databases and the final report of stage 5 acceptance.
- **D-112** (2026-10-02, 14:10 local = 12:10 UTC; text — `docs/journal/2026-10-02.md`, section "14:10"). **Stage 5 accepted. Step 8 — deleting `sbe-seed`, step by step. Then the stage 6 plan — without code.**
  1. **Stage 5 accepted.** Mark in PLAN; the text of item 1 — under D-097: "Queued (#2)", the running operation is #1.
  2. **Three questions on the 13:13 report** — one line each in the journal and in the next report:
     - the reconciliation found 305 products, the shift is explained for 302 — what are the other 3;
     - ports 54557 and 54575 — a typo or different ones;
     - discrepancies in `sbe_t_1`: how many, from where, what the user sees; the 99 thousand in `sbe_t_961` — are they artificial.
  3. **Step 8 — deleting the test catalogue `sbe-seed`** (D-093, D-104 item 5):
     - a one-off script for a partner dev store only, otherwise exit; by default — a dry run;
     - only products with the tag `sbe-seed` are deleted, the real ones — Akappela and the rest — are not touched;
     - before deletion — the list of non-seed (id, `updatedAt`) into the journal. The dry run — exactly 10,000 seed and 35 non-seed. Other numbers — stop, a question to Rostislav;
     - a bulk mutation. Check on shopify.dev for 2026-07 `bulkOperationRunMutation` and `productDelete` with its arguments;
     - a trial on 5 seed products, then the rest. If refused — Shopify's answer verbatim and a fallback path, without starting it;
     - after deletion:
       - in Shopify 0 products with `sbe-seed`;
       - non-seed in place with the same `updatedAt`;
       - the full sync — 0 discrepancies;
       - the queue is free;
     - ~10,000 deletion webhooks: no failed jobs, the discrepancy window and events not flooded;
     - the rollback preview of an old operation whose products are deleted — a clear message, not a crash. If it crashes — fix, with a test and a reverse experiment;
     - no tokens or cookies in the script's output and in the logs.
  4. **Then the stage 6 plan (rights)** by platform-foundations §2. What is in it:
     - people through the online token (`associated_user`), the owner;
     - rights none / read / read+write for each tool, by default none;
     - the "allow everything" checkbox.
     - A plan only, without code; wait for OK.
- **D-113** (2026-10-02, 14:31 local = 12:31 UTC; text — `docs/journal/2026-10-02.md`, section "14:31"). **Delete all 10,020 products with `sbe-seed`, together with the 20 products of the 25.09 trial.**
  1. "35" is Rostislav's count (10,035 − 10,000) without the trial; stopping on the numbers is right.
  2. **Order:**
     - the trial — `--limit 5 --confirm 5 --keep 15`. After it check: exactly 5 left Shopify, exactly 5 deletions in the mirror, webhooks processed, no failed jobs;
     - only then — `--confirm 10015 --keep 15`;
     - after — everything from D-112 item 3: 0 products `sbe-seed`; the 15 remaining in place with the same `updatedAt` — checked against the list in the journal; the full sync — 0 new discrepancies; the queue free; discrepancies and events not flooded; the rollback preview of an old operation with deleted products — a clear message.
  3. **The checkmarks of stages 0–4 in PLAN** — set, with a reference to the acceptance decisions.
  4. **A question:** 14 discrepancies, but the warning says "changed 8 values": which 6 are not included and why — in one line.
  5. **The stage 6 plan** — without code, wait for OK.
- **D-114** (2026-10-02, 16:52 local = 14:52 UTC; text — `docs/journal/2026-10-02.md`, section "16:52"). **Step 8 accepted. The stage 6 plan — OK with corrections. Q-053…Q-059 decided. Start with Q-055 and step 1.**
  1. **Step 8 accepted.**
     - The label — "Gone from the shop: 10,000 products (24,831 values)".
     - Numbers throughout the UI — with a thousands separator, by one rule.
  2. **Do not build a 10,000 catalogue now.** For stage 6 the 15 demo products are enough; if more is needed — no more than 200 with the tag `sbe-seed`. The large catalogue — as a separate step before the pre-launch measurement.
  3. **The stage 6 plan — OK, with corrections:**
     - step 1, the online exchange trial, — first. Check specifically the refresh of the offline token through refresh after the online exchange, not only a request with the old access token;
     - refresh is consumed — record how it was recovered, stop, write to Rostislav;
     - into the journal — only the signs: email present, `email_verified`, `account_owner`, `collaborator`, whether `sub` matched the id. No addresses and tokens: the journal is in git;
     - into the plan — a table of registry tools after stage 6: what `read` and `read+write` mean for each — catalogue view, cell edit, bulk operation, rollback, Stop, "Continue the queue", history, Diagnostics, `access.manage`;
     - the author's rights taken away in the middle of an operation — the operation stops as on Stop, with the reason on the bar and in history. What was written stays, the rollback can be done by someone with rollback rights;
     - `ACCESS_RIGHTS`: after step 3 in dev — `enforce`, the stage 6 acceptance — in `enforce`. `open` — only an emergency rollback, not a mode before launch;
     - on the Access page — the date of a person's last sign-in. What is visible for a person without a verified email — propose.
  4. **Decisions:**
     - **Q-053** — as recommended: the bar and history — for those who have `read` on at least one catalogue tool;
     - **Q-054** — yes, its own tool `catalog.view`. In the tool table show how it differs from cell editing;
     - **Q-055** — yes: `POST /api/system/sync` — in development only. Now, as a separate commit, without waiting for stage 6;
     - **Q-056** — yes, mandatory. We write with our own offline token: without this check a staff member who is forbidden to edit products in Shopify would edit through us. Take from `associated_user_scope` at every exchange;
     - **Q-057** — the transition:
       - until the owner saves the settings on the Access page, rights are taken from Shopify: `write_products` present — `read+write` on catalogue tools; only `read_products` — `read`; `access.manage` — the owner only;
         - **changed by D-119 (06.10):** until saved through us only the owner edits. Someone to whom Shopify gives access to products is not above `read`: Shopify gives `write_products` to the "view only" role too (S-87). Shopify's scope only restricts;
         - **changed by D-121 (06.10, 15:30) — the original rule returned, with a different source:** until saved — what Shopify lets the person edit, by probing with their online token (S-88). "Edits prices" — prices, "edits products" — titles, otherwise view only. The scope still only restricts;
       - once saved — the owner's settings apply, new people are `none` by default;
       - at the owner's first visit to Access — a list of people who have already worked, with their current rights;
       - **a correction to platform-foundations §2.1 and §2.6** — "`none` by default" applies after the owner has saved the settings on Access. Made on 02.10;
     - **Q-058** — yes: not above one's own level, nobody changes the owner's rights;
     - **Q-059** — yes, `access_changes`. Do not clean by the 90 days, there are few rows.
  5. **There is no second staff member on the dev shop yet.** By step 5 Rostislav will add a second — with a different email and reduced rights in Shopify, without the right to edit products (the Q-056 check). Before step 5 — write to him step by step what to set and where in the admin.
- **D-115** (2026-10-02, 18:01 Europe/Madrid; text in `docs/journal/2026-10-02.md`, section "18:01"). **Step 1, Q-055 and the numbers accepted. Step 2 — OK, with clarifications.**
  1. **Name and `locale`** are not documented in the Shopify response — we store them for display only, with no logic depending on them. If they are missing, show the email if `email_verified`, otherwise "User #id".
  2. **Rights from `associated_user_scope`:** `write_X` includes `read_X`; also handle the form where both arrive.
  3. **Repeat online exchange** — not once per 24 h, but at least once an hour and always before a bulk operation starts: otherwise rights cut in Shopify stay in force with us for up to a day.
     - Shopify does not answer on the exchange — use the person's last stored rights.
     - The person has never registered — refuse with a clear text.
  4. **Migration `tenant/012`** — OK as planned.
  5. **Time in the journal and in reports — in one time zone, Europe/Madrid, from `date`.** Where UTC stood next to local time — mark it.
  6. **Edit files only through Edit**, not through `node -e` or `sed`: it broke twice on 02.10.
  7. **Rollback preview of operation 390 in the real admin** — open it at the next live check, at step 4.
- **D-116** (2026-10-02, 20:01 Europe/Madrid; text in `docs/journal/2026-10-02.md`, section "20:01"). **Step 2 accepted. Step 3 — OK.**
  1. **Q-060 — option 1:** keep it, record it in ARCHITECTURE. Stop and the rights on Access take effect immediately; rights from Shopify — from the author's last exchange.
     - **The strip and Details show who started the operation**, so the owner knows whom to stop.
  2. **Migration first, then the code that uses it** — a rule in TROUBLESHOOTING and for future deployment. In dev — stop web too, or apply the migration before editing the code.
     - Reason: on 02.10 web ran on the step 2 code from 18:10:56, and `tenant/012` was applied at 18:17:07.
  3. **For step 3 — carried over from D-115 item 3:** if the exchange fails — the last stored rights; for a person who has never registered — refuse with a clear text. After step 3, in dev — `ACCESS_RIGHTS=enforce`.
  4. Two questions on the report — what `access_subjects` is, and the web logs for 18:10:56–18:17:07. The answers go in the journal and in the report.
- **D-117** (2026-10-06, 11:34 Europe/Madrid; text in `docs/journal/2026-10-06.md`, section "11:34"). **Step 3 accepted with corrections. Step 4 — OK after them.**
  1. **Stored rights when the exchange fails (D-115 item 3) — only when Shopify is unavailable:** no connection, timeout, 5xx, 429.
     - Shopify answered with a refusal (400/401/403) — that is a refusal, not a failure: confirmation does not pass, with a clear text.
     - The live check of 02.10 — operation 468 was confirmed after a 400 — went through the wrong branch. Fix it, a test for both branches, a reverse experiment.
  2. **`perf-script` is not a person:** an explicit test subject, development only, does not go through the "Shopify did not answer" branch. On the Access page — hidden, or explicitly marked as a test subject.
  3. **Live checks — only on `sbe-seed` products**; do not touch the demo catalogue (Akappela, snowboards and the rest). This cancels "15 demo products are enough for stage 6" (D-114 item 2). Generate 50 `sbe-seed` products and work with them. In the journal: operation 468 ran on a demo product, there was no write.
  4. **Confirm** that `operations-page` and `stage3-acceptance` are enabled and that skip and todo are 0 in a full run.
  5. **The reverse order for dropping tables and columns — confirmed:** first the code that no longer uses them, then the migration.
  6. **Q-061 — restrict by Shopify, and read:** no `read_products` and no `write_products` — neither `catalog.view` nor catalogue tools, even with the checkbox ticked.
  7. **Step 4:**
     - check in the real admin, plus 1333 and 1920 in local Chromium;
     - the transitional state of Q-057 is visible on the page: until the owner saves — rights from Shopify; at the owner's first sign-in — people who already worked, with their current rights;
     - at the same time — the rollback preview of operation 390 in the real admin.
  8. **Before step 5** — step by step: how to add a second staff member on the dev shop and which rights to give them.
  9. **Products table** — remove its own vertical scroll and the height limit (Rostislav's line with a screenshot).
  10. **Operation 468 "hangs" for 4 days** — find out why: the "one day" rule does not work or is described wrongly; fix it or correct the description, with a test.
- **D-118** (2026-10-06, 13:24 Europe/Madrid; text in `docs/journal/2026-10-06.md`, section "13:24"). **Corrections to step 3 and step 4 accepted.**
  1. **The second staff member is added** to the dev shop: the invitation is accepted, SBE Dev opens. Access to the SBE Dev app had to be given to the role separately. The first "Save" on Access has not been pressed.
  2. **Finding:** for the role "Products — only View and View cost", cell editing opened in the table, the checkboxes and "Bulk edit all found (65)" are visible. Rostislav closed the edit with Esc without saving. Find out:
     - `write_products` arrived — Shopify does not reflect the roles' granular rights in `associated_user_scope`, so the Q-056/Q-057 protection does not hold on it. Check against shopify.dev what `associated_user_scope` reflects and how to reliably learn a person's right to edit products. **Do not change code** — options with a recommendation, wait for OK;
     - `read_products` arrived — it is our error: find it, fix it, test, reverse experiment, check live.
     - In any case — check from the journal and from Shopify that there is not a single write from the second staff member and that Akappela is not changed.
  3. **Step 5 — after that.** Then:
     - Rostislav presses the first "Save" on Access on the engineer's command;
     - stopping on a revoked right — through a write pause, as with 468;
     - only `sbe-seed` products;
     - For Rostislav — step by step, one action at a time, with what he should see.
- **D-119** (2026-10-06, 13:48 Europe/Madrid; text in `docs/journal/2026-10-06.md`, section "13:48"). **Q-062 — option 3: option 1 right away, then a live experiment for option 2.**
  1. **Option 1, now:**
     - writing through us — only by the owner's settings on Access. Until the first "Save" a non-owner gets at most `read`: views and makes previews, does not edit and does not confirm;
       - **changed by D-121 (06.10, 15:30):** until the first "Save" — rights by a probe with the person's online token: "edits prices" — prices, "edits products" — titles, otherwise view only. After "Save" — the owner's settings, the probe only narrows them (a cap per field);
     - the Shopify scope is the upper limiter: no product scope — no catalogue; `read_products` — no writes;
     - on Access — remove "Products in Shopify: Can edit": it is untrue. An honest caption: Shopify reports only general access to products, without the role's details;
     - update D-114 / Q-057 and platform-foundations §2 — the transitional rule changed; mark S-65 as refuted by the live check (S-87);
     - test, reverse experiment; live — the second staff member loses cell editing, checkboxes and "Bulk edit".
  2. **Option 2 — an experiment in development only, writing nothing:**
     - a probe with the person's online token right after the exchange, the token not stored;
     - the same mutations we write with: `productVariantsBulkUpdate` with a price field and `productUpdate` with title — on a non-existent id;
     - in the log — only the flag: `ACCESS_DENIED` or a "not found" error, and the error code;
     - cases: Rostislav (owner); the second staff member with the role "View only"; "Create and edit" without "Edit price"; with "Edit price". Rostislav changes the role on command, step by step;
     - the main operation — prices: does the probe distinguish the "Edit price" right — we need to know;
     - the result — a "role → Shopify response" table and a recommendation. **Embed option 2 — only after OK.**
  3. **Step 5 — after that**, as agreed (D-118 item 3).
- **D-120** (2026-10-06, 14:50 Europe/Madrid; text in `docs/journal/2026-10-06.md`, section "14:50"). **What `read` means on a bulk operation and on rollback; "Close"; live operations — only on an `sbe-seed` selection.**
  1. **`read` = preview** (D-119, the stage 6 plan). Checkboxes, "Bulk edit" and the panel are visible, the preview works. In the place of confirmation — a clear text: "You can preview, but applying needs the store owner's permission". The same — "Roll back what was written" with `read` on rollback.
     - At 13:50 the engineer expected "no checkboxes and Bulk edit" for the second staff member — a mistake in the expectation, not in the code.
  2. **"Close":** if it closes the operation for everyone — do not give it to a user with `read`. Checked: "Close" writes a mark only into the settings of the person who pressed it (`user_prefs`) — for the others the operation stays. So leave it to everyone.
  3. **The engineer checks the refusal at confirmation on their own, only on `sbe-seed`.**
  4. **In live operations — never "Every product"** (65 — with the demo products), only an `sbe-seed` selection.
- **D-121** (2026-10-06, 15:30 Europe/Madrid; text in `docs/journal/2026-10-06.md`, section "15:30"). **Q-063 — option 1: the probe as a cap per field, with amendments.**
  1. **The flags are named after what was verified:**
     - "edits products" — a `productUpdate` probe with title;
     - "edits prices" — a `productVariantsBulkUpdate` probe with a price.
     - Not "variants": SKU and barcode are not verified by a probe.
  2. **Fields and probes:** list the fields we write today and the probe of each. compare-at price, if we write it, goes into the price probe.
     - **changed by D-122 (16:29):** compare-at price goes into the price probe in any case, by the same `productVariantsBulkUpdate` with both fields.
     - **Registry rule:** every field names its probe. A field without a verified probe is not written by a non-owner.
     - A new field — a new probe in the experiment before release.
  3. **Until the first "Save" — rights by the probe** (the original rule of Q-057: what the owner gave in Shopify is what there is):
     - "edits prices" — prices are allowed;
     - "edits products" — titles are allowed;
     - otherwise — view only.
     - After "Save" — the owner's settings, the probe only narrows them.
     - Risk — Shopify changes the order of its checks, and the probe stops narrowing — record it in ARCHITECTURE. Update D-119 and platform-foundations §2.
  4. **Migration `tenant/015` — before the code.** Tests, reverse experiment.
  5. **Live, only `sbe-seed`:**
     - on the current role (with "Edit price") the second staff member on Access and in the table — titles yes, prices yes;
     - then Rostislav, on command, removes "Edit price" — prices are closed with a clear text, titles are not.
  6. "Edit cost" does not matter: we do not write cost.
- **D-122** (2026-10-06, 16:29 Europe/Madrid; text in `docs/journal/2026-10-06.md`, section "16:29"). **D-121 is not closed: reverse experiment 38 of 49 — not done.** Uncaught substitutions are holes in the tests of the code that decides who changes prices.
  1. **Tests for all 10 uncaught ones:**
     - "overwrite" and "retry" of a price for a person without prices;
     - cell edit;
     - saving the probe;
     - the price mutation;
     - access by roles;
     - `/api/tools` fields;
     - rollback;
     - refusal and stop texts.
  2. **The main thing — E5: the probe and the worker's write are the same mutation.** The probe is built by the same code that builds the worker's mutation (one source). The test is for that, not for the variables.
  3. **F4** — remove the duplicate from `grantedLevel`.
  4. **compare-at price — into the price probe:** the same `productVariantsBulkUpdate`, both fields. Do not leave it without a probe.
  5. **The reverse experiment — in full**, up to 48 of 48 (or however many remain after F4). Do not touch the files.
  6. Then — live, as in D-121 item 5, only `sbe-seed`. A report with the results of D-121, at the end — "Recorded: … commit …". Then step 5.
  7. **Then step 5**, as agreed (D-118 item 3).
- **D-123** (2026-10-07, 13:39 Europe/Madrid; text in `docs/journal/2026-10-07.md`, section "13:39"). **Stage 6 accepted.**
  1. **Stopping on a right with a partially written operation** — the engineer checks it alone, without Rostislav, on a test subject and only `sbe-seed`. An operation of several portions, the right is revoked between portions; how to arrange it is the engineer's decision. Expected: what was written stays, the rest is not written, the reason is on the strip and in the history, rollback of what was written works. The result — one line in STATUS.
  2. **The rest "by tests only"** — a new person after "Save" gets `none`, the main checkbox on a person, editing rights by a non-owner — in STATUS as a list for a live check with a third person before launch.
  3. **Diagnostics** — hide the tab from everyone except the owner, now, as a small edit.
  4. **The second staff member's role** was returned by Rostislav: View, Create and edit (with Edit price). Bulk edit on Access — return it when the engineer says.
  5. **Next — the stage 7 plan** (plans, credits, App Pricing, lab) per platform-foundations §3: a plan only, no code. Separately, step by step, what is needed from Rostislav: Partner API (he creates the key as the organization owner), how to check plans on the dev shop, the decisions that are his. Wait for OK.
  6. Before the context is compacted — update "Where we stopped" and the day's journal, commit; after compaction — recovery per item 6 of the recording rule.
- **D-124** (2026-10-14, 12:17 Europe/Madrid; text in `docs/journal/2026-10-14.md`, section "12:17"). **The stage 7 plan accepted with amendments and decisions.** The plan is in STATUS, "Stage 7 — … work plan".
  1. **Free** — 500 points for a month from the date of the first install (D-090, `first_installed_at`); reinstalling does not reset it.
  2. **A plan change — as in Shopify.**
     - Down: until the end of the paid cycle everything stays as before, from the new cycle — the points of the new plan; there is no negative balance.
     - Up: if Shopify starts a new cycle — the full points of the new plan; if the cycle is the same — a top-up to the points of the new plan minus what was spent in this cycle.
     - What Shopify does on an upgrade — find out in step 0.
  3. **Plan and balance — before every spend:** confirming an operation and a cell edit — a fresh check of the plan and the balance. The worker works within the reserve. Plus the paths from the plan: return from the plans page, opening the app (a copy older than 1 hour), the daily sweep.
  4. **All five current tools — in all plans, including Free.** The plans differ only in points. Rollback is always free, everywhere.
  5. **At 10% of balance left** — a red banner at the top: "N points left, renew DD.MM" and a button to a higher plan. At zero, spending is blocked, rollback works.
  6. **Plans for SBE Dev:** Free; Paid — $17.77/month and $177/year, 17-day trial.
  7. **Top-up of points — the engineer's amendment accepted.**
     - In step 0 — both unknowns of S-67: the usage counter on Free; one-time Billing API purchases next to App Pricing. Documentation, and if it is silent — a probe on the dev shop.
     - In step 1 — the balance check as "balance + allowed overdraft (now 0)".
     - The top-up itself is not built in stage 7.
     - Direction for later — option 1: overdraft beyond the plan; the owner turns it on and sets the monthly ceiling, which we hold. The price per 1,000 points is decided by Rostislav.
     - Option 2 (one-time Billing API purchases) is not used without explicit permission in the documentation.
  8. **Start with step 0.** The exact list of Partner API client rights — to Rostislav before he creates the client.
- **D-125** (2026-10-16, 18:09 Europe/Madrid; text in `docs/journal/2026-10-16.md`, section "18:09", `/goal`). **Q-067 — yes: `plan_handle` from the return URL is not a source of the plan.**
  1. The return URL from the plans page only triggers a direct `activeSubscription`; the plan and points come only from the Partner API response. `plan_handle` is not written into the plan copy (S-89).
  2. Refines D-090 item 2 ("we take the state from the return parameters … and from the Partner API") and foundations §3.7, §4 — corrected on 16.10 with the mark D-125.
  3. Together with `/goal`: autopilot to the end of the scope of AUTOPILOT §2; stage 7, step 1 — before the migrations, close R-19 (balance and reserve — in `sbe_core` per D-090 item 8) and R-18 (b, c).
- **D-126** (2026-10-17, 10:50 Europe/Madrid; text in `docs/journal/2026-10-17.md`, section "10:50"). **Q-071 — yes, C-3 confirmed.** In `config/business.json` a switch keeps only the safe default, the one recommended by the engineer and the Revizor and already decided by Rostislav; nothing else is built; if the safe and the recommended coincide — there is no key, the rule is in code. It was the engineer's decision I-152 — now it is Rostislav's decision.
- **D-127** (2026-10-17, 10:50 Europe/Madrid; text in `docs/journal/2026-10-17.md`, section "10:50"). **Q-072 and the stage 5 rollback rule — rollback always restores "was".** It replaces in D-101 and D-102 everything about conflicts and "Changed later" on rollback.
  1. Rollback = put back the recorded "was" of the operation for each of its products and fields. Always, whatever the age of the operation.
  2. No "changed since" checks and no conflicts on rollback. If someone changed it afterwards — in the admin, by another app, by another operation — rollback overwrites it. A person starts the rollback and is responsible for it.
  3. Remove from rollback the conflicts, "Use", "Changed later in Mintwort" and everything tied to them, together with the tests. Rollback is still free.
  4. Tests: A(10) → B(5) → roll back B → roll back A = all 10 at the original; A → B → roll back A = all 10 at the "was" from A, B's changes overwritten; an edit in the admin after A → rolling back A overwrites it.
  5. Do it right after the current step (stage 8 step 4), before the big check of stage 7, through the Revizor. Rewrite M5-1 and Q-072 (decided), correct DECISIONS and foundations.
- **D-131** (2026-12-03, 16:05 Europe/Madrid). **The store owner gets everything.**
  - In the open edition the store owner has every tool there is.
  - Owner-only actions that were development-only become available in production. The first is the full sync: `POST /api/system/sync` (still the `everything` guard), with a "Run full sync" button on Home shown to whoever may use every tool. Q-055 is lifted.
  - Routes of extensions stay development-only (HOOKS_AND_EXTENSIONS §5): they have no tool check yet.
- **D-129** (2026-12-02, 13:11 and answers to questions 13:2x Europe/Madrid; `docs/journal/2026-12-02.md`, section "13:11"). **An open project instead of a commercial one.**
  1. The project is published on GitHub as open — Rostislav no longer sees commercial interest.
  2. **Plans and points are turned off by one switch**, off by default. The code of plans, points, App Pricing and the Partner API is not deleted and not commented out in blocks. At the call sites — a bypass and the comment "BILLING — off in the open version". The tests of the plan modules stay. Everything is allowed to everyone, without limits.
  3. **Staff rights (Access) stay**: this is protection of the shop, not a sale. The owner can do everything, the others — what he gave them.
  4. **On GitHub — a clean copy**: a new repository without commit history and without internal files — journals, correspondence with the Director, the Revizor's memory, QUESTIONS-ROSS and the like — without Rostislav's email and shop names. The engineer prepares the copy locally, Rostislav publishes.
  5. Documentation for a person and for Claude Code: installation on one's own VPS over SSH, server requirements, connecting to Shopify, screenshots. Where something changes in a year — at the discretion of the agent who installs.
  6. Before that — end-to-end runs in the real admin.
- **D-128** (2026-10-28, 12:21 Europe/Madrid; `/goal` — `docs/journal/2026-10-28.md`, section "12:21", item 4). **Q-075 — option 2: the bulk-edit preview in the background for large catalogues.** A job in the queue; the page shows "preparing the preview: N of M" and polls the draft. After that — repeat the measurement on a large catalogue the same way as in S-96.

## Check against Shopify documentation and dependencies (stage 0, step 2)

Checked 2026-09-22 against the allowed sources (D-019). Each item is a claim and the page on which it was checked.

### S-01. Admin GraphQL API version

**We pin `2026-07`** — the latest stable at the start.
Versions are released quarterly at 17:00 UTC on the first day of the quarter, each supported for at least 12 months. `2026-07` was released 2026-07-01, available until 2027-07-16 15:00 UTC.
**Attention:** the next version `2026-10` is released 2026-10-01, that is, 9 days after this check. We do **not** move to it automatically: the version is pinned in the config, changing it is a separate decision.
Source: https://shopify.dev/docs/api/usage/versioning

### S-02. App Bridge and session token (ID token)

- Function: `const token = await shopify.idToken();` — returns `Promise<string>` (a JWT). Available on the global `shopify` object.
- **The ID token lives for one minute.** It cannot be cached; a fresh one is taken for every request. App Bridge may return a cached token with less than a minute left — one cannot count on the full minute of life.
- In the documentation the ID token is officially called exactly ID token; "session token" is the former name. In our code we use `idToken`; in the project documents the term "session token" stays as a synonym.
- **A useful finding:** the fetch interceptor in App Bridge itself adds the ID token to requests to the app's domain. Our `public/app/api.js` sets the `Authorization: Bearer` header explicitly anyway — this does not interfere and does not depend on the interceptor's behavior.
- The ID token is sent **only to our own backend**, never to a third party: verifying the signature requires the client secret.
Sources: https://shopify.dev/docs/api/app-bridge-library/apis/id-token , https://shopify.dev/docs/apps/build/authentication-authorization/id-tokens

### S-03. What `session.js` checks in the ID token

The signature is HS256 (HMAC-SHA256) with the client secret as the key. Claims:

| claim | check |
|---|---|
| `exp` | in the future |
| `nbf` | in the past |
| `aud` | equals the app's client ID |
| `iss` and `dest` | match by host name |

Not checked, but read: `sub` (the staff member — this is our `ctx.userId`), `sid` (session), `jti`, `iat`.
If any check fails — **401 before touching the token endpoint**.
Source: https://shopify.dev/docs/apps/build/authentication-authorization/id-tokens

### S-04. Token exchange

A single endpoint: `POST https://{shop}.myshopify.com/admin/oauth/access_token`.

| parameter | value |
|---|---|
| `client_id`, `client_secret` | the app's credentials |
| `grant_type` | `urn:ietf:params:oauth:grant-type:token-exchange` |
| `subject_token` | the ID token |
| `subject_token_type` | `urn:ietf:params:oauth:token-type:id_token` |
| `requested_token_type` | `urn:shopify:params:oauth:token-type:offline-access-token` (by default) |
| `expiring` | `1` — an expiring token, `0` — by default, non-expiring |

Source: https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens

### S-05. Offline tokens expire — this is mandatory for us

**Public apps must use expiring offline tokens for GraphQL Admin API requests from 1 January 2027.** New public apps can no longer get non-expiring tokens for the Admin API.

| token | lifetime |
|---|---|
| expiring offline access token | **1 hour** (`expires_in = 3600`) |
| its refresh token | **90 days** (`refresh_token_expires_in = 7776000`), use may shorten the lifetime |

The documentation requires reading `expires_in` from the response, not hardcoding the duration.

**Consequence for DATA_MODEL:** the fields `shop_tokens.expires_at` and `shop_tokens.refresh_token_enc` change from "if applicable" to **mandatory and NOT NULL**. We request `expiring: true` from the very start — otherwise we would have to migrate by January 2027.

Refresh rules:
- **no active merchant session** (worker: sync, write, webhooks) → refresh with the stored `refresh_token`;
- **there is an active session** (a request from the admin) → not a refresh, but a repeated token exchange with the current ID token;
- **both must not be done at the same time for one shop**: each operation invalidates the result of the other, and one of the two tokens received arrives already invalid;
- refresh token rotation: each refresh returns a **new** access token and a **new** refresh token, both must be saved.

Source: https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens

### S-06. Support in `@shopify/shopify-api`

Version **15.0.0**, `engines.node >= 22.0.0`. Both needed functions are present:

```js
await shopify.auth.tokenExchange({
  sessionToken, shop,
  requestedTokenType: RequestedTokenType.OfflineAccessToken,
  expiring: true,
});                                   // → Session with an access token and a refresh token

const {session} = await shopify.auth.refreshToken({shop, refreshToken});
```

Sources: https://github.com/Shopify/shopify-app-js/blob/main/packages/apps/shopify-api/docs/reference/auth/tokenExchange.md , https://github.com/Shopify/shopify-app-js/blob/main/packages/apps/shopify-api/docs/reference/auth/refreshToken.md

### S-07. Managed installation

Shopify itself performs installation and scope updates. **The app does not need OAuth callback routes.** On the first open, the embedded app receives an ID token and exchanges it for an access token. This confirms the scheme from ARCHITECTURE, section 4.
Source: https://shopify.dev/docs/apps/build/authentication-authorization/app-installation

### S-08. Webhook headers and HMAC verification

| header | purpose |
|---|---|
| `X-Shopify-Hmac-SHA256` | the signature in base64 |
| `X-Shopify-Webhook-Id` | **unique per delivery — this is the deduplication key** |
| `X-Shopify-Event-Id` | links deliveries produced by **one** merchant action; the same value arrives across several subscriptions |
| `X-Shopify-Topic` | the topic |
| `X-Shopify-Shop-Domain` | the shop domain |
| `X-Shopify-API-Version` | the API version of serialization |
| `X-Shopify-Triggered-At` | the event time |

Verification: HMAC-SHA256 of the **raw body** with the client secret as the key, compared timing-safe. `express.json()` parses the body before our code, so `express.raw()` is mounted on `/webhooks/*`.

Shopify timeouts: 1 second for the connection, **5 seconds for the whole request**. Any response outside the 200 range, including 3xx, counts as an error. This directly confirms our "verified HMAC → into the queue → 200 at once".

The discrepancy with DATA_MODEL is raised as question Q-013.
Source: https://shopify.dev/docs/apps/build/webhooks/subscribe/https

### S-09. Declaring webhooks in `shopify.app.toml`

```toml
[webhooks]
api_version = "2026-07"

[[webhooks.subscriptions]]
topics = [ "app/uninstalled" ]
compliance_topics = [ "customers/redact", "customers/data_request", "shop/redact" ]
uri = "/webhooks"
```

Subscriptions declared in the toml are **app-specific**: they apply equally to all shops that installed the app, and they do not need to be registered through the API. While `shopify app dev` is running, changes are picked up automatically for the dev shop; for production — `shopify app deploy`. Shopify recommends exactly this way.
Sources: https://shopify.dev/docs/apps/build/cli-for-apps/app-configuration , https://shopify.dev/docs/apps/build/webhooks/subscribe

### S-10. Creating an app without a web template

Two ways:
- `shopify app init --template none` — the `--template` flag accepts `reactRouter|none`, but the command lays out a **new** project directory;
- **`shopify app config link`** — "you can create a new app with this command to start with a default configuration file", and the configuration file is created in the current directory.

**We take `shopify app config link`**, because the repository and documents already exist and there is nothing to lay a template over, and no reason to. The CLI login is done by Rostislav.
Sources: https://shopify.dev/docs/api/shopify-cli/app/app-init , https://shopify.dev/docs/api/shopify-cli/app/app-config-link

### S-11. `shopify.web.toml` and environment variables from the CLI

```toml
roles = ["backend"]

[commands]
dev = "npm run dev"
```

Fields: `roles`, `auth_callback_path`, `webhooks_path`, `port`, `[commands].dev` (required), `[commands].build`.
The CLI passes to the process: `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `HOST` / `APP_URL`, `PORT` / `SERVER_PORT` / `BACKEND_PORT`, `SCOPES`.
**Consequence for `config.js`:** the key, the secret and the app URL arrive in dev from the CLI through the environment, not from `.env`. `.env` stays the source for the DB, Redis and the encryption key. `config.js` reads both sources, the environment from the CLI takes priority.
Source: https://shopify.dev/docs/apps/build/cli-for-apps/app-structure

### S-12. MariaDB

The current LTS release is **MariaDB 12.3** (three years of support). 13.0 is a rolling release, 13.1 is in development. We take 12.3.
Source: https://mariadb.com/kb/en/mariadb-server-release-dates/

### S-13. BullMQ and Redis

- `maxmemory-policy` **must** be `noeviction`: otherwise Redis may evict queue keys, and correctness is lost.
- AOF persistence is recommended, "once per second is enough for most applications".
- ioredis: for the client passed to `Worker`, `maxRetriesPerRequest` **must** be `null`, otherwise BullMQ throws an exception. For the producer (web, which puts jobs on an HTTP request) we leave the default, so a request does not hang forever when Redis is unavailable.

**Consequence:** `core/redis.js` returns two clients with different settings — `producer` for web and `consumer` for worker.
Sources: https://docs.bullmq.io/guide/connections , https://docs.bullmq.io/guide/going-to-production

### S-14. How edits of `shopify.app.toml` reach Shopify

Checked 2026-09-22. **The documentation contradicts itself on this point, and it is worth knowing in advance.**

- The page on webhook subscriptions says directly: "Save the file. If `app dev` is running, the version updates automatically for your dev store. Run `shopify app deploy` to release the change to production." That is, while `shopify app dev` is running, toml edits are picked up for the dev shop by themselves.
  Source: https://shopify.dev/docs/apps/build/webhooks/subscribe
- The page about the config files themselves does not confirm this and says only: "After you've made changes to your configuration file, you can run the `deploy` command to create and release a new app version".
  Source: https://shopify.dev/docs/apps/build/cli-for-apps/manage-app-config-files
- The `shopify app dev` reference says nothing at all about configuration: "Builds and previews your app on a dev store, and watches for changes".
  Source: https://shopify.dev/docs/api/shopify-cli/app/app-dev

**The working rule we adopt:** we edit the toml while `shopify app dev` is **stopped**, then start it again. If after the restart the scopes or webhook subscriptions have not been picked up — run `shopify app deploy` and check again. For production `shopify app deploy` is mandatory in any case.

The reason for this caution: scopes and compliance webhook subscriptions are at stake. A scope that silently did not apply at stage 1 looks like a mysterious access error, not like an undeployed config.

**Scopes under managed installation.** Shopify itself performs installation and scope updates, the app needs no separate OAuth routes (S-07). When the list of scopes changes, the merchant confirms them the next time the app is opened.

### S-15. Subscription format in `shopify.app.toml` (a refinement to S-09)

Checked against the configuration reference:

- `uri` can be a **relative path** starting with a slash (`/webhooks`) — then it follows the app URL and needs no edit when the tunnel changes;
- compliance topics are declared by the `compliance_topics` field **inside** the `[[webhooks.subscriptions]]` block; **the current reference has no separate `[webhooks.privacy_compliance]` section**;
- a subscription also has optional `filter` and `include_fields` — they will be useful at stage 1, to avoid receiving extra product fields;
- in the `[build]` section `automatically_update_urls_on_dev` and `dev_store_url` are documented. The field `include_config_on_deploy`, which the CLI generated, is **not described** in the reference; left as is, because the current CLI version itself wrote it.

Source: https://shopify.dev/docs/apps/build/cli-for-apps/app-configuration

### S-16. Why `shopify app dev` reached into the donors, and why the toml does not cure it

**What happened.** The first run of `shopify app dev` failed on `npm install` inside `reference/botoscope-engine`: it has the dependency `tdl-tdlib-addon`, which builds through node-gyp and needs Python and a toolchain. That donor has nothing to do with our app.

**What the facts showed.** In the npm logs there are three installs with the same timestamp (16:36:39), that is, parallel:

| directory | result |
|---|---|
| project root | success |
| `reference/botoscope-engine` | **failure**, `node-gyp rebuild`, `error code 1` |
| `reference/new-wolf-site` | success |

**The cause, found in the CLI code** (`@shopify/cli/dist/chunk-Y5PRPHLQ.js`). The app's dependency installation is arranged like this:

```js
let n = await D(r(e.directory, "**/package.json"), {
  ignore: [r(e.directory, "node_modules/**/package.json")],
  cwd: e.directory, onlyFiles: true, deep: e.deep
});
await Promise.all(n.map(async t => { ... }));   // install in every directory found
```

That is, the CLI walks the **whole project folder by the mask `**/package.json`**, excluding only `node_modules/**`, and runs the install in every directory found, in parallel. Neither `shopify.web.toml`, nor roles, nor the presence of an extension manifest affects this.

**Why `web_directories` and `extension_directories` do not help.** They exist (`web_directories` — "paths where the CLI looks for the app's web files", the root by default; `extension_directories` — `["extensions/"]` by default), but they control the **discovery of webs and extensions**, not this walk. The dependency install goes by the `package.json` mask and is not limited by config.
Source: https://shopify.dev/docs/apps/build/cli-for-apps/app-configuration

**`.gitignore` is not read.** In the code above there is exactly one exclusion and it is hardcoded — `node_modules/**`.

**`.shopifyignore` does not fit.** The CLI has it, but it relates to themes: its exclusion list is `templates/*.json|liquid`, `.git`, `node_modules`, `*.toml` and the like, and it applies to walking theme files, not to installing the app's dependencies.

**Conclusion.** The walk cannot be reliably restricted by means of `shopify.app.toml`. Even if a workaround were found, it would rest on an implementation detail of the CLI and would break on update. Hence D-035: the donors live outside the project folder. This is also more right in substance: donor code is not part of the app, it is read-only and never went into git.

**What was done:**

1. Removed `node_modules` from `reference/new-wolf-site` (86 packages), left over from that run. In `botoscope-engine` the install failed before `node_modules` was created, so there was nothing to remove. The CLI also overwrote `reference/new-wolf-site/package-lock.json` — a donor file, it does not affect our work.
2. The folder was moved whole to `D:\projects\_claude\sbe-reference\` together with the ZIP archives.
3. Checked: the project folder has **exactly one** `package.json` left — the root one.
4. The origin markers in code were rewritten from `// Origin: reference/…` to `// Origin: sbe-reference/…`; the paths were updated in CLAUDE.md, SOURCES.md, ARCHITECTURE.md, HOOKS_AND_EXTENSIONS.md, PLAN.md, README-ROSS.md.
5. Both masks are left in `.gitignore` and `.dockerignore`, in case a copy of the donors ends up inside the project again.

### S-17. npm package versions (checked with `npm view`, 2026-09-22)

| package | version | engines.node |
|---|---|---|
| express | 5.2.1 | >= 18 |
| nunjucks | 3.2.4 | >= 6.9.0 |
| compression | 1.8.2 | >= 0.8.0 |
| dotenv | 18.0.3 | >=12 |
| @shopify/shopify-api | 15.0.0 | >=22.0.0 |
| knex | 3.3.0 | >=16 |
| mysql2 | 3.24.4 | >= 8.0 |
| ioredis | 6.0.0 | >=20.0.0 |
| bullmq | 6.3.8 | >=14.17.0 |
| chalk | 6.0.0 | >=22 |
| nodemon (dev) | 3.1.14 | >=10 |

No package conflicts with Node 26 (D-018).

### S-18. "Invalid path" on the first open: the cause is the web process role

Symptom: the app installed, but in the iframe instead of the page — `Invalid path /?admin_theme=admin&embedded=1&hmac=…&host=…&id_token=…&shop=…`.

**The text is not ours.** Our 404 has the fixed string "Page not found", with no path in it. The source is the CLI's own reverse proxy, `@shopify/cli/dist/chunk-QTJCCOAG.js`:

```js
function ln(t, e, r = false) {            // choose the target by path prefix
  let o = e.url ?? "/";
  for (let n in t) if (o.startsWith(n)) return t[n];
  return r && t.websocket ? t.websocket : t.default;
}
// ...
n.statusCode = 500;
n.end(`Invalid path ${o.url}`);
```

The proxy routes by path prefix, and if nothing matched and there is no `default` target — it answers 500 and prints the **full request URL**, together with `id_token`.

**The cause.** `shopify.web.toml` had `roles = ["backend"]`. The root path goes to the **frontend** role; backend is mounted under a prefix. The documentation says directly: "In the case of a single-process app, include `backend` in the list of roles as well", that is, a single-process app must have two roles. With `backend` alone the proxy had no `default` target, and Shopify's very first request — to the app URL, that is, to the tunnel root — never reached our Express at all.

Fixed: `roles = ["frontend", "backend"]`. This was an error in the config, not in the app.
Source: https://shopify.dev/docs/apps/build/cli-for-apps/app-structure

**A side observation worth keeping in mind:** an outside component in the chain (here — the CLI proxy) can print our URL with a live ID token, and we cannot influence that. This is one more argument for D-036: the fewer places we carry the token to ourselves, the better.

### S-19. Empty page and "session expired": the host clock is 13 seconds behind

Symptom: `/app` opens, the menu and Diagnostics are in place, but all fields are empty and there is a yellow banner at the bottom. Reloading does not help.

**The text is ours**, `errors.session_expired` — `public/app/home.js` shows it on a 401 from `/api/*`. So the session middleware rejects the token, and the chain "App Bridge → header → server" **is fine**: the server received the token and reached the signature and claims check.

**Where exactly it breaks.** In `@shopify/shopify-api`, `lib/session/decode-session-token.ts`:

```js
const JWT_PERMITTED_CLOCK_TOLERANCE = 10;   // seconds, hardcoded
await jose.jwtVerify(token, getHMACKey(config.apiSecretKey), {
  algorithms: ['HS256'],
  clockTolerance: JWT_PERMITTED_CLOCK_TOLERANCE,
});
```

The tolerance is exactly 10 seconds, not exposed as a parameter.

**Measured on the machine 2026-09-22:**

| clock | UTC |
|---|---|
| Windows | 17:15:49.3 |
| MariaDB container | 17:15:49.4 |
| Redis container | 17:15:49 |
| real time (the `Date` header from shopify.dev) | 17:16:03 |

The host is **13.2 seconds** behind; the containers are in sync with the host, so they are beside the point (and could not have affected the JWT — the check runs in the Node process on Windows, not in a container).

Shopify sets `nbf` by its own clock. For our process that is a moment 13 seconds **in the future**, the tolerance is 10 — a `"nbf" claim timestamp check failed` rejection on **every** request, permanently. Reloading does not help, because the discrepancy is constant.

The threshold was checked by experiment: +0, +5, +10 seconds are accepted, +13 and more are rejected.

**What was checked and excluded:**

- `client_id` in `.env` matches `client_id` in `shopify.app.toml`;
- `public/app/api.js` requests the token from App Bridge **before every call**, not once on page load — as required by a one-minute lifetime (S-02);
- a correctly issued token is accepted by our check.

**The fix is not in the code.** The Windows clock needs to be synchronized (`w32tm /resync` from a console with administrator rights). Widening the tolerance ourselves is not allowed: that would mean rewriting the JWT check by hand, that is, worsening security to mask a real fault.

**What was done in code** (D-038): the reason for a refusal is now written as one word, the clock discrepancy is measured and logged as a number with a hint, and the token is removed from the log — see the next item.

**An incidental finding, more important than the original problem.** The library puts the **whole token** into the error text:

```
Failed to parse session token 'eyJhbGciOiJIUzI1NiIs…': "nbf" claim timestamp check failed
```

And the middleware logged `error.message` at debug level. That is, on any refusal a live bearer key went into the log. Fixed from both sides: the library's message is no longer passed on, and the logger cuts bare JWTs out of any string. Checked on a live server: no token and none of its segments in the log.

### S-20. Empty iframe: `frame-ancestors 'none'` on our own page

Symptom after the tunnel address changed: `Framing 'https://<tunnel>/' violates the following Content Security Policy directive: "frame-ancestors 'none'"`, empty inside the iframe.

**Headers from the live server, before the fix:**

```
GET /?shop=…&host=…&embedded=1   → 302, CSP absent
GET /app?shop=…                  → 200, frame-ancestors <shop> admin.shopify.com
GET /app                         → 200, frame-ancestors 'none'      ← the culprit
GET /app/                        → 200, frame-ancestors 'none'
GET /app?host=…  (no shop)       → 200, frame-ancestors 'none'
```

**The cause — a design error in our middleware, not a regression of the static-file edit.** The shop domain was taken **only** from `?shop`, and in its absence `'none'` was issued. The parameter is present on the open initiated by Shopify, and is easily absent on any navigation inside the frame — a reload, a transition, a URL rewrite by App Bridge. At that moment the browser refuses to embed our own page.

Why it surfaced only now: before the `serve-static` edit the request `/app` was intercepted by static serving, which answered with its own 301, and the CSP middleware was never reached. The edit removed the interception — and the request reached the middleware, which issues `'none'` on `/app` without `?shop`. So the edit did not create the defect, but removed an accidental screen behind which it had stood from the very start.

**The fix** (D-039): the domain is resolved from three sources (`ctx` → `?shop` → `?host`), the middleware is mounted globally before static and the root redirect, the fallback — the Shopify domains instead of `'none'`.

**Headers after the fix:**

```
GET /?shop=…&host=…&embedded=1   → 302, frame-ancestors <shop> admin.shopify.com
GET /app?shop=…                  → 200, frame-ancestors <shop> admin.shopify.com
GET /app?host=…  (no shop)       → 200, frame-ancestors <shop> admin.shopify.com
GET /app          (neither)      → 200, frame-ancestors admin.shopify.com *.myshopify.com
GET /does-not-exist              → 404, frame-ancestors admin.shopify.com *.myshopify.com
GET /                            → 404, frame-ancestors admin.shopify.com *.myshopify.com
```

The regression is closed by a test: no response on `/` and `/app*` — including the redirect, static files, the 404 and extension pages — contains `'none'`, and always names `admin.shopify.com`.

### S-21. Whether token exchange is rejected for a deleted app

Checked against the documentation 2026-09-22 in connection with Q-016. **There is no guarantee — at least no documented one.**

What the documentation says:

- "A merchant uninstalling your app, or you revoking the client secret, ends all of a token's access. Requests then return `401`" — this is about **already issued** access tokens, not about the exchange itself.
- "If the ID token is expired or otherwise invalid, then the request fails with `400 Bad Request`" — the only described condition for the exchange to fail.
- The exchange endpoint has no error table in the reference, and nothing is said about deleted apps.

Sources: https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens , https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens/token-exchange

**Practical conclusion.** One cannot lean explicitly on this guarantee: it is simply not promised. The real barrier is something else — the ID token is issued by App Bridge, and App Bridge works only inside an app opened in the admin, and a deleted app will not open there. But a token obtained seconds before deletion lives for about a minute more, so a narrow window exists.

So per D-040 we do not count on someone else's protection, but record the fact of revival on our side. If Shopify ever describes the exchange behavior for deleted apps — this item is worth rereading.

## Check against the documentation (stage 1, step 1)

Checked 2026-09-22 against the allowed sources (D-019), before writing code: the design of the handlers depends on three items.

### S-22. Bulk operations in 2026-07

- **Five simultaneous operations, not one.** "In API versions `2026-01` and higher, each app can run up to five bulk query operations per shop simultaneously. In API versions prior to `2026-01`, each app can run only one bulk operation of each type per shop at a time." Our version 2026-07 — so the limit is five. This does not affect our lock `sbe:lock:sync:<shop_id>`: we want to serialize runs ourselves, so that two runs do not delete each other's products.
- **Status is taken with the query `bulkOperation(id:)`**, not `currentBulkOperation`: starting with 2026-01 the former replaced the latter. The query exists in 2026-07 and returns `id`, `status`, `errorCode`, `createdAt`, `completedAt`, `objectCount`, `rootObjectCount`, `fileSize`, `url`, `partialDataUrl`, `type`, `query`.
- **Statuses:** `CREATED`, `RUNNING`, `COMPLETED`, `FAILED`, `CANCELED`. `errorCode`: `ACCESS_DENIED`, `INTERNAL_SERVER_ERROR`, `TIMEOUT`.
- **`objectCount` is all nodes** (products plus variants), and **`rootObjectCount` is only the root ones**, that is, products. For the D-044 rule, it is `rootObjectCount` that must be compared with `productsCount`.
- **Pagination arguments in a bulk query are ignored:** "The `first` argument is optional and ignored if present, so it can be removed".
- **The order of JSONL lines is guaranteed:** "The order of each connection type is preserved and all nested connections appear after their parents in the file". That is, a parent is always before its children, and one-pass parsing without a buffer of "children without a parent" is correct. A variant is bound to a product by the automatic field `__parentId`.
- **The file link is signed and lives for a week:** "the URLs return will be signed (authenticated) and will expire after one week". So a retry of the job can also download the result, and the link need not be stored longer than the run.
- **A failed operation has a partial file:** "If an operation fails but some data was retrieved before the failure occurred, then a partially complete output file is available at the URL specified in the `partialDataUrl` field". We do **not apply it to the mirror**: per D-044 an incomplete run deletes nothing and is counted as unsuccessful.

Sources: https://shopify.dev/docs/api/usage/bulk-operations/queries , https://shopify.dev/docs/api/admin-graphql/2026-07/queries/bulkOperation

### S-23. The `bulk_operations/finish` webhook

The topic exists and is spelled exactly `bulk_operations/finish`. The body contains `admin_graphql_api_id`, `status`, `completed_at`, `created_at`, `error_code`.

**There is no file link in the body.** So the handler cannot download the result at once: it takes `admin_graphql_api_id` and queries `bulkOperation(id:)` again for the `url` and the counters. This also explains why status polling stays as insurance, not a duplicate: the webhook only says "done".

Sources: https://shopify.dev/docs/api/usage/bulk-operations/queries , https://shopify.dev/docs/api/webhooks/2026-07?reference=toml

### S-24. Query cost and throttling

- Every response has `extensions.cost` with `requestedQueryCost`, `actualQueryCost` and `throttleStatus` with the fields `maximumAvailable` (bucket size), `currentlyAvailable` (the remainder), `restoreRate` (points per second). These are exactly the names `graphql.js` will rely on.
- **The ceiling of one query is 1000 points regardless of plan:** "A single query may not exceed a cost of 1,000 points, regardless of plan limits". Exceeding it gives the code `MAX_COST_EXCEEDED`. This limits the page size in reconciliation, and waiting does not get around it.
- **Throttling arrives in two ways**, and both must be handled: HTTP 200 with `errors[].extensions.code = "THROTTLED"` (the usual case for GraphQL) and HTTP 429.
- The restore rate by plan: Standard 100 points/s, Advanced 200, Plus 1000, enterprise 2000. The table has no separate "Basic" row — Basic falls under Standard, that is **100 points/s** on our dev shop (D-013).

Sources: https://shopify.dev/docs/apps/build/apis/graphql-admin/rate-limits , https://shopify.dev/docs/api/usage/limits , https://shopify.dev/docs/api/admin-graphql

### S-25. `productsCount` by default counts no further than 10,000

The query returns a `Count` object with the fields `count` (Int!) and `precision` (`CountPrecision!`) and takes the arguments `query`, `savedSearchId` and **`limit` with a default of `10000`**: "The upper bound on count value before returning a result. Use `null` to have no limit".

**This is a direct trap for D-044 and for stage 4.** A catalogue of 12,000 products without `limit: null` returns `10000`, the count does not match `rootObjectCount`, and the full sync will be marked incomplete for no reason — with a fully working export. So the count query always goes with `limit: null`, and `precision` is checked: a value other than `EXACT` makes the count unusable for comparison, and then deletion of missing products is not performed, by the same logic as D-044.

Source: https://shopify.dev/docs/api/admin-graphql/2026-07/queries/productsCount

### S-26. Product topics in `shopify.app.toml`

Identifiers: `products/create`, `products/update`, `products/delete`. The subscription format is `[[webhooks.subscriptions]]` with `topics`, `uri` and optional `filter` and `include_fields`. Several blocks may point to the same `uri`; the documentation names no topics forbidden for app-specific subscriptions.

So the product topics and `bulk_operations/finish` are added as a second block with the same `uri = "/webhooks"`, and the existing block with `app/uninstalled` and the compliance topics is not touched.

We do **not use** `include_fields`: the mirror also stores the `raw` node, and a trimmed body would tomorrow require a config edit and a redeploy for one new column.

Sources: https://shopify.dev/docs/apps/build/cli-for-apps/app-configuration , https://shopify.dev/docs/api/webhooks/2026-07?reference=toml

### S-27. Trimming of variants in the product webhook body is NOT confirmed by the documentation

> **Answer obtained by experiment — S-34:** trimming exists, at 100 variants, the same in `create` and `update`; `variant_gids` at the same time carries the full list. The documentation still does not describe it, so everything said below about the code not relying on a single number remains in force.

This is the item for which the check went before the code. Result: **there is no documentary confirmation of the limit.**

- The product webhook body is REST-shaped and contains a `variants` array with fields like `id`, `title`, `price`, `sku`, `updated_at`.
- Neither the page on the delivery structure, nor the topic reference, nor the changelog says anything about a limit on the number of variants in the body, or about trimming at all.
- The variant limit per product has at the same time been raised to **2048** for all merchants, and the changelog warns: apps not on the supported GraphQL product API "may have a downgraded or broken experience".

Unverifiable claims about trimming at a hundred variants circulate on the community forum, but a forum is not documentation (D-019), and I did not build behavior on it.

**Conclusion for code:** the trimming flag from D-043 does not rest on a specific number. Two rules work, neither knowing the limit: (1) the mirror has more variants for the product than arrived in the body; (2) the array length in the body equals a suspicious round number (100), which lives in one named constant with a comment, not smeared across the code. Deleting variants by their absence from the body is forbidden in any case (D-043), so a mistake in detecting trimming costs an extra re-query, not lost data. The real behavior is checked on a live delivery before step 7 and recorded here.

Sources: https://shopify.dev/docs/apps/build/webhooks/delivery-structure , https://shopify.dev/docs/api/webhooks , https://shopify.dev/changelog/the-product-variant-limit-is-now-2048-for-all-merchants

### S-28. The Admin GraphQL endpoint and the error format

`POST https://<shop>.myshopify.com/admin/api/2026-07/graphql.json`, headers `X-Shopify-Access-Token` and `Content-Type: application/json`, body `{query, variables}`.

Errors come **with code 200** and an `errors` array, where each error has `message` and `extensions` with `code` (`THROTTLED`, `ACCESS_DENIED`, `MAX_COST_EXCEEDED`), and a cost excess also has `cost` and `maxCost`. That is, checking `response.ok` is not enough: the body is always parsed.

Source: https://shopify.dev/docs/api/admin-graphql

### S-29. The `Product` and `ProductVariant` fields in 2026-07

Checked before building the queries, because three familiar product fields are deprecated in this version:

| field | state | what instead |
|---|---|---|
| `featuredImage` | **deprecated** | `featuredMedia { preview { image { url } } }` |
| `images` | **deprecated** | `media` |
| `totalVariants` | **deprecated** | `variantsCount` |
| `variantsCount` | present | returns a `Count` object, that is, `variantsCount { count }` |
| `handle`, `status`, `vendor`, `productType`, `tags`, `updatedAt`, `legacyResourceId` | present, not deprecated | |

On `ProductVariant` everything the mirror needs is in place and not deprecated: `title`, `sku`, `barcode`, `price` (`Money!`), `compareAtPrice` (`Money`), `position`, `selectedOptions { name value }`, `inventoryItem { id }`, `updatedAt`, `legacyResourceId`, `product`.

We take the numeric id by parsing the GID, not by the field `legacyResourceId`: it exists in both schemas, but it is an extra field in every export node, and the GID is needed anyway for the `gid` column.

Sources: https://shopify.dev/docs/api/admin-graphql/2026-07/objects/Product , https://shopify.dev/docs/api/admin-graphql/2026-07/objects/ProductVariant

### S-30. A live bulk export on the dev shop (reconnaissance before step 6)

Performed 2026-09-22 at 21:20 by a one-off script, **without `shopify app dev`** — to also check the worker's path. The script was deleted after the reconnaissance. The query is read-only, nothing was written to the shop, nor to the mirror.

**Token: refreshed by itself, from the worker's path.** At the time of the run the access token was **expired by 513 seconds**, the refresh token still had 90 days. `getAccessToken` saw the expiry, took the lock, refreshed the token (`INFO Access token refreshed {"shopId":1}`), and the `shop_tokens.updated_at` row moved from 20:11:28 to 21:20:01. That is, D-033 works without the web process: opening the app is not required while the refresh token is alive.

**The run's numbers:**

```
productsCount        17, precision EXACT
bulkOperation        CREATED 19:20:02Z → COMPLETED 19:20:03Z
objectCount          43      (all nodes)
rootObjectCount      17      (products only)
fileSize             17514
from start to COMPLETED   2.8 s (of which 2 s is the polling interval)
download             0.3 s, content-type application/jsonl, no gzip
parse and grouping   17 products, 26 variants, 0 orphans, at most 5 variants per product
```

17 + 26 = 43. **`objectCount` indeed includes variants, and `rootObjectCount` does not**, as recorded in S-22. The D-044 rule on this data would have allowed deletion: `rootObjectCount` = parsed = `productsCount`.

**The cost of the whole run — 22 points.** The bucket on Basic turned out to be `maximumAvailable: 2000` with `restoreRate: 100/s`, which confirms S-24 (Basic = Standard).

| query | requested | actual |
|---|---|---|
| `productsCount` | 10 | 10 |
| `bulkOperationRunQuery` | 10 | 10 |
| `bulkOperationStatus` × 2 | 1 | 1 |

**Conclusion for planning** (corrected by Rostislav — the first edition was arithmetically wrong, see below):

An export costs 10 points regardless of the catalogue size: Shopify counts it as one query, and the work runs asynchronously. A status poll costs 1 point. Calculation: **polling every 5 s = 0.2 points/s at a restore of 100 points/s = 0.2% of the budget**; even every 2 s that is 0.5 points/s = 0.5%. An hourly export with polling every 5 s is 720 points **per hour**, against the 360,000 points that flow into the bucket in the same hour.

So **polling does not threaten the budget at all**, and there is no need to build a growing interval. Constant polling every 5 seconds as insurance, the `bulk_operations/finish` webhook as the main signal, so the file is taken at once and not within the interval.

> **The first edition's error.** It said "the budget is spent not by the export but by the polling" and "frequent polling will cost more than the export itself". This is wrong: in the same report, four lines above, stood `restoreRate: 100/s`, and comparing the two own numbers would at once have shown 0.5%. The conclusion was made by the habitual template "frequent polling is bad", without a calculation. The "Analysis rules" in `CLAUDE.md` grew out of this case.

**The JSONL shape was fully confirmed:** the product line comes first and **does not contain** nested variants, each variant is a separate line with `__parentId`, children follow their parent. Zero orphans on 43 lines.

**One edit as a result.** A product without tags arrives with `tags: []`, while in the webhook body the same arrives as `tags: ""`. Before, the first gave an empty string, the second gave an empty string, and both differed from `NULL`. Now "no tags" is `NULL` on both sides, otherwise every future filter would check two spellings of one fact (I-028).

The file is saved as `tests/fixtures/products-bulk.jsonl` and replaced the synthetic sample in the parsing tests: now they are checked against the numbers reported by Shopify itself. There is nothing sensitive in it — a demo catalogue, no customers, no orders, no signed links.

### S-31. Shopify has no "app installed" signal

Checked before step 7, on Rostislav's question about the gap between a reinstall and the first open.

**The list of webhook topics of version 2026-07 has exactly five "app" topics:** `app/uninstalled`, `app/scopes_update`, `app_subscriptions/update`, `app_subscriptions/approaching_capped_amount`, `app_purchases_one_time/update`. **There is no topic for installation.** The pair to `app/uninstalled` is absent — this is not our inattention, but a property of the platform.

About `app/scopes_update`: it fires when the set of granted scopes **changed** — when the merchant confirms a scope expansion, and when a scope reduction is applied on opening the app. About a clean reinstall with the same scopes the documentation promises nothing. It cannot be relied on as an install signal: it **may** arrive, and may not, and this can be checked only by a live experiment.

Sources: https://shopify.dev/docs/api/webhooks/2026-07 , https://shopify.dev/docs/apps/build/authentication-authorization/app-installation/manage-access-scopes , https://shopify.dev/changelog/new-webhook-topic-app-scopes_update

**Consequence.** The only moment we learn of a shop's return is the first request with a verified ID token, that is, the first opening of the app by a staff member. Until then the shop is alive in Shopify and `uninstalled` with us. What we do about it — D-047.

An open possibility for later: subscribe to `app/scopes_update` and see on a live reinstall whether it arrives. If it does — it shortens the blind window, but will not become a guarantee, because the documentation does not promise it.

### S-32. Live delivery of product webhooks (reconnaissance before step 7)

2026-09-22, 20:06–20:09. Rostislav created a product, changed it twice (variants, price, image) and deleted it. Six deliveries: `products/create` ×1, `products/update` ×4, `products/delete` ×1. The bodies were taken from the completed jobs of the `webhook` queue — they lie in `job.data.body`, not in `webhook_log`.

**The shape of the product body** (the same for `create` and `update`), top level:

```
admin_graphql_api_id, body_html, created_at, handle, id, product_type,
published_at, template_suffix, title, updated_at, vendor, status,
published_scope, tags, variants, options, images, image, media, variant_gids,
has_variants_that_requires_components, category
```

What was confirmed of what had been done blindly:

| expectation | how it really is |
|---|---|
| the id is numeric, the GID in a separate field | yes: `id: 8297856106565`, `admin_graphql_api_id` beside it |
| `status` in lowercase | yes: `"active"` → in the mirror `ACTIVE` |
| `updated_at` with the shop's offset | yes: `2026-09-22T16:06:01-04:00` → in the mirror `2026-09-22 20:06:01.000` |
| a variant has `option1/2/3`, the option names are on the product | yes, and the rebuild into `[{name, value}]` works |
| the image in `image.src` | yes, plus `images[]` and `media[]` |
| "no tags" arrives as an empty string | **yes: `tags: ""`** — exactly the case for which I-028 made `NULL` of it |

**There is NO total variant count in the body.** There is no key containing "count". There is `variant_gids` — a list parallel to `variants` of `{admin_graphql_api_id, updated_at}`; on a one-variant product its length matches `variants`. Whether it is trimmed at the same limit as `variants` is unknown, so as a trimming flag it is not suitable **for the same reason as everything else in S-27**: not described by the documentation, can be checked only with a product of hundreds of variants.

**`products/delete` is twenty bytes:**

```json
{"id":8297856106565}
```

No GID, no title, no `updated_at`. Consequences for step 7, both important:

1. The delete handler receives **only the numeric id** — and that is exactly the mirror's primary key, so no extra resolution is needed.
2. The rule "an event older than `updated_at_remote` is ignored" is **not applicable to deletion**: there is no time in the body. The order between `products/update` and `products/delete` cannot be restored from the contents of the bodies. Deletion must be treated as unconditional: the product is no longer in Shopify, and no `update` arriving later cancels that.

The samples are saved: `tests/fixtures/webhook-products-{create,update,delete}.json`. There is nothing sensitive in them — a test product, catalogue fields, links to the CDN. The mapper is checked against them by tests (`tests/mapper.test.js`), including that the delete body **does not pass** through the product mapper and must not.

**The headers of the same six deliveries** (added at Rostislav's request; the webhook route puts them in `job.data`):

```
topic             X-Shopify-Triggered-At          updated_at in the body  queued
products/create   2026-09-22T20:06:00.877847750Z  2026-09-22T20:06:01Z   20:06:02.660
products/update   2026-09-22T20:06:01.784692588Z  2026-09-22T20:06:01Z   20:06:03.373
products/update   2026-09-22T20:07:11.431695293Z  2026-09-22T20:07:12Z   20:07:13.091
products/update   2026-09-22T20:08:27.469595554Z  2026-09-22T20:08:27Z   20:08:29.256
products/update   2026-09-22T20:08:29.742510145Z  2026-09-22T20:08:29Z   20:08:31.172
products/delete   2026-09-22T20:09:24.887795089Z  —                      20:09:26.309
```

1. **`X-Shopify-Triggered-At` is on every delivery, including `products/delete`**, to nanosecond precision. That is, a deletion does have an event time after all — not in the body, but in the header. The conclusion above "the order between update and delete cannot be restored from the contents of the bodies" is right precisely about the bodies.
2. **`updated_at` in the body is precise to the second, and two events of the same second are indistinguishable.** The first two deliveries: `create` at 00.877 and `update` at 01.784 by the header, and `updated_at` of both is `20:06:01`. The ARCHITECTURE §7 rule "compare the event's `updated_at` with `updated_at_remote`" cannot order such events — hence Q-021.
3. **`X-Shopify-Triggered-At` and `updated_at` are different clocks, they cannot be compared with each other.** `create` fired at 20:06:00.877, and its `updated_at` is 20:06:01, that is, later than its own event; in the experiment S-34 the same (event 20:32:15.842, the variant's `updated_at` 20:32:16.000). Ordering is possible only within one scale.
4. ~~Delivery delay from the event to being put in our queue: 20:06:02.660 − 20:06:00.878 = 1.78 s; over the six deliveries from 1.42 to 1.79 s.~~ **Corrected per D-050: this number is cross-clock, it is not suitable as a delay.** From the queueing time (our clock) `X-Shopify-Triggered-At` (Shopify's clock) was subtracted, so 1.42…1.79 s is the delay plus an unknown clock discrepancy. With a discrepancy of 13 s, as at stage 0, the same difference would give 1.78 − 13 ≈ −11 s or 1.78 + 13 ≈ +15 s. The delivery delay cannot be learned from this data. For the acceptance "an edit appears in the mirror within a few seconds" measure by one clock: the person who made the edit — by their own, or our side — from receiving the delivery to the write into the mirror.

Shopify itself recommends exactly this header: "Shopify doesn't guarantee ordering within a topic, or across different topics for the same resource", and for ordering — "timestamps provided in the header (`X-Shopify-Triggered-At`) or in the payload itself (`updated_at`)". Source: https://shopify.dev/docs/apps/build/webhooks/best-practices

### S-33. Product deletion is irreversible; webhook retries are 4 hours, not 48

Checked 2026-09-22 for D-049.

- **Deletion is irreversible — documented:** "Product deletion is irreversible. After a product is deleted, it can't be recovered." The same place advises archiving if restoring may be needed.
- **Id reuse is not documented either way.** Neither "ids are not reused", nor the opposite. The tombstone is therefore designed so as not to depend on it: an authoritative read begun after the tombstone cancels it (I-039).
- **Delivery retries — "up to eight times in a four-hour period"**, a response timeout of 5 seconds, after repeated failures within 24 hours the subscription is deleted. 48 hours is the former behavior; the current documentation speaks of four hours.
- Calculation of tombstone retention: 7 days = 168 h with a retry window of 4 h — a margin of 168 / 4 = 42 times.
- Incidentally for stage 3: in 2026-07 the `productUpdate` argument `input: ProductInput!` is marked deprecated, use `product: ProductUpdateInput!`. `productVariantsBulkUpdate(productId: ID!, variants: [ProductVariantsBulkInput!]!)` is current.

Sources: https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/productDelete , https://shopify.dev/docs/apps/build/webhooks/troubleshooting-webhooks , https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/productUpdate , https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/productVariantsBulkUpdate

### S-34. Experiment: a product with 150 variants — the body is trimmed at 100

2026-09-22, 20:29–20:32, with Rostislav's permission. A draft (`DRAFT`) with the tag `sbe-test`, options Size (10 values) × Color (15 values) = 150 variants, prices 10.00…159.00, created through `productSet`. Deleted after the check; the deletion was confirmed by a `products/delete` delivery.

**There were three runs, and each created and deleted one product.** The first gave no `update` body: `productSet` creates the product with all variants in one event, and the script deleted the product at once. The second failed on my one-off query (`variants(last: 1)` without `before` is not accepted by the API); `finally` ran, the product was deleted. The third was complete. All three products were deleted, all three `products/delete` arrived.

Three deliveries of the third run:

| event | what was changed | `variants` in the body | `variant_gids` | the changed variant in `variants` |
|---|---|---|---|---|
| `products/create` | — | **100** | 150 | — |
| `products/update` | title | **100** | 150 | — |
| `products/update` | price of variant no. 150: 159.00 → 999.00 | **100** | 150 | **no** |

Conclusions:

1. **Trimming at 100 variants exists** — in `create` and in `update` alike. Still not described by the documentation (S-27), established by experiment on 2026-07.
2. **`variant_gids` carries all 150** — in the same order as `variants` (the first 100 match element by element), each element `{admin_graphql_api_id, updated_at}`. The most direct trimming flag: `variant_gids` is longer than `variants`. Also not documented.
3. **An edit of a variant beyond the hundred arrives as `products/update`, in whose body this variant is absent altogether.** One can learn of it from the body only by `variant_gids`: for variant no. 150 `updated_at` moved from 20:31:48 to 20:32:16, and moved only for it. Without a re-query per D-043 such a price edit would not have reached the mirror.
4. **Aggregates over a trimmed body are wrong:** `variants_count` 100 instead of 150, the price range 10…109 instead of 10…159 (and after the edit — up to 999). So a trimmed body is not written as is, even with `complete: false` (I-043).
5. **The product's `updated_at` moves on an edit of a variant alone:** 16:32:01 → 16:32:15 (−04:00). So reconciliation by the product's `updated_at` (step 8) will not miss variant edits.
6. **Rebuilding options on several variants was checked live:** the first variant → `[{Size: XS}, {Color: Red}]`, the hundredth → `[{Size: 3XL}, {Color: Indigo}]`, `option3` empty.
7. The cost of the whole third run: 41 + 10 + 10 + 10 + 10 = 81 points; bucket 2000, restore 100/s — 81 / 2000 = 4% of the bucket, restored in 81 / 100 = 0.8 s.

The bodies are saved: `tests/fixtures/webhook-products-create-150-variants.json` and `tests/fixtures/webhook-products-update-150-variants-last-price.json`. Nothing sensitive.

### S-35. The first live full sync (step 7, 2026-09-22)

**The attempt through the queue failed — by an error in our code.** The `full_sync` job (id 11) went into the queue at 20:54:42, the worker took it, and all five attempts ended in `fetch failed`. The cause is I-051: the processor passed the API client a row of `sbe_core`, the client read the non-existent field `domain`, and the request went to `https://undefined/...`. The run failed before it wrote its state, so `sync_state.full_sync` stayed empty — and that was the first sign that Shopify was never reached. The first hypothesis — the network of the worker process — turned out false: from a neighboring process Shopify answered (HTTP 400 on an empty request without a token), and the error was shown by reading the code that the request went through.

**A run by the same processor from a one-off script** (with the fix), 21:01:

```
operation       gid://shopify/BulkOperation/5491371638853, COMPLETED
parsed          16 products, 25 variants, 0 orphans
rootObjectCount 16 = productsCount 16 (EXACT) → complete, deletion allowed; there was nothing to delete
mirror          16 products, 25 variants
duration        4,230 ms by our clock (21:01:27.073 → 21:01:31.301)
```

Check against Shopify. At 20:52 Rostislav deleted the product `8297716908101` — "The Collection Snowboard: Oxygen". It had **one** variant: this is recorded in the S-30 export (`tests/fixtures/products-bulk.jsonl`, lines 40–41: `variantsCount: {count: 1}` and exactly one variant line with its `__parentId`). Hence 17 − 1 = 16 products and 26 − 1 = 25 variants. In the first edition of this item the product was not named, and "− 1 variant" rested on an assumption; checked against the export on the Revizor's remark, 2026-09-23. The next day the count matched once more, now with two deleted products (S-36).

**The `bulk_operations/finish` signal worked live:** delivery `#28` was received at 21:01:29.819 and processed by the worker, the run saw the signal at 21:01:29.952 and went for the file, without waiting for the five-second poll.

**Before the sync, on an empty mirror,** on the step 7 code:

- `products/update` (`#26`) — "The Collection Snowboard: Liquid" was written from the webhook body into the empty mirror, price 111.11; the full sync then overwrote it with the same version (equal second of `updated_at`, an authoritative write);
- `products/delete` (`#27`) — the product `8297716908101` was not in the mirror, the tombstone was written all the same (I-040) and survived the sync.

**What this run proves and what it does not** ("Analysis rules", item 5, added 2026-09-23). The run went through the product processor, but was started by a one-off script, bypassing the queue and the worker — that is, exactly bypassing the joint on which job 11 failed. It showed that the processor parses a live export correctly, but it does not count as proof that the worker's path works. The real path — sync, edit and deletion on a filled mirror — was checked the next day, S-36.

### S-36. Step 7 by the real path: edit, deletion and sync through the queue (2026-09-23)

The morning after the machine was rebooted. Both processes were started again (`shopify app dev` and `npm run worker:dev`), the worker — on the code with the I-051 fix. The host clock diverged from Shopify by about 1 s with a session token tolerance of 10 s.

Everything below went by the **real path** ("Analysis rules", item 5): edits — Shopify → `/webhooks` → the `webhook` queue → the handler in the worker; sync — the `sync` queue → the worker. The script only put the job in (through the same `enqueueFullSync` that product code calls) and read the result. All times are by our clock, UTC.

| what Rostislav did in the admin | delivery | from receipt to write | what is in the mirror |
|---|---|---|---|
| price of "The Minimal Snowboard" 885.95 → 777.77 | `products/update` #29, received at 11:05:49.294 | 0.26 s (written at 11:05:49.554) | price 777.77 |
| deleted "The Complete Snowboard" (`8297716777029`, **5 variants**) | `products/delete` #30, received at 11:06:09.636 | 23 ms to the tombstone, 144 ms to the end of processing | the product and all 5 variants gone: 16 − 1 = 15 products, 25 − 5 = 20 variants |
| title of "The Minimal Snowboard" → "Hola mundo" | `products/update` #32, received at 11:12:07.186 | 57 ms to the end of processing | title "Hola mundo" |

The first edit came without a title change: Rostislav changed only the price, and the `products/update` body carried the old title. The mirror recorded exactly what Shopify sent. The title was changed by a separate edit.

How long the delivery took from Shopify to us cannot be learned from this data: the event time at Shopify is by their clock (D-050). For the acceptance "an edit appears in the mirror within a few seconds" only our part is measurable, and it takes fractions of a second.

**A full sync through the queue** — job 12, put in at 11:09:21, taken by the worker after 36 ms:

```
attempt          first
parsed           15 products, 20 variants, 0 orphans
rootObjectCount  15 = productsCount 15 (EXACT) → deletion allowed; deleted 0
mirror           15 / 20 before the run and 15 / 20 after — no duplicates
duration         3,469 ms of the run, 4,569 ms of the job
```

The run survived the new price: the second of `updated_at` matched, and the authoritative write wrote the same version. The deleted product did not come back. The `bulk_operations/finish` signal (#31) was received at 11:09:24.771, the run ended at 11:09:25.766, and the scheduled poll after the first would have been no earlier than 11:09:22.301 + 5 s = 11:09:27.301. So the file was taken by the signal. The path on which job 11 failed on 2026-09-22 (I-051) works.

**The count, checked a second time against yesterday's export.** In the S-30 export (`tests/fixtures/products-bulk.jsonl`) there are 17 products and 26 variants. Exactly two are missing from the mirror now: "The Collection Snowboard: Oxygen" (1 variant, deleted 2026-09-22) and "The Complete Snowboard" (5 variants, deleted today). 17 − 2 = 15 products, 26 − 1 − 5 = 20 variants — matches both the mirror and `productsCount`.

**Finding: overnight the `updated_at` of all products moved, and there were no webhooks.** Comparison of the mirror after the sync with the same yesterday's export (on both sides — Shopify's values, the clocks are not mixed):

- for 14 products `updated_at` moved to 2026-09-23 02:18:30…02:18:35 UTC. The fifteenth, "Hola mundo", was later edited by Rostislav, and its overnight shift is not visible on top;
- no field that the mirror stores changed, neither for products nor for variants, apart from Rostislav's edits (Liquid the day before, "Hola mundo" today). The variants' `updated_at` is also the same;
- in `webhook_log` between 2026-09-22 21:01 and 2026-09-23 11:05 there is not a single delivery.

What exactly Shopify changed is not visible: this field is outside our selection. Whether it sent `products/update` for these changes cannot be established from our data. Where the web process and the tunnel were at 02:18 UTC we do not know, and Shopify retries failed deliveries for 4 hours and then drops them (S-33). The shift came about 12 hours after the demo catalogue was created (14:18 → 02:18); from one observation one cannot say whether it is a one-off or regular.
**Consequence for step 8.** After such a shift, reconciliation by `updated_at:>X` will consider the whole catalogue changed. This is an argument that the fork "much changed → full sync" is needed in practice, not just in theory. Cost and threshold: S-37 and Q-022.

> **Error in the first edition of this paragraph.** It said "10,000 follow-up fetches × ~10 points = 100,000 points / 100 per second ≈ 17 minutes". Wrong twice. First, this is not the cost of the mechanism from ARCHITECTURE (page-by-page upsert) but of my scheme I-022: pages without variants plus a follow-up fetch of each product. The Revizor pointed this out. Second, even for I-022 the bottleneck is not points but request time: 10,000 × 0.3 s = 3,000 s = 50 minutes, not 17. The measurement (S-37) showed a third thing: the premise of I-022 itself about the cost of pages with variants is wrong as of 2026-07.

### S-37. Cost of reconciliation queries as of 2026-07: a connection does not cost "a point per element" (2026-09-23)

Measured on the dev shop with a one-off script. This is reconnaissance, "how much the API takes"; the product code was not verified with it ("Analysis rules", item 5). The script used the worker's real GraphQL client and selections assembled from `fields.map.json`. Read only. The whole measurement, with one repeat, is 237 + 237 + 60 = 534 points of actual cost: 534 / 100 per second ≈ 5.3 s of bucket restore.

The documentation gives the rules in general form: a scalar and an enum cost 0, an object 1, a connection is "sized by `first` and `last` arguments", the ceiling of one query is 1000 points, and the difference between the requested and the actual cost is returned to the bucket. There is no formula for a connection there; the breakdown by field is given by the header `Shopify-GraphQL-Cost-Debug=1`. Source: https://shopify.dev/docs/apps/build/apis/graphql-admin/rate-limits

A query for a page with variants is `products(first: N, query: …) { … variants(first: M) { … } }`:

```
N × M                 requested   actual (15 products, 20 variants in the shop)
1 × 1,   2 × 1          12, 12       12, 12
1 × 10,  2 × 10         21, 21       15, 13
1 × 100, 2 × 100        36, 36       11, 10
1 × 250, 2 × 250        42, 42       10, 10
15 × 10                 97           51
15 × 50                142           41
50 × 250               282           20
100 × 250              362           14
250 × 10               211            8
250 × 100              376            9
250 × 250              442            9     ← full page, accepted
```

Other reconciliation queries:

```
page without variants, first 250        57 / 6
follow-up fetch of one product, variants 250     40 / 6–8
productsCount(query: updated_at, limit: null)   10 / 10, precision EXACT
```

The time of one request by our clock is 235…820 ms, usually 250…350.

**Empirical formula** for the requested cost of a connection: `2 + node × m(first)`, where `m(n) = max(1, ⌊2·ln n⌋)`:

- `m(1) = m(2) = 1`, `m(10) = 4`, `m(15) = 5`, `m(50) = 7`, `m(100) = 9`, `m(250) = 11`;
- product node = 1 + `featuredMedia` 3 + `variantsCount` 1 + variants connection (2 + 3 × `m(M)`);
- variant node = 1 + `selectedOptions` 1 + `inventoryItem` 1 = 3;
- for example, 250 × 250: 2 + (7 + 3 × 11) × 11 = 442.

**It was derived from 12 measurements of the first series on 2026-07.** The next five, the series 50…250 × 10…250, the formula predicted before the measurement, and all matched: 17 out of 17. But this is curve fitting, not a documented rule. It can be relied on only within the measured limits and only on 2026-07. A change of API version or an added field in the selection is a reason to re-measure, not to recalculate.

**Where it differs from the documentation.** There is no direct contradiction, because the documentation has no formula at all, only "Connection: sized by `first` and `last` arguments". The formula differs from the linear "point per element" model: I-022 stood on it, and the current documentation does not have it; I-022 took it from memory.

**442 is the requested cost** (`requestedQueryCost`); the actual cost of the same query was 9. For the decision "will the query fit in the bucket" the requested one matters: "Before execution begins, an app's bucket must have enough capacity for the requested cost of a query. When execution is complete, the bucket is refunded the difference between the requested cost and the actual cost" (the same documentation page).

The actual cost is not modelled: on the same data it varied from 8 to 51. The requested cost bounds it from above.

Conclusions:

1. **The premise of I-022 is wrong as of 2026-07.** "25 products with 100 variants each ≈ 2500 points" came from the linear model "a point per object". By the measurement, 250 products × 250 variants is 442 points, under the ceiling of 1000. There is no reason to drop variants from the reconciliation page. The comment in `queries/products.js` repeats the old premise; it is rewritten together with the query at step 8.
2. **For a follow-up fetch the cost is time, not points:** 6–8 points actual, but about 0.3 s per request.
3. **`productsCount` with a filter by `updated_at` works and costs 10 points:** from 00:00Z, 15 products (all, the night shift S-36); from 03:00Z, 1 ("Hola mundo").

### S-38. Reconciliation live: the first tick (2026-09-23, 11:55 UTC)

The worker under `npm run worker:dev` picked up the step 8 code on file save, before I ran the tests (TROUBLESHOOTING item 19), and registered the scheduler. After that the chain went through the real path, without a single script:

```
11:55:37.910  reconcile_tick (scheduler)          → ticked, shops: 1
11:55:37.970  reconcile, job 15, reason hourly    → no mark → full sync
11:55:42.352  full_sync, job 16, reconcile_no_mark → done: 15 / 20, 0 orphans, EXACT, deleted 0, 3 543 ms
              mark = createdAt of the operation = 2026-09-23T11:55:38Z, highWaterFrom = full_sync
next tick — 12:55:37.659
```

Confirmed:

- the scheduler emits the first tick immediately on registration, not an hour later;
- reconciliation without a mark queues a full sync and does nothing else;
- a full sync leaves the mark by the operation's `createdAt` (I-059) and does not touch the rest of the reconciliation record: `lastRunAt` 11:55:37.942 was kept.

The cost of an unplanned run is one extra full sync, 10 points.

Not yet checked live: reconciliation **with** a mark (count, page, fork) and a missed webhook fixed by reconciliation, an acceptance item. → Checked an hour later, S-39.

### S-39. A missed webhook fixed by reconciliation on the hourly tick (2026-09-23, 12:10–12:56 UTC)

The acceptance item "an artificially missed webhook is fixed by reconciliation", through the real path: an edit in the admin → webhook through the handler → reconciliation from the hourly tick through the queue → mirror. The script only switched the pause on and off (a stand-in for the step 9 button) and read the result. Rostislav did not open the app before the tick, so the reconciliation was started by the tick itself (`jobReason: hourly`). Entry by opening the app is checked separately, at the reinstall in step 10.

```
12:10:41.208  pause of product handlers on (D-045; worker in development)
12:13:03      Rostislav renamed 8297716940869 "The Collection Snowboard: Liquid"
              → "Nissan Kashka AI" (this is updated_at, Shopify's clock; the other lines are ours)
12:13:05.787  products/update #34 accepted → ignored, warn in the log; the mirror did not change
12:55:37.749  tick → ticked, shops 1
12:55:37.755  reconcile, job 19: search from 11:40:38Z (mark 11:55:38 minus 15 minutes),
              changed 1 → one page, first = 1 → written 1, follow-up fetches 0,
              morePending false; daily count: Shopify 15 = mirror 15, EXACT
12:55:39.089  mirror has "Nissan Kashka AI", updated_at_remote 12:13:03
12:55:39.341  job finished, run 1 585 ms;
              mark → 2026-09-23T12:13:03Z, highWaterFrom = reconcile
12:56:10.370  pause off; a separate read — false
```

K = 1 exactly as calculated: after 11:40:38 only this product changed, the "Hola mundo" edit was at 11:12.

We do not count how long the edit took to reach the mirror: the left mark is Shopify's clock, the right one is ours (D-050). By design the delay of a missed edit is at most an hour between ticks plus the run duration.

The requested cost of the run is by the S-37 formula, a calculation, not a measurement: change count 10 + page with `first = 1` (2 + 40 × 1 = 42) + daily count 10 = 62 points. Of the 2,000 bucket that is 62 / 2,000 ≈ 3%.

### S-40. Step 9 live: the button, the cost, the pause (2026-09-23, 13:12–13:13 UTC)

On the Diagnostics page Rostislav pressed "Run full sync", then switched the pause on and off. The path is real: button → `POST /api/system/sync` → queue → worker.

```
full_sync  jobReason manual, done: 15 / 15 (EXACT), 20 variants
           startedAt 13:12:46.937Z, finishedAt 13:12:51.077Z, durationMs 4 156 (our clock)
           createdAt of the export 13:12:46Z (Shopify's clock) → reconciliation mark 13:12:46Z
cost       requested 22, actual 22, requests 4, throttled 0
pause      switched on and off; in the database false, record 13:13:13.705Z
```

**The cost matched the calculation by requests:** `productsCount` 10 + `bulkOperationRunQuery` 10 + 2 status polls at 1 each = 22. This is the first **measured**, not estimated, cost of a full sync: the catalogue export costs on Shopify's side as much as one query, the rest is polling and the count.

**Rostislav's remark about clocks and what it turned out to be.** The page shows Started 15:12:46, Finished 15:12:51, Duration 4.2 s, and 51 − 46 = 5. All three fields are our clock; there was no mixing of clocks. The confusion came from three things:

- **whole seconds on the screen:** 51.077 − 46.937 = 4.14 s, while the truncated 51 and 46 give 5;
- **coincidence with the mark.** Our `startedAt` was set right after the response to the export creation, and Shopify's `createdAt` is 13:12:46Z. The same second is a coincidence. How far the clocks differ is known from this data only within bounds, and 0 is inside them. The calculation: the creation happened between our sending of the request (46.161) and the response (46.937), and the true `createdAt` lies in [46.000; 47.000), because Shopify gives it to the second. Hence the difference s = ours − Shopify's: 46.161 − 47.000 < s ≤ 46.937 − 46.000, that is −0.84 s < s ≤ +0.94 s. (The first edition here said "the clocks differ by about 1 s"; this does not follow from the data, a correction by Rostislav.)
- **there were no labels:** the page did not say which clock belongs to which line.

And one real small thing in the code: `finishedAt` and `durationMs` were taken from two different clock reads, hence 4 156 against 4 140 ms. All fixed (I-063); **the pause is off, confirmed by the database**. The log lines about the switch are written by the web process in the `shopify app dev` window, which I cannot see.

### S-41. Failed mandatory webhooks: where they end up and where they were lost (2026-09-23)

Checked per D-052, item 3: by the code and the BullMQ 6.3.8 source, then by tests on a real Redis.

1. **They do end up in `failed`.** On error the webhook processor writes `failed` with the error text to the log and rethrows the exception (`workers/webhook.js`, the `catch` block). BullMQ makes 5 attempts with increasing delay and puts the job into the failed list. Checked by an end-to-end test: `shop/redact`, whose database could not be dropped, goes through the real processor and ends up in `failed` with the reason "could not drop sbe_t_93".
2. **They were lost in BullMQ.** The setting `removeOnFail: {age: 7 days}` in `core/queue.js` cleans the failed list **entirely**. When any job fails, `removeJobsByMaxAge` (`includes/removeJobsByMaxAge.lua`, called from `moveToFinished`) deletes all failed jobs older than the threshold, **without looking at their own settings**. So a failed `shop/redact` would disappear silently as soon as any other webhook job failed a week later. The cleanup cannot spare a separate kind of job. Confirmed by a test on real BullMQ: `shop/redact` with `removeOnFail: false` was deleted by the age cleanup that the failure of another job started.
3. **And in the log.** `pruneWebhookLog` spared only rows with `compliance_action`, and only a successful redact sets it. A failed redact would have left the log after 30 days. Right now nobody calls this function, but when log cleanup is wired in, the hole would already be in the code. (Wired into the hourly tick on 2026-09-23, I-067.)
4. In passing: while nothing fails in a healthy queue, the same lazy cleanup does not delete ordinary old failures either. Hence the permanent `failed 1` from job 11 (Q-023).
5. **A retry from Shopify will not save a failed redact.** The webhook route answers 200 right after queueing, so for Shopify the delivery is successful and it will not repeat it. And a repeat delivery with the same `X-Shopify-Webhook-Id` we would drop as a duplicate (D-032). The failed job together with the log row is the only carrier of the requirement, so deleting it silently is doubly forbidden.

### S-42. Reinstall live: both entries worked; manual correction of dates (2026-09-23, 13:45–14:05 UTC)

The path is real. Deletion in the admin → `app/uninstalled` → handler. Opening the app → `/api/system/status` → install → queue → worker. The worker was not restarted all this time. Rostislav stopped `shopify app dev` at 15:46 his time (13:46 UTC) and started it again: after the deletion the key `p` gave 404, and the CLI installs the app only at start (TROUBLESHOOTING item 21). The app was opened at 15:58 (13:58 UTC). Everything was read with a read-only script.

```
13:45:36.663  app/uninstalled #36 accepted
13:45:36.823  uninstalled_at (worker); status uninstalled, token deleted, database sbe_t_1 in place
13:55:37.752  tick: ticked, shops 0 — inactive skipped; failed cleanup: deleted 0
13:55:58      read before opening: uninstalled, uninstalled_at 13:45:36.823Z, no token, 15 / 20;
              reconciliation: lastRunAt 12:55:37.755Z, mark 13:12:46Z
13:58:24.888  token exchange (expires_at = this + 1 h, refresh + 90 days)
13:58:25.913  job 87: full_sync, reason became_active_from_uninstalled — entry D-047
13:58:25.926  job 88: reconcile, reason app_open — entry I-060, by the same /status request
13:58:25.921  job 87 started
13:58:29.269  bulk_operations/finish #37 → signal to the waiting job
13:58:30.096  job 87 done: 15 / 20, rootObjectCount = productsCount = 15 (EXACT), orphans 0,
              deleted 0; createdAt of the export 13:58:26Z (Shopify's clock) → reconciliation mark 13:58:26Z;
              cost 22 / 22, 4 requests; 4 163 ms
13:58:30.096  job 88 started; search from 13:43:26Z, changed 0 → no_changes
13:58:30.337  job 88 done; cost 10 / 10, 1 request
```

All five expectations from `docs/drafts/q-024.md` came true: the shop is `active` / `ok` / `sbe_t_1`; a new token row; `full_sync` and `reconcile` with the right reasons; the mirror 15 / 20 before and after; in the log after #36 only the export signal. `revived_at` and `revived_count` did not change: they are only for a return from `redacted`. Without I-065 the shop would have stayed `uninstalled`: this is exactly the path the fix opened. The old code, as expected, zeroed `uninstalled_at` and did not touch `installed_at` (2026-09-22T17:16:20.346Z); corrected by hand below.

**Whose clocks the two dates use (Rostislav's question).** The D-053 rule compares `installed_at` with `uninstalled_at`, so both dates are taken only from the clocks of our processes (D-050):

- **`uninstalled_at`** = `new Date()` in the **worker** process: `markShopUninstalled` (`core/db/core-repo.js`) from the `app/uninstalled` handler. The column has no default (`DATETIME(3) NULL`, `core/001`), it has no other source. 13:45:36.823 lies inside the webhook job by the clock of the same worker: `processedOn` 13:45:36.707, `finishedOn` 13:45:36.834.
- **The new `installed_at`** = `Job.timestamp` of job 87. BullMQ 6.3.8 sets it in the job constructor: `this.timestamp = opts.timestamp ? opts.timestamp : Date.now()` (`bullmq/dist/esm/classes/job.js`, line 89). We do not pass our own `timestamp`. So this is the clock of the process that queues the job, **web**: the `shop.installed` listener is called from `installOrRefreshShop` inside the `/status` request, right after `markShopActive`.
- With I-066, `installed_at` is set by `installOrRefreshShop` itself: `new Date()` in the web process, at the moment of `markShopActive`. The same clock, the mark a few milliseconds earlier.
- Web and worker in dev are two Node processes on one Windows machine, that is, one OS clock. In production these are different hosts under NTP, the "our clock" from the D-050 caveat. Between the deletion and the reinstall there are at least seconds (the merchant has to install the app and open it), and the difference under NTP is milliseconds: it cannot flip the comparison.
- **Not used:** `shops.updated_at` and `shop_tokens.created_at`. They are set by MariaDB (`CURRENT_TIMESTAMP(3)`), that is, the clock of the database server in the container.

**Order of the two jobs and the reconciliation mark (Rostislav's question).**

- **They have no common lock.** A full sync takes the shop lock (`keys.lockSync`, with renewal), reconciliation does not (I-058). *After this check, by Rostislav's decision, reconciliation takes the same lock and is skipped when it is busy (I-068); the analysis below about parallel start describes the code at the time of the check.*
- **They ran sequentially, and that is thanks to the queue, not a lock.** The `sync` worker has `concurrency = 1` (`worker.js`, `SYNC_CONCURRENCY`), the jobs have no priorities, so order = order of queueing: `full_sync` came 13 ms earlier. Reconciliation waited in the queue 4.2 s and started in the same millisecond the full one ended (13:58:30.096).
- **Reconciliation took the already advanced mark.** It reads `sync_state.reconcile` at the start of the run, and by that time the full sync had written 13:58:26Z, the `createdAt` of its export (I-059). The search went from 13:43:26Z = 13:58:26Z − 15 min. With the old mark 13:12:46Z it would have gone from 12:57:46Z; the outcome would have been the same, `no_changes`: nobody has edited the products since 12:13.
- **If they had run in parallel** (two workers or concurrency above 1 in production), reconciliation would have read the old mark. By the design of I-058 this is safe:
  - what the reconciliation page wrote, a parallel full sync will not delete: the write moves `synced_at` past the start of its run;
  - the full sync that reconciliation would ask for is dropped by deduplication while the current one runs;
  - before writing its record, reconciliation rereads it and keeps the later mark (`laterMark`): the mark does not go back.
  The extra in the worst case is one page (at most 442 points of requested cost) or one count of 10 points.

**Manual correction of the dates of shop 1** (D-053, item 3), 14:05:14 UTC. After migration `core/003`, with a one-off script with a guard: the row was changed only if it was exactly in the state the old code left; 1 row updated.

| column | was | became | taken from |
|---|---|---|---|
| `first_installed_at` | — (the column did not exist) | 2026-09-22T17:16:20.346Z | migration `core/003` carried over the previous `installed_at`, this is the first install |
| `installed_at` | 2026-09-22T17:16:20.346Z | **2026-09-23T13:58:25.913Z** | `Job.timestamp` of job 87, the clock of the web process (above) |
| `uninstalled_at` | NULL — erased by the old `ensureShop` on opening | **2026-09-23T13:45:36.823Z** | the value written by the worker on `app/uninstalled`; read from the database at 13:55:58Z, before the opening, and written to STATUS |

After the correction `reinstalledSinceUninstall` for shop 1 gives true: `active`, 13:58:25.913 > 13:45:36.823. If a redact arrives around 2026-09-25 13:45 UTC, it will be skipped with a note: observation S-43.

### S-43. `shop/redact` did not arrive after the reinstall (observation of 2026-09-25, for Q-025)

The app was deleted on 2026-09-23 at 13:45:36.823 and installed again at 13:58:25.913 (S-42). By the documentation, redact arrives 48 h after the deletion: 2026-09-25 about 13:45:37 UTC.

- **It did not arrive.**
  - Checks at 14:05:08 and 18:05:20 UTC: in the shop's `webhook_log` for 13:00–18:05 there is not a single `shop/redact` row. Until 17:34:42 there are no rows at all, after that only generation (S-62).
  - In the web log for the day there is not a single `redact`.
- **There was no delivery attempt either — every request through the tunnel is accounted for:**
  - the tunnel `arguments-pct-say-consecutive` lived from 12:40:33, there is one connection to Cloudflare (`cloudflared_tunnel_ha_connections 1`) both at 14:05 and at 18:09;
  - requests through it: 69 at 12:42 and at 14:05:40; 13 566 at 18:09:49. The increase of 13 497 = 8 162 generation webhooks + 5 335 of their retries (S-62). There are no extra requests;
  - a failed attempt would also have gone through the tunnel: the address of the compliance webhooks is the same relative `/webhooks` as for `products/create`, which arrived (`shopify.app.toml`);
  - the machine reboot (12:22–12:40) was an hour before the due time, and Shopify's retries last 4 h (S-33).
- **Conclusion:** after a reinstall within 48 h Shopify does not send `shop/redact`, at least on time: 52 h 20 min have passed since the deletion. One observation.
- **For Q-025:** the second consequence of the scenario, a redact erasing the database of a working shop, does not occur in practice. The first remains: the shop is listed as `uninstalled` until it is opened. By the recommendation of Q-025 this leads to option 2. The decision is Rostislav's.

### S-44. Search over the mirror: FULLTEXT against substring, a series on 10,000 products (stage 2, step 1, 2026-09-23)

**Why.** To choose how to search "by title and SKU" (PLAN, stage 2, task 2). DATA_MODEL assumed FULLTEXT on `title`.

**Test bench:**
- MariaDB 12.3.3 in Docker Desktop, on the same Windows machine.
- Buffer pool 1 GiB, so the whole catalogue, about 40 MB, sits in memory.
- Query cache off (`query_cache_type = OFF`): repeating a query is again the database's work, not delivery of a ready answer.
- FULLTEXT: `innodb_ft_min_token_size = 3`, InnoDB stop words on.

**Synthetic mirror `sbe_t_990`.** The schema and indexes are from the real provisioning, the generator is deterministic (seed 20260923).
- 10,000 products, 67,934 variants.
- Titles from 1 to 12 words, by a Zipf distribution: some words stand in thousands of titles, others in dozens. Average length 36 characters, the longest 154. There are short tokens (Go, XL, V2, 2-in-1), stop words, hyphens and apostrophes.
- Variants: one for 60% of products; 2–10 for 30%; 11–50 for 8%; 51–100 for 2%; 15 products with 250 each.
- SKUs of the form "brand-product-number-colour-size", 15% numeric, 5% empty.
- `raw` holds the whole node, about 400 bytes, as in live ones.

**One measurement** is what the list API does on a search: `COUNT(*)` under the filter, a page of 50 products by title and by SKU of single-variant products on this page. The time is taken from the Node side, from sending the first query to the answer of the last, including three trips to the database.

**Series.** 37 queries of different kinds: a frequent word, a rare one, two words, the start of a word, part of a word, a short token, a stop word, a hyphen or apostrophe, a two-word brand, a query with no matches; for SKU: start, whole, middle, numeric. Each pass goes through all queries in shuffled order, and the search variants alternate inside each query. The first pass is warm-up and is counted separately. Then 10 passes, so n = 370 per variant.

| variant | what it searches | median, ms | p95, ms |
|---|---|---|---|
| T-FT2 | FULLTEXT by the index rules: words of 3+ characters, not stop words, as a word start, all required | 4.0 | 17.8 |
| T-SUB | the title contains the whole query | 13.0 | 31.1 |
| T-WORDS | each word of the query is in the title, in any order | 13.2 | 35.9 |
| S-START | the SKU of some variant starts with the query | 1.7 | 8.8 |
| S-SUB | the SKU of some variant contains the query | 61.5 | 139.2 |
| C1 | T-FT2 or S-START | 21.6 | 52.0 |
| C3 | T-SUB or S-SUB | 60.1 | 113.5 |
| **C4** | **T-WORDS or S-START** | **15.4** | **34.8** |

Also measured were FULLTEXT on all words in a row (4.4 / 18.1) and "title starts with the query" (2.5 / 8.9). The second variant finds only the start of a title and does not suit a search field. The first pass is everywhere of the same order, for example C4 is 16.9 / 44.9: the data was already in memory.

**What they find** (number of products):

| query | T-FT2 | C4 |
|---|---|---|
| `board`, part of the word Snowboard | 0 | 2 882 |
| `proof`, part of Waterproof | 0 | 341 |
| `v2` / `xl` / `go`, short tokens | 0 / 0 / 0 | 309 / 415 / 657 |
| `2-in-1` | 0 | 368 |
| `waterproof jacket`, words in any order | 48 | 48 |
| `classic black` | 778 | 778 |
| `NOM-JAC-00183`, whole SKU | 0 (C1: 1) | 1 |
| `-BLA-M`, middle of a SKU | 2 477: FULLTEXT took "bla" for the start of the word Black | 0 |
| `the` / `for`, stop words | 0 / 0 | 1 575 / 1 161 |

T-SUB on two words searches for the whole phrase: `waterproof jacket` gives 11 products against 48. That is why the words are split.

**Conclusions:**
- **FULLTEXT is faster:** 4 ms against 15 in the median. But it does not find parts of words, short tokens, "2-in-1". It cuts SKUs with hyphens into words and mixes in other titles.
- **C4 finds everything FULLTEXT finds, plus what it loses.** The price is a full pass over the titles for `COUNT(*)`.
- **The noise of C4 is stop words:** `the` finds Leather and Thermal, `for` finds Forest. This is a property of substring search.
- **The middle of a SKU is found only by S-SUB**, and this is the most expensive variant: a full pass over 68 thousand variants.
- **Budget.** The goal of stage 4 is a list p95 of at most 300 ms on 10,000 products (PLAN, stage 4).
  - C4 takes 34.8 / 300 = 12% of the budget on the database.
  - A search that finds the middle of a SKU as well is C3, title or SKU by substring: 113.5 / 300 = 38%.
  - C3 is the closest of the measured variants. The combination "each word as a substring or SKU as a substring" was not measured: C3 searches the title as a whole phrase.
  - S-SUB in the table is SKU only, without the title; nobody proposed it as a search. The medians of C3 and S-SUB are almost equal (60.1 and 61.5 ms), and the p95 of C3 is lower: the plans of the queries differ, S-SUB goes through a materialised subquery. I did not analyse the tail; it does not affect the choice.
  - *Corrected per D-055, item 2: here it said "S-SUB would take 139.2 / 300 = 46%, for the sake of searching the middle of a SKU".*
- **Scale.** Substring search grows linearly with the catalogue. On 100,000 products this is about ×10: the C4 median about 150 ms, p95 about 350 ms, beyond the budget. This is an estimate by linearity, not a measurement. For catalogues much larger than 10,000 another index will be needed; recorded in IDEAS.

**List without search** (n = 30, median / p95, ms):
- by title: first page 4.5 / 6.1; offset 5,000 is 11.8 / 17.2; last page 17.8 / 33.9;
- by modification date: first page 7.2 / 46.0 (one outlier); offset 5,000 is 16.6 / 26.1;
- by `price_min`: first page 6.8 / 9.4; offset 5,000 is 14.3 / 25.5; last in descending order 22.9 / 42.2.

`price_min` has no index, the sort goes through filesort over 10,000 rows. It fits the same ~15 ms as the sort by the indexed date: on deep offsets the optimizer does not take the date index either, it also sorts. **An index for `price_min` is not needed now** (D-054). Revisit at stage 4, on a bigger catalogue.

The generator and measurement scripts are in the scratchpad, not in the repository. `sbe_t_990` is left for step 7, the measurement of the live list API; delete it afterwards.

The recommendation is in Q-026.

### S-45. Response time of `/api/products`: the dev shop mirror and a synthetic one of 10,000 (stage 2, step 7, 2026-09-23, about 20:30 UTC)

**What was measured.** The whole response of the list API as the client on the same machine sees it, with a read-only script.
- The request goes over HTTP through the real route `src/http/routes/api-products.js` and the real query `products.list` in `tenant.js`. That is three database calls (count, page, variants of the page) plus the columns from the registry through filters.
- Before the route: what the session middleware does after the token check, reading the row of shop 1 from `sbe_core` and `createTenantContext`. The script does not check the JWT signature itself, it is an HMAC over a short token, fractions of a millisecond.
- For the synthetic mirror the same row of shop 1 is read, and the database is replaced by `sbe_t_990`.
- The test bench is the same as in S-44: MariaDB 12.3.3 in Docker on the same Windows machine, query cache off. Web and worker were running meanwhile.
- Series: the warm-up pass is counted separately, then 10 passes over all queries in shuffled order.

**Total over all queries:**

| mirror | n | median, ms | p95, ms | maximum, ms |
|---|---|---|---|---|
| dev shop, `sbe_t_1` — 15 products | 100 | 4.0 | 9.5 | 13.8 |
| synthetic, `sbe_t_990` — 10,000 products | 190 | 11.3 | 23.7 | 38.7 |

**By kind of query on 10,000** — median and maximum of 10. With n = 10, "p95" is the maximum, so I write the maximum:
- list by title: page 1 is 5.4 and 16.8; page 100 is 11.0 and 15.3; the last, 200th, is 14.3 and 17.9;
- by modification date: page 1 is 5.4 and 6.5; page 100 is 11.5 and 17.5;
- by price: page 1 is 8.1 and 9.9; descending, last page is 17.7 and 25.9;
- 100 rows per page is 5.9 and 9.5;
- search:
  - frequent word: 9.3 and 15.6;
  - two words: 11.6 and 15.7;
  - part of a word: 9.0 and 15.3;
  - stop word: 10.5 and 12.6;
  - short token: 12.0 and 32.2;
  - rare word: 19.6 and 23.3;
  - start of a SKU: 23.4 and 28.6;
  - whole SKU: 22.4 and 28.5;
  - no matches: 19.4 and 38.7;
- variants of a product with 250 variants: 5.6 and 6.6.

The slowest is a search that finds little or nothing. Then the page by title walks the whole index without collecting 50 rows, and the full count is added to that. The same as in S-44.

**Against the PLAN goals:**
- stage 2, "on the test catalogue under 150 ms": on the dev shop the worst response is 13.8 / 150 = 9% of the goal; on 10,000 the worst response is 38.7 / 150 = 26%;
- stage 4, "p95 at most 300 ms on 10,000": 23.7 / 300 = 8% of the budget; the worst kind is search with no matches, 38.7 / 300 = 13%.

**Check against S-44.** There only the database was measured: C4, median 15.4, p95 34.8 ms. Here search from HTTP to the response gives medians of 9–23 ms, maxima of 12.6–38.7 ms. It adds up: the addition for HTTP, the `sbe_core` read and JSON is about a millisecond.

**The first pass** is not in the series and is noticeably slower in places. For example, the start of a SKU is 96.7 ms, part of a word on dev is 63.8 ms. These are cold data pages and the first creation of pool connections. For a page opened once every few minutes this is a real case. But even 96.7 ms is 96.7 / 150 = 64% of the stage 2 goal.

**Through the real path**, a page in the admin → `/api/products` → mirror, the time is visible in the browser's "Network" tab. Rostislav checks this part (step 7). The network through the CLI tunnel will add its own delay to these numbers.

The script is `measure-list.mjs` in the scratchpad, the result is `measure-list-result.json` there. After the measurement `sbe_t_990` was deleted, as recorded; to rebuild it, use the S-44 generator, seed 20260923.

### S-46. Shop currency in Admin GraphQL 2026-07 (stage 2, step 7, 2026-09-23)

Source: https://shopify.dev/docs/api/admin-graphql/2026-07/objects/Shop
- **`Shop.currencyCode`** is of type `CurrencyCode!`, not null: "The three letter code for the currency that the shop sells in." Variant prices in the Admin API are in this currency, the shop's base currency.
- Next to it there is `currencyFormats: CurrencyFormats!`: "How currencies are displayed on your store", the shop's money templates. Not needed: the display is decided through `Intl.NumberFormat` (Q-031).
- Which scope is needed for these fields, the page does not say. Check on a live query when one appears.

Why: the column `sbe_core.shops.currency` exists (`core/001`), but for shop 1 it is `NULL`. Nobody fills it: `ensureShop` sets `null` when creating the row, and nobody writes it after that. The question is Q-031.

**A live query, after D-060.** Full sync 170 asked `shop { currencyCode }` at its start, through the queue and the worker, and got `USD`: the answer came, and no separate scope beyond `write_products` was needed. The cost of the run is 23 points for 5 requests. In S-42 it was 22 for 4: the difference is this request, 1 point.

### S-47. D-056 live: a product with markup in the title, manual check of the page (stage 2, step 7, 2026-09-23, 20:19–20:23 UTC)

**The path is real:** Rostislav created a product in the Shopify admin → webhook → handler → mirror → the Products page in the admin → `/api/products` and `/api/products/:id/variants`.

**What Rostislav saw.**
- **The product** has the title `<img src=x onerror=alert(1)>`, two variants, the tag `sbe-test`:
  - in the table the title is shown as text;
  - in the sidebar the heading is text too;
  - there is no image, `alert` did not fire.
- **The browser console** shows only the warnings of the Shopify admin itself: ShopifyQL, unload. No errors of ours.
- **Column reordering** is kept after a page reload.
- **The mobile card layout** works.
- **Remarks on the look:** page width, alignment, the price cell, the footer in the sidebar. Fixed in I-079.

**What the database showed**, read by a script after Rostislav deleted the product:

```
#38 products/create  done  received 20:19:32.787Z  processed 20:19:32.975Z
#39 products/update  done  received 20:19:33.267Z  processed 20:19:33.306Z
#40 products/delete  done  received 20:22:58.937Z  processed 20:22:58.965Z
tombstone            8301157548101 @ 20:22:58.957Z
mirror               15 products, 20 variants — as many as before the check
```

Of the product `8301157548101` there is neither a product row nor variants left in the mirror: 0. There are now three tombstones, the two earlier ones and this one (D-049). The stage 2 acceptance, item D-056, is passed.

### S-48. D-060 fixes live, search, sorting, network (stage 2, step 7, 2026-09-24, 12:26–12:30 UTC)

**The path is real:** the Products page in the Shopify admin → `/api/products`, `/api/products/:id/variants`, `/api/prefs/table-cols/products`. Checked by Rostislav, eight screenshots; the time on them is 14:26–14:30, UTC+2.

**What Rostislav saw:**
- **The look after the D-060 fixes (I-079):**
  - the page takes the full width of the frame;
  - text on the left, price on the right;
  - prices in USD: `$10.00 – $100.00`, `$777.77`;
  - the range on one line, with a small "4 variants" badge under it.
- **The "Gift Card" sidebar:** 4 variants: `$10.00`, `$25.00`, `$50.00`, `$100.00`. The header only at the top, no footer.
- **Search:**
  - "snow": only snowboards;
  - "sku-managed": exactly "The Multi-managed Snowboard": the SKU `sku-managed-1` was found by its start;
  - clearing the field brings back the whole list.
- **Sorting:** by Title in both directions, by Price and Updated it toggles.
- **Column reordering:** Type placed before Title, `PUT /api/prefs/table-cols/products` is 200.
- **Console:** only the warnings of the Shopify admin itself: ShopifyQL and `unload`.
- **Network:** only `/api/products` and `/api/prefs`, no calls to `admin-ajax`.

**Pagination** cannot be seen on the dev shop: 15 products, and 50 on a page. It is checked by the tests `products-page` and `api-products`; the response time is S-45.

**Rostislav's remark:** with one result row, the footer of the main table, that is, the repeat of the header, sits right under the row. The fix is I-080.

**Anomaly:** between 14:26 and 14:29 the date in the Updated column changed for two products. The analysis is S-49.

### S-49. Shopify shifts `updatedAt` 12 hours after each edit (stage 2, step 7, 2026-09-24)

**Symptom** (S-48). After yesterday Rostislav did not touch these products, and the Updated column (browser in UTC+2) showed:
- "Nissan Kashka AI": yesterday 09/23 02:13 PM, today 09/24 02:13 AM, exactly +12 h, to the minute;
- "Hola mundo": yesterday 09/23 01:12 PM, today 09/24 01:05 AM.

Rostislav's suspicion: an AM/PM mix-up when writing or parsing the time.

**Facts.** The mirror and the queue were read with a script, Shopify with read queries by the same client as the worker's.

1. **The mirror.**
   - `updated_at_remote`: "Hola mundo" is 2026-09-23 23:05:50 UTC, "Nissan Kashka AI" is 2026-09-24 00:13:08 UTC.
   - `raw.updatedAt` holds the same Shopify string: `2026-09-23T23:05:50Z` and `2026-09-24T00:13:08Z`.
   - `synced_at` of both is 2026-09-24 12:28:50.998 UTC.
2. **Who wrote it:** hourly reconciliation 176, queued on 2026-09-23 at 22:55:37 UTC.
   - Its first attempt failed on the token refresh (Q-033), after that the worker postponed it while the shop was `needs_reauth`.
   - The flag was cleared by the token exchange on opening the app, 12:26:15 UTC.
   - At 12:28:50 the reconciliation passed: `applied`, changed 2, written 2, 19 points for 2 requests. The reconciliation mark is `2026-09-24T00:13:08Z`, Shopify's clock.
3. **The reconciliations of 20:55 and 21:55 UTC on 2026-09-23** returned `no_changes`: until 21:55 Shopify did not change these products.
4. **Webhooks:** after #41 (2026-09-23 20:33:17) there is none.
   - The machine slept at night: after the 22:55 tick the next one ran only at 05:05.
   - Shopify retries failed deliveries for 4 hours (S-33), and they ended before the wake-up.
   - Whether Shopify sent `products/update` for these changes cannot be established from our data.
5. **Shopify now** (2026-09-24 12:35:54 UTC; 13 points requested, 11 charged):
   - `updatedAt`: "Hola mundo" `2026-09-23T23:05:50Z`, "Nissan Kashka AI" `2026-09-24T00:13:08Z`, to the second as in the mirror;
   - the variants' `updatedAt` did not move: `2026-09-23T11:05:47Z` and `2026-09-22T20:51:52Z`;
   - product events (`Product.events`): only the creation by the Shopify Test Data app and the publications to Online Store and Microsoft Copilot on 2026-09-22. No events for the new moments.
6. **All 15 products** (second query; 38 points requested, 15 charged). For each one, `updatedAt` in Shopify matches the mirror, and for each it is later than the last edit by 12 h and a few seconds:

| products | last edit | `updatedAt` now | difference |
|---|---|---|---|
| 13 demo catalogue products | creation, 2026-09-22 14:18:24–26 | 2026-09-23 02:18:30–33 | 12 h + 5…8 s |
| "Hola mundo" | price, 2026-09-23 11:05:47 (`products/update` #29, S-36) | 2026-09-23 23:05:50 | 12 h + 3 s |
| "Nissan Kashka AI" | title, 2026-09-23 12:13:03 (S-39) | 2026-09-24 00:13:08 | 12 h + 5 s |

"Hola mundo" had two edits: the price at 11:05:47 and the title at 11:12:07 (#32, S-36). The shift came 12 h after the first. There is no second shift, around 23:12: `updatedAt` stayed 23:05:50. Hence 01:05 on the screenshot instead of 01:12.

**Conclusion: this is Shopify, not our code.**
- The value came from Shopify and matches it to the second for all 15 products. We wrote Shopify's string as it is.
- The difference is not exactly 12:00:00 but 12 h and 3–8 s. An AM/PM mix-up would give exactly 12 h and would live in our record, not in Shopify's answer.
- The documentation of `Product.updatedAt` in 2026-07: the value "can change for different reasons", for example when stock is deducted by an order ([Product](https://shopify.dev/docs/api/admin-graphql/2026-07/objects/Product)). What exactly Shopify does after 12 h is not visible to us: it changes no mirror fields and leaves no events.
- This answers the question left in S-36: the shift is not one-off but regular: after creation, after a price edit, after a title edit.

**What this means for us:**
- **The Updated column** shows Shopify's `updatedAt`, as decided in D-059, together with this shift. The merchant will see a time he did not cause. Nothing to fix unless Rostislav decides otherwise.
- **Every product edit reaches reconciliation twice:** at once and after 12 h. If a bulk edit touched more than 250 products (`RECONCILE_MAX_CHANGES`), reconciliation after 12 h hands the work to a full sync (D-051). In points that is 10 for the export, and in time it is like a full sync of the catalogue. For stages 3–4 this is an expected load, not a failure.
- **Whether Shopify sends `products/update` for this shift we do not know yet:** both times web was not running at night.
  - How to check: edit a product at moment T, and at T + 12 h have `shopify app dev` and the worker alive; watch `webhook_log`.
  - If it does, a bulk edit of N products will give N more webhooks 12 h later.

**Tests.** There is no defect of ours, nothing to fix. So that the AM/PM suspicion does not return, two guards were added:
- `tests/mirror-write.test.js`: the S-49 values go through the reconciliation write path (`writeProducts`) on MariaDB and come back as the same instants; the list by Updated goes in their order.
- `tests/products-page.test.js`: midnight and noon on a 12-hour clock, and in UTC+2 exactly what was on the screenshots.

Both are green at once, because there is no defect. The display was checked by a reverse experiment: with `hourCycle: 'h11'` the test fails: "00:13 AM" instead of "12:13 AM". The write was not checked by a reverse experiment: that needs an edit of `src/` with the worker stopped. Equality of instants catches any shift by construction.

### S-50. `shopify.config.locale` in App Bridge (stage 2, step 7, 2026-09-24)

Source: [App Bridge, Config](https://shopify.dev/docs/api/app-bridge-library/apis/config).

- **`locale`** is a string, by default `'en-US'`. This is the language of the staff member who opened the app, as a BCP 47 tag: `'en-US'`, `'fr-FR'`, `'ja-JP'`.
  - The documentation explicitly separates two languages: this is the language the merchant chose for the admin, not the language of the shop's storefront.
  - That is exactly what Q-032 proposed.
- **All properties of `config` are synchronous** and available at once, without waiting for a Promise.
- **In our case:**
  - `app-bridge.js` is included as a plain script in `views/partials/head.html`, and `products.js` as a module;
  - the module runs after the document is parsed, so `shopify.config` already exists at page start.
- **In passing, `Product.events`**, for the S-49 analysis ([Product](https://shopify.dev/docs/api/admin-graphql/2026-07/objects/Product), [Event](https://shopify.dev/docs/api/admin-graphql/2026-07/interfaces/Event)).
  - The field exists in 2026-07. The default sort is by ID.
  - Live response: `last` without `before` is not supported ("using last without before is not supported"). The latest events are taken through `first` + `reverse: true`.

### S-51. Refreshing an expiring offline token: final refusal and temporary failure (2026-09-24)

Sources: [Implement token exchange, section "Refresh an expiring offline token"](https://shopify.dev/docs/apps/build/authentication-authorization/implement-token-exchange), [Offline access tokens](https://shopify.dev/docs/apps/build/authentication-authorization/access-token-types/offline-access-tokens).

- **Request:** `POST https://{shop}.myshopify.com/admin/oauth/access_token`, `grant_type=refresh_token`, `client_id`, `client_secret`, `refresh_token`.
- **A final refusal is 401 Unauthorized**, when the refresh token can no longer be used. The documentation says to treat it as final: do not retry, do a token exchange when the merchant opens the app.
- **Temporary failures** are network, timeouts, 5xx and 429. They can be retried with the same refresh token.
- **Rotation.**
  - Each refresh issues a new access token and a new refresh token, with its own term of 90 days.
  - The presented refresh token is valid until the app uses the new one, but not longer than 30 days from the first use and not longer than its own 90 days.
  - The previous access token lives until the end of its `expires_in`.
- **The `@shopify/shopify-api` 15.0.0 library**, files `lib/auth/oauth/refresh-token.mjs`, `lib/clients/common.mjs`, `lib/error.mjs`:
  - a non-2xx response goes to `throwFailedRequest`: 429 → `HttpThrottlingError`, 5xx → `HttpInternalError`, both are subclasses of `HttpRetriableError`, and that of `HttpResponseError`. Everything else → `HttpResponseError`. The status is in `error.response.code`;
  - a network failure is not wrapped: `fetch`'s own `TypeError('fetch failed')` comes out, exactly what was in Q-033;
  - the body of an error response is read through `response.json()`. An error response that is not JSON gives a `SyntaxError` without a status; for us this is a temporary failure.
- **In our case (D-062, I-082):** a refusal is an `HttpResponseError` with 4xx, except 429. 400 is also a refusal: the same request cannot be fixed by a retry.

### S-52. Stage 3 mutations in 2026-07: `productUpdate` and `productVariantsBulkUpdate` (2026-09-24, for the stage 3 plan)

Sources: [productUpdate](https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/productUpdate), [productVariantsBulkUpdate](https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/productVariantsBulkUpdate), [ProductVariantsBulkInput](https://shopify.dev/docs/api/admin-graphql/2026-07/input-objects/ProductVariantsBulkInput), [ProductVariantsBulkUpdateUserErrorCode](https://shopify.dev/docs/api/admin-graphql/2026-07/enums/ProductVariantsBulkUpdateUserErrorCode).

- **`productUpdate`** is the product title.
  - Arguments: `product: ProductUpdateInput` (it holds `id`, `title` and other product fields), `media`. New in 2026-07: `identifier: ProductUpdateIdentifiers`, finding a product by an identifier. The old `input: ProductInput` is deprecated.
  - Returns `product` and `userErrors { field message code }`. **Correction S-54:** in `productUpdate` `userErrors` is a plain `UserError`, without `code`; `code` exists for variants.
  - The scope is `write_products`, and the staff member must also have the right to change products.
  - It does not change variants: for them there is `productVariantsBulkUpdate`.
  - A limit on shops with 50,000 variants: above this threshold, at most 1,000 new variants per day.
- **`productVariantsBulkUpdate`** is the variant price.
  - Arguments: `productId: ID!`, `variants: [ProductVariantsBulkInput!]!`, `allowPartialUpdates: Boolean` (by default `false`), `media`.
  - `ProductVariantsBulkInput` has `id: ID`, `price: Money`, `compareAtPrice: Money`.
  - Returns `product`, `productVariants`, `userErrors { field message code }`.
  - The scope is `write_products`, plus the right to change variants. By default a product has at most 2,048 variants.
- **Error codes of `productVariantsBulkUpdate` that matter for stage 3:**
  - `PRODUCT_DOES_NOT_EXIST`, `PRODUCT_VARIANT_DOES_NOT_EXIST`: the product or variant is already gone;
  - `MUST_BE_FOR_THIS_PRODUCT`: the variant is not of this product;
  - `NEGATIVE_PRICE_VALUE`, `GREATER_THAN_OR_EQUAL_TO`: a wrong price;
  - `LOCAL_CURRENCY_GIFT_CARD_PRICE_MUST_BE_ZERO`: the price of a gift card with the issue currency must be 0. The dev shop has "Gift Card", and this error is possible in the live check.
- **The signatures of the requests that stage 3 will write: before the code, check again against these pages** (CLAUDE.md, "Shopify API").

### S-53. Product title limit in 2026-07: 255 characters, characters are counted (2026-09-24, for I-088)

**The documentation does not name the limit.** Looked through:
- GraphQL 2026-07: [ProductUpdateInput](https://shopify.dev/docs/api/admin-graphql/2026-07/input-objects/ProductUpdateInput): `title` has only "The name for the product that displays to customers…"; [productUpdate](https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/productUpdate): errors of type `UserError` without codes; [Product](https://shopify.dev/docs/api/admin-graphql/2026-07/objects/Product);
- [REST Product](https://shopify.dev/docs/api/admin-rest/latest/resources/product) and [API limits](https://shopify.dev/docs/api/usage/limits);
- help: [Product details page](https://help.shopify.com/en/manual/products/details/product-details-page), [Adding and updating products](https://help.shopify.com/en/manual/products/add-update-products), [CSV](https://help.shopify.com/en/manual/products/import-export/using-csv).

255 characters is named there for tags, option values and barcodes, but not for the title.

**So, a probe on the dev shop**, 2026-09-24, 15:56:02–15:56:08 UTC. A draft with the tag `sbe-test`, a series of `productUpdate(product: {id, title})`, then `productDelete`. The script `title-limit-probe.mjs` is in the scratchpad.

| title | characters | UTF-16 units | bytes | result |
|---|---|---|---|---|
| Latin | 255 | 255 | 255 | accepted |
| Latin | 256 | 256 | 256 | `Title is too long (maximum is 255 characters)`, `field: ["title"]` |
| Cyrillic | 255 | 255 | 510 | accepted |
| Cyrillic | 256 | 256 | 512 | the same error |
| emoji | 255 | 510 | 1020 | accepted |
| emoji | 256 | 512 | 1024 | the same error |
| emoji | 128 | 256 | 512 | accepted |

- **The limit is 255, and characters (code points) are counted**, not bytes and not UTF-16 units. This is our count (`[...text].length`) and the count of `VARCHAR(255)` in the mirror. After a refusal the product keeps its previous title.
- **Shopify trims spaces at the edges:** "␣␣sbe-test spaced title␣␣" was saved as "sbe-test spaced title". Our check trims them before sending (I-087), so the sent and the saved values match, and the edit that follows this one will not get a false conflict.
- **Traces of the probe:** the webhooks `products/create`, two `products/update` (Shopify merged five edits into two deliveries) and `products/delete` were processed. The mirror returned to 15 products and 20 variants, one tombstone remained. There are no failed jobs.

### S-54. Stage 3 writes in 2026-07: `nodes`, mutation responses, read cost; a live check of the documents (2026-09-24, for I-089)

Sources: [productVariantsBulkUpdate](https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/productVariantsBulkUpdate), [productUpdate](https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/productUpdate), [nodes](https://shopify.dev/docs/api/admin-graphql/2026-07/queries/nodes), [productCreate](https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/productCreate), [productDelete](https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/productDelete).

- **`productVariantsBulkUpdate`:**
  - the response is `product: Product`, `productVariants: [ProductVariant!]`, `userErrors: [ProductVariantsBulkUpdateUserError!]!` with the fields `field`, `message`, `code`;
  - `allowPartialUpdates` is `false` by default. The documentation: "When partial updates are allowed, valid variant changes may be persisted even if some of the variants updated have invalid data and cannot be persisted". We do not set it: one wrong price means nothing is written.
- **`productUpdate`:** `userErrors` is a plain `UserError`, only `field` and `message`, no code. In S-52 I wrote `code`; this is wrong for `productUpdate` and right for variants.
- **`nodes(ids: [ID!]!)`** returns `[Node]!`. What comes in place of a nonexistent id, the documentation does not say. Checked by a read on the live shop: in place of the product deleted by the S-53 probe there is `null`, the neighbouring product is in its place.
- **The cost of reads on the dev shop, read only:**
  - a product with variants `variants(first: 250)`, as the D-043 follow-up fetch reads it: 40 points requested, 8 actual, on two products with 3 and 4 variants. With `first: 100` it is 34;
  - `nodes(ids:)` for a product and a variant with one field each: 1 and 1;
  - so a mutation with such a selection in the response is about 10 + 40 = 50 requested points. At a restore of 100 points/s that is 0.5 s of restore per edit; with one edit every 5 s it is 50 of 500 restored, 10% of the budget.
- **A live check of the documents through the real queue and worker** (2026-09-24, 16:32:28–16:32:38 UTC). A draft with the tag `sbe-test`; the journal rows and jobs were created by a script the same way the edit API creates them. The entry through the API was bypassed here. The script is `write-live-check.mjs` in the scratchpad.
  - Title: the edit is `applied`, the batch `done`, the new title is both in Shopify and in the mirror.
  - Price `10.0000` → `12.50`: `applied`; in Shopify `12.50`, in the mirror `12.5000`, the product range `12.5000–12.5000`. The expectation `10.0000` from the mirror matched `10.00` from Shopify by value.
  - Conflict: the `write` queue on pause, an edit `12.5000` → `15.00`, "in the admin" it is `13.00`, the queue taken off pause. The result is `conflict`, `remote_value_at_conflict` = `13.00`, `13.00` stayed in Shopify.
  - Write jobs, by the BullMQ marks (`processedOn` → `finishedOn`): title 1257 ms, the first mutation from a cold start; price 722 ms; conflict 211 ms, read only. In the queue they waited 1–2 ms before being taken; the job with the conflict 447 ms, which is the queue pause. No failed ones.
  - A picker tick is 6–9 ms with one shop and an almost empty journal; the first one after start is 100 ms.
  - The webhooks `products/create`, three `products/update`, `products/delete` were processed. The product is deleted, the three journal rows and their batches removed. The mirror returned to 15 products and 20 variants.

### S-55. Manual check of stage 3 step 4: Rostislav's edits through the table (2026-09-24, for D-068)

Rostislav edited through the table by the real path: button → API → queue → worker → Shopify. I compared the `sbe_t_1` journal, the mirror and Shopify read only, with the script `step4-manual-check.mjs` in the scratchpad. Journal rows 1–3 were my S-54 reconnaissance, they were deleted. The author of all three edits is the staff member `101795201093`.

| edit | was → became | created, UTC | `applied`, UTC | batch | mirror | Shopify |
|---|---|---|---|---|---|---|
| 4: title of product 8297716514885 | "Hola mundo" → "Akappela maserratti" | 17:40:20.469 | 17:40:21.863 | `done` | "Akappela maserratti" | "Akappela maserratti" |
| 5: price of its variant 45822979735621 | 777.77 → 88.88 | 17:40:44.754 | 17:40:45.928 | `done` | 88.8800 | 88.88 |
| 6: price of the variant "$10" of "Gift Card" (45822979407941) | 10.00 → 11 | 17:41:24.262 | 17:41:25.369 | `done` | 11.0000 | 11.00 |

- All three are `applied`; the mirror and Shopify match by value. From the edit to the write into Shopify: 1.1–1.4 s.
- The gift card price was accepted: there was no refusal `LOCAL_CURRENCY_GIFT_CARD_PRICE_MUST_BE_ZERO` (S-52), this card has the shop currency.
- "11" was typed, the journal has `11`, Shopify stores `11.00`: prices are compared by value (I-089), and the next edit of this field will not get a false conflict.

### S-56. Manual check of stage 3 step 5: write pause live (2026-09-24, for D-070)

Rostislav checked in the admin by the real path: the Diagnostics buttons and the table → API → queue → worker → Shopify. I compared the `sbe_t_1` journal, the `write` queue, the mirror and Shopify read only, with the scripts `step5-manual-check.mjs` and `journal-all.mjs` in the scratchpad.

- **In the journal after S-55 there is one edit, no. 7:** the price of variant 45822980358213 of the product "Nissan Kashka AI", 111.11 → 22.22. The author is the staff member `101795201093`.

  | what | when, UTC |
  |---|---|
  | edit and batch created | 18:39:51.910 |
  | batch started — pause off, job taken | 18:40:10.611 |
  | `applied` | 18:40:12.209 |
  | batch `done` | 18:40:12.234 |

  - The pause held the edit for 18.7 s. During that time the job was postponed every 2 s and did not count as an attempt.
  - The batch has one `write_batch` job (136), `attemptsMade` = 1. The job's result is `written`, applied 1.
  - The mirror has `22.2200`, Shopify `22.22`.
- **The pause is off:** `write.paused` = `false`. In the `write` queue there are 0 failed jobs.
- **Rejected rows leave nothing in the journal; this is by design.** A price of 0 is rejected by the API before the journal (422), and "12,50" is rejected by the page itself, before the API.
- **There is no "12.50" edit in the journal.** If it was made, it did not reach the API. For example, "12.50" matched the shown price by value: that is not an edit, there is no request. This does not affect acceptance: accepting "12.50" in the English admin is checked by tests and on the bench (I-091).

### S-57. MariaDB 12: gaps in REPEATABLE READ and `innodb_snapshot_isolation` (2026-09-24, for I-092 and Q-037)

Sources: [SET TRANSACTION](https://mariadb.com/kb/en/set-transaction/), [Binary Log Formats](https://mariadb.com/kb/en/binary-log-formats/).

- **READ COMMITTED:** "InnoDB takes no gap locks at this isolation level". A locking read, UPDATE and DELETE lock only the scanned index records, without the gaps before them.
- **`innodb_snapshot_isolation`:** in REPEATABLE READ, a change of a row that a concurrent transaction changed after this transaction's snapshot is rejected with `ER_CHECKREAD` (1020), and the transaction is rolled back entirely.
  - The default is ON since MariaDB 11.6.2; in the 10.11 and 11.4 series it is OFF.
  - In our experiments a locking select was refused this way too (I-092, Q-037), not only UPDATE.
- **`SET TRANSACTION ISOLATION LEVEL`** without GLOBAL and SESSION applies to the one next transaction of the session.
- **Binlog.** The default format is MIXED. About READ COMMITTED with the STATEMENT format these pages say nothing. Check on the production server if the binlog is enabled there; with us in dev it is off.
- **Our server** — a query to the live MariaDB on 2026-09-24:

  | variable | value |
  |---|---|
  | version | 12.3.3 |
  | `innodb_snapshot_isolation` | 1 |
  | `transaction_isolation` | REPEATABLE-READ |
  | `log_bin` | 0 |
  | `binlog_format` | ROW |
  | `innodb_autoinc_lock_mode` | 2 |
- **knex 3.3.0** (`lib/execution/transaction.js`): `knex.transaction(fn, {isolationLevel: 'read committed'})` sends `SET TRANSACTION ISOLATION LEVEL READ COMMITTED` before `BEGIN`.

### S-58. READ COMMITTED and the binlog format: checked on MariaDB 12.3 (2026-09-24, for D-072 and I-093)

The KB ([Binary Log Formats](https://mariadb.com/kb/en/binary-log-formats/)) names MIXED as the default format, but is silent about READ COMMITTED with the STATEMENT format (S-57). So, an experiment.
- **Test bench:** a throwaway container from the local image `mariadb:12.3`, the same as in `docker-compose.yml`, 12.3.3. Started with `--log-bin --binlog-format=STATEMENT`, without port forwarding. Deleted after the experiment.
- **Results:** an InnoDB table, INSERT and UPDATE in a transaction:

  | session `binlog_format` | isolation level | result |
  |---|---|---|
  | STATEMENT | REPEATABLE READ | written |
  | STATEMENT | READ COMMITTED | **refusal**, on both INSERT and UPDATE |
  | MIXED | READ COMMITTED | written |
  | ROW | READ COMMITTED | written |
- **The refusal text:** `ERROR 1665 (HY000): Cannot execute statement: impossible to write to binary log since BINLOG_FORMAT = STATEMENT and at least one table uses a storage engine limited to row-based logging. InnoDB is limited to row-logging when transaction isolation level is READ COMMITTED or READ UNCOMMITTED.`
- **Conclusion.** The D-072 requirement is confirmed: with the binlog enabled, the STATEMENT format would make any edit impossible (I-092), and after Q-037 also the mirror write. With the binlog off (`log_bin` = 0, as with us in dev) the format plays no role.

### S-59. Stage 3 step 7: live acceptance check (2026-09-24, 20:13–20:17 UTC)

Rostislav went through the PLAN acceptance items in the admin in the order from STATUS, by the real path: table → API → queue → worker → Shopify. The write pause was done with the Diagnostics switch.

Comparison, read only, with scripts in the scratchpad:
- `journal-all.mjs` and `step5-manual-check.mjs`: the `sbe_t_1` journal, `write` jobs, mirror, Shopify;
- `webhooks-window.mjs`: the webhook log.

All edits are of product 8297716514885, one variant 45822979735621, the author is the staff member `101795201093`.

| PLAN item | edit | was → became | result | time, UTC |
|---|---|---|---|---|
| 6: price 0 | — | — | refusal in the extension's words; no rows in the journal: refusal before the journal (I-087) | — |
| 1: title and price | 8 | "Akappela maserratti" → "Akappela maserratti 23" | `applied` | 20:13:29.221 → 20:13:30.413 |
| 1 | 9 | price 111.11 → 22.22 | `applied` | 20:13:38.902 → 20:13:40.033 |
| 3: stock | 10 | 22.22 → 23.23 | `applied`, no conflict | 20:14:52.141 → 20:14:53.388 |
| 4: quick edits | 11 | 23.23 → 122 | `discarded`, `replaced_by` 12 | 20:15:28.693 |
| 4 | 12 | 23.23 → 125 | `discarded`, `replaced_by` 13 | 20:15:39.285 |
| 4 | 13 | 23.23 → 133 | `applied` | 20:15:42.768 → 20:15:57.368 |
| 2: conflict | 14 | 133.00 → 144 | `conflict`, `remote_value_at_conflict` = 155.00 → "Keep" → `discarded`, `replaced_by` empty | 20:16:47.833; job 20:17:37.318 |

- **Item 3.** `products/update` at 20:14:49.199 came before edit 10: this is a stock change in the admin. The price was written without a conflict: only the edit's field is compared.
- **Item 4.**
  - Edits 122 and 125 were replaced before sending: their batches are `cancelled`, `started_at` empty. Their jobs (221, 222) ran after the pause was lifted, at 20:15:47, with the outcome `finished`: there was nothing to send.
  - One edit was sent, 133. For 12 and 13 `old_value` is 23.23: the basis of the replacement is kept (D-064).
  - One `products/update` webhook came, at 20:15:59, for 133.
- **Item 2.**
  - The price 155.00 was set in the admin while the edit was waiting: `products/update` at 20:17:21.893, Shopify's `updatedAt` is 20:17:20.
  - After the pause was lifted, job 226 read 155.00 instead of the expected 133.00: `conflict`, nothing was sent. The job outcome is `written`, `conflicts: 1`.
  - Rostislav chose Shopify's value: the edit is `discarded`, the batch `cancelled` (D-065). In Shopify and in the mirror it is 155.00, not overwritten.
- **Item 1, the variant price in the sidebar.** It was not edited at step 7; live it was checked in S-55 (edit 6, "Gift Card", $10).
- **Item 5, the journal.** Every edit 8–14 has an old and a new value and an author (through the batch). Replacements are visible by `replaced_by`, the conflict by `remote_value_at_conflict`.
- **Result now.** The title "Akappela maserratti 23" and the price 155.00 match in Shopify and in the mirror. `write.paused` = `false`, 0 failed jobs in the `write` queue.
- **Observation, not blocking.** The write of edit 13 took 8.4 s (job 223 from 20:15:49.013 to 20:15:57.389) against the usual 1.1–1.4 s (S-55). The journal does not show the reason. In its window there could have been retries of the check request: a network failure or 5xx is retried by the client after 1, 2 and 4 s. Look at the warnings in the worker window around 20:15:49–57 UTC.

### S-60. Creating 10,000 products: one bulk mutation through JSONL against 10,000 requests (2026-09-25, for D-079, item 3)

Only shopify.dev, version 2026-07, pages opened directly: [bulkOperationRunMutation](https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/bulkOperationRunMutation), [the bulk import guide](https://shopify.dev/docs/api/usage/bulk-operations/imports), [productSet](https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/productSet), [productCreate](https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/productCreate), [StagedUploadInput](https://shopify.dev/docs/api/admin-graphql/2026-07/input-objects/StagedUploadInput), [BulkOperation](https://shopify.dev/docs/api/admin-graphql/2026-07/objects/BulkOperation), [GraphQL limits](https://shopify.dev/docs/apps/build/apis/graphql-admin/rate-limits), [API limits](https://shopify.dev/docs/api/usage/limits), [ShopPlan](https://shopify.dev/docs/api/admin-graphql/2026-07/objects/ShopPlan).

- **What is allowed inside.** Any Admin API mutation except the bulk operations themselves: `productSet` and `productCreate` are allowed. At most one connection field in the mutation. `productSet` inside a bulk operation is always synchronous, the `synchronous` argument has no effect.
- **`productCreate`** creates only the first variant, the rest through `productVariantsBulkCreate`. **`productSet`** creates a product with options and all variants in one call: `productOptions` (at most three options), `variants` with `optionValues`, `price`, `sku`; `status`, DRAFT included, `tags`, `vendor`, `productType`. Variants per product up to 2048, and an array in the input of any API is at most 250. We need at most 10.
- **Uploading the variables.** `stagedUploadsCreate` with `resource: BULK_MUTATION_VARIABLES`, `mimeType: text/jsonl`, `httpMethod: POST`; by default it is PUT, so pass it explicitly. The file goes by multipart POST to the issued address, in the example Google Cloud Storage; the issued parameters as form fields, the file last. The limit is 100 MB. The file must not be changed while the operation runs.
- **Concurrently**, since 2026-01 up to five bulk mutations per shop; bulk mutations and exports run in parallel (five exports too, S-22).
- **Limits.** The `bulkOperationRunMutation` request itself is not subject to the rate limit; bulk operations have no cost ceiling and no rate limit for the individual requests. That the mutations inside are not charged to the app's bucket is not stated directly; this is an inference.
- **Duration** is 24 hours per operation. **The speed of a bulk mutation is not stated anywhere:** measure it.
- **Result.** The status is `bulkOperation(id:)`, which we use already (stage 1 reconciliation); `currentBulkOperation` is deprecated in 2026-07. `objectCount` grows along the way, good for progress. `url` is the JSONL of responses, a line per input line, with `userErrors` if they are selected; it lives 7 days. The webhook `bulk_operations/finish` also arrives for a mutation.
- **The variant limit: the documents disagree.** On the `productCreate` page: after 50,000 variants in the shop, at most 1,000 new ones per day. On the limits pages: after 500,000, at most 10,000 per day. It does not matter to us: 10,000 products give about 7,000 × 1 + 3,000 × 6 = 25,000 variants, below both thresholds. No restrictions on creating products are named for dev shops.
- **Cost.** The mutation is 10 points. The `productSet` input says "0.2 per variant", but how this enters the query cost is not explained. The restore rate of Standard, which includes Basic, is 100 points/s (stage 1 reconciliation). The bucket size is not named on the limits page; in our responses `maximumAvailable` is about 2,000.
- **`ShopPlan.partnerDevelopment`** (`Boolean!`) exists in 2026-07 and is not deprecated; the measurement script uses it to check that the shop is a dev shop (D-078, item 1).

**By our code, the end of a mutation will not break the sync.** The webhook `bulk_operations/finish` only wakes a waiting export (`webhook.js`). An export checks its operation by the recorded id (`waitForExport`, `getBulkOperation`), and resumes after a failure only its own (`sync.js`).

**Calculation** by requested points: by them the bucket lets a query in, and the difference is returned afterwards.
- **A: 10,000 separate `productSet`:** 10,000 × 11 points (10 for the mutation + `product { id }`) = 110,000 points; 110,000 / 100 points/s = 1,100 s ≈ 18 min at best, and all this time the app's bucket in the shop is empty: reconciliation, webhook follow-up fetches and edits wait. By latency: 10,000 × 0.8 s in a row = 8,000 s ≈ 2.2 h; to fit in 18 min you need about 8 concurrent requests.
- **B: one bulk mutation:** upload 11 + start 10 + polling every 5 s for half an hour, 360 × 1 = 360 → about 381 points. 381 / 110,000 = 0.35% of A. The time is not documented, the boundary is 24 h.
- **The file:** 7,000 × 0.35 KB + 3,000 × 1.5 KB ≈ 7 MB = 7% of 100 MB.

**The choice is B** (the engineer's decision, D-079, item 3):
- 110,000 / 381 ≈ 290 times cheaper in points, and most importantly it does not drain the bucket that generation shares with the running app;
- the work goes on Shopify's side, our process uploads a file and waits; the speed we measure by `objectCount`;
- no new packages are needed: Node has `fetch`, `FormData`, `Blob`;
- the same mechanism is a candidate for a light write path of bulk operations (IDEAS, D-067, item 1): generation will scout it along the way;
- errors per row are in the result JSONL, the script reads and counts them.

**What we pay.** PLAN expected from the generator also a measurement of the `graphql.js` client under a long write. It will be given by the measurement of 100 edits in a row (step 2). If numbers for a separate path are needed in PERF.md, a short A selection on 200 products: 200 × 11 = 2,200 points ≈ 22 s of bucket.

### S-61. The `updatedAt` shift after 12 hours: observations of the morning of 2026-09-25 (for S-49, D-075, D-079)

How we looked, read only:
- the products' `updatedAt` by a query to Shopify (`products-times.mjs`) at 05:42:59, 06:42:4x, 08:42:59 and 10:14:4x UTC;
- webhooks: `webhook_log` and the jobs of the `webhook` queue with delivery headers (`webhook-jobs.mjs`);
- Shopify's clock only with Shopify's clock (D-050).

| product | edits the day before (`applied_at`, database clock) | expected | `updatedAt` in Shopify | webhook |
|---|---|---|---|---|
| Gift Card 8297716416581 | edit 6, variant price, 17:41:25 | about 05:41 | 17:41:25: **no shift**, up to 10:14 | none |
| Akappela maserratti 23, 8297716514885 | edit 4, title, 17:40:21; prices 17:40:45 and 20:13–20:16; edit 8, title, 20:13:30; price from the admin 20:17:20 | about 08:13 (at 05:40 not expected, D-075) | **05:40:24**: one shift, 12 h after edit 4; no second one by 10:14 | none |
| Nissan Kashka AI 8297716940869 | 18:38:10: webhook 54, what and on which product changed is unknown; edit 7, variant price, 18:40:12 | about 06:40 | 18:40:11: **no shift** | none |
| 11 demo catalogue products | created 2026-09-22 about 14:18 | — | 2026-09-23 02:18:30–33: one shift, no more in 56 h | — |

- **There are no webhooks for the shift.** From 05:14:29 (no. 62, the webhook of edit 15) to 10:14:41 there is not a single row in `webhook_log`. All 12 jobs of the `webhook` queue since 2026-09-24 17:00 have one attempt each and their own `X-Shopify-Webhook-Id`. From `X-Shopify-Triggered-At` to queueing: 1.3–1.9 s; the clocks are different (D-050), so this is an estimate, but a repeat delivery after minutes or hours would have been visible anyway. There are no repeats.
- **Did Shopify have somewhere to deliver:**
  - **at 05:40:24, at the moment of the Akappela shift, yes.** The machine was not asleep: by the Windows log (Kernel-Power 506/507) sleep is only from 07:04:36 to 08:42:48, at 06:25:05 an instant enter and exit. Web and `cloudflared` of the old tunnel were running. Background checks at 05:42:37 and 06:42:34 passed on time, and so did the requests to Shopify;
  - 1 h 24 min of a live address remained before the sleep, and Shopify retries a failed delivery for up to 4 h (S-33). If the first attempt had failed, the retries would have found a live address. Nothing came;
  - from 07:04:36 to 08:49:33 there was no address: the machine slept, and the old tunnel did not recover after waking. From 08:49:33 there is a new tunnel, the CLI rewrites the app addresses at start;
  - **at 08:13 there was nothing to deliver:** there was no second Akappela shift, `updatedAt` was checked at Shopify, the machine's sleep does not affect that.
- **Conclusion for S-49: Shopify does not send `products/update` for the shift after 12 h.** This is shown by the Akappela case at 05:40:24 with a live address. The mirror learns of the shift only from the hourly reconciliation: it picked it up at 05:55:39 (D-051).
  - Only the webhook delivery metrics of the app in the Partner Dashboard for 05:40–09:40 UTC will confirm this completely: whether there were attempts.
- **Hypothesis: the countdown is from the first edit of the product in a series** (formulated by Rostislav, D-081). All the data at once; "Hola mundo" from S-49 and Akappela are the same product 8297716514885:

  | product | edits and how they were made | `updatedAt` shift |
  |---|---|---|
  | 13 demo catalogue products | created by the Shopify Test Data app, 2026-09-22 14:18 | 02:18:30–33 the next day: 12 h + 5…8 s |
  | 8297716514885, then "The Minimal Snowboard" | 23.09 11:05:47, price **in the admin**; 11:12:07, title **in the admin** (S-36) | 23:05:50: 12 h + 3 s **from the first edit**; no second one, around 23:12 (S-49) |
  | "Nissan Kashka AI" 8297716940869 | 23.09 12:13:03, title **in the admin** (S-39) | 24.09 00:13:08: 12 h + 5 s |
  | the same | 24.09 18:40:12, variant price **through Mintwort** (edit 7) | **none** (S-61) |
  | 8297716514885, now Akappela | 24.09 17:40:21, title through Mintwort (edit 4); 17:40:45, price through Mintwort; 18:38:08, a change bypassing the journal, webhook 54, by the product id in the webhook job; 20:13:30, title through Mintwort; 20:13–20:16, prices through Mintwort; 20:17:20, price in the admin | 25.09 05:40:24: 12 h + 3 s **from the first edit of the series**; the evening ones did not push it back and gave no second one |
  | "Gift Card" 8297716416581 | 24.09 17:41:25, only a variant price through Mintwort (edit 6) | **none** |

  - **Series:** the first edit of the product itself sets one shift after 12 h + 3…8 s. Edits before this shift do not push it back and do not set a new one. After the shift, a new product edit starts a new series: 8297716514885 shifted on 23.09 at 23:05 and again on 25.09 at 05:40.
  - **A product edit** is creation, `productUpdate` (title through Mintwort), saving the card in the Shopify admin, including with a changed price: the price of "The Minimal Snowboard" was changed in the admin on 23.09 and started a series.
  - **An edit of only a variant through the API**, `productVariantsBulkUpdate`, which is how Mintwort writes the price, does not start a series: "Gift Card" and Nissan did not shift on 24.09.
  - **Consequence for the observation at 17:14:** edit 15 is a price through Mintwort, that is, a variant edit. There may be no shift at all, and then "no webhook" means "there was no shift", not "Shopify does not send". Distinguish by the product's `updatedAt` in Shopify, not by the webhook log. The argument "Shopify does not send for the shift" stands on one case, Akappela at 05:40:24.
  - **Consequence for stage 5:** a bulk price edit through `productVariantsBulkUpdate`, if the hypothesis is right, will give no shift after 12 h; a bulk title edit will give one shift per product: reconciliation and, above 250 products, a full sync.
- **Further checks of the hypothesis:**
  - The Videographer Snowboard: T = 05:14:27, at 17:14:27 the hypothesis predicts **no** shift;
  - the generator probe: 20 products by `productSet` through a bulk mutation, created on 2026-09-25 about 12:05:43–47 (I-098): `productSet` is a product edit, by the hypothesis a shift around 00:05:50 UTC on 26.09. Look any time afterwards: `updatedAt − createdAt` by Shopify's clock;
  - full generation after 17:30: the same on 10,000 products.
- **The Videographer Snowboard: no shift, as the hypothesis predicted.** Edit 15 is only a variant price through Mintwort, T = 05:14:27 by Shopify's clock.
  - A query to Shopify at 17:18:23 UTC (`products-times.mjs`, 32 points), almost 4 min after T + 12 h: the product's `updatedAt` is 05:14:27, the variant's `updatedAt` is 05:14:27, the mirror the same.
  - In `webhook_log` for 17:00–17:20 there is not a single row.
  - Shifts in other cases came after 12 h + 3…8 s, so 4 minutes is a large margin.
  - **In total three variant-only edits through the API (Gift Card, Nissan, Videographer) and no shift at all.** Three edits of the product itself (creation, title through `productUpdate`, saving in the admin) gave a shift.
- **In passing, a "silent" edit after creation by a bulk mutation** (the query at 17:18:23, 15 of the 20 probe products, the rest beyond `first: 30`):
  - the probe products' `updatedAt` is 12:05:56–59, 12–16 s after `createdAt` 12:05:41–44. For almost all it is 12:05:56, independent of the creation time. It looks like one pass after the end of the operation: `bulk_operations/finish` is 12:05:48.777 by the same clock;
  - there is no `products/update` webhook for it: after 12:05:50 `webhook_log` is empty;
  - the mirror learned the new `updatedAt` from the 12:55 reconciliation: "changed 21, written 21": the 20 probe products and Akappela;
  - what exactly Shopify changed, we do not know. A candidate is the automatic product category, but that is a guess, not checked;
  - for the shift: if the countdown is from the first edit of the series, that is, from creation, the probe's shift will be around 00:05:44–52 UTC on 26.09; if from this edit, around 00:06:04–07. Distinguish by `updatedAt − createdAt`.
- **The result for the probe: no shift** (2026-09-26, three checks, Shopify's clock with Shopify's clock):
  - 00:11:25 UTC, `tag-times.mjs seed-1`: for all 20 `updatedAt` is 12:05:53–59, +9…16 s from `createdAt`. No shift either in the window from creation (00:05:44–52) or from the edit without a webhook (00:06:04–07);
  - reconciliation at 00:55 UTC: changed 10, only the products with the night title edit (S-63), none of the probe products among them;
  - 02:01:18 UTC: the same, 14 h after creation.
- **The hypothesis is refined:** creation through `productSet` in a bulk mutation does not start the 12-hour series. And creation by the Shopify Test Data app did start it (the demo catalogue, the draft among it).
  - A guess, not checked: an edit without a webhook seconds after bulk creation is the same deferred work of Shopify that for other products arrives after 12 h. Here it was done at once.
- **Predictions for the morning of 26.09:**
  - the 10,000 products `seed-20260925` (created the same way) at 05:34–05:40 UTC **will not shift**. The 05:55 reconciliation will find no changed ones, there will be no full sync;
  - the 10 products with a title edit through `productUpdate` at 20:57 UTC (S-63): for Akappela `productUpdate` started a series. So **a shift around 08:57:03–27 UTC**, 12 h + 3…8 s after each edit;
  - the 249 products with a price edit (a variant edit): no shift.
  - Checks: `shift-distribution.mjs` at 06:10 and 09:00:30 UTC.
- **Result of the morning of 26.09: both predictions came true** (Shopify's clock with Shopify's clock; no webhooks for the shift):
  - **10,000 products of bulk creation: not a single shift.** At 06:10:01 and 09:01:12 UTC over all 10,000 (`shift-distribution.mjs`, 40 pages): in the window "12 h + 0…60 min" from `createdAt` there are 0. The 05:55 reconciliation found none of them changed;
  - **10 products with a title edit through `productUpdate` at 20:57: a shift for all ten**, at 08:57:02–08:57:20 UTC, each exactly 12 h + 1…3 s after its edit;
  - **and "Barsik"**: Rostislav edited the title through Mintwort at 19:24:34: `updatedAt` 07:24:36, 12 h + 2 s later. In total 11 of 11;
  - **an edit of only the variant price: not a single shift:** 249 edits at 20:14–20:34 and 100 edits at 06:42–06:44 UTC; for the 249 `updatedAt` stayed the edit time;
    - for the 100 morning ones, their 12 h passed after this record, at 18:42–18:44 UTC. **Checked at 18:55 UTC:** reconciliation: `changed` 10, the same 10 products of the 15-min margin; the `updatedAt` of all 100 in the mirror is the previous 06:42:54–06:44:02 (`price-shift-check.mjs`, scratchpad). In total 0 of 349, now for all of them after their 12 h;
  - **a shift does not produce the next one itself**, checked on 27.09 at 09:05 UTC on all 11:
    - "Barsik": `updatedAt` is still 07:24:36 UTC on 26.09, although 12 h from the shift passed at 19:24:36. The 19:55 UTC reconciliation: `changed` 10, not 11;
    - the ten "(perf)": still 08:57:02–08:57:20 UTC on 26.09, after 20:57 UTC.
    - These ten lie in the 15-min margin, so every reconciliation from 09:55 UTC on 26.09 to 08:55 UTC on 27.09 reread them from Shopify and wrote the previous time into the mirror again. Checked by the real path: tick → `sync` queue → worker → read from Shopify.
    - So there is no chain: one shift per series of edits;
  - **`webhook_log` for 08:50–09:05 UTC is empty**: no `products/update` is sent for the shift, as with Akappela (above).
- **Model, confirmed on thousands:**
  - a series starts with an edit of the product itself through the API or the admin: `productUpdate`, saving the product card. One shift after 12 h + 1…8 s per series, no webhook. The hourly reconciliation catches it (D-051);
  - an edit of the variant alone (`productVariantsBulkUpdate`) does not start a series;
  - creation by the Shopify Test Data app did start a series; bulk creation through `productSet` did not. Instead there is an edit without a webhook 7 s…27 min later (S-62). A guess, not verified: the same deferred work, only immediate.
- **For stage 5:**
  - bulk price edit: no shifts;
  - bulk title edit through `productUpdate`: one shift per product after 12 h; the reconciliation will count thousands of changed products and start a full sync;
  - bulk creation through `productSet`: a second wave of edits in the first half hour, no webhooks.

### S-62. Generating 10,000 products and the webhook stream: evening of 2026-09-25 (stage 4, step 2; D-080, D-083, D-084)

By the real path: generator (I-098) → Shopify → webhooks → web → queue → worker → mirror; reconciliation by tick → full sync through the queue. The load was sampled every 10 s by `sampler.mjs` (`scratchpad/sampler-seed-10000.jsonl`).

**A caveat for all times in this entry: the processor is throttled.** The Windows counter `% Processor Performance` at 17:41 is 5% of nominal (i7-11390H, 3.4 GHz), three measurements in a row. It cannot be switched off — Rostislav. For `PERF.md` these numbers are "dev on a throttled machine", not production.

- **Generation.**
  - File of 6,024,206 B uploaded in 1,649 ms; bulk mutation 17:34:36.789 → `COMPLETED` at 17:40:42, `runMs` 365,940.
  - **10,000 of 10,000 created**, no `userErrors`. Points: 2 + 11 + 10 + ~61 polls × 1 ≈ 84.
  - `createdAt` 17:34:37…17:40:31 by Shopify's clock: 10,000 / 354 s = 28 products/s. By `objectCount`: 22.6 at the start, up to 34.1 in the middle, 27.3 on average.
  - The estimate from the probe was 5.7 products/s and about 30 min (D-083): 20 products are too few for an estimate, as I-098 said. It took 6 min.
  - Generation itself hardly depends on throttling: the work is done at Shopify.
- **An edit without a webhook** (Shopify's clock, `seed-range.mjs`):
  - every product is edited once more, 7 s…27 min after creation. The last edit is at 18:04:14;
  - products with `updatedAt` later than 17:40:40: 5,409 at 17:46:40, 6,764 at 18:12:21;
  - `webhook_log` for the evening has only two kinds, `products/create` and `bulk_operations/finish`; there is no `products/update`. The same as with the probe (S-61), only stretched over half an hour;
  - what changes, we do not know.
- **Webhooks: Shopify retries because of the 5 s timeout.**
  - 13,566 requests came through the tunnel, 69 of them before the generation. `webhook_log` at 18:10:45 holds 8,162 distinct webhooks: 8,160 `products/create` and 2 `bulk_operations/finish`. The web log has 5,335 "Webhook already seen, ignoring". 8,162 + 5,335 = 13,497 = 13,566 − 69: every request is accounted for.
  - **5,335 deliveries are retries of already accepted ones.** Our 200 did not arrive within Shopify's 5 s (S-33).
    - Path in dev: Cloudflare → `cloudflared` (55% of a core) → the `shopify app dev` proxy (node, **115% of a core**) → web (25%).
    - The proxy is single-threaded and hit the processor limit at 5%. It does not exist in production.
  - **The protection against retries held:** not one job twice.
  - Intake per minute: 600–690/min from 17:35 to 17:40; 130–280/min from 17:41 to 17:44; 295–466/min from 17:45 to 17:47; a pause from 17:48 to 18:03; 400–570/min from 18:04 to 18:09.
  - The delay "`X-Shopify-Triggered-At` → enqueue" for jobs that are still stored is ~490 s and ~1,810 s. This is an estimate, the clocks differ (D-050), but retries at ~8 and ~30 min are visible anyway.
  - By 18:10, 1,840 `products/create` were not delivered. Shopify retries for up to 4 h (S-33), roughly until 21:40.
  - Risk under S-33: after many failures within 24 h the subscription is removed. Check on the morning of 2026-09-26 with a title edit on an `sbe-seed` product.
- **Worker, `webhook` queue** (concurrency 1):
  - one job: median 453 ms, p95 888 ms (40 jobs at 17:37); on the probe it was 26 ms;
  - **calculation:** 26 ms × (100 / 5) = 520 ms; the median of 453 ms with throttling agrees. The database is not the bottleneck at this time: in 50 snapshots of `SHOW FULL PROCESSLIST` no query ran for a second or longer;
  - from 17:34:42 to 17:47:58, 1,304 jobs were processed in 796 s: 1.6 jobs/s against an intake of 7.6/s. The queue reached 4,714;
  - 3,705 products were written from webhooks. The rest, after the full sync, are "not written, older": skipping is faster than writing;
  - transaction retries after a lock (1213, 1020): none; WARN and ERROR: none.
- **Reconciliation → full sync: by the real path, for the first time on thousands.**
  - Tick 17:55:37: "more changes than one page, full sync queued", 10,020 changed since 11:50:59Z.
  - Full sync: 17:55:40.055 → 18:01:01.215, **321 s**, 27 points requested and spent, 9 requests, throttled 0.
  - 10,035 products and 24,899 variants parsed, extra rows 0. `rootObjectCount` 10,035 = `productsCount` 10,035, EXACT.
  - 10,035 / 321 s = 31 products/s, on a processor at 5% and at the same time as the webhook queue.
  - **Event loop:** maximum 177 ms, p99 80 ms, average 27 ms.
  - The reconciliation mark is the export's `createdAt` 17:55:40 (I-059).
  - `bulk_operations/finish` of this export arrived at 18:01:07, after the end of the sync: it stood at the tail of the queue. The sync did not wait for it, because of the polling (S-60).
- **The second full sync, as the last-tick rule predicted** (D-084):
  - tick 18:55:37: 6,767 changed since 17:40:40Z → full sync;
  - 18:55:39.233 → 19:00:02.018, **263 s**, 28 points, 10 requests, throttled 0. 10,035 products and 24,899 variants, extra rows 0, count EXACT;
  - `bulk_operations/finish` of the export arrived at 18:56:12.8, 33 s after it started: the export itself took Shopify less than 33 s. The remaining ~3 min 49 s is our file download, parsing and writing on a processor at 5%;
  - event loop: maximum 227 ms, p99 82 ms, average 29 ms. The `webhook` queue is empty by 19:00, no failed jobs;
  - the reconciliation mark is 18:55:39. The 19:55 tick will look for edits after 18:40:39, and the last edit was at 18:04:14, so there will be no full sync.
- **Shopify retries continue.**
  - By 19:01:55, 9,066 of 10,000 `products/create` were received.
  - Waves of retries at ~8 min, ~30 min and ~60 min (18:34–18:39, 906 new). Discarded retries: already 10,190.
  - A wave is 16 deliveries/s; the throttled dev proxy cannot keep up with them again. Further waves are apparently at ~2 and ~4 h, until ~21:40.
  - This does not affect the data: the mirror is complete after the second sync.
- **Edit 16: checking the subscription and the first write summary line, live** (Rostislav, 19:24 UTC, through the Mintwort table):
  - product `sbe-seed` 8304280764485, title "Alpine Backpack 00004" → "Barsik". Created at 19:24:26.940, `applied` at 19:24:33.729 (database clock);
  - **`products/update` arrived at 19:24:36.499, 2.8 s later, the same database clock. The subscription is alive after the evening's failures;**
  - the summary line is **"Write job slow", 11,387 ms:** prepare 712, read 2,176, mutation 839, journal 95, hooks 135, **mirror 5,726**, settle 465;
  - requests to Shopify: read 1,526 ms, of which at Shopify 51 ms (`Server-Timing`); mutation 617 ms, at Shopify 417 ms. **The time goes on our side, not at Shopify**, which is relevant to the puzzle of the 8-second writes (edits 133 and 15);
  - **the mirror write did not wait for a lock.** The webhook job of this product started at 19:24:40.364 by the worker's clock, while the mirror step ran from about 19:24:35.1 to 19:24:40.8. Only the last ~0.5 s overlap;
  - **suspects:**
    - throttling: 5.7 s / 20 ≈ 285 ms on a normal processor;
    - the FULLTEXT index `ft_products_title` on `title`. The title changed, and two full syncs had just rewritten 10,035 titles: a flush of the FTS cache (`innodb_ft_cache_size` 8 MB) could have fallen on this commit;
    - the journal and hooks steps with the same database take about 100 ms, so 5.7 s for the ~8 queries of the mirror step stands out;
  - to check on a normal processor: one title edit and one price edit (a price does not touch FTS). Plus an experiment on a throwaway database: 10,000 rows with FULLTEXT, the time of one commit with a new title.
- **What next.**
  - 18:55: the second full sync: 6,764 > 250 because of the edit without a webhook. At 19:55 there will be none: there are no edits later than 18:40:40.

### S-63. Measurements on a normal processor: night of 2026-09-25 (stage 4, step 2; D-085)

After the second reboot there is no throttling: `% Processor Performance` is 116–119% under load (turbo), 45–56% idle. Before it was 5%. These numbers are for `PERF.md`; the evening ones (S-62) only with a note. Time is UTC (local in parentheses).

- **Tests:** Windows 694 of 694 in 21.9 s; Linux, `node:26-slim` 694 of 694 in 65.0 s. With `perf-edits`: 699 of 699 on Windows. The live queue counters before and after are the same.
- **List `/api/products` on the live mirror, 10,035 products**, as in S-45: the real router and the list query, without the token check; `measure-list-live.mjs`.
  - 50 passes in quiet, 20:19 (22:19): n = 900, **median 12.3 ms, p95 21.7 ms**, maximum 73.8. The PLAN budget is p95 ≤ 300 ms: 21.7 / 300 = **7%**. The worst view is "full sku", p95 26.9 ms, 9%.
  - Deep last page 15–18 ms; search 9–22 ms; variants of a product 3.5 ms.
  - The synthetic data of S-45 gave 11.3 / 23.7 / 38.7: the live mirror agrees with it. The `price_min` index is still not needed: "price desc, last page" has median 18 ms, p95 21.5.
- **Full sync by the button path** (`requestFullSync`, `reason: 'manual'`; D-084), 20:05:57.741 → 20:06:42.193:
  - **44.5 s**, 28 points, 10 requests, throttled 0; 10,035 = 10,035, EXACT, extra rows 0;
  - the export at Shopify ~32 s (the `bulk_operations/finish` signal); our part (download, parse and write 10,035 products and 24,899 variants) **12.5 s**;
  - **event loop:** maximum 41 ms, p99 32 ms, average 28 ms. `monitorEventLoopDelay` has a resolution of 20 ms, so "average 28" is ~8 ms above the resolution;
  - in the evening on a processor at 5% our part took ~229 s: 229 / 12.5 ≈ 18, so throttling explains everything.
- **"100 edits in a row"** (`scripts/perf-edits.js`, I-099): prices of variants of `sbe-seed` products, edits 27–126 of the journal `sbe_t_1`, author `perf-script`, 20:14:31 → 20:17:24:
  - **all 100 are `applied`**. The `POST /api/changes` response: median 10.3 ms, p95 12.9, maximum 27.6; the page waits only for this;
  - **throughput is 0.58 edits/s:** 100 in 172.4 s. From creation to `applied`: median 65 s, p95 161 s, maximum 171 s. Almost all of it is waiting: median until the batch starts 64.7 s;
  - **write job:** median 738 ms, p95 2,581, maximum 3,679, longer than 3 s: two.
  - **Steps**, median / p95:

    | step | median, ms | p95, ms |
    |---|---|---|
    | read | 210 | 1,348 |
    | mutation | 493 | 982 |
    | mirror | 5 | 418 |
    | prepare | 5 | 222 |
    | journal | 3 | 49 |
    | hooks | 1 | 54 |
    | settle | 1 | 67 |

    The time is in Shopify's responses.
  - **points:** requested 50 per edit, spent 16: 200 responses, 5,000 and 1,600. Response delay: median 464 ms, p95 1,339;
  - **bottleneck calculation.** A job takes 0.74 s, while an edit takes 172.4 / 100 = 1.72 s: 57% is bounces. The write lock is one per shop; the second job (concurrency 2) is deferred by 2 s (I-089).
    - Back to back, without bounces: 1 / 0.74 ≈ 1.35 edits/s.
    - Shopify's budget does not hold it here: 100 points/s / 16 spent ≈ 6 edits/s. Even by the requested ones: 100 / 50 = 2 edits/s, more than our 0.58;
    - the proposal is in `PERF.md`, without implementation;
  - **webhooks of the edits:** 110 `products/update` (with the probe, 10), all `done`. Through the tunnel: 111 requests for 110 webhooks: no retries, the response arrived within 5 s. From intake to processing: median 16 ms, p95 485, maximum 1,819.
- **FULLTEXT is not to blame** (`fts-lab.mjs`, throwaway `sbe_t_989`, deleted):
  - on a copy of the mirror with 10,035 products the real `writeProduct` with a title change: median 8.2 ms, with a price change 9.0 ms;
  - a bare `UPDATE`: 0.7 and 0.5 ms;
  - the 5.7 s of the mirror step of edit 16 (S-62) was throttling; on a normal processor the mirror step is 5 ms. The 8-second writes of edits 133 and 15 are probably of the same kind: here the maximum over 100 edits is 3.7 s.
- **Two more runs by the button** over HTTP (`POST`/`GET /api/system/sync`, token as for `perf-edits`): 38.6 and 36.6 s, 27 points, 9 requests. Three in total: **36.6–44.5 s, median 38.6**.
- **Progress on Diagnostics**, through the page's API, not by eye. The page sees `queued` → "export started" → `objectCount` 0 → 13,868 → 27,919 of 34,934, step ~11 s → `done`. The acceptance of stage 1 postponed this to stage 4.
- **Event loop at 300 MB: a lab** (`eventloop-lab.mjs`).
  - The real `createSyncProcessor` reads a synthetic export in the format of the real one: fixture rows with new ids, 311,860 products, 476,965 variants, 788,825 rows. A fake Shopify serves the file; writes go to a throwaway `sbe_t_981`, Redis uses a test prefix.
  - **199 s**, EXACT.
  - **Event loop: maximum 36 ms, p99 25**; with a 10 ms resolution 24.7 and 14.1.
  - **Peak memory 158 MB**, versus 160 on 5 MB: the parsing is streaming.
  - The BullMQ lock is renewed every 15 s: 15,000 / 36 ≈ 400. `stalled` in the worker log for the day: 0.
- **A journal row** (`changes-size-lab.mjs`, 200,000 clones of live rows): data 102 B + indexes 168 B = **271 B**; the estimate of D-071, item 1 (300 B) agrees.
- **The picker** on 200,000 batches: 1.1–1.4 ms. The index `idx_batches_status (status, created_at)` has existed since `tenant/001`; the IDEAS entry "no index" was a mistake, corrected.
- **A bulk operation portion** (`portion-lab.mjs`; D-071, item 7):
  - 500 products `FOR UPDATE` in ascending id, reading active edits, inserting 500 rows, READ COMMITTED;
  - a portion: median 14.7 ms, maximum 53.6; 20 portions, 10,000 products: **0.4 s**. The D-071 estimate was "tens to hundreds of ms per portion, 1–2 s for everything": faster;
  - the operation code does not exist yet; the statements of the design were measured.
- **Repeated write: 139 price edits** (127–265): 0.70 edits/s. Job: median 747 ms, p95 877, maximum 1,436. Steps: read 216 / 246, mutation 513 / 624, mirror 5 / 7 (median / p95). The tails of the first run did not repeat.
- **A full reconciliation page**: tick 20:55:37 after 110 + 139 edits: changed 249, written 249.
  - Count: 10 points.
  - **Page: requested 442, spent 68**, 910 ms; the whole reconciliation 2.0 s.
  - The requested ones match the S-37 estimate (442 = 22% of the bucket); the spent ones are 15% of them.
- **10 title edits** (266–275, `perf-edits.js --field title`): job 745 ms, mirror 6 ms, points 50 / 16.
  - This is also a check of the S-61 hypothesis. Products 8304289742917, …775685, …808453, …841221, …939525, …972293, 8304290005061, …037829, …103365, …136133 were created at 17:34–17:40, titles edited at 20:57.
  - By the hypothesis they have one shift, from creation, around 05:34–05:40, and none around 08:57. Check on the morning of 26.09.
- **The list through the running web** (21:01): the page path without the tunnel: a token is issued for every request, the middleware checks it, then shop, context, router (`measure-list-http.mjs`, 50 × 12). **Median 15.6 ms, p95 23.8 (8% of the budget), maximum 32.8.** The worst view is the SKU prefix, p95 29.3.
- **The network blinked at 20:36:** the connection to Shopify did not open within 10 s (`UND_ERR_CONNECT_TIMEOUT`), the retry went through. This answers the acceptance item about limits and failures without a retry.
  - Tomorrow's shift is from creation (05:34:40–05:40:39) or from the edit without a webhook (until ~06:04). Which one will be shown by the probe's shift around 00:06 (S-61).

### S-64. Writing by the shop queue: before / after, and how many shops write in parallel (2026-09-26, per D-086, I-100)

The same measurement as in S-63: `scripts/perf-edits.js`, 100 price edits of `sbe-seed` products through the real HTTP API, normal processor. Edits 276–375, 06:42:53–06:44:02 UTC.

| | before (S-63, one job per batch) | after (I-100, shop's turn) |
|---|---|---|
| all 100 | `applied` | `applied` |
| the whole run | 172.4 s | **69.2 s** |
| throughput | 0.58 edits/s | **1.45 edits/s**, 2.5 times more |
| from creation to `applied`: median / p95 / maximum | 65 / 161 / 171 s | **35 / 65 / 68 s** |
| job per batch: median / p95 / maximum | 738 / 2,581 / 3,679 ms | 663 / 850 / 943 ms |
| read / mutation / mirror, median | 210 / 493 / 5 ms | 198 / 442 / 7 ms |
| points per edit, requested / spent | 50 / 16 | 50 / 16 |

- **The ceiling of one shop** is the time of Shopify's responses themselves: job 0.663 s, 1 / 0.663 = 1.51 edits/s. We got 1.45, 96% of the ceiling: there are no more bounces. Further speed-up comes only from fewer requests per edit, for example one mutation for several edits of one product; that is stage 5.
- **How many shops write in parallel: an estimate.** Now `WRITE_CONCURRENCY` = 2 (`worker.js`), that is, two shops at a time.
  - **Processor.** During the run the worker spent 2.28 s of processor time (3.016 − 0.734): 2.28 s / 100 ≈ 23 ms per edit together with its webhook. A slot writes 1.45 edits/s → 23 × 1.45 ≈ 33 ms of processor per second, 3.3% of a core. One core is about 30 slots.
  - **Database.** The pool is 20 connections per process (`DB_POOL_MAX`). A batch holds a connection for ~10 short queries, about 20 ms of 663, around 3% of the time. 20 connections will not be exhausted even by a hundred slots; the bottleneck is not here.
  - **Shopify.** Each shop has its own budget. Parallel shops do not take from each other, and one shop at 1.45 edits/s spends 16 × 1.45 ≈ 23 points/s of 100.
  - **Conclusion:** 2 is far less than the process can bear. I propose 8, set from the environment (`WRITE_CONCURRENCY`): 8 shops at once is ~26% of a core and ~8 connections at the worst moment. **I did not change it:** this is a production setting and one more worker stop, while D-086 asked for one. The decision is Rostislav's.
- **Fairness checked by a test** (I-100): two shops, one slot: shop B's edit came out after exactly one turn of A, 2 edits of 8. With two slots or more B does not wait even that long, if a slot is free.
- **Load recording 05:21–10:00 UTC** (`sampler-shift-20260926.jsonl`, 1,454 snapshots):
  - webhooks: peak 88 per minute, at 06:43:56, which is 100 `products/update` of its own edits;
  - MariaDB: median 0.03% of a core, peak 51%; Redis: median 0.3%, peak 12%;
  - **the `write` queue had no waiting job at all in the whole time, even during the 100 edits.** Since I-100 a shop has one job, and waiting edits lie as batches in the journal. How many edits are waiting is no longer shown by the queue: for Diagnostics and for production monitoring, count open batches in the journal, not jobs. Recorded in IDEAS.
- **I-101 live** (26.09, 10:01 UTC): `GET /api/system/status` to the running web with an issued token: the app-open path (`status-open.mjs`). `last_id_token_iat` was empty, became 10:01:05.000, exactly the token's `iat`; response 200.

### S-65. Shop owner, the list of people, staff member's access to the app (2026-09-28, to D-089, §7 item 3)

Checked against shopify.dev and help.shopify.com, API 2026-07, 28.09.
- **The owner, through an online token.** Token exchange with `requested_token_type=urn:shopify:params:oauth:token-type:online-access-token` returns `associated_user` and `associated_user_scope`: the app's scopes intersected with the staff member's rights.
  - **Refuted by the live check S-87 (06.10):** the role's granular rights are not in `associated_user_scope`. The role "Products: View only" gave `write_products`. The scope cannot tell "views" from "edits" (D-119).
  - The `associated_user` fields in the documentation: `id`, `account_owner`, `collaborator`, `email`, `email_verified`. Trust the email only if it is verified.
  - The name and `locale` are not in the documentation. They are in the type of the `@shopify/shopify-api` library (`OnlineAccessUser`); not verified live.
  - The online token lives 24 h or until the staff member logs out of the admin.
  - https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens
- **The ID token** (`sub`, `sid`) carries no owner flag. Whether `sub` equals `associated_user.id` the documentation does not say: check live. `shopify.user()` of App Bridge in the admin returns only `accountAccess`.
  - https://shopify.dev/docs/apps/build/authentication-authorization/id-tokens
  - https://shopify.dev/docs/api/app-home/latest/apis/authentication-and-data/user-api
- **`StaffMember.isShopOwner` and `staffMembers`** only with the `read_users` scope, which Shopify grants on request, and only for financial embedded apps or Plus and Advanced shops. Not suitable for a list of people in all shops.
  - https://shopify.dev/docs/api/admin-graphql/2026-07/objects/StaffMember
  - https://shopify.dev/docs/api/admin-graphql/2026-07/queries/staffMembers
  - https://shopify.dev/docs/api/usage/access-scopes
- **A staff member's access to the app** is set by the shop in the roles: all apps or the marked ones. The app does not get a list of permitted apps; the only signal about a staff member is the online token. A shop has exactly one owner, with full access.
  - https://help.shopify.com/en/manual/your-account/users/roles/permissions/store-permissions
  - https://help.shopify.com/en/manual/your-account/users/roles/roles-managed-by-shopify/owner-roles
- **Conclusion:** the list of people is our own, from the online exchange when the app is opened; this is the "reliable option" of D-089, §2.3. The owner is `account_owner`. Our rights apply on top of Shopify's roles (§2.6).

### S-66. Shopify App Pricing: plans, trial, how to find out the plan (2026-09-28, to D-089, §3.6–3.7)

- **The name** is Shopify App Pricing, formerly Managed Pricing. Since 11.05.2026 it is the default payment for apps without active charges; the Billing API is legacy.
  - https://shopify.dev/changelog/shopify-app-pricing-charge-for-usage-recurring-subscriptions-or-both
  - https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing
- **The plan selection page** is `https://admin.shopify.com/store/:store_handle/charges/:app_handle/pricing_plans`. From an embedded app the redirect uses target `_top`.
  - https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing/redirect-plan-selection-page
- **Plans:** public ones up to 8; frequency free, monthly, yearly or monthly with a yearly option. Usage counters up to 5 per plan, monthly only.
  - https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing/plans
- **The trial** is set on the plan in the partner dashboard. Shopify counts the days used over 180 days, so that a reinstall does not give a new period. The example in the documentation is per plan: on Pro 12 of 15 days used, after a reinstall 3 remain.
  - https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing/subscription-billing/offer-free-trials
- **App Pricing has no subscription webhooks**, since 28.04.2026.
  - After a plan is chosen, parameters arrive in the return URL (`plan_handle`). Cancellation, freeze and expiry are learned through the Partner API: `activeSubscription`, `events`.
  - The topic `app_subscriptions/update` remains in the 2026-07 webhook list; the documentation does not reconcile this.
  - https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing/migrating-to-shopify-app-pricing
  - The quotes about 28.04.2026, "After April 28, 2026, Shopify App Pricing no longer sends webhooks for subscription changes" and "no longer appends `charge_id`", are on https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing (clarified 16.10, R-9; they are not on the migration page).
- **The current plan** is the Partner API `activeSubscription(appId, shopId)`: period, `trialEndsAt`, `currentBillingCycle`, items, `pendingUpdate`.
  - It needs a Partner API client with the Manage apps right; the organization owner creates it, the client has its own token. The limit is 4 requests per second per client, for all shops together.
  - Whether `currentAppInstallation.activeSubscriptions` of the Admin API works for App Pricing is not stated; the migration page tells to replace such checks with the Partner API.
  - https://shopify.dev/docs/api/partner/latest/active-subscription
- Recurring charges through the Billing API cannot be created under App Pricing; there are no one-time purchases in App Pricing.
  - https://shopify.dev/docs/apps/launch/billing

### S-67. Buying more points: a usage counter (2026-09-28, to D-089, §3.8)

- In App Pricing usage is passed through the App Events API, not through usage records.
  - `POST https://api.shopify.com/app/unstable/events`: "unstable" is in the path. The token is client_credentials for 60 min. `idempotency_key` up to 64 characters.
  - The response is always 202, errors are visible only in the Dev Dashboard log. There are no caps; keep them on our side.
  - https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing/subscription-billing/build-billing-event
- A plan can be "usage only", without a subscription fee. Whether a counter can be attached to a plan with frequency "free" the documentation does not say.
  - https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing/subscription-billing/setup-usage-charges
- One-time purchases `appPurchaseOneTimeCreate` alongside App Pricing are not described.
- **Conclusion:** do not build now (D-089, item 8). Check on a dev shop when the turn of points comes.

### S-68. Bulk mutations in 2026-07 (2026-09-28, to the stage 5 plan)

- **Which mutations.** Any Admin API mutation is allowed, except the bulk operations themselves. On the same page the argument table lists only four: a contradiction. The `productVariantsBulkUpdate` page of 2026-07 says directly that it can be run in bulk.
  - https://shopify.dev/docs/apps/build/apis/graphql-admin/bulk-operations/imports
  - https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/productVariantsBulkUpdate
- **Input** is JSONL through `stagedUploadsCreate` (`BULK_MUTATION_VARIABLES`), up to 100 MB, a line is one call. `clientIdentifier` is our own label of the operation.
- **Concurrently:** since 2026-01 up to 5 bulk mutations and up to 5 bulk queries per shop, mutations and queries in parallel.
  - https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/bulkOperationRunMutation
- **Result** is JSONL, one line per input line (`__lineNumber`).
  - **Lines are not executed in order.** Each line is independent, errors are `userErrors` per line.
  - The whole operation is FAILED only on a system error; partial data is in `partialDataUrl`. The limit is 24 h.
- **Budget:** the execution itself does not spend the request bucket. The start is an ordinary request; the guides contradict each other here, but it is cheap in any case.
  - https://shopify.dev/docs/apps/build/apis/graphql-admin/rate-limits
- **A repeated start** is not described; there are the codes `LIMIT_REACHED` and `OPERATION_IN_PROGRESS`. `@idempotent` per line exists only for mutations where it is described; `productVariantsBulkUpdate` and `productSet` do not have it.
  - So the start is only with `idempotent: false`, and when the outcome is unknown, a search for our own operation by `clientIdentifier` (I-105).
- **There is no value comparison before a write in a bulk mutation:** a line writes what is in it.

### S-69. Shopify's share of app revenue (2026-09-28, to the brief, §10, and D-089, §8)

- 0% on the first $1,000,000 of gross app revenue, counted **since 01.01.2025 for all time**, not per year; above that 15%.
- Counted across all apps and linked accounts. Registration is $19, one time. For large developers there are exceptions.
- The brief ("0% up to $1 million a year") is wrong; Hermes's correction was confirmed.
- https://shopify.dev/docs/apps/launch/distribution/revenue-share

### S-70. Writing at Shopify: processing, aliases, parallel requests, batch reading (2026-09-28, to D-091 item 2)

**1. Processing of one mutation: the worker log of 26.09.**
- Sample: 100 price edits, `productVariantsBulkUpdate` with the full response for the mirror (I-089), 06:42:54–06:44:02 UTC.
- "Network" is the round trip minus `processing` from `serverTiming`: the network and everything Shopify does outside `processing`.

| ms | median | p95 | average |
|---|---|---|---|
| processing at Shopify | 287 | 413 | 305 |
| network and other | 151 | 168 | 156 |
| the whole round trip | 439 | 573 | 460 |

- The comparison read, 1/1 point: processing median 45 ms, p95 54; round trip 196 and 264.
- 25.09, 260 mutations: processing median 336, p95 448.
- "305 ms" in the stage 5 plan was the average.

**2. A live experiment on the dev shop, 28.09, 14:07:44–14:10:16 UTC** (16:07–16:10 local); before it a short run, 14:05:35–14:06:13.
- **Products:** 120 seed products (SKU `SEED-20260925-`, one variant, not in the change journal).
- **Edit:** price +1 cent and back. Repeats of 3: 6 requests in total for each variant of the experiment.
- **Budget:** a request went out only when the bucket was not lower than 1,000, which is the threshold of the plan.
- **Input:** through the `graphql.js` client with `idempotent: false`. Checks as in `perf-edits` (D-078).
- **After the experiment:** the prices of all 120 products were read and matched the original ones; no correction was needed.
- **Mutation response:**
  - "full": as the writer does now: the product with the first page of variants;
  - "light": `product { id updatedAt }` and `productVariants { id price }`.
- The script is `alias-lab.mjs`, one-off, outside the repository.

| variant | request processing, median | per product | products/s | points per product, requested / spent |
|---|---|---|---|---|
| 1 mutation, full response (at the start / at the end) | 351 / 364 ms | 351 / 364 | 1.9 / 1.8 | 49 / 15 |
| 2 aliases, full | 642 | 321 | 2.4 | 49 / 15 |
| 5 aliases, full | 1,616 | 323 | 2.8 | **49 / 49** |
| 10 aliases, full | 3,009 | 301 | 3.0 | **49 / 49** |
| 1 mutation, light | 300 | 300 | 2.1 | 10 / 10 |
| 5 aliases, light | 1,374 | 275 | 3.2 | 10 / 10 |
| 10 aliases, light | 2,493 | 249 | 3.7 | 10 / 10 |
| 2 requests in flight of 1 mutation, full | 352 | — | 3.5 | 49 / 15 |
| 4 in flight, full | 351 | — | 7.0 | 49 / 15 |
| 8 in flight, full | 355 | — | 12.5 | 49 / 15 |
| 4 in flight, light | 332 | — | 6.6 | 10 / 10 |
| 8 in flight, light | 318 | — | 12.7 | 10 / 10 |
| 12 in flight, light | 308 | — | 18.8 | 10 / 10 |
| 16 in flight, light | 308 | — | 26.5 | 10 / 10 |
| 4 in flight of 5 aliases, light | 1,267 | 253 | 11.8 | 10 / 10 |
| stream: 120 products, 8 in flight, light, threshold 1,000 | 318 | — | 11.2 up, 9.2 back | 10 / 10 |

- "Products/s" for the batches is the products of the batch divided by the median of its wall time (from sending the first request to the last response). For the stream it is 120 products per wall time of the pass.
- Errors and lost responses: 0.

**Conclusions:**
- **Shopify executes the aliases of one request one after another.**
  - Processing grows linearly with the number of aliases: ~300–350 ms per mutation with a full response, ~250–300 with a light one.
  - One stream with aliases gives 3.0–3.7 products/s: 10,000 products in 45–56 min. Aliases save only the network, ~150 ms per request.
- **Parallel requests of one shop run concurrently.** Checked up to 16 in flight: the processing of each request is the same, 308–355 ms, while the speed grows almost in proportion to their number.
  - One request in flight gives 1.56–1.75 products/s: products of the batch ÷ its wall time ÷ number of requests: 7.0 / 4, 12.5 / 8, 12.7 / 8, 26.5 / 16.
  - **The ceiling of the Standard budget is reached by 4 requests with a full response** (6.67/s) **and 6 with a light one** (10/s): 5 × 1.75 = 8.75 < 10. Rostislav's correction, D-094; the report on the instruction of 15:58 said "5".
- **Aliases with a full response are expensive.** At 5 and 10 aliases Shopify charged everything requested: 49 points per product instead of 15. At 2 aliases it is still 15.
- **A light response:** 10 points instead of 15, requested 10 instead of 49, processing shorter by ~15%. In the experiment it holds only `price`. For an operation the response includes all the fields it writes; the set comes from the field registry (D-094, step 4).
- **A stream with a threshold hits the budget, as calculated:** 100 points/s ÷ 10 points per product = 10 products/s; we got 9.2 in the steady stream and 11.2 at the start, while the reserve above the threshold was being spent. The bucket never fell below 981: eight requests in flight overshoot the threshold by no more than 8 × 12.

**3. Batch reading of the comparison: read only, 14:11 UTC.** The writer's document `writeCheck` (the field and `updatedAt`) for N variants:

| N | requested / spent | round trip, ms | processing, ms |
|---|---|---|---|
| 1 | 1 / 1 | 241 | 66 |
| 10 | 1 / 1 | 247 | 57 |
| 50 | 1 / 1 | 240 | 59 |
| 100 | 1 / 1 | 255 | 62 |
| 250 | 1 / 1 | 378 | 80 |

- Reading a portion of up to 250 products costs 1 point. Per product only the price of the mutation remains.

**4. Webhooks of our own edits do not spend the budget.** The `products/update` handler re-requests the product only when the body looks truncated (`looksTruncated`: the number of variants in the body does not match the mirror). For a price edit the number of variants does not change.

### S-71. Shopify's limit on creating variants in large shops (2026-09-28, to D-095 item 3)

- "Once a store has 500,000 product variants, no more than 10,000 new variants can be created per day, on any API."
- It does not apply to Shopify Plus. Which mutations are limited: the page refers to the GraphQL and REST Admin API limits. Nothing separate is said about development shops.
- **For us:**
  - the dev shop now has ~25,000 variants (10,035 products, 24,899 variants; PERF), ~475,000 short of the threshold;
  - the measurement on a catalogue larger than 10,000 (PLAN, before the public launch): 100,000 generator products at ~2.5 variants is ~250,000, within the limit;
  - editing existing variants is not counted by this limit; it applies only to creation.
- Source: https://shopify.dev/docs/api/usage/limits#resource-based-rate-limits

### S-72. Preview of a bulk operation on the whole catalogue of the dev shop (2026-09-28, to D-095 item 3)

The path is the HTTP API of the running web: `POST /api/operations/preview`, token issued as in `perf-edits` (D-078), author `perf-script`. The script is `preview-live.mjs`, one-off. 17:11 local.
- **Selection:** "all found" with an empty search: 10,035 products. Action: price +10%.
- **The response is 200 in 2,193 ms.** The draft is `ready`: 10,035 products will change, 24,899 values (all variants), "same" and "invalid" 0.
- **Estimate:** 21 min at `restoreRate` 100: the worker wrote the bucket (`sbe:budget:1`), web read it.
- **Draft:** 24,899 rows, values ~1.4 MB. A page of 3 rows: 11 ms, filter by outcome: 7 ms.
- **What this gives for "no limit"** (D-095 item 3):
  - preview is ~0.22 ms per product: 100,000 products ≈ 22 s, the draft ≈ 250,000 rows ≈ 14 MB;
  - the write is 2.8–3.5 h on Standard (the plan's estimate);
  - the operation rows at the start, in portions of 500, ~500 × 14.7 ms ≈ 7 s;
  - this does not require a limit. One consequence: the preview runs inside a web request. A proxy with a 60 s timeout (the nginx default) will bear ~270,000 products, the dev tunnel (100 s) ~450,000. Catalogues larger than that will need the preview as a background job with progress, like the operation itself (IDEAS).

### S-73. Writing a bulk operation in portions on the dev shop: from 442 to 10,000 products (2026-09-29, stage 5, step 4; to D-094, I-113)

**The path** is the real one: the HTTP API of the running web as the page calls it (preview → "Confirm" with a number), the queue, the write worker, Shopify. 396 was started with buttons in the local Chromium, the rest by the script `measure-operation.mjs` (one-off, outside the repository). The token is the one issued for the dev shop (D-078), author `perf-script`.
- **Time is by the operation's marks in the database:** `started_at` → `finished_at`, MariaDB's clock (D-050). Portions by the worker lines "Operation portion done/slow".
- The shop is Standard for the API: bucket 2,000, restore 100 points/s. Products are `sbe-seed`, 2.48 variants per product on average.

| operation | products | variants | seconds | products/s | points per product | portions; median | unclear responses |
|---|---|---|---|---|---|---|---|
| 388, +0.01 | 1,000 | 2,476 | 96.1 | 10.40 | 10.36 | 21; 49 products, 5.1 s | 0 |
| 389, −0.01 | 1,000 | 2,476 | 105.8 | 9.45 | 10.34 | 21; 49, 5.0 s | 1 |
| 390, +0.01 | 10,000 | 24,831 | 1,034.2 = 17.2 min | 9.67 | 10.36 | 205; 49, 5.1 s | 2 |
| 391, −0.01 | 9,999 | 24,830 | 1,042.3 = 17.4 min | 9.59 | 10.36 | 205; 49, 5.1 s | 2 |
| 393, +0.01, stopped | 2,152 of 6,000 | 5,367 | 216.4 | 9.94 | 10.36 | 44; 49, 5.1 s | 0 |
| 395, −0.01 | 2,152 | 5,367 | 216.3 | 9.95 | 10.36 | 44; 49, 5.1 s | 0 |
| 396, +0.01, stopped | 442 of 10,000 | 1,069 | 40.6 | 10.88 | 10.33 | 9; 49, 4.6 s | 0 |
| 398, −0.01 | 442 | 1,069 | 50.1 | 8.82 | 10.33 | 9; 49, 4.8 s | 0 |

- **Points:** requested = spent in all operations. The peak in flight is 16 for all: at the start, while the bucket is above the threshold. After that 10–12: the pace is set by the budget.
- **Calculation** (analysis rule 3): 100 points/s ÷ 10.36 points per product = 9.65 products/s. 10,000 ÷ 9.65 = 1,036 s = 17.3 min.
  - Faster: the initial reserve of the bucket above the threshold: 1,000 points ≈ 97 products ≈ 10 s. Slower: two unclear responses, ~5 s each.
  - Measured 1,034 and 1,042 s: agrees. The plan is 17–21 min (D-094), the preview promised "≤ 21 min".
- **Deviations:**
  - 388 and 396 are faster than the budget thanks to the same reserve: 97 products on top are noticeable on 442, not on 10,000;
  - 389: a 502 came after ~20 s, the portion took 21.6 s;
  - 398: ran at the same time as a full test run on the same MariaDB. One portion took 10.7 s: the journal and the mirror waited for the database.
- **Threshold:** the bucket never fell below half. The lowest seen in the script's operations is from 1,001 to 1,086 of 2,000. Measured from outside, every 5 s, with the query `shop { id }` for 1 point.
- **Unclear responses: 5, all resolved under D-048:**
  - 389, 12:16:45 UTC: 502; 390, 12:25:06: 502; 390, 12:36:17: HTTP/2 GOAWAY; 391, 12:57:17: GOAWAY on two requests at once.
  - In all five the retry portion began with the disputed product, the read going first. Shopify held the old price, so the first mutation had not executed. The product was sent again, and this is its only write: there are no webhooks before the retry, exactly one after.
  - GOAWAY only in 390 and 391: both ~1,011–1,020 s from the start, on the ~9,700th product, and product 8304600088645 is unclear in both. It looks like a limit of the HTTP/2 connection at Shopify, by time or by number of requests. From two cases they cannot be told apart; not verified against the documentation. The cost is one failed attempt of the job and ~5 s.
- **A cell edit during an operation** (391, product outside the operation 8304606871621): 5.53 s from creation to the write by the database clock. It waited for the end of the portion in progress (4.8 s) and went first in the next turn (0.72 s).
- **Stop** (393 at 34%):
  - the 5,367 variants written have the new price in Shopify, the 9,370 cancelled ones have the old one;
  - `products_applied` 2,152 = products by rows = "2,152 of 6,000" in the history and in "Details";
  - from "Stop it" to the end: 3.2 s: the portion in flight was finished.
- **Check against Shopify:** `check-operation.mjs` and `check-stopped.mjs`, reading `nodes` by 250. Every variant in Shopify has exactly what was written, the mirror matches Shopify, all are "written by us". The `sbe-seed` prices after all measurements are the original ones.

### S-74. Discrepancies by the real path on the dev shop (2026-09-29, stage 5, step 5; to D-071 items 5–6, I-116)

**The path** is the real one: an operation through the HTTP API of the running web, as the page does it; webhook → worker; buttons in the local Chromium, button → API. "Another program" is a one-off script: the mutation `productVariantsBulkUpdate` directly in Shopify, bypassing the journal. For the rule this is a foreign value: it relies only on the journal and the webhook. The foreign acceptance program is BL Bulk Product Edit (D-077 item 2), at step 8. Time is UTC.

- **"Before the write":** operation 405, +0.01 on 200 `sbe-seed` products, confirmed at 17:49:25.
  - 9 s later the "foreign" mutation changed the price of the 200th product: 82.31 → 82.50, Shopify marked 17:49:34Z.
  - The operation reached it last: the comparison before the write found 82.50, the product was not sent: 199 requests for 199 written; the result is `done_with_errors`.
  - Discrepancy `before_write`: "ours" 82.3100 (preview), "theirs" 82.50. Event `{values 1, before 1, after 0}`.
  - The queue stopped at 17:49:40.332, 2 ms after the end of the operation (17:49:40.330).
  - The webhook of the "foreign" mutation itself was skipped by the rule: the product had an operation row waiting.
- **"After the write":** a "foreign" mutation of the 1st product, already written by the operation: 516.23 → 520.00, Shopify marked 17:50:38Z; our write at 17:49:26Z.
  - Discrepancy `after_write` found at 17:50:40.615 by the database clock, 2.6 s after the change. Event `{values 2, before 1, after 1}`, the queue holds again.
  - The "foreign" mutation that returned our 516.23 did not become a discrepancy: a webhook with our value.
- **The queue stands:** the price return (406) was confirmed at 17:51:28 and waited in the queue. "Continue the queue", by the button at 17:52:37; 406 started and finished: 199 of 199.
- **No false ones:** 402 product webhooks over 17:48–17:54, of them ~400 are own writes of 405 and 406. In the database only two discrepancies of 405 and one event.
- **A second run for the admin:** operation 407 on 5 products: a foreign edit ~2 s after our write (17:54:26Z), the queue stopped at 17:54:27.697.
- **Prices after the check** are the original ones: 406 and 408 returned what was written (`check-operation.js --undoes`, against Shopify); the 200th product was returned to 82.31 by a "foreign" mutation.

### S-75. Rollback by the real path on the dev shop (2026-09-30, stage 5, step 6; to D-101 item 5, D-102, I-117)

**The path.** Time is UTC.
- The operation: through the HTTP API of the running web, as the page does it (`scripts/perf-operation.js`).
- "Another program": a one-off script: `productVariantsBulkUpdate` directly in Shopify, bypassing the journal.
- An edit through Mintwort: `POST /api/changes` of the running web.
- The rollback: by the button on the bar in the local Chromium: button → API → queue → worker (`scripts/ui-check/steps-step6.js`).
- The check: reading Shopify: `check-operation.js`, one-off `prices-vs-was`.

**Scenario 1: the operation holds the queue, rollback from its row:**
- **Operation 409:** +0.01 on the first 20 `sbe-seed` products, 56 variants: 20 of 20 written in 2.3 s.
- **"Another program"** changed the price of the 5th product at 14:19:27Z: 77.55 → 78.55.
  - Discrepancy of 409 "after the write" found 2.4 s later.
  - The queue holds since 14:19:29.462.
- **A cell edit through the API** of the 7th product: 22.64 → 23.14. It did not become a discrepancy.
- **Rollback preview:** "18 products will return (54 values), we will not touch 2: by another program 1, later in Mintwort 1".
- **Rollback 411** confirmed by the button, number 18.
  - The pause of 409 was lifted at 14:20:40.421: `queue_released_by` is who confirmed, `queue_released_for` is 411.
  - 411 ran 2.3 s: 54 values `applied`, 1 `conflict` (the value of the other program), 1 `discarded`/`later`.
  - Discrepancy of 411 "before the write": "ours" 77.55, "theirs" 78.55.
  - It ended `done_with_errors` and holds the queue, like any operation with a discrepancy.
- **Against Shopify:** 54 values stand at "was", the mirror matches; 78.55 and 23.14 are not touched.

**Scenario 2: rollback of a stopped operation:**
- **Operation 412:** +0.01 on 986 products of the search "Goggles". Stopped through the API; the portion in flight was finished, 3.98 s.
  - 587 products written, 1,366 values.
  - 919 values cancelled by the stop.
- **Rollback 413:** by the button from the row of the stopped operation.
  - On the in-progress bar: "Running — Rollback of operation #412 (Price) — 587 products — 0 of 587 · ~2 min left — Stop".
  - 52.8 s, 11.1 products/s: 587 of 587, discrepancies 0.
- **Against Shopify:** 1,366 values stand at "was"; the 919 cancelled are still the original ones. The rollback touched only what was written.

**Scenario 3, at an admin frame width of 1090:** operation 416 (+0.01 on 3 products) and its rollback 417 by the button: 3 of 3, against Shopify "was".

**Found and fixed:**
- The operation's "was" is the mirror's text, "77.5400". The rollback wrote it as is: right in Shopify, but "Use $77.54" on a rollback conflict was refused: `decimals`.
- Now "was" and "now" are in the currency's decimal places (I-117 item 6).

**The real admin** (Rostislav's Chrome, the extension, D-099):
- on the bar: "Finished — Price +$0.01 — 3 products — Started by staff member perf-script" with "Roll back what was written";
- the click did not open the preview: the tab window stopped responding, screenshots time out over CDP, no draft in the database. This is TROUBLESHOOTING item 34.
- The preview, confirmation, rollback bar, details and history were captured in the local Chromium at 1090 and 1677, and also at 1333 and 1920.

**Prices after the check** are the original ones. 409, 412 and 416: all written values stand at "was" against Shopify. Two products of scenario 1 were returned by cell edits through the API.

### S-76. A discrepancy with a lost webhook: through the reconciliation page, on the dev shop (2026-09-30, to D-102 item 2, I-118)

**The path.** Time is UTC.
- A lost webhook is represented by pausing the `webhook` queue: the webhook reached web and waited in the queue, the worker did not take it.
- The reconciliation is a job of the `sync` queue, the worker. It was enqueued by a script, as the app opening enqueues it.
- The operation is through the HTTP API of web; "another program" is a mutation directly in Shopify, bypassing the journal.

**Course:**
- The reconciliation mark stood at 29.09 17:58:49Z. The reconciliation at 14:53:39 counted 763 changes and went into a full sync (D-051): 58 s, 10,035 products. The mark moved.
- **Operation 418:** +0.01 on 2 `sbe-seed` products, write at 14:54:56.
- The `webhook` queue was paused at 14:55:17. The webhooks of our writes arrived ~45 s later and waited.
- **"Another program"** at 14:55:28Z: 516.23 → 517.23.
- **Reconciliation** at 14:56:06: "changed 2": a page, not a full sync.
  - Discrepancy of 418 "after the write" found by the page at 14:56:07.664: "ours" 516.23, "theirs" 517.23.
  - The queue holds since 14:56:07.685.
  - The webhooks were still waiting.
- The pause of the `webhook` queue was lifted at 14:56:27. The webhooks were processed; there is still one discrepancy.

**Cleanup, and at the same time the "Use" fix (I-117 item 6) live:**
- rollback 419 lifted the pause of 418 and returned the second product;
- for the first, a conflict with "was" 516.22 in the currency's decimal places;
- "Use $516.22" through the API: 201: edit 106404 wrote 516.22, the conflict was closed by it. Before the fix this was a 400 `decimals` (S-75).
- **Against Shopify** both values of 418 stand at "was".

### S-77. A discrepancy with a lost webhook: by a full sync, on the dev shop (2026-10-01, to D-104 item 4, I-119)

**The path.** Time is UTC.
- There were no webhooks at all: the `shopify app dev` tunnel died while the machine slept (TROUBLESHOOTING item 31, `ha_connections` 0). For the time of the check the `webhook` queue was also paused.
- The operation and the rollback: through the HTTP API of web.
- "Another program": a mutation directly in Shopify, bypassing the journal.
- The reconciliation is a job of the `sync` queue, enqueued by a script, as the app opening enqueues it. After that the worker does everything.

**Course:**
- **Operation 424:** +0.01 on 260 `sbe-seed` products, 638 values, 22:27:27–22:27:46, `done`.
- **"Another program"** at 22:29:58Z: variant 45853879894085 (product 8304281288773). 424 wrote 168.29 there at 22:27:33Z, 199.99 was set.
- **Reconciliation** at 22:30:08: "changed 270" since the mark 15:09:16Z: more than a page, went into a full sync.
- **Full sync:**
  - discrepancy of 424 "after the write" found at 22:30:38.338: "ours" 168.29, "theirs" 199.99, `shopify_updated_at` 22:29:58;
  - the queue holds since 22:30:38.341;
  - the run was 37,802 ms, 10,035 products; `discrepancies {operations: 1, found: 1, ms: 197}`.

**Cleanup:**
- rollback 425: by the preview 259 products will return, the foreign value is `outside`. The confirmation lifted the pause of 424 (`queue_released_for` 425);
- 425 ended `done_with_errors` and does not hold the queue: its discrepancy comes from the preview (D-104 item 3, live);
- "Use" on the rollback conflict: 201, 168.28 written;
- **against Shopify** all 638 values of 424 stand at "was".

**Not verified:** a late webhook of the same edit: there were no deliveries. The same `lastTheirs` rule on the reconciliation page was verified live (S-76).

### S-78. Journal cleanup by the real path, on the dev shop (2026-10-01, to D-106 item 1, D-107, I-120)

**The path.** Time is local.
- Test batches of the live `sbe_t_1`: operation 424, its rollback 425, cell edits 427 and 428. Their dates, the dates of their discrepancies and events were moved back by 91 days: the journal's term is 90 days.
- The `journal_cleanup` job was enqueued by the product `enqueueJournalCleanup`, as the hourly tick enqueues it. After that the `sync` queue and the worker took it.

**Before:**
- 424 and 425: 638 rows each, 427 and 428: one each;
- discrepancies 10 (424, `after_write`) and 11 (425, `preview`);
- events 10 and 11, open.

**Course, 13:32:**
- job 467 enqueued at 13:32:17;
- **the worker:** "Journal cleaned {batches 4, purged 2, deleted 2, rows 1278, discrepancies 2, events 2, openEvents 2, done true, ms 172}" and `warn` "Open events older than the journal removed with it {openEvents 2}".

**After:**
- 424 and 425 are in place with `purged_at`, rows 0;
- 427 and 428 deleted entirely;
- no discrepancies and no events.

**API:**
- rollback of 424: 409 `{error: purged, keptDays: 90}`;
- history: 424 and 425 with `purgedAt`, `reversible: false`;
- "Details": `keptDays` 90.

**Interface:**
- **The real admin**, Rostislav's Chrome through the extension (D-099), window 1512 px:
  - history: under "Open" at 424 and 425 the line "Older than 90 days: its values were removed from the journal, so it can no longer be rolled back.";
  - "Details" of 424: the text with the cleanup date, no tabs, "Finished: 260 of 260".
- **Local Chromium** at frames 1090 and 1677: screenshots `scripts/ui-check/shots/local-purged-1090/` and `local-purged-1677/`.

**The measurement under load** is not here but in PERF, section 11: `sbe_t_960`, 1,050,743 rows in 90.5 s. Latency during the cleanup against "before":
- webhook: p95 20.7 → 37.1 ms (+16.4);
- write turn: p95 24.2 → 30.9 ms (+6.7), p99 28.8 → 122 ms;
- maximum 199 ms with the longest portion 183 ms.

The numbers are per stream, per D-108: in the 13:47 report "+7 ms to p95" stood without a stream name.

### S-79. Money in the currency's decimal places: by the real path, on the dev shop (2026-10-01, to D-109, I-121)

**The path:** the API of the running web → queue → worker → Shopify. The session is issued under D-078, author `perf-script`; Shopify is read with the `node` query. The script is `live-money.mjs` (scratchpad). Time is UTC, 12:42:35–12:42:40.

**Variant 45853876289605** is the one whose price return failed on 01.10 at 13:50 local. Its row 108386 of operation 431 stores "was" as "499.3600".
- **Output.** In the mirror "499.3600", in Shopify 499.36. The table gives `price`, `price_min` and `price_max` as "499.36", the sidebar "499.36".
- **An edit by value in the mirror's form.** "507.1300" → 201: edit 109546, "499.36" → "507.13". In the journal "507.13", status `applied`, in Shopify 507.13.
- **The return exactly as it failed at 13:50:** the journal's "was" as stored, "499.3600". Response 201: edit 109547, "507.13" → "499.36". Status `applied`, in the mirror "499.3600", in Shopify 499.36.
- **The report of operation 431**, written before D-109: "395.12 → 395.13", "116.90 → 116.91", "18.25 → 18.26".
- **The price after the check** is the original, 499.36.

### S-80. BL Bulk Product Edit as "another program": acceptance, items 5 and 10, on the dev shop (2026-10-01, to D-105 item 4, D-106 item 3)

**The path:** operations through the API of the running web, as the page does it; write pause by the dev switch of D-069; BL edits by Rostislav's hands in BL Bulk Product Edit; webhook → worker; "Continue the queue" and the warning in the real admin at Rostislav's. Time is UTC.
- **Operation A, 447:** +1.00 on five products, 13:02:56–13:03:02, 5 of 5 written.
- **Operation B, 450:** +1.00 on five others. Confirmed at 13:04:54 with the write paused, the rows waited.
  - The first attempt, 448, went without the pause: an error in the engineer's script. Rolled back by rollback 449, against Shopify 5 of 5 at "was".
- **BL:**
  - Classic Wax 09277 → 222.22 at 13:10:32 by Shopify's clock;
  - Coastal Boots 09676 → 333.33, webhook at 13:11:04.
- **Item 5, after the write.** The Classic Wax webhook was accepted at 13:10:33.922, the worker found the discrepancy of 447 "after the write" at 13:10:33.965 (ours 192.87, theirs 222.22; our write 13:02:58, the window until 14:02:58).
  - 447 holds the queue since 13:10:33.962; the event `operation.discrepancies` is open.
  - In the report at Rostislav's: "8 min after our write".
- **Item 10, before the write.** The pause was lifted at 13:12:11.711. B ended at 13:12:13.624 `done_with_errors`:
  - four products written;
  - Coastal Boots not written: 333.33 stayed in Shopify, discrepancy "before the write", ours 291.69;
  - 450 holds the queue since 13:12:13.635.
- **"Continue the queue":** Rostislav pressed it at one row at 13:14:55.565. **Both** pauses were lifted, `released: 2`. That is how it works: all pauses are lifted (D-071 item 5). A button on every row is misleading: Q-052.
- **The warning before the operation** in Rostislav's admin: "In the last 30 days other programs changed 6 values after our operations: typically 1 min after our write, at most 8 min." Not confirmed.
- **Cleanup:**
  - rollback 451 of operation 447: four returned. Classic Wax is `outside`, a rollback conflict, its discrepancy is visible in the preview, it does not hold the queue (D-104 item 3). "Use" on the conflict: edit 109573, 222.22 → 191.87, `applied`;
  - rollback 453 of operation 450: four returned. Coastal Boots by cell edit 109578, 333.33 → 291.69;
  - against Shopify (`prices-vs-was`): 447: 5 of 5, 450: 4 of 4. All ten prices are the original ones, the queue is free.

### S-81. Two managers: acceptance, items 1 and 4, on the dev shop (2026-10-01, to D-105 item 4, D-106 item 3)

**The path:** my side is the API of the running web, author `perf-script` (D-078); Rostislav's side is his session in the real admin, the buttons and a cell of SBE Dev. After that queue → worker → Shopify. Time is UTC, the database clock.
- **Item 1: the second operation waits and starts after the first:**
  - my **455**: +0.01 on the first 1,000 `sbe-seed` products, 2,476 values. Solar Snowboard 00067 and Alpine 02884 are not in the selection: checked before the "go". Confirmed at 13:24:40 with the write paused;
    - the pause is a departure from the plan of 12:51: without it 1,000 products would take about 76 s, too little for six steps in the interface;
  - **Rostislav's 456**: +0.01 on Solar Snowboard 00067, confirmed at 13:27:04.102. On the bar: "Queued (#2)";
  - the pause was lifted at 13:28:16.842. 455 ended at 13:29:53.758: 1,000 products in 97 s, 10.3 products/s;
  - **456 started by itself at 13:29:53.763**, 5 ms later, and ended at 13:29:54.534: 297.08 → 297.09.
- **Item 4: one field almost simultaneously, the later one by the server's order wins.** The write pause was set at 13:30:54.
  - Rostislav set 140.00 in the cell of Alpine 02884: edit 112056, created at 13:36:22.545, waiting.
  - My 141.00 is edit 112057, created at 13:36:22.670, 125 ms later. Response 201, `replaced: 112056`.
  - The pause was lifted. **112056 is `discarded`, `replaced_by` 112057**, it did not go to Shopify. **112057 is `applied`** at 13:36:25.512.
  - **In Shopify it is 141.00.** At Rostislav's the cell shows "Replaced by a newer edit" and $141.00.
- **Cleanup:**
  - rollback 459 of operation 456 and rollback 460 of operation 455: 2,476 values in 95.9 s;
  - Alpine by edit 114535 to 135.07;
  - against Shopify: 455: 2,476 of 2,476, 456: 1 of 1. Prices are the original ones, the queue is free.
- **Incidentally, not the product:** `perf-operation.js` does not finish if someone else's operation ended after its own. It waits for its own in `finished` of the `/active` response, and there is only the last finished one.

### S-82. Each operation has its own pause: in the real admin and in the local Chromium (2026-10-01, to D-110, I-122)

**The state, by the real path, time is UTC:**
- **462:** +0.01 on Glacier Goggles 06502;
- **463:** +0.01 on Harbor Goggles 03326;
- "another program" (`foreign-price.mjs`) changed both prices at 14:11:21–14:11:22: both operations hold the queue;
- **464:** +0.01 on Glacier Snowboard 04124, confirmed at 14:11:43: `queued`, `heldBy: ["462","463"]`.

**The real admin:** Rostislav's Chrome through the extension, its own tab (D-099), window 1568 px:
- First screenshot: row 464 says "1 product; it waits: the queue is held by operations #462 and #463", while the two "Queue paused" rows are identical, "Price +$0.01 — 1 product", with no number. Where to click is not visible: **fixed**: the holding row has a number, "Operation #462" (`3868e8c`).
- After a reload: "Queue paused · Operation #462 …" and "Queue paused · Operation #463 …".
- "Continue the queue" at #462: the second click got through (item 34). By the database and the web log: 462 was released at 14:14:05.978 by staff member Rostislav, `held: ["463"]`, nothing started.
- On the screen: one row "Operation #463", at 464 "…held by operation #463".
- Three clicks at #463 did not get through (item 34). After that the tab showed a frozen frame. Closed.

**The local Chromium** by the real path, button → API (`scripts/ui-check/steps-held.js`), per item 34:
- 1920: `shots/local-held/1920-01-bar.png`: row #463 and "…held by operation #463";
- 1333: `1333-01-bar.png`, then "Continue the queue" at #463 and `1333-02-continued.png`:
  - 463 released at 14:16:34.489 (`perf-script`), `held: []`, `started: [464]`;
  - 464 started at 14:16:34.494 and ended at 14:16:35.738;
  - on the bar: "Finished … 1 of 1".
- **Each operation has its own:** 462 is Rostislav's, 463 is `perf-script`'s.

**Cleanup:** 06502 and 03326 by cell edits to 55.53 and 30.23; 464 by rollback 467. Against Shopify: 55.53, 30.23, 10.38. The queue is free.

### S-83. The second wave 01.10 → 02.10: the `updatedAt` shift came only from a title edit, after 12 h 46 min – 13 h 15 min (2026-10-02, to S-49, S-61, D-081; acceptance of stage 5, items 9 and 16)

**How we looked:** read only, time is UTC:
- the mirror after the full sync, `products.updated_at_remote`, and the change journal, `changes.remote_applied_at`. Both are Shopify's clock (D-050);
- the scripts `wave2.mjs` and `wave2b.mjs` (scratchpad).
- The machine ran until the reconciliation tick of 01.10 at 20:00 (there was no next one, at 21:00) and again from 09:57:52 on 02.10. The shifts arrived while it was switched off.

**Reconciliation at the worker start, 02.10 10:58:24–10:58:25:** tick → `sync` queue → worker:
- 305 changed products since the mark 01.10 14:02:28Z: more than a page (250);
- → full sync 10:58:25–10:59:14: 48,348 ms, 10,035 products;
- the discrepancy rule: `{operations: 0, found: 0}`: no windows.

| of the 305 | products | `updatedAt` |
|---|---|---|
| our writes 462–467 after the mark: not a shift | 3 | 01.10 14:10–14:17 |
| shift: the title operation 429 and its rollback 430 | 300 | 01.10 23:19:05–23:31:51 |
| shift: titles in a cell, Arctic Beanie 05216 (433, 439), Vintage Backpack 02422 (434, 440) | 2 | 02.10 01:04:26 and 01:04:03 |

**All 1,218 products written by us on 01.10:**
- **302 with a title edit** (`productUpdate`): **all shifted, once each:**
  - 300 after 12 h 46 min – 12 h 59 min after the first title edit;
  - 2 after 13 h 14 min – 13 h 15 min.
  - The price edits of the same products, later, until 13:43, gave no second shift.
- **916 with only a price edit** (`productVariantsBulkUpdate`): **not one shifted**. By the full sync at least 20 h 40 min had passed since the last write of each.
  - These are operations 431, 435, 441, 447, 448, 450, 455, 456, 462–464, their rollbacks and cell edits.

**Conclusion:**
- **The S-61 hypothesis (D-081) is confirmed on 1,218 products.** A shift series is started by an edit of the product itself: the title through `productUpdate`. An edit of the variant alone, the price through `productVariantsBulkUpdate`, does not start a series. One series is one shift.
- **The delay is not "12 h + 3…8 s"**, as on 23–25.09 (S-49, S-61), but **12 h 46 min – 13 h 15 min**. It looks like a queue at Shopify rather than an exact timer:
  - 300 products were written in 21 s (10:32:51–10:33:12), and shifted over 12 min 46 s;
  - of two products, the one written earlier shifted later.
- **The STATUS expectations of 01.10 for the price operations were wrong:** 431–443, 447–453, 455–460, 462–467. A shift was expected for them from the heading of S-49, "after every edit", without checking against S-61. Only the wave of the title operation came, the one that items 9 and 16 are about.
- **For the product:**
  - a bulk price edit gives no second wave;
  - a bulk title edit of more than 250 products gives a full sync after ~13 h (D-051): 48 s for 10,035 products.
- **There is no new data on the webhook for the shift.** The tunnel was down together with the machine, and Shopify's retries (up to 4 h, S-33) ended before the start. The S-61 conclusion on the Akappela case stands.

**Acceptance:**
- **item 16, live:** the wave of the title operation (300 + 2 products) → reconciliation at the worker start by the real path → full sync → discrepancies 0 → `held` is empty, the write pause is lifted, no operations in the queue. The queue did not stop.
- **item 9, live:** 302 shifted products, not one discrepancy. After 01.10 14:30 there are no rows in `discrepancies`, the last one is no. 16 of the D-110 check, 14:11:24.
  - The windows of all operations were long closed, the rule looked at 0 operations.
  - A shift inside a foreign window is verified only by tests: `discrepancies`, a shift without a field change.

### S-84. Deleting products by a bulk mutation in 2026-07 (2026-10-02, to D-112 item 3, step 8 of stage 5)

- **`productDelete`:**
  - arguments: `input: ProductDeleteInput!`, which has one field `id: ID!`; `synchronous: Boolean`, `true` by default;
  - returns `deletedProductId`, `productDeleteOperation` (only in asynchronous mode), `shop`, `userErrors`;
  - deletes variants with their inventory items, media not referenced by other products, options, publications, tags. Does not touch past orders;
  - `synchronous: false` is for large products with many variants in many locations, otherwise a timeout. Seed products have up to 10 variants: synchronous;
  - access: `write_products` (the app has it) and "The user must have a permission to delete products". The script uses the app's offline token; what this means for it will be shown by a probe on 5 products.
  - https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/productDelete
  - https://shopify.dev/docs/api/admin-graphql/2026-07/input-objects/ProductDeleteInput
- **`bulkOperationRunMutation`:** "You can supply any GraphQL Admin API mutation to the `bulkOperationRunMutation`, except for `bulkOperationRunMutation` and `bulkOperationRunQuery` themselves (to prevent recursion)". So `productDelete` is allowed.
  - The page of the mutation itself has no list, only the arguments.
  - The rest matches S-68: since 2026-01 up to five bulk mutations per shop at a time, JSONL up to 100 MB, limit 24 h, the result is JSONL with `__lineNumber`, cancellation is `bulkOperationCancel`.
  - https://shopify.dev/docs/apps/build/apis/graphql-admin/bulk-operations/imports
  - https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/bulkOperationRunMutation
- **The dev-store flag** is `shop.plan.partnerDevelopment: Boolean!`, "Whether the shop is a partner development shop for testing purposes". The generator checks the same flag (I-098).
  - https://shopify.dev/docs/api/admin-graphql/2026-07/objects/ShopPlan

### S-85. The test catalogue deleted: 10,020 products by the bulk mutation `productDelete` (2026-10-02, step 8 of stage 5; D-112 item 3, D-113, I-123)

Time is UTC.
- **Dry run, 12:21–12:22:**
  - products 10,035;
  - with the tag `sbe-seed`: 10,020: 10,000 with `seed-20260925` and 20 with `seed-1`, the generator probe of 25.09 (I-098);
  - without the tag: 15, the demo catalogue.
  - We expected 10,000 and 35: a stop and a question. D-113: delete all 10,020.
- **Probe, 12:35:42–12:36:31:** 5 `seed-1` products:
  - bulk mutation 6.2 s, 5 of 5 deleted;
  - in Shopify −5, in the mirror −5 (−9 variants), 5 tombstones;
  - `products/delete` webhooks: 5, all `done`, processed within 2.4 s of the first.
  - The old 5 tombstones older than 7 days were deleted along the way (D-049).
- **The remaining 10,015, 12:37:15–12:43:44:**
  - bulk mutation 378.8 s, 10,015 of 10,015 deleted, no errors;
  - by polling ~33 products/s.
  - The request bucket is not spent: executing a bulk mutation does not consume it (S-68). The script's requests: shop check, count, export, file upload, start, polling every 5 s.
- **Webhooks:**
  - 10,015 `products/delete` accepted 12:37:27.439–12:43:40.155, all `done`;
  - the last one processed at 12:43:40.166: the worker kept level with Shopify, the `webhook` queue did not accumulate;
  - not a single WARN or ERROR at web and the worker, no failed jobs.
- **After:**
  - in Shopify 15 products, with the tag 0;
  - the 15 remaining have the same ids, `updatedAt` and titles as before the deletion;
  - the mirror: 15 products, 20 variants, 10,020 tombstones;
  - a full sync through the queue 3.8 s, nothing to delete, discrepancies 0;
  - discrepancies 14 and events 13, as before the deletion;
  - the operation queue is free.
- **Rollback preview of operation 390:** all its 10,000 products are deleted; local Chromium, button → API, at 1333 and 1920:
  - it does not crash: "Will return: 0 products (0 values)", "Gone from the shop: 24831", the rows "Gone from the shop", "Nothing would return: there is nothing to confirm.";
  - a nit: 24831 is values, not products, with no unit and no thousands separator.

### S-86. Online token exchange: a live probe on the dev shop: it does not invalidate the worker's refresh token (2026-10-02, stage 6, step 1; D-114, I-125)

**The path:** the button on Diagnostics in the real admin, Rostislav's Chrome through the extension, its own tab (D-099) → `POST /api/system/online-probe` → `auth.exchangeOnline` with the session's ID token. Only flags go to the journal and the log (D-114). Time is UTC.

- **Online exchange, 15:22:36:**
  - the `associated_user` fields: `account_owner`, `collaborator`, `email`, `email_verified`, `first_name`, `id`, `last_name`, `locale`. The name and `locale` do arrive, although they are not in the documentation: the S-65 question and Q-046 are closed;
  - **the session token `sub` = `associated_user.id`:** yes;
  - email present, `email_verified`: yes;
  - `account_owner`: yes (Rostislav); `collaborator`: no;
  - **`associated_user_scope` is the single `write_products`.** The app has `read_products,write_products`, and Shopify returns only `write_products`. So `write_products` includes reading: the rules of Q-056 and Q-057 read it as "read and write", and `read_products` as "read only";
  - `expires_in` 86,399 s, 24 h.
- **The offline token after the online exchange:**
  - before the probe the access token was valid until 15:59:59.959, refreshed by the hourly tick at 15:00:00.959; the refresh token until 31.12 14:59:59;
  - **the old access token works:** a full sync by the worker (job 533), 15:23:09–15:23:14, on the same token, without a refresh;
  - **refresh works:** "Refresh the offline token" in the admin → `auth.forceRefresh` at 15:23:48: "Access token refreshed". The new access token is valid until 16:23:47, the new refresh token until 31.12 15:23:47, `auth_state` is `ok`;
  - **the worker on the new token:** reconciliation (job 534) at 15:24:08: the Admin API answered 200.
- **Conclusion: the online exchange does not invalidate the offline refresh token.** The main risk of the plan is removed. The online exchange is at the first request of a person within 24 h, without a repeated offline exchange.
- One ID token for both exchanges: not checked, it was not needed.
- In the web and worker logs after 15:20: not a single "@", not a single token, not a single warning.

### S-87. `associated_user_scope` does not reflect the role's granular rights: live and by the documentation (2026-10-06, stage 6; D-118, to Q-056, Q-057)

**Live, 06.10.** The second staff member of the dev shop: the role "Products: only View and View cost", without "Create and edit", "Edit price", "Edit cost", "Export", "Delete"; access to the app SBE Dev separately. The first online exchange at 13:17:00 Europe/Madrid. Flags: `associated_user_scope` is **`write_products`**; `email_verified`: yes; `collaborator` and `account_owner`: no. Therefore under Q-057 (the owner's settings are not saved yet) they have `read+write` on the catalogue tools: cell editing opened in the table, the checkboxes and "Bulk edit all found (65)" are visible. No writes from them, Akappela is not changed (journal 06.10, "13:24").

**By the documentation, API 2026-07, 06.10:**
- Online access tokens: "`associated_user_scope` (the intersection of your app's scopes and that user's permissions)". And: "Because each online token is evaluated against one user's permissions, a GraphQL Admin API request returns `ACCESS_DENIED` in `errors[n].extensions.code` when the token is valid but the user lacks access". https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens/online-access-tokens
- For the mutations we write with, besides the scope, there is the person's right:
  - `productUpdate`: "Requires `write_products` access scope. Also: The user must have a permission to update products.";
  - `productVariantsBulkUpdate`: "Also: The user must have a permission to update product variants."
  - https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/productUpdate, …/mutations/productVariantsBulkUpdate
  - Shopify checks the person's right only in a request with their online token. We write with the shop's offline token, and there only the app's scope is checked.
- **The person's rights cannot be learned by a query:**
  - `currentStaffMember` ("The staff member making the API request") and all of `StaffMember` are only with the `read_users` scope, which is given only to financial embedded apps or Plus and Advanced shops (as in S-65);
  - the list of rights `StaffMemberPrivateData.permissions` is marked deprecated;
  - in the enum `StaffMemberPermission` there is one right for products, `PRODUCTS`, "can view, create, import, and update products, collections, and inventory".
  - https://shopify.dev/docs/api/admin-graphql/2026-07/objects/StaffMember, …/enums/StaffMemberPermission, …/objects/StaffMemberPrivateData
- The role's granular rights: "View", "View cost", "Create and edit", "Edit cost", "Edit price", "Export", "Delete" (help.shopify.com, "Store permissions").

**Conclusion.**
- Shopify computes the person's scope by a coarse model, any right on products, not by the granular role. By it "views" cannot be told from "edits". The documentation promises an intersection with the rights, but in fact there is none.
- There is only one reliable answer from Shopify: a check in a request with the person's online token (`ACCESS_DENIED`).
- How Shopify maps the role's rights "Create and edit", "Edit price" to "update products" and "update product variants", the documentation does not say.
- Whether Shopify checks the right before validating the input data is not stated either: whether one can ask "may they edit" without writing anything is not known. Options: Q-062.

### S-88. A probe with the online token distinguishes the role's granular rights: the live experiment of D-119 (2026-10-06, stage 6; to S-87, Q-063)

**The path:**
- a probe in development (`src/core/access/edit-probe.js`, I-133);
- right after the person's online exchange, with their token, the same light mutations that the bulk operation writes with, on the product `gid://shopify/Product/1`, which does not exist: `productVariantsBulkUpdate` with a price, `productUpdate` with title;
- only a flag goes to the web log. Nothing is written.
- The exchange was triggered by resetting the person's hourly mark; the exchange itself came from their own open tab. The second staff member's role was changed by Rostislav on command. Time is Europe/Madrid.

| Case | Role: Products | Exchange | `associated_user_scope` | Price: `productVariantsBulkUpdate` | Title: `productUpdate` |
|---|---|---|---|---|---|
| 1 | owner | 14:09:00 | `write_products` | "Product does not exist": the right is there | "Product does not exist": the right is there |
| 2 | View, View cost | 14:09:45 | `write_products` | `ACCESS_DENIED` | `ACCESS_DENIED` |
| 3 | View, View cost, Create and edit | 15:12:08, repeat 15:13:23 | `write_products` | `ACCESS_DENIED` | "Product does not exist": the right is there |
| 4 | View, View cost, Create and edit, Edit price | 15:23:36 | `write_products` | "Product does not exist": the right is there | "Product does not exist": the right is there |

- Shopify's text of the refusal: "Access denied for productVariantsBulkUpdate field. Required access: `write_products` access scope. Also: The user must have a permission to update product variants" and "…productUpdate… The user must have a permission to update products".
- **Shopify checks the person's right before the input data.** So a probe on a nonexistent product answers "allowed" ("Product does not exist") or "not allowed" (`ACCESS_DENIED`), writing nothing.
- **The "Edit price" right is distinguished by the probe:** cases 3 and 4 differ only by it, and the answer on price differs. The scope is the same in all four, `write_products`: nothing can be distinguished by it (S-87).
- When "Create and edit" is switched on, Shopify itself switches on "Edit price" and "Edit cost" (Rostislav's observation). Case 3 is with "Edit price" removed by hand. A wrong save around 15:10 was fixed around 15:12. The repeat at 15:13:23 on the confirmed role gave the same answer.
- Not verified:
  - "Edit price" without "Create and edit": whether Shopify allows such a role;
  - whether Shopify refuses `productVariantsBulkUpdate` without "Edit price" for other variant fields (SKU, barcode). On variants we write only the price.
- The order of checks (the right before the input) is not documented. It is confirmed live in four cases of four.

### S-89. Shopify App Pricing: the check of step 0 of stage 7 (2026-10-14; D-124, to S-66, S-67)

Read only on shopify.dev, 14.10. Where S-66/S-67 have not changed, I do not repeat.

- **Public apps only.** `activeSubscription` "only works for public apps"; "Custom and private apps aren't supported".
  - The distribution method is chosen in the Dev Dashboard: the app's Home → the Distribution card → "Select distribution method". **"You can't change the method after you select it"**: the choice is irreversible.
  - Public distribution does not publish the app: after that one can prepare the listing and submit it for review, "when it's ready".
  - Which method SBE Dev has now is not in our records.
  - https://shopify.dev/docs/api/partner/active-subscription , https://shopify.dev/docs/apps/launch/distribution/select-distribution-method
- **Plans are created in the listing:** Partner Dashboard → App distribution → All apps → the app → Distribution → Manage listing → Published languages → Edit → Pricing content → Manage. Public ones up to 8, private ones unlimited.
  - https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing/plans
- **Testing on a dev shop is free of charge:**
  - "configure and test your billing integration in development stores at no charge";
  - a paid plan without payment gives an agreement with $0 prices, including for usage items;
  - a shop and an app in one organization: the shop has all plans available; in different ones, only free ones and those marked "free to test";
  - there is a private test plan for $0, until the plans are published;
  - the path from the documentation: open the app on the dev shop → the plan selection page → subscribe to a draft plan → approval and return;
  - the plan selection page of a draft may return 404 if the language of the dev shop and of the listing differ.
  - https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing , https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing/migrating-to-shopify-app-pricing
- **The current plan is the Partner API only.** "Replace GraphQL Admin API checks, such as billing.check() and currentAppInstallation, with Partner API queries"; "subscription status comes from the Partner API, not from the GraphQL Admin API". `currentAppInstallation` remains only for one-time purchases of the old Billing API. We do not do the probe of `currentAppInstallation.activeSubscriptions` from the plan: the documentation answers.
  - https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing/redirect-plan-selection-page
- **The return:** after a plan is chosen, to the return address from the settings with the parameter `plan_handle`. `charge_id` is not appended after 28.04.2026. There are no subscription webhooks after 28.04.2026 (as S-66).
  - https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing (link added 16.10, R-9).
  - **`plan_handle` is not a source of the plan** (R-7): it is an ordinary address parameter, whether it is signed the documentation does not say. A shop on Free can open the return address with the `plan_handle` of a paid plan by itself. The return only triggers a direct `activeSubscription`; `plan_handle` is not written to the plan copy.
- **The plan selection page:** `https://admin.shopify.com/store/{storeHandle}/charges/{appHandle}/pricing_plans`; `storeHandle` is the domain without `.myshopify.com`, `appHandle` is `handle` from `shopify.app.toml` (we have no `handle` field in the file: take it from the Dev Dashboard). From an embedded app, with `target: "_top"`.
- **Changing the plan:**
  - only downgrading to a free one is documented: "Downgrading from a paid plan to a free plan is deferred, meaning it's effective at the end of the paid plan's current cycle";
  - upgrading, switching between paid ones, month ↔ year are not described on the App Pricing pages. Shopify's help for merchants speaks of a proportional recalculation on an upgrade within the same cycle, but this is a general text about app payments, not about App Pricing;
  - indirectly: `activeSubscription` has `pendingUpdate`, "items active at the next billing cycle if a plan change is scheduled";
  - **the behaviour on an upgrade is a probe on a dev shop** (D-124 item 2).
  - https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing/subscription-billing/setup-subscription-charges , https://help.shopify.com/en/manual/your-account/manage-billing/your-invoice/apps
- **Trial:** during the trial `currentBillingCycle` is `null` and `trialEndsAt` is filled; after the trial, the opposite. The trial per plan over 180 days is as in S-66. The behaviour of the trial on a plan change is not described.
- **Buying more (D-124 item 7):**
  - usage on the Free plan: the documentation is silent. There are "usage only" plans (without a subscription fee) and a ban on usage with a "yearly only" plan. **The answer is in the plan editor, when Rostislav sets up Free** (without saving usage);
  - one-time Billing API purchases alongside App Pricing: there is no explicit permission. "For public apps, use Shopify App Pricing. The Billing API is still supported for existing apps and outlier pricing models Shopify App Pricing doesn't cover". The migration page on one-time payments: "Model each charge as usage in a usage-only or combined plan". **Option 2 is closed under D-124 item 7.** A probe on a dev shop will not give permission, only a technical possibility.
  - "Usage caps aren't currently supported": the overrun cap is held by us (as S-67).
  - https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing/subscription-billing/setup-usage-charges , https://shopify.dev/docs/apps/launch/billing/manual-pricing
### S-90. Partner API — client, rights, version, subscription, events (2026-10-14; D-124 item 8, to S-66)

- **Only the organization owner creates a client:** "You must be an organization owner to create and manage your API client". Path: Partners Dashboard → Settings → Partner API clients → Manage Partner API clients.
- **Client rights — four to choose from:**
  - View financials — Transaction and cancellation of App Pricing subscriptions;
  - **Manage apps** — app resources and all app events: installs, uninstalls, payments; `activeSubscription` and `events` require it;
  - Manage themes — Theme;
  - Manage jobs — Conversation and Job.
  - **We need one — Manage apps.** We do not plan to cancel subscriptions or read transactions.
- **Request:** `POST https://partners.shopify.com/{org_id}/api/{version}/graphql.json`, header `X-Shopify-Access-Token`. `org_id` comes from the Partners Dashboard address.
- **Version** (corrected 16.10, R-1): the Partner API is versioned together with all the others — a quarterly list, 2026-01…2026-10 are supported (https://shopify.dev/docs/api/usage/versioning). The Partner API page shows 2026-10 in its examples, but `activeSubscription` exists under 2026-07 too. We take 2026-07 (I-139).
- **Limit:** 4 requests per second per client, for all shops at once; above that — `429 Too Many Requests`.
- **`activeSubscription(appId, shopId)`** — `appId` of the form `gid://shopify/App/N`, `shopId` of the form `gid://shopify/Shop/N`.
  - **Where `appId` comes from** (R-10, 16.10): the Admin API query `app` without an argument — "If no ID is provided, returns details about the currently authenticated app", the id in the example is `gid://shopify/App/193172482` (https://shopify.dev/docs/api/admin-graphql/2026-07/queries/app). The same form as the Partner API `appId` (example `gid://shopify/App/1234`). `shopId` is the Admin API `shop { id }`.
    - **Trap** (R-14 a): in the Partner API itself, the query `app(id:)` and its `App.id` have a different form, `gid://partners/App/1234` (https://shopify.dev/docs/api/partner/2026-07/queries/app). It does not work for `activeSubscription`.
    - **How the numbers connect** (R-14 b): the Partner API `AppReference` — "A reference to a Shopify app, identified by its global ID. Use the `gid://shopify/App/<id>` format to look up the app in the Admin API"; fields `apiKey`, `id`, `name`; it is part of the `Subject` union of the `events` feed (https://shopify.dev/docs/api/partner/2026-07/objects/AppReference). Live check — as soon as we have the key, before Q-064: in the feed, the app with `apiKey` = the client_id of SBE Dev, its `id` = the Admin `app { id }`.
  - **Plan key** (R-14 c): the plan has no id of its own in the Partner API. `SubscriptionItem.handle` — "The plan or event handle for this subscription item" (https://shopify.dev/docs/api/partner/2026-07/objects/SubscriptionItem). The "plan → points" mapping (D-090 item 5) goes by `items[].handle`.
    - D-090 item 5 requires an identifier, not a name. `handle` is not the display name, and it is stable: "these human-readable handles persist even if the plan ID changes due to updates or edits" (changelog 01.04.2025, https://shopify.dev/changelog/posts/new-planhandle-field-managed-pricing; checked 16.10).
  - **Two more `activeSubscription` fields** (R-14, 16.10): `app` — `AppReference` (`apiKey`, `id`, `name`) and `shop` — `ShopReference`: `id`, `myshopifyDomain`, `name` "The name of the shop" (https://shopify.dev/docs/api/partner/2026-07/objects/ShopReference; R-27).
  - **`billingPeriod` — `AppPricingInterval`** (R-23, checked 16.10): `ANNUAL` — "The merchant is billed for this app annually", `EVERY_30_DAYS` — "The merchant is billed for this app every 30 days" (https://shopify.dev/docs/api/partner/2026-07/enums/AppPricingInterval). `BillingCycle` — "Represents the current billing cycle for a subscription"; `startTime` — "When the current billing period started", `endTime` — "When the next charge will occur" (https://shopify.dev/docs/api/partner/2026-07/objects/BillingCycle). So for an annual plan the Shopify cycle is a year, while points are monthly (D-089, foundations §3.1): we count the months inside the year ourselves (I-142).
  - Fields:
  - `billingPeriod`, `cancelAtEndOfCycle`;
  - `trialEndsAt` (`null` outside the trial);
  - `currentBillingCycle { startTime endTime }` (`null` in the trial);
  - `items` — items with a price (`FlatRatePrice`, `TieredPrice`) and usage;
  - `pendingUpdate` — what takes effect from the next cycle;
  - `legacySubscriptionId`.
  - No App Pricing agreement — `null`. Public apps only (S-89).
- **`events` (Historical Events)** — the partner's event feed: filters `shopId`, `subjectType`, `subjectId`, `eventTypes`, `occurredAtMin`, `occurredAtMax`; pages up to 250.
  - Types: `RELATIONSHIP_INSTALLED`, `_UNINSTALLED`, `_DEACTIVATED`, `_REACTIVATED`; `SUBSCRIPTION_CREATED`, `_UPDATED`, `_CANCELED`, `_CANCELLATION_SCHEDULED`, `_FROZEN`, `_UNFROZEN`; `CHARGE_ONE_TIME`, `CHARGE_RECURRING`, `CHARGE_USAGE`; `CREDIT_PENDING`, `CREDIT_APPLIED`, `CREDIT_FAILED` (added 16.10, R-8); `EARNING_*`.
  - The list may grow: the feed skips an unknown type explicitly — with a log entry, neither silently nor with an error.
  - The event delay is not documented — measure it on the dev shop.
- https://shopify.dev/docs/api/partner , https://shopify.dev/docs/api/partner/active-subscription , https://shopify.dev/docs/api/partner/historical-events
- **Addition 17.10 (stage 7, step 4b; WebFetch):**
  - `activeSubscription(appId: ID!, shopId: ID!): ActiveSubscription` — fields `app`, `billingPeriod` (!), `cancelAtEndOfCycle` (!), `currentBillingCycle` ("Returns null if the subscription is still in trial"), `items` (!), `legacySubscriptionId`, `pendingUpdate`, `shop` (!), `trialEndsAt`. The page has no example response (https://shopify.dev/docs/api/partner/2026-07/queries/activeSubscription).
  - `SubscriptionItem`: `description`, `discount`, `handle`, `price` (!), `usage`. `PendingUpdate`: `billingPeriod` (!), `items` (!, "applied in the next billing cycle"), `legacySubscriptionId`.
  - `events(filter: EventFilterInput, orderBy: EventOrder = OCCURRED_AT_DESC, first, after, last, before)` — newest first by default; an event has `occurredAt`, `eventType`, `shop`, `subject`. In the feed the shop is a `ShopReference` (`gid://shopify/Shop/N`, `myshopifyDomain`), not `gid://partners/Shop` (the Revizor, R-119 a).
  - `EventFilterInput`: `eventTypes`, `occurredAtMin` / `occurredAtMax` (by default 30 days ago — now, the window is at most 365 days; **added 28.10, R-244:** with `occurredAtMin` alone — "If only this is provided, occurred_at_max defaults to the earlier of this date + 30 days or now.", with `occurredAtMax` alone — `occurred_at_min` = "this date - 30 days"; "Maximum range between occurred_at_min and occurred_at_max is 365 days." — https://shopify.dev/docs/api/partner/2026-07/input-objects/EventFilterInput, WebFetch 28.10; so the feed passes both edges — I-175), `shopId` ("`gid://shopify/Shop/1234`"), `subjectId` ("`gid://shopify/App/1234`"), `subjectType` APP | THEME; "If `shopId` is provided, `subjectId` is required".
  - The response at the limit is both 429 and `errors[].message` "Too many requests" (the Revizor, R-110).
  - Feed (17.10, stage 7, step 4c; WebFetch):
    - `events` → `PartnerEventConnection {edges: [PartnerEventEdge!]!, pageInfo: HistoricalEventsPageInfo!}`, `PartnerEventEdge {cursor, node: PartnerEvent!}`;
    - interface `PartnerEvent`: `eventType` EventType!, `id` ID!, `occurredAt` DateTime!, `shop` ShopReference, `subject` Subject (https://shopify.dev/docs/api/partner/2026-07/interfaces/PartnerEvent);
    - `SubscriptionStatus`: also `cancelEffectiveOn`, `plan`, `state`. `Relationship`: also `reason`, `reasonDescription`, `state`;
    - `EventOrder`: `OCCURRED_AT_ASC` ("oldest first"), `OCCURRED_AT_DESC` (https://shopify.dev/docs/api/partner/2026-07/enums/EventOrder).

### S-91. Product: description and media for catalogue checks (2026-10-17; stage 8, plan; WebFetch)

https://shopify.dev/docs/api/admin-graphql/2026-07/objects/Product:
- `description(truncateAt: Int): String!` — "A single-line description of the product, with HTML tags removed"; `truncateAt` — "Truncates a string after the given length". Whether the description is empty can be seen from `description(truncateAt: 1)`: the body of the description is not needed.
- `descriptionHtml: HTML!` — the description with tags.
- `featuredMedia: Media` — already in the mirror as `image_url` (`fields.map.json`).
- `mediaCount: Count` — how many media items the product has.
- Not checked: whether `truncateAt` adds an ellipsis. For "empty or not" it does not matter.

### S-92. Description with `truncateAt: 1` and deduplication, BullMQ priority (2026-10-17; stage 8, step 3)

- **Live read of the dev shop** (09:18–09:19, scratchpad `live-description.mjs`, read only). `products(first: 150)` with `one: description(truncateAt: 1)`, `whole: description`, `descriptionHtml`:
  - for one product with a description ("Gift Card", text of 33 characters) — `"..."`. The ellipsis is there, the letters of the description do not get in;
  - for 124 without a description — `""` (both `whole` and `descriptionHtml` are empty).
  - So "not empty after trim" holds for both cases. The product-read responses from the product code (`productWithVariantsQuery`) — fixture `tests/fixtures/product-read-description.json`.
  - **Not checked:** what a description made of `&nbsp;` only, or of a single image, returns. There are none on dev, and only `sbe-seed` can be edited. The webhook treats such a description as empty (R-154). Compare the read with the webhook — in the acceptance of step 5, on a product of `sbe-seed`.
- **BullMQ 6.3.8, deduplication with `ttl`** — from the sources `node_modules/bullmq/dist/esm/commands/includes/`:
  - `setDeduplicationKey` sets the key `de:<id>` with `PX ttl`;
  - `removeDeduplicationKeyIfNeededOnFinalization` removes on job completion only a key without an expiry (`PTTL = -1`);
  - so with `ttl` the id is held until the term ends, whether the job has finished or not (throttle; https://docs.bullmq.io/guide/jobs/deduplication). Test on a real queue — `sync-worker`: after the job completes, the second request is dropped, the key's `PTTL` is about the term.
- **BullMQ 6.3.8, priority** — `moveToActive-11.lua`: the worker takes a job from the ordinary wait list (`RPOPLPUSH wait`), and from the prioritized ones (`ZPOPMIN prioritized`) only when it is empty. A job with any `priority` goes after all jobs without one. Test — `sync-worker`: a job without priority, added later, ran first.

### S-93. Claude Code hooks: `PreToolUse` for prohibitions (2026-10-17 checked, 2026-10-27 done; Rostislav's instruction of 17.10 "10:50" item 3)

Source: https://code.claude.com/docs/en/hooks (checked 17.10 at Rostislav's request through the reference agent; journal 17.10 "10:50").
- Hooks live in `settings.json`, key `hooks` → event → `[{matcher, hooks: [{type: "command", command, timeout}]}]`. The project settings shared by everyone are `.claude/settings.json`; edits are picked up on the fly.
- `PreToolUse` runs before the tool call. `matcher` — tool names joined by `|`: `Edit|Write|NotebookEdit`, `Bash|PowerShell`. There is no MultiEdit tool.
- JSON arrives on stdin: `tool_name`, `tool_input` (`file_path`, for NotebookEdit — `notebook_path`; for Bash/PowerShell — `command`), `cwd`.
- A refusal is exit code 2, the reason in stderr; Claude sees it. Code 0 — pass. Any other code, a timeout, no `node` — an error that **does not block**: "Non-blocking error. The action goes ahead, except for hooks whose failure blocks the action" (checked by the Revizor, R-171). `onFailure: "block"` — since v2.1.295 (we have 2.1.302) — makes a failure a refusal; **enabled in both hooks** (I-166, round 2).
- Hooks also apply in subagents (the Revizor: his `sed -i` was rejected live).
- On Windows the command goes through Git Bash; the variable `CLAUDE_PROJECT_DIR` is the project folder.
- **Checked live 27.10, before 18:56:46** (the `Get-Date` time right after the checks; journal 27.10): `Write` of the file `src/hook-probe.txt` with the worker running — hook refusal, no file; `sed -i … /dev/null` in Bash — refusal; `Set-Content` in PowerShell — refusal; `git status`, `Write` into `docs/` — pass.

### S-94. Stage 9 fields: status, vendor, type, tags, compare-at, SKU, barcode; rights (2026-10-27; stage 9, step 0; WebFetch)

- `ProductUpdateInput` (https://shopify.dev/docs/api/admin-graphql/2026-07/input-objects/ProductUpdateInput): `status: ProductStatus`, `vendor: String`, `productType: String`, `tags: [String!]` — **replaces the whole list** ("Updating `tags` overwrites any existing tags…"; to add without replacing — `tagsAdd`). Length limits are not given on the page.
- `ProductStatus` (…/enums/ProductStatus): **`ACTIVE`, `ARCHIVED`, `DRAFT`, `UNLISTED`**. `UNLISTED` — since 2025-10: active but visible only by direct link. **Finding:** our registry (`fields.json`, `status`) knows three values — in step 1 of stage 9, add `UNLISTED` (choice, check, label).
- `ProductVariantsBulkInput` (…/input-objects/ProductVariantsBulkInput): `compareAtPrice: Money`, `barcode: String`, `inventoryItem: InventoryItemInput` (there `sku: String`, …/input-objects/InventoryItemInput). Whether `compareAtPrice: null` removes the value — **not stated**: probe on dev (`sbe-seed`) in step 2.
- `tagsAdd(id, tags)` / `tagsRemove` (…/mutations/tagsAdd): Product is supported; `tags` — a list or a comma-separated string; the response — `node`, `userErrors`. Rights and limits are not given on the page.
- **Rights** (help.shopify.com, "Store permissions"): Products "Create and edit" — "create, edit, import, publish, share, and archive products and collections" and **not** price and cost; "Edit price" — price; **SKU and barcode — the Inventory right "Manage inventory (excluding transfers)"** ("edit inventory quantities, SKUs, and barcodes"), not Products. So: status, vendor, type, tags — probably the "edits products" right (probe `productUpdate` with title) — confirm by experiment; compare-at — a price probe (D-122); **SKU and barcode — a probe of their own**, until the experiment — owner only (D-121 item 2).

### S-95. Stage 9 field probes on the dev shop: tags, "Clear", `UNLISTED`, compare-at, SKU, barcode (2026-10-27, 23:47–23:50; R-205, R-208 c; one-off script, reconnaissance)

Product `sbe-seed` "Prairie Snowboard 00002" (`8317862543429`, one variant). Script `scratchpad/field-probe.mjs` (the app's client, like `scripts/check-operation.js`); after each write — a read of Shopify and of the mirror after 7–8 s (webhook). Everything restored to the original (22:49:52 UTC; Shopify and the mirror checked): DRAFT, "Alder & Finch", "Snowboard", tags `limited, new, sbe-seed, sbe-test, seed-20260925`, SKU `SEED-20260925-00002-1`, barcode and compare-at — empty.
- **Tags** — `productUpdate(tags: ["sbe-seed","Beta","alpha"," spaced ","beta",…,"Alpha"])` → `["alpha","Beta","limited","new","sbe-seed","sbe-test","seed-20260925","spaced"]`: spaces at the edges trimmed; case-insensitive duplicates removed, the **first** spelling stays (`Beta`, not `beta`; `alpha`, not `Alpha`); the list is **sorted** case-insensitively. The mirror after the webhook — the same string joined with ", ". So: the "same" comparison goes by the set, case-insensitively (the Revizor's answer 2); it is better to bring the value we write to Shopify's form at once (trim, duplicates, order), so that the "after" in the journal matches the mirror.
- **Vendor:** `vendor: ""` — Shopify sets the **shop name** ("Bulk Editor"), `null` — does not change. **The vendor cannot be cleared** → `vendor` has no "Clear"; an empty value in the cell is a check refusal (`required`).
- **Type:** `productType: ""` — clears (mirror — `""`), `null` — does not change. "Clear" = writing `""`.
- **`UNLISTED`:** `productUpdate(status: UNLISTED)` accepted; the mirror after the webhook — `UNLISTED` (mapper `upper`). The registry gets a fourth value.
- **compare-at:** `compareAtPrice: "100.00"` with price 132.49 — **accepted without error** (Shopify does not forbid a value below the price); `compareAtPrice: null` — **clears** (mirror `NULL`).
- **SKU and barcode:** `productVariantsBulkUpdate(variants: [{inventoryItem: {sku}, barcode}])` — accepted **with the app scope `read_products,write_products`**, without `write_inventory`; `barcode: null` — clears. The question to Rostislav about the scope (R-205) is not needed. The human's right is as before, a probe (D-121): which right Shopify requires of a staff member only an experiment will show (M-test).
- **"Clear" for SKU and barcode** (28.10 00:37–00:38, R-212 c; full output — journal 28.10 "00:38"): barcode `"0123456789012"` → `barcode: ""` and `inventoryItem.sku: ""` → the response and the mirror `sku: null`, `barcode: null` (both cleared); `barcode: null` from a set value — also clears (S-95 above). `sku: null` was checked only on an already empty SKU — for "Clear" write `""` (`empty_for_null` for SKU, like for type). The mirror after the webhook — `NULL` in both. The product was restored: SKU `SEED-20260925-00002-1`, barcode empty (23:38:06 UTC).
- **Tag limits** (help.shopify.com, using-tags; quotes checked by the Revizor 27.10): up to 250 tags per product, a tag — up to 255 characters; Plus — no limit on the number. In the value check: tag length 255; the number — not strict (R-208 d).

### S-96. Measurement on a large catalogue: 100,000 products, 638,857 variants (2026-10-28, 03:55–04:06; AUTOPILOT §2 item 4, D-095 item 3, R-200; scripts — time, not proof of the path)

**Test bench.** MariaDB 12.3 in Docker Desktop on the development machine, Node 26.12.1. Web and worker were running. The mirror `sbe_t_990` — real provisioning (all tenant migrations) and a real mirror write (`mirror.writeProducts`), generator `scratchpad/big/gen.mjs`, seed 20261028: variants as in S-44 (one — 60%, 2–10 — 30%, 11–50 — 8%, 51–100 — 2%), 120 vendors, 30 types (10% — empty), tags from 600 (20 frequent; 20% of products have none), statuses 70/15/10/5, compare-at on 30% of variants, empty SKU — 5%. Generation — 42 s. Measurement `scratchpad/big/measure.mjs`: what the API does per request (list — count, page, variants of the page; hints; `checks.catalog()`; preview — the route's sequence: registry → `checkAction` → `openSelection` → `drafts.start` → `computePreview` with `addItems` → `finish`), 5 runs after warm-up, median. Results — `scratchpad/big/measure-100k.txt` (before the index), `measure-100k-2.txt` (after `tenant/022`; the Revizor's runs were going at that time — generation took 89 s instead of 42, the previews took longer).

| request | before the index, ms | after `022`, ms |
|---|---|---|
| list without filters / by price | 14 / 33 | 14 / 34 |
| search "alpine jacket" | 51 | 51 |
| status / vendor / type | 14 / 9 / 7 | 14 / 9 / 7 |
| tag present / absent / rare | 62 / 63 / 136 | 64 / 64 / 142 |
| **price up to 20** | **724** | **49** |
| compare-at present | 447 | 476 |
| no SKU | 116 | 120 |
| tag + price up to 20 | 239 | 139 |
| filter-bar hints | 7.7 | 8.4 |
| **`checks.catalog()`** | **780** | **299** |
| preview "price +10%", whole catalogue (638,857 rows) | 39,366 | 53,937 (under load) |
| preview "compare-at from price +20%", without compare-at (447,527 rows) | 41,835 | 64,314 (under load) |
| preview "status → Draft", tag sale (24,381) | 685 | 1,646 (under load) |

**Conclusions, with the calculation.**
- **Price index.** "Price from–to" read all 638,857 variants (EXPLAIN: `idx_variants_product` with a price check on each). The index `(price, product_id)` — `range` over the needed slice: 724 → 49 ms, 15 times; at the same time "price 0" in the catalogue checks — 780 → 299 ms. Migration `tenant/022_variant_price_index.sql`, applied 28.10 04:00:15.
- **Catalogue checks** — 299 ms per shop of 100,000 products once an hour: 1,000 such shops — 299 s/h = 8.3% of one MariaDB core (the R-200 estimate was 0.7 s before the index — it matched 780 ms).
- **The preview does not eat memory:** +11 MiB for 638,857 rows — the batches work (D-095 item 3). Time — 16,200 rows/s; against the operation itself on 100,000 products (2.8–3.5 h on Standard, D-095) that is 0.4%. The bottleneck is not time but one HTTP request of 40 s — 65–70% of the usual proxy limit of 60 s: Q-075.
- **compare-at "present"** — 447 ms: 52% of products match, an index will help little (half the catalogue is read anyway); for a filter a person clicks by hand — acceptable. Tag — `LIKE` over the whole table (62–142 ms), there is no index on TEXT; acceptable.
- Hints after R-231 — 8 ms with any catalogue.
- **Preview in silence** (28.10 04:35, after all the runs, `measure-100k-quiet.txt`, with `022`): whole catalogue "price +10%" — 40.6 s; "compare-at from price +20%" on "without compare-at" — 35.6 s; "price up to 20" — 2.4 s; "status → Draft" by tag — 0.7 s; memory +1…+18 MiB. **Event loop delay** of the process that builds the preview (`monitorEventLoopDelay`): p99 — 168 ms, maximum — 189 ms for the whole-catalogue preview; 141 ms already for "price up to 20" (35,136 rows, 2.4 s); 16 ms — only for a product-field preview ("status → Draft": one row per product, 24,381 rows, 0.7 s). The delay comes from the batch (its rows are computed in a row), not from the catalogue size: the same ~0.15 s will occur for a shop of 10,000 products with variants (the Revizor, R-238). Compared with what: a list request — 7–50 ms, so while web builds a preview with variants, any other request to this process may wait up to ~0.2 s on top of its own — noticeable, but not a failure. Option 2 of Q-075 (preview in the background, in the worker) removes this too.
- **Number 990** of the measurement mirror coincides with the shop of the test `tests/catalog-checks.test.js` (`SHOP_ID = 990`): a full run drops `sbe_t_990`. The next measurement — under another number (generator: `SHOP_ID`).

### S-97. Measurement of the background preview (D-128): the same catalogue of 100,000 products, through the real route, queue and a separate worker process (2026-10-28, 14:00–14:20; R-260; scripts — time, not proof of the path)

**How.** Shop 961 (`sbe_t_961`), the same generator and the same catalogue as in S-96: 100,000 products, 638,857 variants. Its own copy of core — `sbe_t_960`. **Number 961 is taken** by the test `tests/points-spend.test.js` (`GONE_ID`, in `after` — `DROP DATABASE`): the measurement database was wiped by the full run of 14:22 (R-269 f). The next measurement — with numbers that are not in the tests (check with `grep` over `tests/`), for example 955 and 956.
- The "web" process — the real `apiOperationsRouter` over HTTP and the real `preview` queue with a test prefix.
- The "worker" process — separate, a BullMQ `Worker` with the real `createPreviewProcessor`.
- The page — polling `GET /drafts/:id` every 0.5 s.
- Scripts: `scratchpad/big/measure-d128.mjs`, `preview-worker.mjs`; results — `measure-d128-3.txt`, control — `measure-control.txt`.

**Result (a clean table of draft rows):**

| preview | POST response | done | rows | web event loop, p99 | worker: build / loop p99 |
|---|---|---|---|---|---|
| price +10%, whole catalogue | 202 in 0.10 s | 58.8 s | 638,857 | 18 ms | 58.2 s / 323 ms |
| price +10%, "price up to 20" | 202 in 0.47 s | 5.1 s | 35,136 | 21 ms | 4.4 s / 333 ms |
| status → Draft, tag "sale" | 202 in 0.72 s | 2.8 s | 24,381 | 23 ms | 1.8 s / 23 ms |
| compare-at from price +20%, "compare-at empty" | 202 in 2.1 s | 68.3 s | 447,527 | 17 ms | 66.2 s / 305 ms |
| price +10%, search "alpine jacket" (in the request) | 200 in 0.52 s | — | 3,279 | 213 ms | — |

**Conclusions with the calculation:**
- **The request no longer holds a large preview.** POST answers in 0.1–2.1 s against 40.6 s for one request in S-96. The web event loop is free meanwhile: p99 17–23 ms against 141–168 ms in S-96 for a preview with variants. The proxy limit (60 s) is no threat with any catalogue.
- **The build itself in the background is slower than in the request, by about a fifth to a third** (corrected per R-269).
  - Control — the former build in one process, today, with the same generator and seed, but on the database `sbe_t_990`, not the same one (`measure-control.txt`): 49.5 s and 52.9 s. In S-96 it was 40.6 s and 35.6 s: the machine is slower today — 49.5 / 40.6 = 1.22 and 52.9 / 35.6 = 1.49.
  - The background build in runs 1 and 3: price — 64.6 and 58.2 s, compare-at — 61.9 and 66.2 s. Against the control: 58.2 / 49.5 = 1.18 … 64.6 / 49.5 = 1.31, that is +17…+31%. These are single runs, the spread is large.
  - The price of the background — a separate process, progress writes (200 updates of the draft row per 100,000 products) and page polling.
  - Compared with the operation on 100,000 products (D-095: 2.8–3.5 h on Standard), 66 s is 0.5–0.7% of its time.
- **The worker's event loop delay** during a build with variants — p99 300–390 ms, maximum up to 687 ms (run 2). Compared with what: the other worker jobs, webhooks and writes, wait up to ~0.3–0.6 s on top of their own. This causes no failures: BullMQ lock renewal — every 15 s with a lock term of 30 s, and we receive the webhook in web, not in the worker. A product field (status) — 23 ms. The delay comes from the batch, as in S-96.
- **Found by the measurement and fixed** (`c5183f3`):
  1. `drafts.start` deleted the author's previous draft together with its rows right in the request. After a preview of 638,857 rows the next POST waited 7.5 s. Now the request deletes the draft and at most one batch of its rows (10,000). The rest are "orphans": the hourly cleanup removes them (`drafts.removeExpired`). 1.1 million rows — 12.8 s; measured with the script `orphans.mjs`, by the same call, not in a worker job.
  2. The row count for the boundary is stopped at `cap + 1`. The exact count of 447,527 variants took 2.9 s, while the route needs only "more than 20,000?".
- **While the "orphans" lie there** (up to an hour), inserting into the rows table is slower. A second measurement with 1.1 million "orphans": 73.1 s against 58.2 s — +26%. If this becomes noticeable, the cleanup can run on the "draft replaced" event rather than once an hour. Into IDEAS.
- A small preview in the request — 0.52 s; the web event loop — 213 ms, as in S-96 (a batch with variants is computed in a row). For 3,279 rows that is as intended (the boundary is 20,000).
- **Not measured (R-269 g):** a rollback in the background on a large catalogue. In the rollback request `writtenCount` is counted without a limit — for an operation of 638,857 rows this may cost seconds, like the exact count of variants. If it turns out noticeable — the same `cap`. Into IDEAS.

## Engineer's decisions

(Claude Code records here small implementation decisions: date, stage, what was decided, why.)

- **I-001** (2026-09-22, stage 0). The app DB user name is fixed as **`sbe_app`** and hardcoded in `docker/mariadb/init/001-grants.sql`. Reason: a grant with a mask cannot be written through a variable in an `.sql` file, and D-022 requires an `.sql` file, not a shell script. `DB_USER` in `.env` and `MARIADB_USER` in `docker-compose.yml` must match this name; both files carry a comment.
- **I-002** (2026-09-22, stage 0). The web process port in dev is **8150**. It is free; neighbouring projects are on 8135 and 8140.
- **I-003** (2026-09-22, stage 0). Images: `mariadb:12.3` (LTS, see S-12) and `redis:8-alpine`. Containers `sbe-mariadb`, `sbe-redis`; volumes `sbe_mariadb_data`, `sbe_redis_data`; compose project `sbe`.
- **I-004** (2026-09-22, stage 0). The base app image is `node:26-slim` (in fact Node 26.9.0), the process runs as the `node` user, not as root. One image serves both web and worker, the command is set in compose.
- **I-005** (2026-09-22, stage 0). `.env.example` has no values — CLAUDE.md requires it. To keep the file usable, the expected value of each key is described in a comment above it.
- **I-006** (2026-09-22, stage 0). The `ecosystem.config.js` of the site engine is not carried over: in dev the processes are started by npm scripts, the process manager question is postponed to staging.
- **I-007** (2026-09-22, stage 0). MariaDB raised `open_files_limit` to 64239 instead of the requested 16000 — this is the container's limit, higher than ours, no action needed.
- **I-008** (2026-09-22, stage 0). `buildConfig(env, {requireShopify: false})`. Migrations touch only MariaDB, and in dev the key and secret come from the Shopify CLI, which is not running during a migration. Without this, `npm run migrate` cannot be run in dev. The DB settings and the encryption key are required in both modes.
- **I-009** (2026-09-22, stage 0). The "file is run directly" check — via `pathToFileURL(process.argv[1]).href === import.meta.url`. On Windows `import.meta.url` is `file:///D:/...` with three slashes, and a hand-built string `file://D:/...` never matches, and the CLI silently does nothing. Found on the first run of `npm run migrate`.
- **I-010** (2026-09-22, stage 0). In `connectors/shopify/api.js` the side-effect import of `@shopify/shopify-api/adapters/node` comes first. Without it `shopifyApi()` fails with `Missing adapter implementation for 'abstractRuntimeString'`.
- **I-011** (2026-09-22, stage 0). The `/app` page serves a skeleton, and `/app/home.js` pulls the installation facts from `GET /api/system/status`. Reason: a document request carries no `Authorization` header, and the server could identify the shop only by a URL parameter, which cannot be trusted. This same request performs the installation — it goes through the session middleware and holds the verified ID token, which is exactly what token exchange needs. Credentials travel in the header, not in the URL.
- **I-012** (2026-09-22, stage 0). `core/redis.js` gives two clients: `producer` (web, `maxRetriesPerRequest: 20`) and `consumer` (worker, `maxRetriesPerRequest: null`). The second is a hard BullMQ requirement — otherwise `Worker` throws (S-13).
- **I-015** (2026-09-22, stage 0, found when renaming). `nodemon` in the `dev` and `worker:dev` scripts also watches `languages/`. It did not before, and `core/i18n.js` keeps the strings in memory after the first read — an edit of an interface string silently did not apply until a manual restart, and the page showed the old text. That is exactly what I ran into when I changed `app.name`.
- **I-014** (2026-09-22, stage 0, found at acceptance). `express.static` is mounted with `redirect: false`. `public/` has a folder `app` (browser modules), and the page router is mounted at `/app` — with the default setting a request to `/app` found this folder and got a 301 to `/app/` from serve-static itself. It worked, but: an extra round trip on each app open; the 301 response carried `default-src 'none'` from serve-static instead of our `frame-ancestors`, because it never reached the CSP middleware; and any `index.html` accidentally placed in `public/app/` would completely replace the real page. The same setting for extension statics.
- **I-013** (2026-09-22, stage 0, clarified per Rostislav's remark). The wait mode of `withLock` is called **`onBusy: 'waitForRelease'`** — after what it does, not after a feeling. It serializes the waiters only relative to the lock holder, but **not** among themselves: after the release they start simultaneously. For a token refresh that is right (they merely re-read the row), for a critical section — not; there the `throw` mode is used with the job returned to the queue. The former name `'wait'` is not supported: an unknown mode is a `TypeError`, so that a typo does not silently turn into `throw` and lose a job. The behaviour is fixed by tests and described in the function's comment.
- **I-016** (2026-09-22, stage 1). A field key in the registry **equals the mirror column name** (`title`, `price`, `compare_at_price`). This way the registry reads next to the schema, and the "field → column" translation exists in one place (`FieldRegistry.column`) in case the equality ever ends. Keys are unique **globally**, not within an entity: `changes.field` stores one key, and a pair "product field and variant field with the same name" would make the journal ambiguous.
- **I-017** (2026-09-22, stage 1). An extension **cannot override a core field**: a key collision is dropped with a warning in the log. Otherwise an extension would also override the check rules by which a write goes to Shopify. A broken **core** field is an exception at startup (it is a bug in our file), a broken extension field is a warning and a skip (one broken extension does not take the page down). The `description` field is mandatory: it is read not only by a human but also by the future MCP agent, deciding whether the field may be touched.
- **I-018** (2026-09-22, stage 1). Money: at the boundary — a string (Shopify's `Money`), in the core — a number (`DECIMAL(18,4)` in the mirror). `number_to_money` prints two digits. The reason is that a price is compared, ranged and changed by arithmetic more often than it is printed.
- **I-019** (2026-09-22, stage 1). Time in the DB is written as a **UTC string** `YYYY-MM-DD HH:MM:SS.mmm`, not as a `Date` object: otherwise the driver would apply the process time zone, and a row written by the worker would differ from a row written by the web process on a machine with another TZ. Webhook bodies arrive with the shop's offset (`-05:00`), conversion to UTC is mandatory.
- **I-020** (2026-09-22, stage 1). The product `raw` column stores the node **without variants**: variants are separate rows, and duplication would double the mirror size without a single new fact.
- **I-021** (2026-09-22, stage 1). Queries are **assembled** from `read_fragment` and `mirror_extras` in `fields.map.json`, not written by hand next to it. A test checks that every fragment got into the bulk query. Otherwise the field description and the query diverge at the first edit of either.
- **I-022** (2026-09-22, stage 1). Reconciliation (`reconcile`) reads products **without variants**: the ceiling of one query is 1000 points (S-24), and a page of 25 products with a hundred variants each is about 2500. Variants are read afterwards by a targeted query of the product whose `updatedAt` moved. The same query serves the re-query after a suspicion of truncation (D-043).
  **Cancelled by D-051 (2026-09-23).** The premise is wrong for 2026-07: a page of 250 products × 250 variants costs 442 points of requested cost, under the ceiling of 1000 (S-37). I took the linear cost model from memory, not from the documentation. Reconciliation reads pages together with variants; the re-query remains for a product whose variants did not fit, and for a truncated webhook (D-043).
- **I-023** (2026-09-22, stage 1). The sign of a truncated webhook body is **one named constant** `SUSPICIOUS_VARIANT_COUNT = 100` in `mapper.js` with a comment that the number is not from the documentation, and a reference to S-27. So that in half a year it is not taken for a documented fact.
- **I-024** (2026-09-22, stage 1). The mirror write accepts a flag `complete`. With `complete: false` (a webhook body) **no variant is deleted**; with `complete: true` (a full export or a targeted GraphQL query) the variants missing from the list are deleted. This is the technical embodiment of D-043: the rule stands in one place and is not repeated in each handler. A product and its variants are deleted in one transaction — there are no foreign keys in the tenant DBs (DATA_MODEL), so the link is held here or nowhere.
- **I-025** (2026-09-22, stage 1). The upsert is cut into batches of 250 rows: the `raw` column carries a whole product node, and a larger batch would hit `max_allowed_packet`.
- **I-026** (2026-09-22, stage 1). A variant in JSONL whose parent is not among the open ones is **dropped and counted as an orphan**, not attached to the current product. Shopify guarantees the row order (S-22), so an orphan means the guarantee did not hold; attaching someone else's variant to a product is the only outcome worse than losing the row. The orphan counter goes into the run result, and by D-044 it decides whether anything may be deleted at all.
- **I-027** (2026-09-22, stage 1). GraphQL client: the cost of the next request is estimated from the **previous** response of the same shop (before the first response — 50 points), the wait inside one request does not exceed 30 seconds, five attempts. Waiting longer is the queue's job, where the delay is visible and cancellable. `MAX_COST_EXCEEDED` and `ACCESS_DENIED` are not retried at all: a retry would send exactly the same thing.
- **I-028** (2026-09-22, stage 1, found on a live export). "No tags" is `NULL`, not an empty string, on both sides: GraphQL sends `tags: []`, the webhook body — `tags: ""`, and both turn into `NULL`. Otherwise every future "products without tags" filter would check two spellings of one fact. The converter `tags_to_string` is used for the webhook body too — there used to be `identity`, which passed an empty string through as is.
- **I-029** (2026-09-22, stage 1, step 6). The lock `sbe:lock:sync:<shop_id>` lives **30 seconds and is renewed every 10** (`startLockHeartbeat`) while the process is alive. A short TTL — so that a crashed worker releases the shop in half a minute, not holding it as long as an export can theoretically last. Losing the lock (the renewal found a foreign owner) is `LockLostError`, and the run checks `assertHeld()` **before each write batch and before deletion**: two runs deleting each other's products are exactly what the lock exists to prevent.
- **I-030** (2026-09-22, stage 1, step 6; the rationale corrected by Rostislav per the BullMQ documentation). The sync worker has `lockDuration: 120_000`.
  **The wrong rationale that stood here:** "a long job would be declared stalled". That is not so. An ordinary (non-sandboxed) worker **renews the job lock itself while the processor is working**: "the worker needs to periodically notify BullMQ that it is still working on the job". The duration of the work alone does not lead to a stall.
  **How it really is.** A job is considered stalled only if the worker **failed** to renew the lock: the process died, or the event loop was blocked for longer than `lockDuration` ("if the CPU is very busy … the worker may not have time to renew the lock"). The consequence — "moved back to the waiting status and will be processed again by another worker", that is, **double processing**.
  Therefore: `lockDuration: 120_000` stays as a reserve for a rare long synchronous pause, but the main thing is not it but two consequences — the sync worker has a `stalled` event handler with a log entry of level **error** (double processing must be visible, not deduced after the fact from the journal), and the parsing with the write **yield control to the event loop**: reading the stream and writing to MariaDB are real I/O, plus an explicit `setImmediate` between batches, so that this does not rest on chance. The documentation says it directly: "it is very important to make sure the workers return the control to NodeJS event loop often enough".
  Measuring whether parsing blocks the event loop on 10,000 products is a stage 4 task (recorded in PLAN).
  Sources: https://docs.bullmq.io/guide/workers/stalled-jobs , https://docs.bullmq.io/guide/workers
- **I-031** (2026-09-22, stage 1, step 6). Waiting for an export — two mechanisms in one loop: a signal key in Redis (`sbe:sync:finished:<shop_id>`, TTL 15 minutes), set by the `bulk_operations/finish` handler, checked every 250 ms; API polling — exactly once per 5 seconds, without a growing interval. The signal only shortens the wait and is never taken as a fact: the webhook body has neither a file link nor counters (S-23), so the status is still read from the API. If the signal came and nobody is waiting (the worker was restarted), it simply expires.
- **I-032** (2026-09-22, stage 1, step 6). Resumption: `sync_state.full_sync` stores `operationId` **and** `runStartedAt`. On resumption both are taken, and `runStartedAt` **is not updated**. Otherwise everything that managed to be written before the crash would turn out "older than the run start" and fall under deletion as vanished from Shopify.
- **I-033** (2026-09-22, stage 1, step 6). If the shop is busy with another run, the job is **postponed by 60 seconds** (`moveToDelayed` + `DelayedError`), not failed: waiting in place would hold a worker slot for minutes, and a failure would eat the retry budget. The same technique as `shop-guard`.
- **I-034** (2026-09-22, stage 1, step 6). For a failed run `sync_state` records the **fact** that a partial file exists (`partialDataAvailable`), its `objectCount` and `fileSize`, but **not `partialDataUrl` itself**: it is a signed link, that is, almost a credential, and lives a week. What is useful in a post-mortem is how much managed to be collected, not how to download it.
- **I-035** (2026-09-22, stage 1, step 6). The reason for an incomplete run is distinguished in the log and in `sync_state`: **`file_short`** (parsed less than Shopify put in the file, or there are orphan rows) and **`count_drift`** (the file is internally consistent, but the catalogue has a different size than `productsCount` says). The first is an export defect, the second is ordinary shop life. The distinction is needed not for the code — the behaviour by D-044 is the same — but so that the journal shows what exactly is going on. The question Q-020 grew out of it.
- **I-036** (2026-09-22, stage 1; the method chosen by Rostislav). One full sync per shop is ensured by **BullMQ deduplication in simple mode**: `add(..., {deduplication: {id: 'full_sync-<shopId>'}})`, **without our own job id**. While the job has not finished (`completed` or `failed`), repeated enqueues are ignored; after it finishes, the next one is enqueued normally. The version in the project is `bullmq` 6.3.8, the mechanism supports it.
  **Two rejected options, both mine.** (1) Own job id `full_sync:<shopId>`: BullMQ does not accept a colon in a custom id — it is its key separator in Redis, and `add` throws. A test caught it, not a live run. (2) `remove` before `add`: between the two operations a race window remains, and the whole technique relied on `remove` not touching an active job. Deduplication is one atomic operation and the standard mechanism for this task.
  The `deduplicated` event is listened to by a separate `QueueEvents` (it cannot be heard on the worker itself) and logged at debug level: "the shop asked for a sync and nothing happened" has exactly two explanations, and this is one of them.
  Noted for the future: deduplication has a `keepLastIfActive` mode, which instead of dropping enqueues **one** job right after the active one (no more than two per key). If it turns out that requests during a long run are lost for no good reason, switching is one line.
  Source: https://docs.bullmq.io/guide/jobs/deduplication
- **I-038** (2026-09-22, stage 1). The run state got a field `mirrorCurrent` next to `complete`. These are different statements: `complete` — "the run was entitled to delete", `mirrorCurrent` — "everything that was in the file is written, the mirror can be trusted". With `count_drift` the first is false, the second true, and Diagnostics shows the merchant the second.
- **I-039** (2026-09-22, stage 1, D-049). Tombstones are checked **in the mirror write layer** (`mirror.writeProduct` / `writeProducts`), not in each handler: one place for the webhook, the full export and the re-query. The rule has one exception. A write that has no `snapshotAt` (a webhook body) is always blocked by a tombstone. An authoritative read — a bulk export or a GraphQL product query — passes the moment its snapshot started: if the tombstone is **newer** than the snapshot, the read data is older than the deletion, and the product is skipped; if the tombstone is **older** than the snapshot, the product is visible in a read started after the "deletion" — with an irreversible deletion this means the tombstone itself was erroneous (most likely from a full sync), and the product is written and the tombstone removed.
  This also closes a race that was not visible without tombstones: an export is started at 10:00, the product is deleted at 10:05, the file is parsed at 10:10 and still contains the product. Before, it would have returned to the mirror and hung there until the next full sync; now it is skipped. A product deleted during an export will also upset the count — the run will go as `count_drift` without deletion (D-046), which is right for such a case.
- **I-040** (2026-09-22, stage 1, D-049). A tombstone is left by **any** deletion: both by webhook and by full sync (the product vanished from a full export). And even the deletion of an id that was not in the mirror: a product created and deleted between two syncs will also get its late `update`. Deleting the rows and writing the tombstones — one transaction.
- **I-041** (2026-09-22, stage 1, D-049). Tombstones older than 7 days are deleted **in passing**, by one indexed `DELETE` inside each `deleteProducts`, without a separate scheduler. A repeated delivery of the same deletion updates `deleted_at` rather than failing.
- **I-042** (2026-09-22, stage 1, S-34). There are now three signs of truncation of a body, any triggers a re-query: `variant_gids` longer than `variants` (the most direct — catches truncation even where the mirror is still empty), the mirror has more variants than the body, and the body has exactly the observed limit of 100. None is documented — that is why there are three, not one.
- **I-043** (2026-09-22, stage 1, S-34, implemented in step 7). **A truncated body is not written at all**, even with `complete: false`: the product aggregates from it are wrong (experiment: 100 variants instead of 150, range 10…109 instead of 10…159). Only the re-query job, and only its response, complete and authoritative, is written to the mirror. A clarification to I-024: "a webhook body is written with `complete: false`" is about a body that does not look truncated.
- **I-044** (2026-09-22, stage 1, step 7). The ARCHITECTURE §7 rule "an old event is ignored" stands **in the mirror write layer** (`isOlderThanMirror` in `core/db/tenant.js`), not only in the webhook handler — and applies to all paths: webhook, full export, re-query. Found while designing the handlers: without it an export whose snapshot started before an edit but was written after the webhook of that edit would roll the product back to the old state until the next event. The comparison is strict ("older", not "not newer"), by the product's `updated_at` — it moves also on an edit of one variant (S-34). Equal seconds are applied, as written in ARCHITECTURE; the clarification is Q-021, and exactly this function will have to change.
  The comparison runs under `SELECT … FOR UPDATE`: a webhook and a re-query of the same product can write simultaneously from two workers.
  **A consequence that is easy to miss:** a product skipped by the export as stale is alive in Shopify — it is in the file. So the export still moves its `synced_at`; otherwise the end of the run would consider it vanished and delete it. Under test.
- **I-045** (2026-09-22, stage 1, step 7). The product topics are **not** in `TOPICS_NEEDING_SHOPIFY`, although that was planned at stage 0. Their handlers do not call the Admin API: the body is written from what Shopify sent, and in case of doubt a re-query **job** is enqueued. The token is needed by it, and it passes `requireUsableShop` itself in `workers/sync.js`. Deferring the webhooks themselves for a shop in `needs_reauth` would delay data that does not need the credentials.
- **I-046** (2026-09-22, stage 1, step 7, D-043). Re-query deduplication — the **`keepLastIfActive`** mode, not the simple one as for the full sync. The difference is in an already **running** job: it could have read the product a moment before the edit that caused the new request, and the simple mode would drop that request — the mirror would lag by one edit until reconciliation. With `keepLastIfActive` a request during execution turns into exactly one next job, and a request while a job is only waiting is dropped. At most two per product at once: one running, one waiting. "If an unexecuted job is already queued, a second one is not created" (D-043) is fulfilled literally. The deduplication id is `refetch-<shopId>-<productId>`.
- **I-047** (2026-09-22, stage 1, step 7). The re-query lives in the `sync` queue (job `product_refetch`) and **does not take** the shop lock: it touches one product, and which version wins is decided by the write layer per row. The price of the decision: the sync worker has one parallel job, and a re-query enqueued during a multi-minute full sync waits for its end. This does not break correctness — the re-query still writes fresh data — it only delays it. The number of parallel jobs is a stage 4 question, with numbers.
- **I-048** (2026-09-22, stage 1, step 7). A `sync` queue job for a shop that is no longer `active` **ends immediately**, before any API call. A job enqueued before the app was deleted can run after it; there is no token by then, and an attempt to get one would mark the deleted shop as `needs_reauth` — that is, as broken. The next activation starts a full sync anyway (D-047).
- **I-049** (2026-09-22, stage 1, step 7). A body that does not parse (not JSON, a deletion without an id, the mapper refused) ends the job through BullMQ `UnrecoverableError` — **on the first attempt**, without five retries: a retry will not make the body different. In `webhook_log` the delivery gets `failed`.
- **I-050** (2026-09-22, stage 1, step 7, D-045). The toggle is the key `options.sync.product_webhooks_paused` in the shop's database. The `config.isDevelopment` check stands in the handler; the toggle applies to all three product topics, each skip is a warn. The switch on the Diagnostics page is step 9.
- **I-051** (2026-09-22, stage 1, found by the first live sync). The `sync` queue processor passed the GraphQL client **a shop row from `sbe_core`**, where the domain is called `shop_domain`, while the client reads `shop.domain`. The request went to `https://undefined/admin/...`, and every job failed five times in a row with a bare `fetch failed`. My one-off scripts built `{id, domain}` themselves, the tests substituted clients that did not look at the shop — so the error survived to the live run. Fixed: the processor passes `ctx.shop`. Two tests added that build `ctx.shop` with the real `createTenantContext` from a row of the `sbe_core` form and check the domain at **every** API call; on the old code both fail — verified by restoring the old line. The first live sync was run by the same processor from a one-off script, because the running worker was on the code with the error.
- **I-052** (2026-09-22, stage 1). The GraphQL client refuses at once, with code `NO_SHOP_DOMAIN`, if the shop has no valid domain — this is a program error, and it must look like one, not like a network failure after five attempts. A refusal before getting a response (DNS, connection, TLS) is now retried with a delay, like 5xx, and the real cause (`ENOTFOUND`, `ECONNRESET`, the TLS code) goes into the error text — that is, into the job's `failedReason`.
- **I-053** (2026-09-22, stage 1). The logger keeps the error's `code` and `cause`. Node hides the cause of a network failure in `cause` under a generic `fetch failed`, and a log without it did not answer the question "what broke". `cause` goes through the same secret scrubbing as everything else, with a depth limit.
- **I-054** (2026-09-22, stage 1, D-050). `webhook_log.received_at` is set by the process (`new Date()`), not by the column default. Before, it was the MariaDB clock, while `processed_at` and the pruning boundary were the process clock: "how long a delivery was processed" and the pruning compared different clocks. **Replaced by I-069:** one clock remained, but now it is the MariaDB clock. `received_at` is written by web, while `processed_at` and the pruning are run by the worker — these are different processes, so all three are `NOW(3)`.
- **I-055** (2026-09-22, stage 1, D-050). `remote_event_at` is stored with microsecond precision (`DATETIME(6)`); the nanoseconds of the header are dropped by string parsing (`eventTimeFromHeader`), without `Date`, which would keep only milliseconds. The column is read through `CAST … AS CHAR` for the same reason: the driver would turn it into a `Date`. A header not of the form Shopify sends gives `null`, not an approximate time.
- **I-056** (2026-09-22, stage 1). In development the worker is run with **`npm run worker:dev`** (nodemon), not `npm run worker`. A worker without a restart twice stayed on old code during the stage: at the step 7 check and now, when the I-051 fix does not take effect in the running worker until a restart. `STATUS` and `TROUBLESHOOTING` (item 13) are updated.
- **I-057** (2026-09-23, stage 1; instruction of the Revizor, the `ctx.shop` part — by Rostislav's decision before step 8). Tests take the shop from one place — `tests/helpers/shop.js`. `shopRow()` is a `sbe_core.shops` row with all the columns of the real table; the helper does not accept a key the table does not have. `ctxShop()` is `ctx.shop` built by the real `createTenantContext`. There are no hand-built `{id, domain}` in tests any more — there were in four files (`sync-worker`, `bulk-export`, `graphql-client`, `extensions`); partial `sbe_core` rows are replaced in `sync-worker`, `token-lifecycle`, `product-webhooks`, `webhook-worker`.
  Four checks in `tests/shop-helper.test.js`: the helper's columns match the live table (a migration that added a column to `shops` fails the test until the helper learns of it); `shopRow({domain})` refuses — this is exactly the I-051 error; `ctxShop()` equals what `createTenantContext` builds; and a sources check — no test builds by hand an object with the keys `id` and `domain`, including the step 8 tests that do not exist yet. The check pattern was tried on six samples: it catches an object on one line, on several lines and with the keys in reverse order, and does not catch `shopRow({shop_domain})`, job data and a call record with a lone `domain`.
  **The transition immediately found a discrepancy:** the test "an ordinary reinstall is not a revival" checked `revived_at === undefined`. That is true for a stub where the column did not exist, and never for a database where it is `NULL`. Fixed to `null`.
  What remains for the time between stages 1 and 2: fake repositories, `fakeAuth` and the guard for GraphQL nodes — a task in STATUS.
- **I-058** (2026-09-23, stage 1, step 8, D-051). How reconciliation works — the `reconcile` job in the `sync` queue:
  1. no mark → full sync, nothing else;
  2. `productsCount` with the filter `updated_at:>'X'`, where X is the mark minus 15 minutes, in the form `YYYY-MM-DDTHH:MM:SSZ` (the filter was checked live in exactly this form, S-37);
  3. K not `EXACT` → full sync: "unknown how many" is safe to read as "many";
  4. K > 250 → full sync; K = 0 → nothing;
  5. otherwise **one** page with `first = K`: the requested cost — what must be free in the bucket — falls together with `first` (at K = 15 — 202 points instead of 442 by the S-37 formula). If something else changed between the count and the page, it is newer than what was read and waits for the next run: one page per run, the run budget is no more than 442 + 10 points.
  The page is written as the truth (`complete: true`, the snapshot moment is taken before the read — D-049 tombstones work as for the re-query). A product whose variants did not fit (`variants.pageInfo.hasNextPage`) is not written — it is put on a re-query (D-043), otherwise a full write would delete the variants that did not fit. The mark moves to the largest `updatedAt` on the page and never goes back. Before writing, the reconciliation record is re-read: a later mark set by a full sync on another worker is kept.
  Reconciliation does not take the shop lock, like the re-query (I-047): it writes a limited set of products, the write layer decides which version wins. A full sync running at the same time will not delete what was written: the write moves `synced_at` past the start of its run. **Replaced by I-068:** reconciliation takes the same lock as the full sync and is skipped when it is busy — a parallel run is excluded, not proven safe.
  The daily count (ARCHITECTURE §7) lives inside the same job: once per 24 hours by our clock the `productsCount` of the whole catalogue is compared with the number of products in the mirror; a discrepancy with `EXACT` → full sync. It is needed for what no `updated_at` will show: a product deleted in Shopify whose `products/delete` did not arrive. If the run has already enqueued a full sync, the count is postponed to the next one — the full sync will compare by itself.
  Everything about the run is in `sync_state.reconcile`: the mark and where it is from (`full_sync` / `reconcile`), `lastRunAt` (our clock), the outcome, K, written, sent to re-query, when the daily count was and with which numbers.
- **I-059** (2026-09-23, stage 1, step 8; a clarification of D-051 for the full sync). The mark left by the full sync I take not as "the largest `updatedAt` in the file" but as **the moment the bulk operation was created** (`createdAt` is Shopify time, D-050 is not affected). The reason is a long export. Product P1 is exported in the first minute, edited in the second; product P2 is edited in the third and exported in the fourth. The maximum over the file is the third minute, and the P1 edit of the second minute did not get into the file. With an export longer than the 15-minute reserve such an edit would end up below the mark forever, if its webhook is lost. Everything that changed before the operation was created is in the file with that change, so `createdAt` is a boundary without this hole. It is set only when the file is consistent with itself (`mirrorCurrent`), and only if it is later than the one already recorded.
  **Accepted by Rostislav 2026-09-23.** The 15-minute reserve is subtracted from this mark too: it is applied at the moment of reading (`reconcileSince`), the same for any source. For `createdAt` the reserve is not required — everything changed before that moment was read by the export, not by search, and the lag of the search index does not concern it. But it is not harmful either: at most 15 minutes of changes are re-read. Kept for uniformity.
- **I-060** (2026-09-23, stage 1, step 8). Two entries to reconciliation, as in ARCHITECTURE §7:
  - **once an hour** — the BullMQ scheduler (`upsertJobScheduler`, id `reconcile-tick`, `every: 3 600 000`). The worker registers it at every start; it is an upsert, so there is one schedule for any number of workers. The tick belongs to no shop: it enqueues `reconcile` for every active shop, and those pass the ordinary checks (needs_reauth postpones, an inactive one is skipped). The first tick comes right at registration — that is how it happened live (S-38).
  - **when the app is opened** — `/api/system/status` enqueues a reconciliation if the previous one was more than an hour ago. The hour is counted by our clock: `lastRunAt` is written by the worker, compared with the "now" of the web process (D-050). A failure to enqueue is written to the log and does not break the page — the hourly tick will arrive anyway.
  Reconciliations are deduplicated per shop (`reconcile-<id>`, simple mode): a tick and an app open in the same minute give one run. The log of the `deduplicated` event became common to all `sync` jobs — before, it called any duplicate a "full sync".
  **A worker restart does not give an extra tick** — checked in the BullMQ 6.3.8 source (`addJobScheduler-11.lua`): if the scheduler already exists and `every` did not change, the next run stays as it was (`nextMillis = prevMillis`). A tick is released at once only by the very first creation of the scheduler — that is how it was in S-38. For prod this means a deploy does not stage a wave of reconciliations across all shops.
- **I-061** (2026-09-23, stage 1; at Rostislav's request). **The actual cost of runs** — from the `extensions.cost` of every response, not by formula:
  - The GraphQL client accepts `onCost` and passes `{requested, actual, throttled}` into it for every response that has a cost, retries too. A throttled response executed nothing: it is counted separately and does not enter the totals. A broken callback is written to the log as warn and does not fail the request.
  - `createCostMeter()` wraps the client for the duration of one run. The full sync and the reconciliation get their own counter in the processor; everything the run asks Shopify goes through the wrapper.
  - The total — `{requested, actual, requests, throttled}` — goes into `sync_state.full_sync.cost` and `sync_state.reconcile.lastCost`. Plus into the history `sync_state.sync_runs`: the 20 latest runs of both kinds, newest first; there also the kind, time, outcome, duration and what started it.
  - The re-query is not counted: the full sync and reconciliation were asked for, while the re-query goes for every product and would clog the history. A resumed full sync counts only the requests of its attempt — the export start was in the previous one.
- **I-062** (2026-09-23, stage 1, step 9). The sync interface:
  - **`GET /api/system/sync`** (core) — the latest full sync with progress (`objectCount` from export polling), the one waiting in the queue, if any (by the deduplication key: it exists only for an unfinished job), the reconciliation, the D-046 notice (`deletionNotice`), the D-047 counter, the run history with cost, the mirror size.
  - **`POST /api/system/sync`** (core) — the button. Deduplication would have dropped a repeat anyway; the route says so: 202 — enqueued, 200 with `alreadyQueued` — it was already queued. Both routes without a ready shop answer `409 shop_not_ready`, like the rest of `/api`.
  - **The Diagnostics page** takes the sync from the core. The status is polled every 2 s, and only while the sync is in the queue or running. The button is inactive for that time.
  - The D-046 notice is made calm, without red and without orange. The extension summary no longer reads the obsolete `full_sync.state` and `last_reconcile_at`.
  - **The pause toggle (D-045)** — the `diagnostics` extension route. The extension is `dev_only` and is not loaded in prod, but outside dev the route itself also answers 404, writing nothing: a route that switches sync off must not rest on a single guard. The pause is set only by a literal `true`, everything else removes it — this is the safe side of an error. Every toggle is written as warn with the staff member id. While the pause stands, an orange banner "product sync is paused" hangs at the top of the page, and the toggle itself says that it switches sync off.
  **Fixes after the live check (S-40), per Rostislav's remarks:**
  - the message at the button follows the run: "queued" while it waits; empty while it runs (the progress line speaks); "finished: done" when it ended;
  - server time is shown with tenths of a second and the caption "server time";
  - Shopify time — in separate lines, in UTC and with the caption "Shopify time", never converted to the viewer's time zone: the export creation moment and the reconciliation mark;
  - the cost in the sync and reconciliation blocks — "requested 22 · actual 22 · 4 requests". I did not touch the run table.
- **I-063** (2026-09-23, stage 1, step 9; from S-40). The full sync record:
  - `startedAt` is taken at the very start of the run, before the export is created. So Duration now includes the creation request, about 0.8 s: 13:12:46.161 → 13:12:46.937. The next run of the same catalogue will show about 5 s instead of 4.2 — this is not a slowdown;
  - `finishedAt` and `durationMs` are taken from one clock read, so Finished − Started = Duration exactly; this is fixed by a test;
  - the export's `createdAt` is saved as a separate field `operationCreatedAt` — Shopify's clock, next to ours, but not instead of them (D-050).
- **I-064** (2026-09-23, stage 1; D-052, S-41). Failed jobs:
  - **BullMQ no longer cleans them:** `removeOnFail: false` for all queues. Its cleaning affects the whole list at once and admits no exceptions (S-41, item 2).
  - **We clean ourselves.** `cleanFailedJobs` in `core/queue.js` knows nothing about Shopify: it walks the list of failed jobs from old to new, stops at the first fresh job and spares what `keep(job)` says. The rule lives in `workers/maintenance.js`: a week, and the three mandatory topics are protected — a webhook job is named by its topic, the topic is also in its data. It is run with the hourly reconciliation tick. Its failure is written as warn and does not break the tick: the reconciliations are already enqueued.
  - **Diagnostics:**
    - the `failed` counter gets the time, name and reason of the last failure and the number of failures in 24 hours;
    - failed mandatory webhooks of any shop and any age — in a red block at the very top of the page, with the topic, shop, time, attempts and reason. How to handle them by hand — TROUBLESHOOTING item 20.
    The page is `dev_only`: in prod this signal will be needed in monitoring — recorded in IDEAS.
  - **Webhook journal:** `pruneWebhookLog` also spares failed rows of the three mandatory topics. The query is extracted into `webhookLogPruneQuery`, to be checked by its SQL rather than by deletion from the real `sbe_core`.
  - **Tests — `tests/maintenance.test.js`:**
    - the protection rule;
    - the `removeOnFail: false` guard;
    - cleaning on a stub — removes the week-old, keeps the fresh and all the protected, does not get stuck on protected ones at the start of the list;
    - a BullMQ characterization test — why its cleaning cannot be used;
    - an end-to-end test — a failed `shop/redact` in `failed`, survives someone else's failure and our cleaning, is visible in the list for the page;
    - the journal cleaning SQL.
    Tick and cleaning: `tests/reconcile.test.js`.
- **I-065** (2026-09-23, stage 1, step 10; found while preparing the reinstall check). `/api/system/status` decided whether an install was needed by the presence of a row, a database and `needs_reauth` — **it did not look at the shop status**. After the app is deleted the database is kept (ARCHITECTURE §9), the session layer builds the context, and a repeated open was considered ordinary: the shop stayed `uninstalled`, without a token, product webhooks were ignored (D-047), the full sync did not start. At stage 0 this path was not passed live: there the reinstall went after redact, when the database was already gone. Fixed: the install is called for any shop not in `active`. Test in `tests/sync-interface.test.js`: `uninstalled` with a kept database → install called; `active` → not called.
  **Confirmed live by the step 10 reinstall (S-42):** the shop returned to `active`, both entries — D-047 and I-060 — fired from a single open.
- **I-066** (2026-09-23, stage 1, step 10; implementation of D-053).
  - **Migration `core/003`:** `shops.first_installed_at DATETIME(3) NULL` after `currency` and the transfer into it of the former `installed_at`. Applied to the live `sbe_core`.
  - **`ensureShop`:** when a shop returns, `uninstalled_at` is no longer zeroed. A new row gets `first_installed_at` and `installed_at` from one `new Date()`.
  - **`installOrRefreshShop`:** on a transition to `active` from any other status `markShopActive` receives `installed_at: new Date()`. For an already active shop — for example when repairing `needs_reauth` — the date does not move. So for a new shop `installed_at` is a few seconds later than `first_installed_at`: the row is created at the start of the install, and becomes active after the token exchange and provisioning. `DATA_MODEL` describes it the same way.
  - **`workers/webhook.js`:** `reinstalledSinceUninstall(shop)` — the shop is `active` and `installed_at` is strictly later than `uninstalled_at`. If either date is missing — false: a skip happens only on positive proof of a reinstall. The skip path:
    - `compliance_action = 'shop_redact_skipped'` — 19 characters in `VARCHAR(32)`;
    - warn with both dates;
    - outcome `ignored` and a note `skipped: shop reinstalled at <ISO>` in `webhook_log.error` — the only text field of the journal;
    - the shop's database, token and journal are not touched.
    A handler can now return `{outcome, note}`, the processor passes `note` to `finishWebhook`. The journal pruning will not take such a row: it spares any row with `compliance_action` (D-041).
  - **Tests — 11 new, 421 in total, green on Windows and in `node:26-slim`:**
    - `webhook-worker`: four D-053 cases and the rule at the boundaries — equal dates, not `active`, no date;
    - `token-lifecycle`: reinstall, repair of an active shop, first install;
    - **`tests/install-dates.test.js`** — the real `ensureShop`, `markShopUninstalled`, `markShopActive` on a real MariaDB. They run on a temporary copy of the `sbe_core` schema in `sbe_t_994`, built by the real `core` migrations: the tests do not write into the live `sbe_core`, and the app user can create databases only by the mask `sbe\_t\_%` (D-022). On the old `ensureShop` two of the three tests of the file fail — "the reinstall cleared uninstalled_at" and no `first_installed_at`; verified.
    `fakeRepo` and `shopRow()` are brought to the new columns and rules.
  - **The new reinstall code has not yet passed through the real path:** the step 10 reinstall ran on old code, its outcome was fixed by hand (S-42). It will pass on the next uninstall and install ("Analysis rules", item 5).
  - **`DATA_MODEL`:** the install columns are described one by one, with whose clock each uses. Also added `revived_at` and `revived_count` from `core/002` (D-040) — they were not there.
- **I-067** (2026-09-23, stage 1, step 10; at Rostislav's instruction). **The webhook journal is pruned by the hourly tick.** Before this `pruneWebhookLog` existed, but nobody called it, and the journal grew without limit.
  - **The reconciliation tick**, after cleaning the failed jobs, calls `pruneWebhookLog(config, {now})`: deliveries older than 30 days are deleted (`WEBHOOK_LOG_KEPT_DAYS`). The exceptions live in the query `webhookLogPruneQuery` itself and did not change: rows with `compliance_action` (D-041, D-053) and failed deliveries of the three mandatory topics (D-052).
  - **Each cleaning has its own `try`:** the failure of one does not stop the other and does not break the tick. The reconciliations are already enqueued by that moment. A failure is written as warn, the deleted rows — as info with the number, if above zero. The total is in the tick job's result: `webhookLog: {removed}`, or `null` if the cleaning failed.
  - **Clock:** the threshold is counted from the processor's `now()` — the worker's clock — and compared with `received_at`, which is set by web (I-054). Both are our clocks (D-050). `pruneWebhookLog` accepts `now`, like `pruneFailedJobs`; before, the function took `Date.now()` itself.
  - **Volume.** Deletion is one `DELETE` by the index (`compliance_action`, `received_at`). Per run, one hour of a month-old journal falls under the threshold. Example: 10 deliveries per second across all shops are 10 × 3,600 = 36,000 rows per run; 10/s here is a conventional number, not a measurement. Right now the journal has 28 rows, the oldest from 2026-09-22 18:01 UTC. The first rows will go after 2026-10-22, until then the live run deletes 0. Split into batches — if stage 4 shows that such a `DELETE` holds locks noticeably long.
  - **Tests:**
    - `reconcile.test.js`: the tick calls the journal cleaning by our clock and returns the number; a failure of the failed-jobs cleaning does not stop the journal cleaning; a failure of the journal cleaning does not stop the jobs cleaning, and the tick completes. All tick runs in the tests go with stubs: a real cleaning would walk through the live `sbe_core`. On the code without the call, four tick tests fail — verified.
    - **`tests/webhook-log-prune.test.js`** — a real `DELETE` on a real MariaDB, on a temporary schema copy in `sbe_t_993`, as in I-066. Old ordinary rows go. What remains: `shop_redact`, `shop_redact_skipped`, failed `shop/redact` and `customers/redact`, a row exactly at the threshold and a fresh one. A repeat deletes 0. Until now the exceptions were checked only by the SQL text.
    424 tests in total, green on Windows and in `node:26-slim`.
  - **By the live path — the tick of 2026-09-23 14:55:37 UTC:** `{"outcome":"ticked","shops":1,"pruned":{…all 0…},"webhookLog":{"removed":0}}`. The journal cleaning was called from a real tick and worked. It deleted 0 rows, as expected: the oldest row is from 2026-09-22.
- **I-068** (2026-09-23, after stage 1 acceptance; Rostislav's decision). **Reconciliation runs under the shop lock — the same one as the full sync.** Before, the safety of a parallel run was proven (I-058, S-42); now it is excluded.
  - **`processSync`:** the full sync and the reconciliation pass through one `withLock` with renewal. With the lock busy the full sync, as before, is postponed by `DEFER_MS` (60 s). The reconciliation is **skipped** — `{outcome: 'skipped', reason: 'full_sync_running'}`, an info line in the log. Besides reconciliation, the lock is held only by the full sync: there are no two reconciliations of one shop in the queue (deduplication, I-060). And the full one reads the whole catalogue, so reconciliation has nothing to add.
  - **A skipped reconciliation writes nothing** — neither into the mirror nor into `sync_state.reconcile`. `lastRunAt` does not move: a skip does not count as a run, and the next tick or app open will enqueue a reconciliation as usual.
  - **`heartbeat.assertHeld()`** stands before the page write and before the write of `sync_state.reconcile`, as for the full sync: a reconciliation that lost the lock does not write.
  - **The other side:** a reconciliation holding the lock postpones the start of the full sync by 60 s. Reconciliation is short: 0.24 s in S-42; the worst case — one page plus the bucket wait 442 / 100 = 4.4 s. Against the 60 s postponement this is no more than 4.4 / 60 ≈ 7% delay to the full sync, and only when they coincided.
  - **The re-query** (`product_refetch`) is still without a lock (I-047) — there was no decision about it. If the same rule is needed for it, then with a postponement, not a skip. A re-query is enqueued when the webhook body is truncated. A full sync started before that edit does not contain it, and a skip would leave the product old until the nearest reconciliation — up to an hour.
  - **Tests — `reconcile.test.js`:**
    - with the lock busy the reconciliation is skipped: no request to Shopify, no write, no run record, the foreign lock is intact;
    - during the count and the page the lock is held, after the run it is released.
    On code without the lock both tests fail — verified. The reconciliation unit tests now run on a real Redis: a stub lock would prove only the stub. Without Redis they are skipped with an explanation. 426 tests in total, green on Windows and in `node:26-slim`.
  - **By the live path — the tick of 2026-09-23 14:55:37 UTC:** reconciliation 154, `hourly`, passed on this code — tick → queue → worker under the lock. Result `no_changes`, search from 13:43:26Z, 10 points, 1,486 ms; the token refresh is included. After the run the lock key `sbe:lock:sync:1` is released.
- **I-069** (2026-09-23, after stage 1 acceptance; implementation of Rostislav's rule in D-050). **Marks written by one process and compared by another are the MariaDB clock.** The pairs and what was done with each — the table in D-050.
  - **`pool.js`:**
    - every pool connection gets `SET time_zone = '+00:00'`, so `NOW(3)` is UTC, like the columns;
    - `readServerClock(config)` — `SELECT NOW(3)`, returns a Date.
  - **`core-repo.js`:**
    - `first_installed_at`, `installed_at`, `uninstalled_at`, `revived_at`, `webhook_log.received_at` and `processed_at` are written as `NOW(3)` right in the query;
    - instead of arbitrary fields `markShopActive` accepts `{newInstallation}` — the time is set by the repository itself, not by the caller;
    - the journal pruning boundary is `received_at < NOW(3) - INTERVAL ? DAY`, `pruneWebhookLog` no longer has the `now` parameter;
    - token: `saveShopToken` accepts terms (`expiresInMs`, `refreshTokenExpiresInMs`) and writes `NOW(3) + term`; `getShopToken` returns with the row `db_now` — the "now" of the same server.
  - **`auth.js`:**
    - `isFresh` and `refreshTokenUsable` compare with `row.db_now`, not with the process clock;
    - `persistSession` converts the library's absolute terms into durations. The library counts `expires` from the `Date.now()` of this same process, so the difference is a duration on one clock.
  - **`tenant.js`:**
    - the repositories have `clock.now()`;
    - without an explicit time `writeProduct`, `writeProducts` and `deleteProducts` take `synced_at` and `deleted_at` from the database clock, the tombstone pruning boundary — from there too. Explicit values remain for tests;
    - `dbNow` is renamed to `dbDateTime` and no longer knows "now". It only formats and requires a Date, so that a bare call cannot quietly take the process clock.
  - **`sync.js`:**
    - `runStartedAt`, `syncedAt`, the deletion decision mark, the re-query and reconciliation `snapshotAt`, `lastRunAt`, `countCheckedAt` — from the database clock;
    - "is it time" (`reconcileDue`, `countCheckDue`, `deletionNotice`) no longer has a default value and fails without a time. `queueReconcileIfDue` and `readSyncStatus` take the time from the database clock if it was not passed;
    - the tick calls the journal cleaning without its own time.
    The run durations and the shown `startedAt` / `finishedAt` of the full sync stayed on the process clock: they are not pairs.
  - **A pattern that is gone now:** "default value = `Date.now()`" in functions that decide by a time written by another process.
  - **Tests — 6 new, 432 in total, green on Windows and in `node:26-slim`:**
    - **On a real MariaDB:**
      - the install dates lie between two reads of the server's `NOW(3)`;
      - both dates of a new row are one `NOW(3)`;
      - a reinstall moves `installed_at` past `uninstalled_at`;
      - the token term is `NOW(3)` plus an hour, the row returns with `db_now`;
      - `synced_at` and `deleted_at` without an explicit time — between two reads of the database clock;
      - the journal pruning counts age from `NOW(3)`.
    - **On stubs**, where the database clock deliberately does not match the process clock:
      - token freshness is decided by `db_now` — the "database" is in 2020, the token has an hour left;
      - "has an hour passed" at app open — by the database clock;
      - the D-046 notice — by the database clock;
      - the token refresh passes terms to the repository, not dates.
    - **An end-to-end reconciliation test** with the process clock shifted by 15 s: `lastRunAt` comes from the database clock, not from that clock.
    The `ctx.repo` stubs got `clock`. `getShopToken` and `saveShopToken` in `fakeRepo` work by the same contract as the real ones: terms in, `db_now` out.
  - **By the live path.** The reconciliation at the 14:55:37 tick already ran on this code: `lastRunAt` 14:55:37.792Z is taken from the database clock, 10 ms after the worker started the job. The token path was converted later, and the tick still refreshed the token the old way — term until 15:55:38. The token row, read by the new `getShopToken`, already carried `db_now`: at 14:56:52 there were 58.8 minutes left before expiry.
    **The token path — the tick of 15:55:37 UTC, by the real path:** tick → reconciliation 158 → `getAccessToken` → freshness by `db_now` → refresh → `saveShopToken` with terms. Result:
    - `auth_state = ok`;
    - `expires_at` = 16:55:40.215Z, `updated_at` = 15:55:41.215Z — both from one `NOW(3)`, the difference exactly 3,599.000 s;
    - at 15:56:22 there were 59.3 minutes left before expiry;
    - reconciliation — `no_changes`, 10 points; journal cleaning — 0 rows.
- **I-070** (2026-09-23; decision of Rostislav). **The product re-fetch stays without a shop lock**, unlike reconciliation (I-068). Why this is safe next to a full sync:
  - **It writes one product**, through the same write layer as webhooks and export. A version older than the mirror's loses (`compareVersions`); a tombstone wins (`tombstoneVerdicts`).
  - **It deletes only what Shopify has confirmed about this very product.** Variants missing from its full response (`complete: true`), and the product itself if Shopify no longer knows it, get a tombstone. Deletion in Shopify is irreversible (S-33). The re-fetch never touches other products. (The wording of the decision said "deletes nothing"; this is more precise.)
  - **A full sync running at the same time will not delete what the re-fetch wrote:** the write moves `synced_at` past the start of its run, and both marks are MariaDB's clock (I-069).
  - **Its export will not bring back a product deleted by the re-fetch:** the tombstone is newer than the export snapshot, and a snapshot older than a tombstone loses (D-049).
  - **A lock would cost freshness.** The re-fetch is queued when a webhook body is truncated. If it were skipped while the lock is busy, the product would stay stale until the next reconciliation, up to an hour. If it were deferred, it would wait for the end of the full sync, minutes on a large catalogue.
  In dev this difference is not visible yet: the `sync` worker runs one job at a time (I-047), so a re-fetch during a full sync already waits its turn. They will run in parallel when there are several workers.
- **I-071** (2026-09-23, stage 2, step 0). Items 3-4 of the task about fakes; by decision of Rostislav, between stages 1 and 2. **Fakes in tests are checked against the real objects**, in `tests/helpers/fakes.js`.
  - **Repositories and auth: `asCoreRepo`, `asTenantRepo`, `asAuth`.** Every function of a fake, at any depth, must be a function at the same path of the real object:
    - of the `core-repo` module;
    - of `createRepositories(...)`, which is built without touching the database;
    - of `createAuth(...)`, built without touching Shopify or Redis.
    The rest of a fake (recorded calls, state for assertions) belongs to the test and is not checked. All fakes of `core-repo`, `ctx.repo` and auth are wrapped. `fakeRepo` from `helpers/env.js` is checked by a separate test: it cannot be wrapped, because the helper itself imports `env.js`.
  - **`fakeAuth` remembers `shopId`** in `getAccessToken`, `forceRefresh` and `markNeedsReauth`. New test: all auth calls of the GraphQL client carry the shop id from the request.
  - **GraphQL nodes built by hand: `asLiveNode(node, kind)`.** The keys of a node, at any depth and inside lists, must be a subset of the keys of the live export `tests/fixtures/products-bulk.jsonl`, merged over all lines.
    - Kinds: `product` and `variant` are export lines; `pageProduct` is a product from a page response or a re-fetch, that is, the export fields plus the `variants` connection.
    - There is no live page response among the samples, so the connection wrapper is taken from the text of the queries, and the test holds it to the text of `productsPageQuery` and `productWithVariantsQuery`.
    - Wrapped: the builders in `mapper`, `mirror-write`, `bulk-export`, `clock-skew`, the re-fetch node in `sync-worker`, and the page in the Shopify fake in `reconcile`.
  - **What was found:**
    - by names, all fakes already matched the real ones;
    - one node fake had an invented shape: the `mapper` test "the raw column keeps the node but not its variants" passed `variants` as a list, and Shopify does not send that shape. Rewritten to use a connection;
    - the literal guard found two unwrapped `ctx.repo` fakes in `webhook-worker` on its very first run; they had been missed in the inventory.
  - **Guard for the future: `tests/fakes.test.js`, 7 tests:**
    - the checks catch an invented method name and an invented field at any depth;
    - `fakeRepo` matches `core-repo`;
    - all lines of the live export pass;
    - the `variants` connection matches the queries;
    - no test passes `repo` or `auth` as a bare object literal. A new fake without a wrapper fails this test.
  Total 440 tests, green on Windows and in `node:26-slim`.
- **I-072** (2026-09-23, stage 2, step 1). Scouting the donor's UI library before the port, read only. What it refines in SOURCES 2:
  - **WordPress coupling points in the files to be ported:**
    - `table/lib/helper.js`: `Helper.ajax` goes to `ajaxurl` and takes the nonce from a hidden field of the page - 3 lines. Changes to `api.call`.
    - `table/table.js`: the line `botoscope_lang.no_data`; column positions are read and written through `Helper.ajax` (`botoscope_get_table_col_positions` / `botoscope_set_table_col_positions`). Changes to `GET/PUT /api/prefs/table-cols/:tableKey`.
    - `lib/sidebar.js`: the strings `close`, `loading`, `saved`; `set_content` loads ready HTML from the server (`botoscope_get_sidebar_html`) and saves the form through `botoscope_edit_row`.
    There is no jQuery or `wp.*` in these files. They have four interface strings: `close`, `loading`, `no_data`, `saved`.
  - **Sidebar.** `set_content` - HTML from the server - is not needed. As in the donor's `variations.js`, the variants table goes straight into `content_container`. The sidebar needs a `.transparent-window` element on the page (in the donor, `views/options.php`); it will be added to the frame.
  - **Escaping is a security requirement.** The cell inserts the value as HTML (`cell.js:142`, `innerHTML`), and the sidebar title goes straight into the template. A product title, vendor or SKU is merchant data, and a `<` in them would become markup. By SOURCES the table code is not changed, so everything that comes from the mirror is escaped on our side: in the products page `format_data` and in the sidebar title. The formatting functions in `products.js` will be kept separate from the DOM, and a Node test will check the escaping. *(Refined later: the table itself was fixed - D-055, item 4, and the second layer on our side is text nodes, not escaping, I-078.)*
  - **From `functions.js` stage 2 needs one `message`** - 5 calls in the sidebar - plus `growls.css`. The rest of the SOURCES list is ported when needed; `edit_table_cell` and `save_cell_to_db` come in stage 3.
  - **Not ported:**
    - `ae/image.js` - as in SOURCES;
    - `ae/ranger.js` - its import is commented out in the donor's `cell.js`, and it pulls in the deferred `lib/ranger.js`;
    - `popup-23.js` - the table and sidebar do not need it; I will port it when needed;
    - `perfect-scrollbar` - the table and sidebar do not use it; SOURCES 2.3 asked exactly to check this.
  - **The donor's contract with the server.** `reload_table_data` calls `botoscope_get_page_data {page_num, search, order_by, order}` and gets `{found_posts, posts}`, then `table.redraw(posts, true)` and `records-count`. In our case `set_page` of the products page goes to `GET /api/products?page=&perPage=&search=&orderBy=&order=` and gets `{total, rows}`. `reload_table_data` itself is not ported.
- **I-073** (2026-09-23, stage 2, step 2). **Port of the donor's UI library into `public/ui/`.** What was ported and where it departs from SOURCES - SOURCES 2.4.
  - **Security fix of D-055, item 4 - done.**
    - `table/cell.js`: `draw_content` writes the value through `textContent`. Through `innerHTML` only if the column declared `html: true`; the flag is taken from the column description in `draw()`.
    - `lib/sidebar.js`: the title is no longer put into the HTML template. After the template is parsed, it is set into the `h3` through `textContent`.
    - `table/header.js` - a consequence of the cell fix. The donor passed the header cell the string `<span class="data-table-hf-cell">...</span>`. After the fix it would be output as text, `querySelector('.data-table-hf-cell')` would return `null`, and the table would not be drawn at all: with the old `header.js`, 6 tests of 8 fail. Now the `span` is built as a node, and the column name is set as text.
    - Escaping on our side, in the products page `format_data` (I-072), stays as the second layer - step 5. *(Done differently: the second layer is text nodes, I-078; the wording of D-055, item 4, was corrected.)*
  - **Adapted places:**
    - `table/lib/helper.js`: `Helper.ajax(method, path, body, callback)` calls `api.get` / `post` / `put` / `del` from `public/app/api.js`. SOURCES says `api.call(action, data)`, but `api.js` has no such method - calls there go by path. The rest of `Helper` is the donor's.
    - `table/table.js`: the "no data" string is `t('common.no_data')`. Column positions are `GET` and `PUT /api/prefs/table-cols/:tableKey`, body `{positions: [column keys]}`, and `positions` is read from the `GET` response. The route is step 4; the contract is recorded here.
    - The cache of positions in `localStorage` was also removed there. Positions are stored on the server per staff member, and a local copy would, first, hide an unsaved reorder: the acceptance item "the reorder persists after reload" would pass from the cache. Second, it would be shared by all shops: they all have the same app address. A table without `constant_key` does not go to the server; if reading fails, the order stays at the default.
    - `lib/sidebar.js`: strings from `window.SBE.lang` (`common.close`, `common.loading`). `set_content` with the hooks `after_set` and `after_save` is not ported (I-072).
    - `lib/functions.js`: only `message`, the donor's code unchanged.
  - **CSS:**
    - `base.css` from `botoscope.css`: 2630 -> 1475 lines. 228 selectors removed:
      - WordPress - 42;
      - WooCommerce - 30;
      - jQuery plugins - 40;
      - libraries not ported (calendar23, popup-23, selectm-23) - 8;
      - Botoscope screens that we do not have - 108.
      The cleanup goes by selector: only foreign selectors leave a shared rule. Besides selectors, `@charset` and the Google Fonts import were removed. One `@media (max-width:768px)` block also went: it held only product gallery rules, and it became empty.
      *Corrected after a remark by Rostislav: this said "231 selectors removed, plus `@charset` and the import". 231 is all the entries of the script report: 228 selectors, two statements and an empty `@media` block. The two statements were counted twice, and the block was counted as a selector: 42 + 30 + 40 + 8 + 108 = 228.*
    - `mobile.css`: 22 selectors removed, 10 of them WordPress. `theme.css`: 2 rules removed - `#wpbody button` and `.botoscope-plugin-name`.
    - `table/table.css`: the sort arrow was drawn with the WordPress font `dashicons` (`\f140`), which is not present here. Replaced with `icon-down-dir` from fontello (`\e936`) - the same filled arrow.
    - Bootstrap is not taken. One rule from its reboot was added: `box-sizing: border-box` for all elements. Inputs and lists in `base.css` are `width: 100%` with padding and a border; without this rule they overflow the container. The classes `row`, `col-*`, `btn`, `form-control` are not needed by the donor's table, sidebar or products page.
    - The Nunito font is Q-028. Until Nunito is in place, `sans-serif` was added where there was no fallback font: otherwise the table rows would switch to a serif font.
  - **`.transparent-window`** was added to `views/layout.html`: without it the sidebar fails. The element has no styles, in the donor either.
  - **Found in the donor, not changing it** - it is TAKE, but step 5 needs to know:
    - `prepare_cols_positions` removes elements from the column list passed to it. The table must receive a fresh list.
    - A table without the `data-per-page` attribute fails in `redraw()` on `this.pagination_1.hide()`, and a header without `data.attributes` fails on `attributes.stop_col_move`. The page sets both; so does the variants table in the sidebar.
    - On every redraw the header attaches two mouse listeners per column to `document` and never removes them. Each listener is a single flag check, so speed will not suffer for a long time. Remove them together with Q-029, if we change the column.
    - The donor does not change or save column width - Q-029.
  - **Tests - 14 new, total 454, green on Windows and in `node:26-slim`.**
    - **`tests/ui-table.test.js`, 8 tests**, on the DOM stub `tests/helpers/fake-dom.js`.
      - The stub parses markup like a browser does in simple cases. A header that went through `innerHTML` or `DOMParser` would become an IMG element in it.
      - Checked by reverse experiment: with the donor's `innerHTML` in `cell.js` the cell test fails, with the title in the sidebar template the sidebar test fails, with the old `header.js` 6 of 8 fail.
      - Control test: the same string in a column with `html: true` becomes an IMG.
    - **`tests/ui-sources.test.js`, 6 tests** - a guard for the ported files:
      - the first line has `Origin`, and the donor's file exists;
      - code without comments has no admin-ajax, ajaxurl, nonce, plugin globals, jQuery, `wp.`;
      - CSS has no WordPress or WooCommerce admin rules and no Google Fonts;
      - all relative imports, `@import` and `url()` lead to existing files.
      Checked with planted violations - it catches all four.
  - **Scouting in the browser is not proof.** By "Rules of analysis", item 5, the proof is the live check D-056.
    - On the 404 page of the dev server, the table and sidebar were assembled from `/ui/...` with the string `<img src=x onerror=...>`. Instead of `alert` it has a counter, so a dialog does not stop the page.
    - In the table and sidebar - 0 IMG elements, counter 0, no request for an image.
    - In the control column with `html: true` an IMG appeared, `onerror` fired once, one request `GET /x` went out.
    - All modules, styles and the font were served with code 200, the sort arrow is visible.
- **I-074** (2026-09-23, stage 2, step 2, after acceptance). **Decisions D-057 - done.**
  - **Q-027, item 1:**
    - `ae/link.js` - the link label is text. HTML only with `html: true` on the link value, and this flag no longer becomes an attribute of the link. A label node, as in the donor, is appended as a node.
    - `ae/select.js` - list option labels are always text. The browser shows a list option as text, so markup in it is useless and the flag is not needed.
    - `Helper.create_html_select` - the same as `Select`. Found during the fix: it passed the option label to `create_element` as a string, that is, it would have broken the new rule from inside the library itself. It was not in D-057 - fixed on the same grounds as `Select`.
    - `ae/textarea.js` - the value is set through `.value`.
    - `message(text, type, duration, {html})` - text by default, HTML only with `{html: true}`. The notice title is constant strings from the code (`Notice`, `Warning`, `Error`); it is left as in the donor.
  - **The rule about `create_element`** - CLAUDE.md, section "Security", and SOURCES 2.4.
    - The guard checks `public/app/` and also the client code of extensions `ext/*/ui/`: that is our code too.
    - Only a string written in the code passes as the third argument of `create_element`: a quoted literal or a template without `${...}`. A translation `t(...)` as a string does not pass either - translation strings are set through `textContent`.
  - **Tests - 6 new:**
    - in `ui-table` - 4 tests: link, list options (`Select` and `create_html_select`), `textarea`, notice. Each has a control in the opposite direction. On the donor's code all four fail;
    - in `ui-sources` - 2 tests: a self-check of the call parser on six samples, and a check of our code. The call `create_element('span', {}, product.title)` planted in `public/app/home.js` was caught by the guard.
    - The DOM stub got closer to the browser: inputs have `value`, and writing `innerHTML` into a `textarea` gives text with character references expanded.
  - **Q-028, item 2:**
    - `npm pack @fontsource/nunito@5.3.0` was run in the scratchpad. The package was not installed into the project, `package.json` untouched. The SHA-1 of the archive `6369caf65492f89cf1c937fc5c153b44128fa527` matched the registry's `dist.shasum`.
    - In `public/ui/fonts/` - `nunito-latin-{300,400,600,700}-normal.woff2`: the weights that the plugin requested from Google (`wght@300;400;600;700`), latin only. All four start with the signature `wOF2`.
    - Next to them is `nunito-OFL.txt` - the license text from the package. This was not asked for, but OFL 1.1 requires that a copy of the font travel with the copyright and license (condition 2), and we put the font into the repository.
    - The `@font-face` rules in `base.css` are written after the package's own CSS: `font-display: swap` and the `unicode-range` for latin. Characters outside latin, for example Cyrillic in a product title, are shown in the fallback `sans-serif`.
    - Browser scouting: the table cell has the font `Nunito, sans-serif`, weight 400 came from `/ui/fonts/` with code 200, no requests to Google. The browser loads the other weights when they are needed.
    - Guard: `public/ui/fonts/` has only fontello and these five files, and the `.woff2` files are real.
  - **Q-029, item 3:**
    - PLAN, task 4: positions are saved, the API accepts widths too, changing width is in IDEAS.
    - The acceptance item about reordering is clarified: widths are not changed or checked in stage 2.
    - Changing width and removing the listeners that the header accumulates on `document` are in IDEAS.
- **I-075** (2026-09-23, stage 2, step 3). **`public/app/tabs.js` - the plugin's tabs without jQuery** (SOURCES 2.2, REWRITE).
  - **Markup and classes are the plugin's.** The container `.botoscope-tabs`, in it a `nav` with links `#id` and `.content-wrap` with `section` elements. The classes `tab-current` and `content-current` are the same, so `base.css` and `theme.css` style the tabs without changes.
  - **Behavior.** A link in `nav` that leads to one of the container's sections shows that section: its `li` gets `tab-current`, the section gets `content-current`, and the neighbors lose these classes.
  - **Event.** The container announces the switch with the event `tab_switched` with `detail: {id}`, as the plugin announced the open tab. In the donor this was done by `onclick` in the PHP template.
  - **API.** `initTabs(container)` returns `show(id)` for switching from code; `initAllTabs(root)` sets up all containers. A page that needs tabs will call them.
  - **Intentional differences from the plugin:**
    - neighbors lose only `tab-current` and `content-current`, while the plugin removed all their classes: `removeClass()` without arguments;
    - a link that is not to a section of this container works as a link, while the plugin cancelled any click in `nav`;
    - the section is looked up only among its own, while the plugin took any element of the page with that `id`;
    - the first tab and first section become current only if there is no current one. The plugin marked the first even when the markup had another one as current, and there were two current ones.
  - **The DOM stub became stricter** - by the lesson of I-071, a fake must not be more convenient than the real object.
    - `querySelectorAll` returns a NodeList look-alike, `children` an HTMLCollection look-alike: index, iteration, and for NodeList also `forEach`, but no array methods.
    - The reason was my own mistake in the first edition of `tabs.js`: `.some` on the result of `querySelectorAll`. The old stub returned an array, and the test would have passed while the browser would have failed. Checked by reverse experiment: with this mistake the strict stub fails all 6 tab tests.
    - The donor's table passes on the strict stub - it calls no array methods on DOM lists.
    - `matches` and `closest` were added.
  - **Tests - `tests/tabs.test.js`, 6 tests:** the initial tab, a tab marked in the markup, a click, a link to the outside, the event and `show()`, two groups of tabs on the page.
  - **Browser scouting, not proof.** With the donor's styles, the first section is visible before the click and the second after. The event arrived, the page address did not change.
- **I-076** (2026-09-23, stage 2; D-058, item 1). **Nunito latin-ext.**
  - From the same archive `@fontsource/nunito` 5.3.0 (SHA-1 `6369caf6...`), `nunito-latin-ext-{300,400,600,700}-normal.woff2` were taken, all with the signature `wOF2`.
  - In `base.css`, four `@font-face` rules with `unicode-range` from the package's CSS. The order is also as in the package: latin-ext before latin. The ranges overlap at U+0304, U+0308 and U+0329, and there the browser tries the last declared rule.
  - **Coverage checked by character codes:** Polish ą ę ł ś ż, Czech č ř š ů, Hungarian ő ű, Turkish ğ ş İ - all in U+0100-02BA from latin-ext; Turkish ı (U+0131) is already in latin.
  - **Browser scouting:** a string with such letters in a table row - `Nunito, sans-serif`. Both files loaded, latin-ext 400 and latin 400, both from our server with code 200.
  - Guard in `tests/ui-sources.test.js`: `public/ui/fonts/` has eight `.woff2`, all real.
- **I-077** (2026-09-23, stage 2, step 4). **Products table server:** `src/http/routes/api-products.js`, `api-prefs.js`, the list query in `tenant.js`, the page `/app/products`.
  - **`GET /api/products`** answers `{total, page, perPage, rows, columns}`.
    - Parameters: `page`, starting at 1, up to 100 000; `perPage` from 1 to 100, 50 by default; `search` up to 255 characters; `orderBy` - `title`, `updated_at` or `price`; `order` - `asc` or `desc`.
    - A missing parameter gets the default value. A present and invalid one gives 400 with a code (`invalid_page`, `invalid_per_page`, `invalid_search`, `invalid_sort`, `invalid_order`), not a silent replacement: an invalid request is a page error, and a default value would hide it. A repeated parameter, for example `page=1&page=2`, is also rejected.
    - The sort keys are a whitelist: `price` sorts by `price_min` (D-054), `updated_at` by `updated_at_remote`. On a tie, `id` decides, in the same direction, so a page boundary does not fall between two products with the same title or price.
    - The filter `products.list.query` receives the validated specification, and its result is validated again by the same rules. An extension can change the specification, but cannot put anything into SQL beyond the whitelists: such a specification is a 500 error with an `errorId`.
    - There are no field filters in the specification yet: stage 2 does not need them, they will come with the filter interface.
  - **Search - D-055, form C4 from S-44:** each word is a substring of the title; or the whole query is the beginning of the SKU of any variant (a subquery on `variants`). Three database calls, as in the measurement: count, page, variants of the page's products.
    - **LIKE escaping with the character `!`**, `ESCAPE '!'` is written in the query itself. Escaped are `%`, `_` and `!` itself. The backslash was not taken: the driver and the server's string literals each parse it in their own way, and three layers have no reason to agree on one character.
    - Case and diacritics do not matter: that is how the collation `utf8mb4_unicode_ci` compares.
  - **Rows** carry the mirror's keys: the registry field keys (`title`, `status`, `vendor`, `product_type`, `price`, `sku`) plus `id`, `variants_count`, `price_min`, `price_max`, `image_url`, `updated_at`. A column's key is also the key of its value in the row.
    - A product with one variant has the price and SKU of that variant. For a multi-variant product `price` and `sku` are `null`, and the row has a range and the number of variants.
    - Money is `DECIMAL` strings, as the driver returns them (`"80.0000"`). The page formats them.
    - `raw` from the mirror does not go into the response.
  - **Columns** are built by `productTableColumns`, and both routes rely on it.
    - Composition: preview, then the registry fields per PLAN - title, status, vendor, type, price, SKU; labels come from the registry. The preview is a display column, not a field: the core adds it, and its label comes from `languages/en.json`.
    - The result of the filter `products.table.columns` is validated: a column without a usable key or label, and a repeated key, are dropped with a warn.
    - `sortable` is decided by the sort whitelist, not by the column: only `title` and `price` are declared sortable. Sorting by date exists in the API, but there is no "date" column in the table; how to show it will be decided by step 5.
  - **`GET /api/products/:id/variants`** - the product (`id`, `title`, `variants_count`) and all its variants by `position`, `selected_options` parsed. An invalid `id` is 400, an unknown one 404.
  - **`GET/PUT /api/prefs/table-cols/:tableKey`** - the value `{positions, widths}` under `table-cols:<tableKey>` in `user_prefs`, for the staff member from `sub`.
    - Tables are a whitelist, currently one: `products`. An unknown table is 404.
    - `positions` - keys of the real columns of this table, including extension columns, without repeats, or `null` for the default order.
    - `widths` - column key -> percent from 1 to 100. Accepted and stored; in stage 2 nobody sets them (D-057).
    - PUT is merged with what is saved: a part missing from the body stays. Everything else is 400 `invalid_prefs`. A token without `sub` is 400 `no_user`.
  - **Page.**
    - `/app/products` is a shell, like the home page: rows come from step 5.
    - The menu item Products is in the core `nav.items`, priority 20.
    - **The UI library styles go through `extraStyles` of this page, not in `head.html`**, as the plan said. `base.css` restyles bare elements - `body`, links, inputs - and the home page and Diagnostics are not made for it. A page that stands on the library gets its styles; `head.html` is untouched.
  - **Tests - 16 new, total 482**, green on Windows and in `node:26-slim`.
    - `tests/api-products.test.js`, 11 tests, on a real MariaDB, database `sbe_t_992`. Rows are built by the real mapper and written by the real mirror writer. Checked:
      - pages;
      - row shape;
      - search: words, the beginning of the SKU of a second variant, "50%", `A_B`, `Wow!`, the middle of a SKU is not searched;
      - three sorts in both directions;
      - 400 refusals;
      - both filters;
      - variants;
      - 401 and 409 in the assembled app.
    - `tests/api-prefs.test.js`, 5 tests, database `sbe_t_991`:
      - saving and reading;
      - other users' settings are not visible;
      - merging of parts;
      - refusals;
      - an extension column.
    - **Reverse experiment.** Without escaping the escaping test fails; with `price_max` instead of `price_min` the sort test fails; with SKU anywhere instead of the beginning the SKU test fails. With one layout for everyone two prefs tests fail, without merging the merge test fails.
    - The test databases are now `sbe_t_991`...`sbe_t_999`; `sbe_t_990` is the synthetic mirror, its tests do not touch it (TROUBLESHOOTING item 19).
  - **The worker was stopped during the edit** (D-058):
    - stopped at 19:46:55 UTC, when no jobs were running;
    - started at 19:56:16 UTC in a new "SBE worker" window;
    - downtime - 9 min 21 s;
    - the tick of 19:55:37 waited in Redis and ran at startup, at 19:56:17: `ticked`, shops 1, journal cleanup 0. Reconciliation 167 - `no_changes`;
    - there were no webhooks in the queue in that time.
  - **Checked on the live web process:** `/api/products` without a token - 401; `/app/products` serves the shell with the library styles in the donor's order and with the Products item in the menu. It has not yet gone the real way, from a page in the admin, through the API - the page will work at step 5.
- **I-078** (2026-09-23, stage 2, step 5). **`public/app/products.js` - the products page** (REFERENCE: the donor's `app.js` and `variations.js`; the code is new).
  - **How it is built.** The first page of the list is requested before the table: the header is built from the columns of the response. After that, by the donor's pattern:
    - `set_page` -> `/api/products` with page +1: the donor's pagination counts from 0, the API from 1;
    - `data_is_mutated`: sorting reloads from the first page, a column reorder is `set_table_col_positions` -> prefs;
    - search - Enter or clearing the field.
    Only the response to the last request is drawn: a slow page will not land on top of a search started after it. A load error is a notice; the first load is text in place of the table: 401 - "session expired", 409 - "the shop is being prepared", anything else - "failed to load".
  - **The second layer of defense - text nodes instead of escaping** (D-055, item 4).
    - D-055 says that escaping in `format_data` stays as the second layer. But the cell writes a string through `textContent`, and it does not expand entities: an escaped string would be shown as is, and `Fish & Chips` would read `Fish &amp; Chips`. Literal escaping here is an output error.
    - So the page gives the cell no strings with merchant data at all. Each value goes as a ready text node through the cell callback (`textValue`) and stays text with any `cell.js` - even with the donor's `innerHTML`. That is the second layer: the defense does not depend on the first.
    - It also avoids a quirk of the donor: `cell.js` appends a space after every comma in a string, "A,B" -> "A, B". In SKUs and titles that would be a corruption of the view.
    - Checked by a test that puts the donor's `innerHTML` back into `cell.js`: the strings stay text. Reverse experiment: if the page gives the cell strings, exactly this test fails, while the ordinary one holds on the first layer. The layers are checked independently.
  - **Columns and values:**
    - **price** - `DECIMAL` strings without floating point: at least two digits after the point, no extra zeros further (`80.0000` -> `80.00`, `80.1250` -> `80.125`). There is no currency sign: the list response has no shop currency. For a multi-variant product it is a range, and if it consists of one value, that one value;
    - **variants button** - in the price cell, under the range: "3 variants" opens the sidebar. The SKU of a multi-variant product is a dash; all SKUs are in the sidebar;
    - **"Updated"** (D-059) - `Intl.DateTimeFormat` without explicit locale and time zone, that is, the browser's: date and time to minutes, no seconds;
    - **preview** - only an `https` address: `javascript:` or `data:` from the mirror will not become an image source. For `cdn.shopify.com`, `width=120` is added to the address, the CDN serves a reduced copy, and a page of 50 rows does not pull 50 full-size images. The image is lazy, `loading="lazy"`;
    - **status** - words from `languages/en.json`; an unfamiliar one as is;
    - **extension column** - the value from the row by its key, as text;
    - **widths** - for core columns percentages summing to 100, for extension columns 10% each, the table scrolls sideways;
    - **sort button** - on the current column it shows the current order, on the others `desc`, so that the first click sorts ascending: the donor's button switches what it shows.
  - **Variants sidebar** - `GET /api/products/:id/variants`, the donor's table inside the sidebar: no pagination (`data-per-page: -1`), no column reorder (`stop_col_move`), no prefs (empty `constant_key`). Columns: variant, SKU, price, compare-at. On a narrow screen (<= 768 px) the sidebar is full width, as in the donor.
  - **The "Updated" column on the server** - in the core `productTableColumns`, last, key `updated_at`: it is also the sort key and the row key. This is an edit of `src/` and `languages/`; the worker was stopped for it (D-058): from 20:06:32 to 20:06:57 UTC, about 25 s, no jobs were running.
  - **Tests - 11 new, total 493**, green on Windows and in `node:26-slim`. `tests/products-page.test.js` is the escaping test from the plan of step 6:
    - formatting: prices, date in three time zones, statuses, preview, request;
    - `<img onerror>`, `<script>`, `<svg onload>` and `<b>` in title, vendor, type, SKU and in the sidebar title come out as text;
    - the second layer;
    - sidebar;
    - the whole page: first load, search, sort, page 2, column reorder - each time with a check of the request.
    Checked by reverse experiment: strings instead of nodes, date always in UTC, page without +1 - each substitution fails its own test.
  - **The DOM stub** learned attribute selectors `[name]` and `[name="value"]`. A part of a selector it does not understand is now an error, not a skip: otherwise the selector would match wider than written and the test would pass for the wrong reason.
  - **Not yet checked the real way:** the page in the admin -> `/api/products` -> mirror. This is step 7 and the live check D-056 - Rostislav does them.
- **I-079** (2026-09-23, stage 2, step 7; D-060). **Currency next to the price and four fixes to the products page.**
  - **Currency.**
    - The query `shop { currencyCode }` is in `connectors/shopify/queries/shop.js`. The write is `setShopCurrency` in `core-repo.js`: only three capital letters, anything else is rejected.
    - One function `refreshShopCurrency` in `workers/sync.js`. It never crashes the caller: a failure is a warn, `null`, and prices are shown as a number, as before. It is called in three places:
      - at the start of `runFullSync`, through the client with cost accounting, so its point is part of the run's price;
      - in the daily count of reconciliation, next to `productsCount`;
      - in the `shop.installed` listener. Web passes the client to `registerSyncTriggers`, and the shop for the Admin API is built through `createTenantContext` - not a `sbe_core` row (I-051).
    - `ctx.shop.currency` - from the `sbe_core` row. The list response carries `currency` once, next to `total`.
    - The page writes the price through `Intl.NumberFormat` in the browser's locale. Decimal places: no fewer than customary for the currency, and no more than 4: the yen has no fractions, and a price from `DECIMAL(18,4)` is not rounded. Formats are cached per pair "locale + currency". A code unknown to Intl gives a number without a sign.
  - **Width.** The `body` of the products page has the class `sbe-page-products`. Its own `public/css/products.css`, last after the library styles, removes the 880 px limit on `.sbe-main`, padding 12 px. The home page and Diagnostics are untouched.
  - **Alignment.**
    - Title, status, vendor, type, SKU and date are left-aligned, price is right-aligned; the same in the variants sidebar. Preview is centered.
    - The rules apply from 769 px. The mobile card layout from `mobile.css`, which Rostislav accepted, is untouched.
    - To align a column together with the header and footer, the header and footer cells got the key of their column. In the donor the key `title` was on all of them: `header.js` and `footer.js`, one line in each, the deviation is recorded in Origin. Someone could have relied on this `title` key in the header - checked: nobody does. The rule `data-key="title"` in `mobile.css` works where the header is hidden.
  - **Price cell.** The price or range is in a `span` with `white-space: nowrap`, one line. Under it, for a multi-variant product, a badge "N variants": 12 px, the theme's light blue background, our class `.sbe-variants-badge`. The donor's earlier `.botoscope-select-variation` is 23 px, and it overlapped the price. There is no line break any more.
  - **Variants sidebar** - the table has `footer: 0`, this switch already exists in the donor's table. The header at the bottom no longer repeats.
  - **The worker was stopped from 20:30:15 to 20:32:44 UTC**, about 2.5 minutes.
    - No jobs were running.
    - The edit touched worker code (`workers/sync.js`), so the sync and reconciliation tests ran before the start: 98 of 98 in the affected files.
  - **The live way.** After the start, full sync 170 - queued by the same `enqueueFullSync` as the button, then queue and worker - read the currency: `shops.currency` is now `USD`. The run: 15 products, 20 variants, 6.1 s; cost 23 points for 5 requests against 22 for 4 in S-42.
  - **Tests - 8 new, total 501**, green on Windows and in `node:26-slim`:
    - price format: EUR, USD, JPY, de-DE with a non-breaking space, no currency, unknown code;
    - price cell: one line, badge, no `br`;
    - sidebar footer hidden;
    - keys of header and footer cells;
    - currency at the start of a full sync;
    - a failure to read the currency crashes nothing and writes nothing;
    - currency on install, by `ctx.shop.domain`;
    - the daily count asks for the currency, an hour without a count does not;
    - `currency` in the list response;
    - `setShopCurrency` on a real MariaDB, in a copy of `sbe_core`.
- **I-080** (2026-09-24, stage 2, step 7; D-061). **The admin language for price and date, footer only under a long list.** An edit only in `public/app/products.js`: nodemon does not see it, the worker was not stopped.
  - **Admin language.**
    - `adminLocale(config)` takes `shopify.config.locale` and passes it through `Intl.getCanonicalLocales`, so `en-us` becomes `en-US`.
    - Anything that is not a tag gives `undefined`, that is, the browser's language: `!!`, `en_US`, an empty string, a non-string, absence of App Bridge.
    - An invalid tag does not reach `Intl`: there it would throw `RangeError`, and the table would not be drawn at all.
    - The page reads the language once at start and passes it to the table rows, the variants sidebar and the date.
    - `priceText`, `formatVariant` and `openVariants` accept `{locale}`. The price format cache already distinguished the pair "locale + currency".
  - **Footer.**
    - `FOOTER_MIN_ROWS = 10`, `footerFor(n)`: the footer is visible only if there are more than 10 rows.
    - The donor's table reads the `data.footer` switch on every draw. The page sets it when creating the table and before each redraw with new rows.
    - The table code is untouched. There is one footer, not one per redraw.
  - **In passing:** the comment at `formatMoney` became outdated after D-060 - the list already carries the currency. Fixed.
  - **Tests - 4 new**, plus 2 guards S-49; total 507, green on Windows and in `node:26-slim`:
    - `adminLocale`: good tags, canonical form, invalid and missing ones;
    - price, range, variant and date in `de-DE` and `en-US`;
    - the page takes the language from `shopify.config.locale` and is drawn with an invalid tag;
    - footer: 1 row - none, 11 - present, 10 - none again, one footer.
  - **Reverse experiment in place** (TROUBLESHOOTING item 23). The tests caught each of the five substitutions:
    - the footer does not update on list reload;
    - the page does not ask App Bridge;
    - the tag is not validated;
    - date without language;
    - variant without language.
- **I-081** (2026-09-24, D-063). **Rows per page: 10, 25, 50 or 100.**
  - **Prefs.**
    - The record `table-cols:<table>` got a third field `perPage`: one of `PER_PAGE_CHOICES` or `null`, that is, the table's own 50.
    - PUT is still merged with what is saved: reordering columns does not reset the choice.
    - Any other value is 400 `invalid_prefs`.
    - The key is still called `table-cols`, that is how it was born. The route and response are extended, not replaced: GET now always returns three fields.
  - **Page.**
    - It reads prefs first, because the first list request depends on `perPage`. Then the list.
    - The prefs are passed to the donor's table in `data.prefs`, and it does not ask for them a second time. This is a one-line departure in `table.js`, marked `//adapted` (SOURCES 2.4).
    - If prefs were not read - `null`, and everything stays at the default.
  - **Switch.**
    - A `select` in the search panel, where the plugin keeps its own (`base.css`, `> select`). The label "Rows per page" is from `languages/en.json`. Built from nodes, text through `textContent`.
    - On selection the table and both paginations count pages by the new number, a PUT `{perPage}` goes out, and the list loads from the first page.
    - If saving failed, the notice `per_page_save_failed` appears, but the list is redrawn anyway.
  - `PER_PAGE_OPTIONS` of the page and `PER_PAGE_CHOICES` of the server are the same list; a test holds them together.
  - **Tests - 4 new**, plus the prefs expectations updated: the response now has three fields.
    - Prefs API: `perPage` is stored, merged, reset, foreign values are 400.
    - Page: the saved choice goes into the first request and into the switch. A new choice is a PUT and a list from the first page. Pagination: 15 products at 10 - two pages, at 25 - one.
    - Table: `data.prefs` is taken without a request.
    - The page's list matches the server's list.
  - **Reverse experiment.** The tests caught all three substitutions: "paginations count the old way", "the table asks for prefs again", "the server accepts any number".
- **I-082** (2026-09-24, D-062, answer to Q-033). **A network failure during token refresh no longer sets `needs_reauth`.**
  - **`auth.js`.**
    - `refreshRefused(error)` is a refusal by Shopify: the library's `HttpResponseError` with 4xx, except 429 (S-51). Only then `needs_reauth`, with a reason like `refresh was rejected: HTTP 401 invalid_token`.
    - Everything else - network, timeout, 429, 5xx - is `TokenRefreshUnavailableError`. The flag is not touched, a warn `Token refresh failed and will be tried again` goes to the log. The reason holds the status or network code, with no bodies and no tokens.
    - Decrypting the refresh token is moved out of this fork. An undecryptable token is on our side: it fails the same way every time, and opening the app writes a new one. So `needs_reauth`, and Shopify is not called.
    - **A second path to a false flag**, found during the edit. A process that waited for the token lock saw a stale token after a failed refresh in another process and set `needs_reauth` itself ("another process finished refreshing but the token is still not usable"). Now it looks at `auth_state`: the flag is already set - `NeedsReauthError`, not set - `TokenRefreshUnavailableError`. Without this the rule would be cancelled on the first parallel call.
  - **`workers/sync.js`.**
    - `TokenRefreshUnavailableError` from any shop job - full sync, reconciliation, re-fetch - is caught in one place.
    - The job is delayed by `REFRESH_RETRY_MS`, 1 minute: `moveToDelayed` + `DelayedError`, as with the shop check; the attempt is not spent.
    - A refusal still fails the job, and the following ones are delayed by the shop check (D-033).
  - **Webhooks need no fix:** their handlers do not call the Admin API, `TOPICS_NEEDING_SHOPIFY` is empty.
  - **Tests - 7 new.**
    - Which error counts as a refusal.
    - 401 and 400 -> flag.
    - Network, 429, 503 -> no flag, lock released, the next attempt refreshes with the same refresh token.
    - A lock waiter follows the holder in both directions.
    - An undecryptable refresh token -> flag without a call to Shopify.
    - A job of any of the three kinds is delayed by a minute.
    - A refusal does not delay the job.
    - The Shopify fake in tests now throws the library's real error classes (`tests/helpers/env.js`, `refreshFailure`).
  - **Reverse experiment in `src/`**, with the worker stopped. The tests caught all six substitutions:
    - any error counts as a refusal;
    - the lock waiter sets the flag, as before;
    - 429 counts as a refusal;
    - an undecryptable token counts as a temporary failure;
    - the job is not delayed;
    - the server accepts any number of rows.
  - **Found in passing.** The first run of the delay test queued a full sync job of the test shop 77 into the live `sync` queue: job 188, I removed it. Tests share Redis and queue names with the app. Now `processorWith` replaces the full sync queueing by default. The risk itself is wider - that is Q-034.
  - **The worker was stopped twice:**
    - 13:32:48-13:38:18 UTC - edit and tests;
    - 13:46:00-13:47:35 - reverse experiment in `src/`. The first start at 13:46:40 hung: the console window went into selection mode (TROUBLESHOOTING item 25). The start was cancelled and repeated.
  - **Not checked the real way:** a live network failure during token refresh was not reproduced. The check will happen at the first such failure, for example if the machine sleeps during a token refresh (item 24).
- **I-083** (2026-09-24, remarks of Rostislav on D-063). **Pagination buttons are clickable as a whole; the panel above the table: search on the left, rows per page and pagination on the right.**
  - **The cause of "only the digit is clickable" is not in the pagination:** the button's link has its full area.
    - The donor's search panel is `float: left`, width 100%, `position: relative`.
    - The box of the upper pagination next to it collapsed to zero width at the right edge, and the buttons moved left under the panel.
    - The panel is positioned, so it lies on top and takes the clicks.
    - Measured on the stand at window width 1500 px: a click on the center, the top, the left and right edge of "2" lands on the panel, and on the link only the bottom strip of 3 px.
    - The stand is `harness/server.mjs` in the scratchpad: it serves the project's `public/` and a fake API.
  - **The donor has the same.**
    - The order in `#botoscope-products-w` is [panel, pagination, table]: `wrapper.prepend(search_container)` in `exts/products/assets/js/app.js`, line 383, runs after `new Table`.
    - The donor's rule `#botoscope-products-w > .data-table-pagination:first-child { float: right }` does not fire with this order.
    - On the stand with this order and `id`, clicks land on the panel in the same way. I did not run the plugin's page itself.
    - A workaround for the plugin was checked on the stand: `position: relative; z-index: 1` on `.data-table-pagination`, without `bottom: -30px`. Clicks land on the buttons, and the list next to it stays accessible.
  - **Fix.**
    - `pagination.css`: `position: relative; z-index: 1`, the donor's `left: 0; bottom: -30px` removed (SOURCES 2.4).
    - The panel on the products page is its own flex row (`products.css`): search on the left, the right group `sbe-toolbar-end` - label, switch and the upper pagination last.
    - The donor's pagination returns its box to its wrapper on every draw. So its wrapper became the right group: `pagination_1.wrapper`, `append = true`. If there is one page, the empty box is hidden through `:empty`.
    - The label does not wrap: `white-space: nowrap`, `flex: 0 0 auto`. The search field stretches to the row height, as before.
    - On a phone `mobile.css` puts the panel in a column, and the field has `flex-basis` reset: otherwise it becomes a height, on the stand 366 px.
  - **Measured on the stand after the fix:**
    - 1500 px: search - 12-660, group - 1107-1488, at the right edge, pagination last. A click on the center and on the corners of "2" and "➡" lands on the link. The label is 21 px, one line;
    - 100 rows: the group is at the right edge, no pagination;
    - 1000 px: everything in one row, no horizontal scroll;
    - 375 px: a column, no horizontal scroll.
  - **Tests - 2:** the panel structure through redraws (two pages -> one -> two) and the pagination CSS rule. Reverse experiment: all 4 substitutions caught.
  - **The stand is scouting, not proof.** Live - in Rostislav's admin.
- **I-084** (2026-09-24, D-064, items 1-2; step 0 of stage 3). **Tests get their own Redis prefix; 408 is a temporary failure.**
  - **Prefix.**
    - One variable `REDIS_PREFIX` instead of the two from Q-034 (`REDIS_KEY_PREFIX` and `REDIS_QUEUE_PREFIX`). Keys go under it as is, queues under the same, `<prefix>bull`. This way one prefix cannot be set while the other is forgotten.
    - By default - the former `sbe:` and `sbe:bull`: live keys and queues do not move anywhere.
    - Form: words separated by colons, a colon at the end. Otherwise `ConfigError` at startup.
    - Tests use `sbe-test:`, in `tests/helpers/env.js`. The key format in `redis-lock.test.js` is checked on a config without the test prefix: the format from DATA_MODEL is fixed for the app.
    - `.env.example`: `REDIS_PREFIX=` with an explanation. DATA_MODEL, section 3, too.
  - **408 Request Timeout** - added to 429 in `PASSING_4XX` (`auth.js`).
  - **Tests:** 2 new - the form and the default of the prefix; tests not on the app's prefix. Extended: 408 in parsing and among temporary failures; key format. Reverse experiment: all 4 substitutions caught.
  - **Live measurement.** The counters of the live queues before and after a full run on Windows and in `node:26-slim` are the same: `sync` - 36 completed and 1 failed, `webhook` - 40, `write` - 0. Under `sbe-test:` there are no keys after the runs: the tests clean up after themselves.
  - **Foreign jobs in the live queues.** `webhook` holds two completed ones from 2026-09-22: `shop/redact` for `shop.myshopify.com` and `app/uninstalled` for `never-installed-shop-xyz.myshopify.com`. By time and id these are manual checks of stage 0: `webhook trigger` from the CLI (STATUS, TROUBLESHOOTING item 5) and the scenario "deletion before the shop appears". The current tests have no such ids. Left in place - no harm.
  - **The worker was stopped 14:41:18-14:42:11 UTC.**
- **I-085** (2026-09-24, stage 3, step 1; D-048, D-064). **Change journal.**
  - **Migration `tenant/004_journal.sql`:** `batches.started_at`, `changes.replaced_by`, `changes.after_id` - all NULL; the index `idx_changes_field_status (entity, entity_id, field, status)`. Applied to the live database `sbe_t_1` through `npm run migrate` at 15:00:12 UTC; the tables there were empty.
  - **`src/core/changes/journal.js` - rules:**
    - `planEdit(active, {oldValue})` - what a new edit does to the active edits of the field.
      - A pending one exists -> replace it: the new one gets its `after_id` and its `old_value`, because Shopify still holds what was before the replaced one.
      - Only a sending one exists -> stand behind it.
      - Two sending or two pending ones -> `JournalInvariantError`.
    - `createInlineEdit(ctx, ...)` - an edit by the staff member `ctx.userId`: `inline_edit`, source `ui`.
    - `expectedValue(repo, change)` - follows the `after_id` chain. `applied` ahead -> its `new_value`. `failed`, `conflict` or `discarded` -> further back, to the `old_value` of the first. `pending` or `sending` -> `{ready: false, waitingFor}`. A loop or a broken chain -> `JournalInvariantError`.
  - **`src/core/db/tenant.js` - the database under the rules.**
    - `changes.createEdit` - one transaction: lock the product row in `products`, check the variant, read the field's active edits `FOR UPDATE`, insert the batch and the edit, close the replaced one (`discarded`, `replaced_by`) and recalculate its batch.
    - The lock of the product row is taken first. Without it, two edits of one field that has no row yet would meet in the index "gap", and two inserts would block each other. The product row also proves that the product is in the mirror; if not, `NotInMirrorError`.
    - Transitions only from allowed statuses:
      - `markSending` - from `pending`: the replaced edit will not go out after that;
      - `markApplied` - from `sending`;
      - `markFailed` and `markConflict` - from `pending` and `sending`;
      - `discard` ("take Shopify's value") - from `conflict` and `failed`.
      - The answer is `true` if the row moved.
    - `batches.start` - `running` and `started_at` on the database clock, on first pickup. A finished batch is not picked up again.
    - `batches.settle` - counters from the edits, and the status is `done`, `done_with_errors` or `cancelled` if there was nothing to send: the batch's only edit was replaced.
    - `changes.activeForField`, `activeForEntities` - the second one for overlay on top of the mirror; `byId`, `byIds`, `byBatch`.
    - The old `changes.activeFor` with the rule "no more than one active" is removed: nobody called it.
  - **The rule of D-064, item 6, read as general:** a pending edit is closed by any new one, by the same staff member too. Each edit has its own row and its own author (recorded in D-064).
  - **Found: the driver returns JSON columns already parsed.**
    - A JSON string comes as a plain string, a number as a number, an object as an object. `parseJsonColumn` parses a string once more: "10.00" becomes 10, "New title" becomes `null`.
    - Checked on the disposable database `sbe_t_989`.
    - The journal reads its JSON columns through `CAST(... AS CHAR)` and parses the text once (TROUBLESHOOTING item 26).
    - Elsewhere only objects and arrays pass through `parseJsonColumn` today - the error does not show there. Recorded in IDEAS.
  - **Tests - 12**, `tests/change-journal.test.js` on `sbe_t_995`:
    - schema `004`;
    - the rule without a database;
    - the first edit on the database clock and with an author;
    - replacement before sending: "replaced", batch `cancelled`, database preserved;
    - the example of D-064 (10 -> 12 -> 15 -> 18: 12 and 18 go out);
    - expected value for all outcomes of the first one - `applied`, `failed`, `conflict`, `discarded`;
    - a chain of three;
    - two edits at the same time, 5 times in a row;
    - refusal for something that is not in the mirror;
    - transitions;
    - batch;
    - overlay.
  - **Reverse experiment:** all 9 substitutions caught, including "without the product row lock" - it is caught by the concurrent edits test.
  - **The worker was stopped 14:57:05-15:00:20 UTC.** 534 tests, green on Windows and in `node:26-slim`.
  - **Later, I-086:** instead of the `CAST` workaround - one way to read JSON for the whole project. The batch status is derived from the edits by an explicit rule.
- **I-086** (2026-09-24, D-065). **One way to read JSON for the whole project; batch status from its edits.**
  - **JSON.**
    - `jsonStrings: true` in both connections - in the main pool (`pool.js`) and in the migration connection (`migrate.js`). Each JSON column comes as text.
    - `src/core/db/json.js`:
      - `readJson(text)` parses text once. Not text - `TypeError`, because that means the connection is without `jsonStrings`. Not JSON - `SyntaxError`, not a silent `null`;
      - `writeJson(value)` rejects `undefined`.
    - `parseJsonColumn` is deleted. All places moved to `readJson` / `writeJson`: `sync_state`, `options`, `user_prefs` and the journal in `tenant.js`, `selected_options` in `api-products.js`, enabled extensions in `migrate.js`, two tests. The `CAST` workaround in the journal is removed.
    - JSON columns are also written by the mapper (`raw`, `selected_options`) and the diagnostics extension (`detail`), through `JSON.stringify`: writing is unambiguous, the trouble was only in reading.
  - **Guard - `tests/json-columns.test.js`**, database `sbe_t_988`, the diagnostics table was added to it too.
    - For each of the 10 JSON columns, the values "10.00", "null", "true", a string with quotes and Unicode, an empty string, 12.5, 0, an object and an array go through writing and reading by the app's paths unchanged.
    - The list of columns is taken from the database itself, from the `json_valid` checks in `information_schema.CHECK_CONSTRAINTS`. A new JSON column without a round-trip check fails the test. `sbe_core` has no JSON columns - that is checked too.
    - Checked separately: both connections return JSON as text, enabled extensions are read as an array.
  - **Batch.** `settleBatch` explicitly: while there is `pending` or `sending` - not finished. Then `cancelled`, only if **all** edits are `discarded`; otherwise `done_with_errors` on failure or conflict, otherwise `done`. The old code gave the same result, but implicitly, and there was no test for a batch of several edits.
  - **Tests:** 5 in the JSON guard and 2 for the batch - of three edits one is replaced (both outcomes of the others); `cancelled` only when all are replaced. The old `parseJsonColumn` test in `migrate.test.js` is removed. Total 540, green on Windows and in `node:26-slim`.
  - **Reverse experiment.** All 7 substitutions caught:
    - the main pool without `jsonStrings`;
    - the migration connection without `jsonStrings`;
    - the error as it was - the old `parseJsonColumn` on driver parsing. It is caught by both the guard and the journal tests;
    - `readJson` accepts parsed values;
    - `writeJson` lets `undefined` through;
    - replacing an edit cancels the whole batch;
    - one `discarded` cancels the batch.
  - **Live read after the edit:** the reconciliation record of the live shop from `sync_state` came as an object.
  - **The worker was stopped 15:09:43-15:12:26 UTC.**
- **I-087** (2026-09-24, stage 3, step 2; D-064). **Edit API: `src/http/routes/api-changes.js`.**
  - **`POST /api/changes`**, body `{entity, entityId, field, oldValue, newValue}`. The path is ARCHITECTURE, section 8:
    1. Shape of the request. Otherwise 400 `invalid_request`.
    2. The row is in this shop's mirror. Otherwise 404 `not_found`.
       - The product of the edit is taken from the mirror (`variants.productIdOf`), not from the page.
       - The check runs before the filter: an extension is not asked about a row that does not exist. The journal checks again, under the product lock.
    3. The field is in the registry, of the same entity, editable and owned by the core. Otherwise 400 `invalid_field`. An extension field is not accepted even with `editable: true`: the connector has no `write` block for it (HOOKS, section 4).
    4. `oldValue` is the value the staff member saw. Only the shape is checked: a string for `string`, a decimal string with up to four digits for `money`, or `null`. The field rules are not applied to it: Shopify's compare-and-set will check against it.
    5. `newValue` - by the field rules (`core/fields/validate.js`). Otherwise 400 `invalid_value` with a one-word `reason`: `type`, `required`, `max_length`, `control_characters`, `decimals`, `min`, `max`.
    6. The filter `change.value` with `{entity, entityId, field, oldValue}`.
       - A refusal (`HookError`) is 422 `{error: 'refused', extension, message}`, the extension's text.
       - What the filter returned is validated again by the field rules. If it does not pass - 422 `{error: 'refused', extension: null, reason}` and a warning in the log.
    7. The journal (`createInlineEdit`), then the `write` job. Response 201 `{change, replaced, queued}`.
       - If the queue is unavailable, the edit stays in the journal, the error goes to the log, the response has `queued: false`. A batch without a job will be picked up by the write worker (step 3).
  - **Value validation** - `src/core/fields/validate.js`, the only place that reads the registry's `validation`.
    - `string` - one line. Spaces at the edges are trimmed. A control character - line break, tab, NUL - is a refusal. Length is counted in characters, not UTF-16 units.
    - `money` - a decimal string, not turned into a number.
      - Leading zeros are trimmed, trailing ones stay.
      - A minus is `min`, not `type`. `-0` is also `min`.
      - Up to 14 digits before the point (DECIMAL(18,4)).
      - After the point - no more than the shop currency has, by `Intl`: USD 2, JPY 0, KWD 3. Currency unknown - 2.
  - **The `write` job** - `src/workers/write.js`, only queueing for now:
    - name `write_batch`, data `{shopId, shopDomain, batchId}`;
    - deduplication `write-<shop>-<batch>` in simple mode, as with the full sync;
    - the worker is step 3.
  - **`GET /api/changes/status?ids=`** - up to 100 distinct positive ids, otherwise 400 `invalid_ids`. Ids that are not in this shop's journal are simply absent from the response.
  - **`POST /api/changes/:id/resolve`**, body `{action}`.
    - **`take_shopify`** - from `conflict` or `failed` to `discarded`. The batch is recalculated in the same transaction (`changes.discard`): a batch of one such edit is `cancelled` by the rule of D-065. From other statuses - 409 `not_resolvable`.
    - **`overwrite`** - only from `conflict` and only while the conflict is the last edit of its field.
      - The new edit goes the same path as any: registry, rules, `change.value`.
      - `old_value` is `remote_value_at_conflict`, the Shopify value that the conflict showed the staff member. `new_value` is what they wanted.
      - In the same transaction the conflict becomes `discarded`, `replaced_by` is the new edit. Its batch is recalculated.
      - If there is already a newer edit of the field after the conflict - 409 `superseded`: an old intention does not cancel a new one. A repeated press is 409 `not_resolvable`.
    - **How this looks in the journal:**
      - `discarded` with `replaced_by`, without `remote_value_at_conflict` - "replaced" (D-064);
      - `discarded` with `replaced_by` and with `remote_value_at_conflict` - a conflict overwritten by the edit from `replaced_by`;
      - `discarded` without `replaced_by` - Shopify's value was taken.
    - **A refinement to ARCHITECTURE, section 8.** There `old_value` on overwrite is "the current Shopify value". I take what the conflict showed:
      - web does not go to Shopify;
      - the mirror could already have received a value the staff member did not see.

      If Shopify has changed since then, the overwrite will get a new conflict - a safe outcome.
  - **Overlay in `/api/products` and in variants.**
    - A row has `edits`: for each field - its last edit while it is open (`pending`, `sending`, `conflict`, `failed`), in the same form as in the edit API.
      - An applied or closed edit is not shown, the row shows the mirror.
      - An old conflict that already has a newer edit after it is not shown either.
    - Conflicts and errors are included so that the badge with two actions survives a page reload (PLAN, task 4). Unsent values are task 5.
    - The price of a one-variant product is an edit of the variant. The row has `variant_id`, and `edits.price` holds the variant's edit. A multi-variant product has neither `variant_id` nor a price edit on the row: they are in the sidebar, each variant with its own `edits`.
    - `changes.activeForEntities` is replaced by `changes.latestForEntities`: the last edit of each field (`MAX(id)` by `(entity_id, field)`), then a filter by open statuses.
    - The mirror values in the row do not change. What to show on top is decided by the page by status (step 4).
  - **The shape of values in the journal is a contract for step 3.** `title` is a string, `price` is a decimal string. The worker writes `remote_value_at_conflict` in the same shape: a number there will be rejected by the overwrite API as an invalid `oldValue`.
  - **Response 201 returns the saved edit** - as `PUT /api/prefs` returns the saved layout. Error responses are only codes, reason words and the extension's text (D-037).
  - **Tests - 27 new**, total 567, green on Windows and in `node:26-slim`.
    - `tests/field-validate.test.js` - 9, no database.
    - `tests/api-changes.test.js` - 15, databases `sbe_t_987` and `sbe_t_986` (the second shop is a foreign one):
      - edit of title and price;
      - 400 and 404 refusals;
      - the filter: a 422 refusal with the extension's text, and a changed value;
      - unavailable queue;
      - replacement by another staff member's edit, and polling; polling on its own;
      - foreign journal;
      - `take_shopify`, `overwrite` and its refusals;
      - 401 without a token in the app;
      - the real queue under its own name and under `sbe-test:` - one job per batch.
    - `tests/api-products.test.js` - `variant_id`, `edits` in rows and in the sidebar.
    - `tests/change-journal.test.js` - `latestForEntities` instead of `activeForEntities`. Overwrite of a conflict at the journal level: foreign field, repeat, `superseded`.
  - **Reverse experiment:** all 27 substitutions caught (the script `mutate-api-changes.mjs` in the scratchpad).
  - **Live.**
    - The counters of the live queues before and after the runs are the same: `sync` - 38 completed and 1 failed, `webhook` - 40, `write` - 0. Under `sbe-test:` it is empty.
    - The step 2 queries were checked by scouting on the live `sbe_t_1`, read only. 15 rows; all 13 single-variant products have `variant_id`; the journal is empty.
    - The median of the list without overlay is 3.08 ms, with overlay 2.81 ms, 30 runs each. On an empty journal no difference is visible. 3 ms of the 150 ms target - 2%.
    - There is nothing to check the real way (button -> API) until step 4. I deliberately made no live edits: without the write worker (step 3) they would sit in the journal, and with it they would go to Shopify.
  - **The worker was stopped 15:39:21-15:41:02 UTC.**
- **I-088** (2026-09-24, D-066, items 1-2; S-53). **Way out of a failed edit; title limit.**
  - **`resolve` - four actions, each for its own status.**
    - `take_shopify` and `overwrite` - for `conflict`; `dismiss` and `retry` - for `failed`.
    - An action not for this status - 409 `not_resolvable`.
    - `take_shopify` no longer closes `failed`, as it did in I-087: an error now has its own two ways out.
  - **`dismiss`:** `failed` -> `discarded`, without `replaced_by`; the error text stays. The batch is recalculated in the same transaction.
  - **`retry`** - a new edit by the same path as any: registry, field rules, `change.value`.
    - `new_value` is the former one, `old_value` is what the mirror holds now (`mirror.fieldValue`). The price comes in the mirror's form: `10.5000`.
    - The failed edit in the same transaction -> `discarded`, `replaced_by` = the new one.
    - If there is already a newer edit of the field after the failed one - 409 `superseded`. The row is not in the mirror - 404.
    - Why the value from the mirror: the failed edit wrote nothing, and everything that has reached Shopify since then came into the mirror by webhook too. If the mirror lags, compare-and-set at send time will show a conflict - a safe outcome.
  - **Journal.**
    - `createEdit` accepts `resolves: {id, status}` - which edit to close and from which status.
    - `changes.discard(id, from)` closes only from the given status.
    - `resolves.status` or `from` outside `conflict` and `failed` - `TypeError`.
    - How this looks in the journal, an addition to I-087: `discarded` with `replaced_by` and with `error` - a failed edit, repeated by the edit from `replaced_by`; `discarded` without `replaced_by`, with `error` - dismissed.
  - **Title limit.**
    - The 2026-07 documentation does not name a limit, a probe on the dev shop gave 255 characters, counted in code points (S-53).
    - The registry already held `max_length: 255` and counted characters, so the API refuses before sending: 400 `invalid_value`, `max_length`.
    - The field description in `fields.json` now names the limit: the future MCP reads it too.
    - API test: 255 characters each of Latin, Cyrillic and emoji are accepted and stored whole, 256 each - 400.
  - **Tests:** +4 in `tests/api-changes.test.js` - `dismiss`, `retry`, `retry` refusals, title limit; the `take_shopify` test also checks the refusal for `failed`. +1 in `tests/change-journal.test.js` - repeat and dismiss at the journal level. Total 572, green on Windows and in `node:26-slim`.
  - **Reverse experiment:** 35 substitutions, all caught - the earlier ones from I-087 and new ones for the four actions, `resolves`, `discard` and the length count (the script `mutate-api-changes-2.mjs` in the scratchpad).
  - **Live:** the counters of the live queues before and after the runs are the same. After the S-53 probe they grew by its own jobs: `sync` - 40 completed, `webhook` - 44.
  - **The worker was stopped 16:02:56-16:05:42 UTC.**
- **I-089** (2026-09-24, stage 3, step 3; D-048, D-064, D-066, S-54). **Write worker.**
  - **Files:**
    - `src/workers/write.js` - the jobs `write_batch` and `write_sweep`, queueing, the sweeper schedule;
    - `src/connectors/shopify/writer.js` - the read for compare-and-set and the mutations;
    - `src/connectors/shopify/queries/writes.js` - their documents, built from `fields.map.json`;
    - registration in `src/worker.js`: the `write` queue, two jobs at a time, the sweeper schedule on every start (upsert).
  - **The batch job, in order** (header of `workers/write.js`):
    1. Shop guard, as in sync: `needs_reauth` - delay (D-033). The shop is not active - the batch's open edits -> `failed` "The shop is not active", job `ignored`: after a reinstall the old edits will not go out.
    2. The lock `lock:write:<shop_id>` with a heartbeat.
    3. The batch `running`, `started_at`. For each open edit - the expected value (D-064). An edit behind one that is not finished waits, the job returns after 2 s.
    4. D-048 in order: edit -> `sending`, then a read from Shopify (`nodes(ids:)`, only the edits' fields), then:
       - Shopify already has the new value -> `applied` without sending. This is also how an edit left in `sending` after a crash is resolved, if its mutation went through;
       - Shopify has the expected value -> send;
       - otherwise -> `conflict` with the Shopify value in the journal's form;
       - the product or variant is not in Shopify -> `failed` "The product/variant is no longer in Shopify".
    5. Mutations: `productUpdate` per product, `productVariantsBulkUpdate` for the variants of one product. The edit's status is written from the response. `userErrors` -> `failed` with Shopify's words: a message belongs to an edit by the path `field`, otherwise all of them get it.
    6. The mirror - from the mutation response (below).
    7. `change.applied` or `change.failed` (and on conflict - HOOKS, section 2) with the edit record; the batch is settled.
  - **A mutation is not repeated blindly** (D-048). The client has a new parameter `idempotent: false`:
    - what Shopify did not execute - throttling, 429, 401 before the token refresh - the client still repeats;
    - what it might have executed - no response, 5xx, 200 without data - it does not repeat, but throws `OutcomeUnknownError`.
    - The edit stays `sending`, the job attempt fails (`WriteOutcomeUnknownError`), BullMQ retries with a pause, and the next attempt resolves the edit by reading - all three outcomes are in the tests. When the attempts run out, the sweeper picks up the batch.
  - **Money - I-018 revised, as recorded in the plan.**
    - `number_to_money` sends the decimal string as is. A number is turned into a string without rounding to two digits.
    - The price in `fields.map.json` got `to_journal: money_to_decimal`: what is read from Shopify goes into the journal as a string. The mirror, as before, holds a number (I-018).
    - Compare-and-set compares with `sameFieldValue` from `validate.js`: money by decimal value (`100.0000` = `100.00` = `100`), without float; text in one Unicode form (NFC).
  - **Deviation from plan 1: the mirror is written from the mutation response by an authoritative read, not by "a narrow method that writes one field".**
    - The mutation response requests the product with the same selection as the D-043 re-fetch: product fields and the first 250 variants. `mirror.writeProduct` writes it with `snapshotAt` taken before the mutation.
    - This way all the rules of the mirror's only writer apply to the response - tombstones, versions, recalculation of `price_min` and `price_max`, completeness of variants - and the mirror gets no second write path with its own rules.
    - A product that has more variants than the response holds is written without deleting variants and is queued for a re-fetch (D-043).
    - Cost: about 50 requested points per mutation (S-54). 50 points at a refill of 100/s = 0.5 s of refill per edit; with an edit every 5 s - 10% of the budget.
  - **Deviation from plan 2: a busy lock is a 2 s delay, not 60 s (I-013, I-033 are about sync).**
    - The batch job took 1257, 722 and 211 ms (S-54); 2 s is 1.6 times the longest.
    - A minute is 48 of the longest. A second edit of another product of the same shop would wait for it in vain: two jobs run at the same time, and the second almost always finds the lock busy.
    - An edit waiting for the previous one on the same field - also 2 s.
  - **The sweeper of forgotten edits (D-066, item 3).**
    - The job `write_sweep` once a minute - a BullMQ scheduler in the `write` queue, like the hourly reconciliation tick.
    - For each active shop: batches `pending` and `running` older than a minute by the database clock (`batches.forgotten`, D-050) that have no unfinished job. Unfinished - by the deduplication key and the job state.
    - Such batches are queued again. No more than 500 per shop at a time.
    - On the live shop a tick takes 6-9 ms (S-54).
    - Cost with many shops - one query to `batches` per shop per minute. There is no index on `status` there - in IDEAS, to be decided with stage 4 numbers.
  - **Tests - 37 new**, total 609, green on Windows and in `node:26-slim`.
    - `tests/writer.test.js` - 10: 2026-07 documents; reading in one query; a deleted node; grouping of mutations; exact prices; a Shopify refusal parsed per edit; an unclear response; request errors.
    - `tests/write-worker.test.js` - 20, database `sbe_t_985`, real Redis. Shopify is in memory, answers the writer's documents, the nodes are checked against a live response (I-071). Cases:
      - title and price with a mirror write;
      - re-fetch on an incomplete response;
      - conflict; an edit of another field is not a conflict; comparing `10.0000` with `10.00`;
      - the value is already in Shopify;
      - the D-064 example through the worker: 12 and 18 go out;
      - waiting behind the previous one; a replaced edit;
      - a Shopify refusal; an unclear response - three outcomes;
      - busy lock; `needs_reauth`; a token not refreshed now;
      - inactive shop; a deleted product;
      - a failing extension action;
      - the sweeper and its schedule.
    - Client +4, mapper +1, value comparison +2.
  - **Reverse experiment:** all 29 substitutions caught (the script `mutate-write.mjs` in the scratchpad).
  - **Live:**
    - The sweeper works on the live queue: ticks once a minute, `requeued: 0`.
    - Scouting through the real queue and worker on a test product (S-54): title, price and conflict came out as in the tests. The entry through the API was bypassed by a script, so this is not checked the real way from the button - that is step 4 and the live check of step 7.
  - **The counters of the live `write` queue now grow by themselves:** +1 completed job a minute from the sweeper. When comparing counters before and after tests, for `write` look at `failed` and `waiting`, not `completed`.
  - **The worker was stopped 16:26:57-16:28:42 UTC.**
- **I-090** (2026-09-24, stage 3, step 4; D-064, D-066, I-087, I-088). **Editing in the table.**
  - **Files:**
    - `public/app/changes.js` - new: what a cell edits, what it shows, words for API responses, polling;
    - `public/app/products.js` - cells and wiring;
    - `public/ui/lib/functions.js` - `edit_table_cell` and `save_cell_to_db` ported, on top of `api.js` (SOURCES, table of deviations);
    - `public/css/products.css`, `languages/en.json` (`changes.*`).
  - **The cell mechanics are the donor's, `cell.js` is untouched.**
    - `extra.editable` in the row; a click on the cell opens the donor's field; Enter - `set_value`, then `data_is_mutated('edit_cell')`; Escape - exit.
    - The field opens with the `value` of the cell object. The page's cells got this field: the title as shown, the price as a plain decimal `100.00`.
  - **What is editable:**
    - the title - in the product row;
    - the price - in the row of a one-variant product, if its variant is in the mirror (`variant_id`), and in the variants sidebar;
    - a price range is not editable: it belongs to several variants.

    The price of a one-variant product is now plain text in the cell, without a wrapper: the donor's field opens only on a click on the cell itself.
  - **Enter:**
    - the donor's cell writes the entered text into the table row; the page gives the row the mirror value back (`extra.mirror`) and sends what was entered as an edit;
    - if what was entered is what was visible - nothing is sent;
    - a price typed the local way - "12,50", "1 200.50" - is converted to "12.50". Anything else goes as typed, and the server will say what is wrong. **Replaced by I-091:** the price is read by the admin language, an ambiguous one is a refusal with an example (D-068, item 1);
    - `oldValue` is what the staff member saw (`extra.seen`): with an open edit, its value.
  - **Display.**
    - While an edit waits, is being sent or is written, the cell shows its value; for "replaced" - the value of the replacing one. For a conflict and an error - the mirror value.
    - After the value there is a round badge: waiting "...", sending "↻", written "✓", error "✕" (red), conflict "!" (orange), replaced "⇄".
    - The words are in the badge's `title`, from `changes.state.*`.
  - **Conflict and error.**
    - The badge opens a panel under the value. In it are words - for a conflict "Shopify has X. Your edit: Y.", for an error Shopify's words - and two `resolve` buttons (I-087, I-088).
    - The panel is part of the cell, and the row grows, because the table clips what sticks out of it (`overflow-y: hidden`). One panel is open at a time.
    - "Take Shopify's value" immediately shows the value from the conflict: the mirror may not have it yet. "Overwrite" and "Retry" are new edits, followed by polling.
  - **"Replaced" (D-064, item 3).** If an edit made here was closed by a newer one, the badge is "replaced" and the value is the new one's. The mark holds while the page is open, and after the new one has been written. The next own edit of this field removes it.
  - **Polling:**
    - `GET /api/changes/status` every 2 s while the tracked edits include `pending` or `sending`; 100 ids per request;
    - tracked are edits made here and open edits that came with the list: a reload in the middle of an edit shows it to the end. Behind a replaced edit - the replacing one;
    - three failures in a row - polling stops and says so once;
    - responses go onto rows by entity, id and field, and an old state does not land on top of a new one. An edit that someone closed through "take Shopify's value" is shown with Shopify's value.
  - **A redraw does not break an open editor.** While it is open, the table waits and checks every half second. The page's timers are marked `unref` where that exists (Node, tests): otherwise a failed test with an open editor hung the process. The reverse experiment found this.
  - **API responses - in words:**
    - the reason of a 400 - from `changes.reasons.*`;
    - an extension's refusal - in its own words;
    - 404 - "the product is gone";
    - 409 on resolving - "already resolved" or "there is a newer edit";
    - `queued: false` - "saved, will go to Shopify in a minute or two" (the sweeper).
  - **Merchant data is text.** The cell value is a text node. Conflict values and error words go through `textContent`. The badge and buttons are `createElement` and `setAttribute`; there is no data in `create_element`.
  - **Tests - 19 new**, total 628, green on Windows and in `node:26-slim`.
    - `tests/changes-page.test.js` - 10:
      - what a cell edits; what it shows and the state of the edit; "replaced";
      - a price typed the local way; words for API responses; requests;
      - polling: only waiting and sending, the end, behind the replacing one, 100 ids at a time, three failures;
      - how responses land on rows.
    - `tests/products-page.test.js` - 9, on the fake DOM and the donor's mechanics in full:
      - click -> field with the current value -> Enter -> request -> badge;
      - variant price and a price typed the local way; no change and Escape - no request; a range is not editable;
      - polling to the end; a refusal in words;
      - conflict and "take Shopify's value" - the Shopify value with markup is shown as text;
      - error and "retry"; "replaced";
      - an open editor is not broken by polling; sidebar.
    - The "replaced" test found a bug: the mark was lost when the new edit went to the end. Fixed before the commit.
  - **Reverse experiment:** all 21 substitutions caught (the script `mutate-ui-edit.mjs` in the scratchpad).
  - **Scouting on the stand in a real browser** (`scratchpad/harness`, fake `/api`):
    - the conflict panel - markup from Shopify is shown as text;
    - editing the price "12,5" -> "$12.50": waiting -> sending -> written;
    - an extension's refusal - in its words;
    - error -> "retry" -> written;
    - variant price in the sidebar.

    No screenshots were drawn - the window was hidden - so it was checked through the DOM. How it looks we will see in the live check of step 7.
  - **The worker was not stopped:** it does not see `public/` and `tests/`. An edit of `languages/en.json` restarted it at about 16:49 UTC (nodemon watches `languages/`), the queues were empty at that moment.
- **I-091** (2026-09-24, stage 3, step 5; D-064 item 3.4, D-068, D-069). **The "price 0" filter, the write pause, price by admin language, option names in the sidebar.**
  - **Files:**
    - `src/workers/write.js` - the pause: `WRITES_PAUSED_KEY = 'write.paused'`, `PAUSE_RETRY_MS` = 2 s; `createWriteProcessor` gets `sweepAfterMs` and `pauseRetryMs`, so the tests do not wait a minute;
    - `ext/diagnostics/index.js` - the second switch and the `change.value` filter. Both switches are built by one function, `addPauseSwitch`, and the D-045 switch was moved onto it with no change in behavior. Also `views/page.html`, `ui/app.js`, `languages/en.json` of the extension;
    - `public/app/changes.js` - parsing and showing the price: `parseMoneyInput`, `moneyEditorValue`, `moneyExamples`, `numberSeparators`, `currencyDigits`, `canonicalDecimal`, `sameMoney`. `normalizeMoneyInput` from I-090 was removed;
    - `public/app/products.js` - the price editor, saving a cell, `variantName`;
    - `languages/en.json` - `changes.errors.price_format`, `products.variant_option`.
  - **The write pause (D-064 item 3.4, D-069)** - like the webhook pause of D-045.
    - The `write.paused` key in the shop database `options`. It is set by a switch on the Diagnostics page through `POST /api/ext/diagnostics/write-pause`; only a literal `true` turns the pause on.
    - The check is in the route and in the worker, and only when `config.isDevelopment`. In production the key holds nothing, even if it gets into the database.
    - The worker looks at the pause after the shop check and before the lock. Nothing is read from Shopify, no lock is taken, the edit and the batch stay `pending`.
    - The job is delayed through `moveToDelayed` by 2 s - the same as for a busy lock. It stays in the queue with its dedup key, so the sweeper counts it as open and does not add a second one (D-069, item 1). After the pause is lifted the job goes out within 2 s at most.
    - In the log - a warn "Write held..." once per job, not every 2 s. The switch itself - a warn with the staff member, as in D-045.
    - On the page - a section "Pause writing to Shopify (development only)" and a banner at the top while the pause is on.
  - **The "price 0" filter (PLAN, acceptance).**
    - `change.value` in `ext/diagnostics` refuses a price of 0 in any spelling the API lets through: `0`, `0.00`, `-0`. The refusal is an error with the words "A price of 0 is not allowed (the Diagnostics extension's test rule, development only).".
    - The API answers 422 `{error: 'refused', extension: 'diagnostics', message}` (I-087), the page shows these words (I-090).
    - The name "0" and non-zero prices pass. The extension is `dev_only`: there is no such rule in production.
    - By the way: for a gift card with the issue currency Shopify requires a price of 0 (`LOCAL_CURRENCY_GIFT_CARD_PRICE_MUST_BE_ZERO`, S-52). In dev the test rule will not let such a price through. This is a property of the test rule.
  - **Price by admin language (D-068 item 1, D-069).**
    - **Separators** - from `Intl.NumberFormat` of the language `shopify.config.locale` (D-061). Latin digits (`numberingSystem: 'latn'`), grouping `useGrouping: 'always'`: es writes 1234 with no separator, but "1.234" is also its own form for it.
    - **What is accepted.** Only the form of the language: digits, a thousands separator where the language puts it, or nowhere, and one decimal separator. The thousands position is checked by formatting the integer part back through `BigInt`: "12,50" in en is not 1250 but a refusal; hi writes "12,34,567".
    - **Spaces and the apostrophe.** A space of any kind counts as a thousands separator for a language that groups with a space: fr - U+202F, pl and sv - U+00A0. The apostrophe is the de-CH separator, in ICU 78 it is U+0027.
    - **Refusal** - the message "The price could not be read. Type it like {0} or {1}." Two examples in the format of the language and with the number of digits of the currency:

      | language and currency | examples |
      |---|---|
      | en, USD | "1,234.56 or 1234.56" |
      | de, EUR | "1.234,56 or 1234,56" |
      | JPY | "1,234 or 1234" |
      | de, KWD | "1.234,567 or 1234,567" |

      Nothing is sent, the cell shows the mirror price.
    - **What the API decides.** An empty field and a minus go to the API: it will say "required" and "not below zero". Extra digits for the currency are also its refusal, with a reason.
    - **The editor** opens with the price in the format of the language, without thousands (`moneyEditorValue`): "1234,50" in de, "1500" for JPY. The number of decimals is that of the currency; more only if the price has them. All on strings, no float.
    - **"No change"** is compared by value (`sameMoney`): "100" when "100,00" is shown is not an edit. `oldValue` is still a decimal string from `extra.seen`.
    - **Found by a test and fixed.** After a refusal the cell showed what was typed.
      - The donor cell, after `data_is_mutated('edit_cell')`, draws the typed value itself, and the refusal and "no change" redrew the table before it did.
      - Now `saveCell` waits for the end of the Enter handler (`await null`), and the mirror value is drawn last.
      - With a server answer this did not happen: there the redraw comes after waiting for the network.
  - **Option names in the sidebar (D-068 item 3).** `variantName` builds the name from `selected_options`: "Denominations: $10", "Size: M / Color: Red". The template `products.variant_option` is "{0}: {1}", the parts are joined with " / ". Without options - the variant `title`. Output as a text node, like everything from the shop.
  - **Tests - 14 new, 642 in total**, green on Windows and in `node:26-slim`.
    - `write-worker` - 3:
      - **The pause in development.** The job is delayed by 2 s, Shopify is not read, the lock is not taken, one warn. After the pause is lifted - `applied`.
      - **Outside development** the key holds nothing.
      - **The D-069 test** on a real BullMQ queue and worker under the test prefix:
        - pause, edit, a hold three times longer than the sweeper age (500 ms instead of a minute);
        - a sweeper tick through the queue: `requeued` = 1 - only the control batch without a job; the held batch has the same job;
        - pause lifted: the edit is `applied` exactly once, one write to Shopify, the batch has one job from start to end.
    - `sync-interface`:
      - both switches: each sets only its own key, only on `true`, outside development they do not exist;
      - the filter - on all spellings of zero and on neighboring values.
    - `api-changes` - the extension loaded as in the app:
      - 422 with its words on `0` and `0.00`; `0.01` and the name "0" pass;
      - in production there is no extension, and 0 is an ordinary price.
    - `changes-page` - 7:
      - separators of en, de, fr and parsing in those languages;
      - examples for currencies with 2, 0 and 3 digits, and each example is accepted;
      - "1,234" with KWD - 1234 in en and 1.234 in de;
      - hi, de-CH, es;
      - the editor and reading back: 6 languages x 4 currencies x 6 prices;
      - comparison by value.
    - `products-page` - 3 new and 1 rewritten:
      - **de on the page.** The field opens with "100,00". "100" - no request, and the cell shows the price. "12.50" - a refusal with an example. "12,50" - an edit `12.50`.
      - **en.** "12,50" - a refusal, "1,234.50" - an edit.
      - The editor value by language and currency.
      - Option names with markup - as text.
  - **Reverse experiment:** server - 14 substitutions out of 14 caught (`mutate-step5-server.mjs`, with the worker stopped); page - 15 out of 15 (`mutate-step5-public.mjs`).
    - The first version of the D-069 test would have passed even without the short sweeper age: `requeued: 0` also came out because the batch was young.
    - A control batch was added. The substitution "the sweeper does not take the age given to it" is now caught.
  - **Recon on the harness in Chromium 152** (`scratchpad/harness`, a fake `/api`; the Diagnostics page - from its real template through the project's nunjucks):
    - separators and examples as in Node, fr has U+202F;
    - de: the editor opens with "101,00"; "101" - no request; "12.50" - the refusal "Type it like 1.234,56 or 1234,56."; "12,50" - an edit `12.50` with `oldValue` `101.00`, the "waiting" icon;
    - sidebar: "Denominations: $10" and "Size: M / Color: <b>Red</b>" - as text, the price editor - "10,00";
    - Diagnostics: both sections are visible. The write pause turns on its own banner and does not touch the webhook pause, turning it off removes it. No errors in the console.

    This is recon, not proof. By the real path - at the live check of step 7.
  - **The worker was stopped 18:06:34-18:13:39 UTC.** During that time - the edit of `src/workers/write.js`, `ext/`, `languages/`, the tests and the server reverse experiment. The live queue counters before and after match, no failed jobs.
- **I-092** (2026-09-24, stage 3, step 6; D-070, S-57). **Filling in the tests: acceptance of stage 3 in one process. A mutual lock of edits to different products was found and fixed.**
  - **Coverage check** - the plan of step 6 (STATUS) and PLAN, task 6, against the tests of steps 1-5:

    | what | covered by |
    |---|---|
    | journal: one active edit per field, replacing `pending`, the author rule | `change-journal` (I-085), `api-changes` (I-087) |
    | journal: transaction | exits from a conflict and errors - "in one transaction" (I-088); simultaneous edits of different products - **new test** |
    | worker: conflict, repeated edit before sending, `userErrors`, network, resuming `sending` by three paths, delays, hooks | `write-worker` (I-089, I-091) |
    | worker: throttle | client - `graphql-client`; together with the worker and the API - **new end-to-end test** |
    | worker: a stock change is not a conflict | there was only "an edit of another field"; stock - **new end-to-end test** |
    | API: registry, filter -> 422, foreign id; overlay on the list | `api-changes`, `api-products` |
    | page: edit, icons, polling, conflict, merchant data as text | `products-page`, `changes-page` |
    | PLAN acceptance as a whole, from the page to Shopify | there was none - **new end-to-end test** |
  - **New `tests/stage3-acceptance.test.js`**, database `sbe_t_984`. The whole path in one process, real links:
    - the page `public/app/products.js` on a DOM stub;
    - its `fetch` over HTTP to the real routes of the list, settings, edit and extensions;
    - the journal and the mirror in MariaDB;
    - the `write` queue in Redis under the test prefix;
    - a BullMQ worker with the write processor and two jobs at once, as live;
    - the real GraphQL client.

    Only Shopify is fake, under the client's `fetch`. The Diagnostics extension is loaded as in development; the pause is turned on by its route, as from the Diagnostics page.

    | test | what it checks |
    |---|---|
    | 1 | the name and price in the table, the variant price in the sidebar - in Shopify and in the mirror. In the sidebar - "Denominations: $10" |
    | 2 | conflict: pause -> edit -> the price changes "in the admin" -> pause lifted. The conflict icon, the words of the panel, Shopify kept the admin's value, nothing was sent |
    | 3 | stock "in the admin" (with a shifted `updatedAt`) - the price edit goes through |
    | 4 | two quick edits of one field - only the last value goes to Shopify; the first is `discarded` with `replaced_by` |
    | 5 | each edit in the journal has the old and new value and the author |
    | 6 | price 0 and 0.00 - a refusal in the words of the extension, nothing in the journal and in Shopify |
    | throttle | THROTTLED on a mutation: the client waits 450 ms - (50 - 10) points at 100/s, with margin - and retries within one job attempt: one read, one write |
    | lost answer | the mutation was executed, the answer did not come: the edit stays `sending`, the attempt fails, the next one reads Shopify and sets `applied` without writing again; attempts 2 |
  - **`tests/helpers/fake-shopify-writes.js`** - the fake Shopify for writes. Moved out of `write-worker.test.js`, and that file was switched to it: the same 23 tests are green.
    - Two entry points: `api.request` instead of the client and `fetchImpl` instead of `fetch`.
    - Added: `setStock`, `execute`, `throttledAnswer`, a variant option.
  - **Found by the end-to-end test - a mutual lock of edits to different products.** Edits of the name of product 101 and the price of product 102, made one after another, gave 500 "Deadlock found" in three runs out of three.
    - **Cause.** `changes.createEdit` ran in REPEATABLE READ. The product row was locked first - edits of one product line up in a queue. But then the locking read of the field's active edits through the index `(entity, entity_id, field, status)` also locked the gap of the index where such rows would be.
    - Edits of two different products that fell into one gap both held it and waited for each other's insert. In an almost empty journal that is any two edits.
    - The new journal test failed on the old code already in the first round, but with `ER_CHECKREAD`: on MariaDB since 11.6.2 a locking read of a row written after the transaction's snapshot is refused (S-57).
    - Live this would happen if two staff members - or one fast one - edit two cells almost at once.
  - **The fix:** the edit transaction - in READ COMMITTED (`EDIT_ISOLATION`, knex `isolationLevel`). READ COMMITTED does not lock gaps and reads what is committed. The rest holds:
    - the lock on the product row still lines up edits of one product in a queue;
    - rows read with `FOR UPDATE` are locked until the end of the transaction. So the check "the waiting edit is still `pending`" when replacing stays correct;
    - the old test of simultaneous edits of one field is green.
  - **By the way - the mirror write** is built the same way and under simultaneous writing drops one of the two: `ER_CHECKREAD` or a deadlock. That is stage 1 code and the choice of the transaction policy - Q-037.
  - **Tests - 9 new, 651 in total**, green on Windows and in `node:26-slim`. The end-to-end test - three runs in a row, 8 out of 8.
  - **Reverse experiment - 6 substitutions out of 6 caught** (`mutate-step6.mjs`):
    - the edit transaction back in REPEATABLE READ;
    - the edit is saved but not put in the queue;
    - no comparison before writing;
    - the client does not retry THROTTLED itself;
    - a lost answer taken as "written";
    - the waiting edit is not replaced by the next one.
  - **The first version of the throttle test missed this substitution.** With it the job failed with "unclear outcome", BullMQ retried it, and the retry after reading wrote the same price: the same result. Checks were added - one job attempt and one read before the write - and the substitution is caught.
  - **The worker was stopped 18:56:20-19:05:50 UTC** - the edit of `src/core/db/tenant.js` and the reverse experiment in `src/`. The live queue counters before and after match, no failed jobs.
- **I-093** (2026-09-24; D-072, item 2; S-58). **Check of the DB server at the start of web and worker.**
  - **`src/core/db/server-checks.js`** - `assertDatabaseServers(config, {log})`:
    - reads `@@log_bin` and `@@binlog_format` through a pool connection. A new connection takes the server's global values, and the app sets no session ones;
    - the binlog is on and the format is neither ROW nor MIXED - an error in the log and `DatabaseServerError`. `main()` of web and worker writes the stack to stderr and ends the process with code 1. The text names the server, the format found, error 1665, what to set and where to read - TROUBLESHOOTING item 30;
    - a server that did not answer within 10 s or refused the connection is also a refusal to start: a check that did not pass is not passed. **Changed by I-094 (D-073):** such a server is waited for - a new attempt every 10 s, each in the log, and the process does not start working. Code 1 - only for a wrong binlog;
    - all servers the process will use are checked. For now that is only `default`: other hosts are not yet opened by `pool.js` (D-023). When they appear, their keys are passed in `hostKeys`.
  - **The call** - first thing in `main()` of `src/server.js` and `src/worker.js`, right after the logger, before anything that serves requests or takes jobs.
  - **Checked live on dev.** Web was restarted by nodemon at 19:41:53 UTC, after the edit of `server.js` at 19:41:50, and answers on `/health`. The worker was started at 19:45:11 and works. The dev server has `log_bin` = 0.
  - **A side effect.** A process started while the database is down no longer waits for it silently, but exits with words after 10 s. Processes that are already running reconnect as before (TROUBLESHOOTING item 14). **Cancelled by I-094 (D-073):** under nodemon a worker that has exited does not come back by itself, so now the process waits for the database.
  - **Tests - 7**, `tests/db-server-checks.test.js`:
    - the verdict by settings;
    - STATEMENT stops the start and says so in the log;
    - ROW, MIXED and a disabled binlog - the start goes on, the log is quiet;
    - an unavailable server and a server silent longer than the deadline;
    - all servers are checked, the first bad one is named;
    - the real test server passes;
    - a guard: both entry points call the check after the logger and before `app.listen(` and `createWebhookWorker({`.
  - **Reverse experiment - 7 out of 7** (`mutate-binlog-check.mjs`): STATEMENT accepted; the format judged with the binlog off; an unavailable server skips the start; only the first server checked; the refusal not said in the log; web without the check; worker without the check.
  - **By the way, two races were found and fixed in the end-to-end acceptance test (I-092)** - in the test, not in the code. Both showed up on a full run under load: one on Windows, the other in `node:26-slim`.
    - The page sees `applied` from the database a moment before BullMQ moves the job to `completed`, and before the mirror takes the mutation answer. The edit status is written right after the mutation, the mirror - after it (D-048, I-089).
    - The test now waits for the job to finish and for the answer in the mirror, instead of checking them at once.
    - The cell shows the edit's own value the whole time. The user does not see the gap.
    - After the fix: the end-to-end test - three runs in a row in `node:26-slim`, the full suite - twice on Windows and once in `node:26-slim`, all green.
  - **658 tests**, green on Windows and in `node:26-slim`.
  - **The worker was stopped 19:40:44-19:45:11 UTC.** Web was restarted on every save, including during the reverse experiment; afterwards it answers on `/health`.
- **I-094** (2026-09-24; D-073, item 3; to I-093). **An unavailable database at start - wait, do not exit.**
  - **`src/core/db/server-checks.js`.** The check returns only when the server has answered:
    - it did not answer or refused the connection - a warn "Database server "default" does not answer (...). Nothing starts until it does; trying again in N s" with the attempt number and the waiting time, and a new attempt;
    - attempts go every 10 s from the start of the previous one: an attempt that took the whole 10 s deadline is repeated at once;
    - when the server answered after waiting - an info "answers; the start goes on" with the number of attempts.
  - **`main()` of web and worker was not changed.** The check stands before all work, so the process just waits on it: it does not listen on the port and does not take jobs.
  - **Exit with code 1 - only for an unambiguously wrong setting:** the server answered, the binlog is on, the format is neither ROW nor MIXED. Waiting does not change this: first we wait, then we refuse.
  - An answer "no access" - for example, a wrong password - is also waited for, with a warn every 10 s: by D-073 exit is only because of the binlog, and the reason is visible in the warning text.
  - **Tests - 11** in `tests/db-server-checks.test.js`. The old "an unavailable server stops the start" was replaced by five:
    - waiting with attempts every 10 s, each in the log, and the start after the answer;
    - an attempt for the whole deadline is repeated at once;
    - a server that never answered: the check neither passes nor throws - the process waits;
    - an attempt the server did not finish in time is cut off and repeated;
    - the server answered after waiting, but with binlog STATEMENT - the start is stopped.
  - **Reverse experiment - 6 substitutions out of 6 caught** (`mutate-db-wait.mjs`):
    - an unavailable server stops the start again;
    - no pause between attempts;
    - the pause does not account for the attempt time;
    - a skipped attempt not said;
    - a wrong binlog is waited out like silence;
    - an attempt is not cut off by the deadline.
  - **By the real path - by starting `src/worker.js`.** Overrides in the environment: the database - a disposable `mariadb:12.3` container on 127.0.0.1:3399, Redis - on an empty port and with its own prefix, so the live queues are out of reach.
    - **The worker before the database.** 20:03:38 and 20:03:48 UTC - "does not answer ... trying again in 10 s". The container with binlog MIXED was started at 20:03:50. At 20:03:58 - "answers; the start goes on", the third attempt, waited 20 s. Then the worker took up work - Redis errors from the deliberately empty port. It did not exit by itself: it was stopped by a timeout, code 124.
    - **A server with binlog STATEMENT.** The worker exited at once with code 1: error "Database server "default" must not be used: the binary log is on with binlog_format=STATEMENT ..." and the `DatabaseServerError` stack in stderr.
    - The container was removed.
  - **662 tests**, green on Windows and in `node:26-slim`.
  - **The worker was stopped 20:01:01-20:07:28 UTC.** Web was restarted on every save; afterwards it answers on `/health`.
- **I-095** (2026-09-24; D-074, items 2-3). **The conflict and error panel: buttons with values, fill and outline, one width, one line.**
  - **Files - only `public/`**: `public/app/changes.js`, `public/app/products.js`, `public/css/products.css`. The worker was not stopped or restarted: nodemon does not watch `public/`.
  - **Labels.** `actionText` in `changes.js`:
    - for a conflict "Keep {Shopify value}" and "Use {edit value}", the values by the same function that writes the cell: a price - in the shop currency and the admin language;
    - for an error - the old "Try again" and "Dismiss";
    - the value is inserted by a function, not by a string: `$&` in a product name stays text.
  - **The templates "Keep {0}" and "Use {0}" are for now in `changes.js`, not in `languages/en.json`.** Editing `languages/` restarts the worker, and by D-074 it must not be touched. The code takes the words from the strings (`changes.keep_value`, `changes.use_value`) when they appear there. Move them - at the next worker stop, as the first step of stage 4; at the same time remove the now unneeded `changes.take_shopify` and `changes.overwrite`.
  - **The main button.** The one that keeps the Shopify value: "Keep ..." for a conflict, "Dismiss" for an error - with a fill. The second is an outline. The order of buttons is as before.
  - **Layout** (`products.css`):
    - buttons in their own row `.sbe-edit-actions`, with an 8 px gap, one width (`flex: 1 1 0`), each in one line. A value that does not fit is cut with an ellipsis; the full words are in the button's `title` and in the line above it;
    - a panel narrower than 240 px - `@container` by the width of the panel itself - puts the buttons one under another, across its full width, with a 6 px gap.
  - **A narrow cell.** The panel is not narrower than 200 px and extends over the neighboring column on top of it, with a shadow. The table does not clip anything horizontally: the cell, row and table have `overflow: visible` - checked in the browser.
  - **Phone width.** In the card layout the price cell is positioned absolutely - 105 px in the card corner, aligned to the center. A 200 px panel spread out on both sides and went past the left edge of the screen by 34 px.
    - Now an open panel is shifted inward with an 8 px margin (`keepOnScreen`). If the panel is wider than the screen, its start stays visible.
    - The shift works for any layout, including a column at the right edge.
  - **Checked on the harness in Chromium** (`scratchpad/harness`, a fake `/api`). A price conflict 155.00 against 144.00 - as live (S-59); plus a long-name conflict and an error:

    | window width | price cell | panel | buttons |
    |---|---|---|---|
    | 1280 px | 174 px | 200 px, within the screen | one under another, 178 px each, one line, "Keep $155.00" whole |
    | 900 px | 120 px | 200 px, 91 px wider than the cell, over the neighbor | the same 178 px |
    | 375 px, cards | 105 px | shifted by 42 px, from 8 to 208 px, over the card | the same 178 px; no horizontal page scroll |

    - A long name at 1280 px - buttons side by side, 117 px each, with an ellipsis.
    - Screenshots at 1280 and 375 px - the look as designed: the line "Shopify has $155.00. Your edit: $144.00.", "Keep $155.00" with a fill, "Use $144.00" as an outline.
    - This is recon, not proof: Rostislav will see it by the real path in the admin.
  - **Tests - 4 new, 2 extended, 666 in total**, green on Windows and in `node:26-slim`:
    - labels, the main button and the language strings, when they appear;
    - a price conflict on the page in en and de: "Keep $155.00", "Keep 155,00 $";
    - the shift inward - the function and an open panel on a stub with sizes from the browser;
    - in the conflict and error tests - labels, `title`, fill, the button row;
    - in the end-to-end acceptance test - "Keep $31.00" with a fill and "Use $35.00".
  - **Reverse experiment - 8 substitutions out of 8 caught** (`mutate-panel.mjs`, only `public/`): general words instead of values; the fill on the wrong button; the value as a replacement template; no `title`; buttons without their own row; a price without format; the panel does not shift; the left edge is not held. CSS is checked only in the browser: the DOM stub has no layout.
- **I-096** (2026-09-25; stage 4, task 0, first part; D-072, D-079). **Q-037 - the mirror write under simultaneous writing; the "Keep/Use" strings - in `en.json`.**
  - **The worker was stopped 09:03:56-09:22:50 UTC.** Before the stop the queues were idle. The `npm run worker:dev` that Rostislav had managed to start himself was stopped; started again the same way, in the "SBE worker" window.
  - **Isolation.** All mirror write transactions - `writeProduct`, `writeProducts`, `deleteProducts` - in READ COMMITTED (`MIRROR_ISOLATION`), like the edit (I-092).
  - **The version rule in the upsert itself** - for products the transaction did not find in the mirror (`upsertNewer`).
    - The condition in `ON DUPLICATE KEY UPDATE` repeats `compareVersions`: `updated_at_remote` is newer, and on equality - the webhook event time. For such products `VALUES(remote_event_at)` is exactly the event time that `compareVersions` would get: of the webhook, or `NULL` for a read.
    - **Order of assignments:** all columns, then `remote_event_at`, and last `updated_at_remote`. MariaDB assigns left to right, and the condition of the last column already sees the new `remote_event_at` - but only in the equality rule, and with an equal `updated_at_remote` the assignment writes what is already in the column.
    - Products the mirror holds are still read with `FOR UPDATE` and compared in code. The upsert condition does not suit them: a read that fell in the same second as the webhook writes the webhook's event time into `remote_event_at`, not its own - the condition would reject a write that the rule accepts.
    - After the upsert the new products are read back under the lock the upsert took. A row that is not ours - another writer got there first with a newer version: the product counts as stale, its variants are not written, and for a full export `synced_at` moves, like for other stale ones.
  - **One write path.** `writeProduct` and `writeProducts` were two copies of the rules, now both go through `writeGroups`. Products - in ascending `id` order: two writers of overlapping pages take locks in the same order.
  - **Transaction retry** - `src/core/db/retry.js`, `withTransactionRetry`:
    - only on 1213 and 1020, up to 3 attempts; pauses 20-59 ms, then 60-99 ms;
    - anything else is thrown at once, including a duplicate key and a lock wait timeout;
    - wrapped: the mirror write and `createEdit` - transactions that do nothing outside the database;
    - each retry is a DEBUG line "Transaction run again after a lock conflict" with `operation`, `attempt`, `errno`. For this `createRepositories` accepts `log`, and the shop context passes its own.
  - **Tests - 10 new, 676 in total**, green on Windows and in `node:26-slim`:
    - `tests/db-retry.test.js` - 6: what is retried and what is not, the number of attempts, pauses;
    - `tests/mirror-concurrency.test.js` - 4, on a disposable `sbe_t_983`, 20 rounds each with both orders: one product twice at once; two new products; one new product from two writers with different variants - the newer version stays and only its variants; in all three, no retries at all. The fourth - a real deadlock: the server rolls back the mirror write, which is retried once with 1213 and passes. Stable - 3 runs in a row;
    - how to build a real deadlock and what the pitfalls are - TROUBLESHOOTING item 29.
  - **Reverse experiment - 4 substitutions out of 4 caught** (`mutate-q037.mjs`, with the worker stopped): REPEATABLE READ - three tests fail; the upsert of new products without the condition; a write without retry; a read-back that always counts the row as its own. The retry of `createEdit` is not caught by a test: there are no deadlocks in the edit tests. The mechanism itself is covered by unit tests.
  - **Strings** (I-095): "Keep {0}" and "Use {0}" - in `languages/en.json` (`changes.keep_value`, `changes.use_value`); the fallback words from `changes.js` are removed, `changes.take_shopify` and `changes.overwrite` are deleted. The test substitutes both strings and checks that the old keys are absent.
- **I-097** (2026-09-25; stage 4, task 0, second part; D-076, D-078, D-080). **Logs to a file, the summary line of a write job, a line per request to Shopify, the event loop during a full sync.**
  - **The worker was stopped 10:17:45-10:27:04 UTC.** The queues were idle before the stop; `npm run worker:dev` started again in the "SBE worker" window. Web was restarted by nodemon on every save in `src/`.
  - **The log file** - `src/core/log-file.js`:
    - `<LOG_DIR>/<process>-YYYY-MM-DD.log`, the day by UTC; the process is `web` or `worker`, so two processes do not write into one file. The name comes from the entry point: `getLogger(config, {processName})`. A process without a name - migrations, one-off scripts - writes only to the console;
    - the file gets the same line as the console, after the same masking: in development - text without colors, in production - JSON;
    - writing is synchronous: a line is not lost if the process crashes, and the file is needed exactly after failures;
    - kept for `LOG_RETENTION_DAYS` days, today included: by default 14 in development and 30 in production (D-078, item 3). Old files of its own process are deleted when a new day starts; the day in the file name decides, not the modification time;
    - `LOG_DIR` - by default `logs` relative to the launch folder, like `.env`; `off` - no file; in tests by default no file. The `logs/` folder is already in `.gitignore`, nodemon does not watch it;
    - a file that cannot be written - one line to stderr, and the process works on without the file.
  - **The content rule** (D-078, item 3: in the logs only the shop domain and ids).
    - Audit of the log lines: the data of the lines has codes, reasons, ids and counters, no merchant values.
    - The leak was in the text of database errors: with knex the error text is SQL with values (names, prices), with MariaDB the duplicate error has the value itself. Now such an error - recognized by mysql2 signs: `sqlState`, `sqlMessage`, `sql` - is written as a code and a number, and the stack keeps only frames. Tokens are still masked both in the console and in the file.
  - **A line per request to Shopify** - DEBUG "Admin API answered" for each attempt, with retries (D-080, item 2): `attempt`, `status`, `ms`, requested and actual cost, `x-request-id` and `Server-Timing` if Shopify sends it. The request label is from the context, there are no variables in the line.
  - **The summary line of a write job** - one per job that reached a batch (D-078, item 4): "Write job done", INFO, and for longer than 3 s (`SLOW_WRITE_MS`) - "Write job slow", WARN.
    - In the line: the outcome, counters, the total `ms` from taking the job and the steps - `prepare`, `read`, `mutation`, `journal`, `hooks`, `mirror`, `settle`. Only ids, counters and milliseconds.
    - Delayed jobs - pause, busy lock - give no summary line, they have their own lines.
  - **The event loop during a full sync** (I-030; PLAN, stage 4): `monitorEventLoopDelay` for the whole run - `maxMs`, `p99Ms`, `meanMs` - in the "Full sync finished" line, in `sync_state` and in the job result. It watches the whole process: a delay that fell on a webhook job also counts. The delay is what stops BullMQ from extending the job lock. The worker already wrote `stalled` events at error level, now they are saved in the file.
  - **Tests - 12 new, 688 in total**, green on Windows and in `node:26-slim`:
    - `tests/log-file.test.js` - 9: the day by UTC and the file change at midnight, deletion by the day in the name without foreign files, a broken file, the name and days, the same line in the file without colors and JSON in production, a database error without text, a token masked, settings, a file only for a named process;
    - `graphql-client.test.js` - 2: a line per request without variables, a line per attempt;
    - `write-worker.test.js` - the summary line: INFO, WARN with a clock that makes the same work slow, steps, no values;
    - `sync-worker.test.js` - `eventLoop` in the result and in `sync_state`.
  - **Reverse experiment - 10 substitutions out of 10 caught** (`mutate-part2.mjs`, with the worker stopped): a slow write says INFO; no summary line; a database error with text; the file gets nothing; old files are not deleted; the day by local time; no request line; no event loop in the result; 30 days everywhere; tests write files.
  - **Checked by starting:** after the start both files are written - `logs/web-2026-09-25.log`, `logs/worker-2026-09-25.log`, the same lines as in the windows, without colors. The write summary line live will come from the next edit, the event loop - from the next full sync.
  - **The request line live - reconciliation at 10:55:38, two requests:** 232 ms, 10 points requested, actual 10; 266 ms, 42 requested, actual 8. **Shopify sends `Server-Timing`** with its own processing time: `processing;dur=78` and `dur=104`. So of the 232-266 ms, Shopify spent 78-104 ms, the rest is network, TLS and our side. For write delays of 8 s this is what was missing: the mutation line will show where the time went - at Shopify or on the way.
- **I-098** (2026-09-25; stage 4, step 1; S-60, D-078, D-079). **The test catalogue generator - `scripts/seed-products.js`.**
  - **The catalogue by seed** - the same seed gives the same catalogue (`mulberry32`). About 30% of products have 2-10 variants: up to six - one option, Size or Color; more - Size x Color, at most three options (S-60). Vendor, type, 1-3 tags from a dictionary, prices from 5 to 500 uniform by logarithm, 20% of variants have `compareAtPrice`, SKU `SEED-<seed>-<number>-<variant>`. The dictionaries are our own: the donor has no demo catalogue generator.
  - **All products are drafts with the tags `sbe-test`, `sbe-seed` and `seed-<seed>`.** There is no deletion: the catalogue lives until the end of stage 5 and is deleted there by a bulk operation (D-078, item 2).
  - **The run - one bulk mutation** (S-60): `stagedUploadsCreate` -> multipart POST of the file, the file last -> `bulkOperationRunMutation` with `productSet` -> polling `bulkOperation(id:)` every 5 s with `objectCount` and speed -> parsing the result JSONL: created, `userErrors` by code. Mutations go without a blind retry (`idempotent: false`).
  - **Refusals:** not development - refusal; Shopify does not call the shop a dev shop (`shop.plan.partnerDevelopment`) - refusal; the active shops are not exactly one - refusal.
  - **Prints** ids, counters and times. No tokens and no signed upload and result addresses.
  - **A dry run for 10,000** (`--dry-run`, does not touch Shopify): 24,831 variants, 3,049 products with variants (30.5%), file 6,024,206 B. This is 6% of 100 MB and below 50,000 variants - the lower threshold of the limit by the documents (S-60).
  - **Tests - 6, `tests/seed-products.test.js`, without Shopify:** the same seed; drafts and tags, the share with variants, at most three options; variants and options are consistent, combinations do not repeat; prices are decimal strings, SKUs are unique; a file line is `{input}`, 10,000 products - under 20% of 100 MB; a number of products outside 1..10,000 - refusal. Reverse experiment - 3 out of 3: not a draft, no generator tags, randomness without a seed.
  - **For measuring webhook streams** - `scratchpad/sampler.mjs`, read-only: every 10 s into JSONL the live queue counters, the `webhook_log` rows of the last minute by the database clock and `docker stats` of MariaDB and Redis.
  - **Trial - 20 products, seed 1, 2026-09-25 at 12:05 UTC** (Rostislav's OK, D-081), by the real path from the generator to the mirror:
    - the shop - a dev shop by Shopify's answer; the file of 11,307 B uploaded in 384 ms;
    - the bulk mutation - from start to `COMPLETED` 10.8 s by our polling every 5 s; `objectCount` 20 was already there at the first poll, after 6 s. Created 20 of 20, no `userErrors`;
    - points: 2 shop check + 11 upload + 10 start + 1 x 2 polls = 25;
    - 20 `products/create` webhooks arrived from 12:05:43.514 to 12:05:47.094, in 3.6 s; all processed, from receipt to write - 26 ms on average, at most 44 ms (database clock). `bulk_operations/finish` - arrived at 12:05:50, processed in 8 ms, did not touch the export. The mirror had 15 products, now 35;
    - the speed for 10,000 cannot be estimated from 20 products: 20 fit into the very first poll. The full run will give it.
- **I-099** (2026-09-25, night; stage 4, step 2; D-078, item 1; D-085). **The "100 edits in a row" measurement - `scripts/perf-edits.js`.**
  - **The path - pages:** `POST /api/changes` -> journal -> the `write` queue -> a running worker -> Shopify -> the product webhook. The script stands in for the browser and talks to the web process directly (`--base http://127.0.0.1:<port>`): the tunnel and the CLI proxy exist only in dev.
  - **The session token** - like App Bridge: HS256 on the app secret, 60 s, `dest` - the shop, `sub` = `perf-script`. The author in the journal (`batches.actor`) is `perf-script`, so the measurement is not mixed with people's edits.
    - A token is issued for each request and is never printed, like everything from `.env`.
    - The protection is like the generator's: only development; the shop is a dev shop by Shopify's answer (`partnerDevelopment`); exactly one active shop.
  - **Edits - variant prices,** +10%, rounding half up, to whole cents; a price from the mirror ("395.1200") is accepted as is - this is how the page sends it too.
    - Products - `SEED-<seed>-...` with one variant, not edited before. The default seed is 20260925, the evening catalogue. The `seed-1` trial waits for its shift, we do not touch it.
    - A price is a variant edit, it does not start a shift series (S-61).
  - **Prints** ids, counters and times. The journal time is the database clock. The steps and the request cost are taken from the worker's "Write job" and "Admin API answered" lines in its log file for the same window.
  - **Tests - 5, `tests/perf-edits.test.js`:**
    - the token passes the real app check, the author is `perf-script`, lives 60 s;
    - a foreign secret, a foreign app and an expired token - refusal;
    - prices in cents without float, the mirror form with four digits;
    - arguments;
    - parsing log lines in the window.
  - Reverse experiment - 5 out of 5: another author, a token for an hour, rounding down, the log window not observed, a foreign `aud`. 699 tests, green on Windows.
  - **Later the same night - `--field title`:** a name edit (`productUpdate`), " (perf)" is appended to the name. The check - one line and no more than 255 characters (S-53). The script prints the edited products: this is a product edit, it concerns the shift checks (S-61).
    - 6 tests in the file, 700 in total.
    - Reverse experiment - 3 out of 3, after one fix to a test. The first run missed "the name does not change": the test compared with the same constant. Now it compares with an explicit value.
    - The tool wrote the control characters themselves into the regular expression instead of `\u0000-\u001f` (TROUBLESHOOTING item 27). Fixed, there are no control characters in the file.
- **I-100** (2026-09-26; stage 4, by D-086). **Writing by a queue of shops: one job per shop, a turn with a quota, the end of the queue.**
  - **The choice from the three options of `PERF.md` - "one job per shop takes its batches one after another"**, with a quota by Rostislav's second message. Why not the others:
    - "wake a delayed job when the lock is released": there is still one job per batch. Waking would have to go by a list of waiting ones in Redis - extra machinery. Which one wakes first is chance, so the order of the server's edits (D-064) is held only by the journal rules. A tail of a hundred jobs of one shop still stands in the queue before an edit of another shop;
    - "a shorter delay": the second slot already goes through all jobs of the busy shop, delaying each. At 250 ms instead of 2 s these are hundreds of delays per second for nothing, the order is the same chance;
    - the chosen one: the lock is taken once per turn, batches go strictly in ascending id - the server's order is explicit. There is one job per shop, so a queue of 100 edits is one BullMQ record, not a hundred. Fairness - by the quota and the end of the queue: shops take turns in a circle. This is also the basis of the stage 5 dispatcher: one operation of a shop at a time (D-071).
  - **How:**
    - `enqueueWrite` - dedup `write-<shopId>` with `keepLastIfActive`, like the re-request: while the shop's job waits, a new edit adds nothing; while it works - exactly one continuation;
    - `takeTurn` - the shop's open batches from old to new (`batches.open` in `tenant.js`) under one lock, a summary line per batch;
    - a turn ends at the quota `DRAIN_QUOTA_MS` 5 s or `DRAIN_QUOTA_BATCHES` 10 - with a remainder the job puts itself at the end of the queue; it also ends when the remainder is empty, on a pause, on an unclear answer;
    - a pause in the middle of a turn holds the job with the remainder (D-069); an unclear answer - the attempt fails, the retry resolves by reading (D-048);
    - the sweeper puts one job per shop.
  - **The batch that put the job in does not go first.** Otherwise a new edit would overtake an old edit of the same shop. A test found it: an edit after an edit that remained `sending` - now the turn first resolves that one by reading, and only then sends the next.
  - **Tests:**
    - new: quota by batches, quota by time, a pause in the middle of a turn; two shops on a real BullMQ queue with one slot - the edit of shop B went out after exactly one turn of A, 2 of 8;
    - rewritten for the "one job per shop" model: the sweeper, D-069 (one shop job from first to last, each edit exactly once), the queue in `api-changes`, three order tests;
    - for the second shop - the database `sbe_t_980`.
  - By the way: the continuation took the default queue at once, and a test with a fake enqueue held a Redis connection open - the process did not exit. Now the queue is passed as is.
  - **Before / after, 100 price edits, a normal processor** (S-64): 0.58 -> **1.45 edits/s**; 172 -> 69 s; from creation to `applied` the median 65 -> 35 s, the worst 171 -> 68 s.
- **I-101** (2026-09-26; by D-086). **Q-025, option 2 - a late `app/uninstalled`.**
  - Migration `core/004_last_id_token_iat.sql`: `shops.last_id_token_iat DATETIME(3) NULL`. Applied to the live `sbe_core` too at 06:10:53 UTC.
  - `core-repo.noteIdTokenIssued` - only forward (`IS NULL OR < ?`); not a `Date` - `TypeError`.
  - `/api/system/status` writes the `iat` of the verified token after install or exchange. A failure is a warn, the page answers.
  - `webhook.js`: `uninstallPredatesLastOpen(shop, triggeredAt)` - both times are Shopify's. Earlier than the mark - `ignored`, a note `skipped: app opened again at <iat>`, a warn; the shop and token are not touched. One of the marks is missing or the time cannot be read - the uninstall is applied, as before.
  - Tests - in `webhook-worker`, `sync-interface`, `install-dates` (on a real MariaDB - the column only grows); in `tests/helpers/shop.js` the new column.
- **I-102** (2026-09-26; by D-086). **The daily count - a 5-minute margin** (`COUNT_CHECK_SLACK_MS`).
  - `countCheckDue`: `> 24 h - 5 min`. The tick comes in the same second every hour, and the reconciliation start is marked +/- milliseconds: on 25.09 the count missed 12:55 because of 19 ms.
  - It will not run twice in a day: the next tick is in an hour, the margin is less than an hour.
  - Test - 19 ms, 2 s, +/- the margin, an hour.
  - Live on 26.09: the count ran at the 13:55 UTC tick - 10,035 = 10,035, EXACT. But the start was 185 ms later than yesterday's, and the old rule would have missed it too: this does not prove the fix live, the test with the 19 ms case does.
- **Reverse experiment of D-086 - 11 out of 11:**
  - write: no quota; no continuation; from new to old; one job per batch; a pause in the middle of a turn not looked at; a pause does not hold the job;
  - Q-025: a late uninstall is applied; the same moment counts as early; the mark goes backward; opening is not written;
  - daily count: without the margin.
  - 710 tests, green on Windows and in Linux.
- **I-103** (2026-09-28; by D-087). **Q-039 - tombstones are checked once more after the write, by a locking read.**
  - **What was done.** After writing products, `writeGroups` (`tenant.js`) reads the tombstones of the written ones once more - `tombstoneVerdicts(..., {lock: true})`, `LOCK IN SHARE MODE`.
    - A product found deleted is removed together with its variants and counted as `blocked`: for a webhook - `skipped: 'tombstoned'`.
    - The rule of lifting a tombstone by an authoritative read (I-039) is the same.
    - The first, ordinary check stayed: an early cheap refusal.
  - **Why so - by experiment.** `tombstone-race-lab2.mjs` in scratchpad, a disposable `sbe_t_976`, deleted. Both transactions go through the real `withTransactionRetry`. Five cases:
    - the delete first, the product is in the mirror;
    - the delete first, the product was not in the mirror;
    - the write first;
    - a mutual wait - the victim is the write;
    - a mutual wait - the victim is the delete (the write is heavier by 20 products).
    - In all five the result is the same: no product, a tombstone exists. A mutual wait - 1213 for the loser and a retry. Two runs are identical.
    - "Lock first" (experiment 1, case 4b) did not cover a product that was not in the mirror.
  - **The delete has a double retry:** `deleteProducts` - through `mirrorTransaction`, 3 attempts on 1213 and 1020; the queue job - attempts 5, backoff 2 s exponential.
  - **I did not add cleanup to the hourly tick.** The experiment found no hole; a safety net for the extreme case already exists - the daily count: the mirror is 1 more -> a full sync.
  - **Tests** (`mirror-concurrency.test.js`, real MariaDB): three cases. A delete committed while the webhook waits for a product from the mirror; the same for a product that was not in the mirror; an export page read before the delete.
    - **Reverse experiment:** on the old code all three fail, the file's four earlier tests pass.
  - **Price** - one indexed query per write. It locks only existing tombstones and waits only for a delete in progress.
  - Checked at the mirror layer with a real MariaDB. By the real path - no: a race of milliseconds cannot be provoked on a live shop.
- **I-104** (2026-09-28; by D-087). **Queue concurrency - from the environment.**
  - `WRITE_CONCURRENCY` - by default 8, from 1 to 64. `SYNC_CONCURRENCY` - by default 1, from 1 to 16. Both in `config.js`, the `queues` section.
    - Not an integer or out of range - a refusal to start, not a silent default value.
  - `webhook` - the constant 1 (`WEBHOOK_CONCURRENCY`, `worker.js`), until a separate decision after Q-039.
  - The "Worker started" line writes all three and the pool size. Live on 28.09, 10:21:20 UTC: `{webhook: 1, sync: 1, write: 8}`, `dbPoolMax` 20.
  - **The connection calculation before the edit:**
    - the knex pool - 20 per process, web and worker each have their own; MariaDB `max_connections` - 200; `Max_used_connections` since the start on 28.09 - 11;
    - worker: 1 + 1 + 8 = 10 jobs. A job takes a connection for the time of a query or transaction; a write batch holds it ~3% of its time (S-64). Usually that is <= 10 connections;
    - the worst case - if a job holds two connections at once, a transaction and a query outside it: 10 x 2 = 20 = the pool. **Checked on 28.09 (I-105):** no transaction in `src/` takes a second connection, a job holds at most one;
    - server: worker 20 + web 20 = 40 of 200, a test run - tens more.
    - **Conclusion:** with 8 simultaneous writes the connections are enough. The server has a big reserve, the worker pool in the worst case is full to the edge. Raise concurrency further - together with `DB_POOL_MAX`.
  - `.env.example` - the "Queues" section.
  - Test - `config.test.js`: defaults, from the environment, refusals. 714 tests - Windows and `node:26-slim`.
  - The worker was stopped 12:16:59-12:21:20 local.
- **I-105** (2026-09-28; by D-088, item 3). **Two questions from Rostislav: the connection drop in S-63 and the knex pool.**
  1. **The drop on 25.09 at 20:36 UTC (S-63) - a read, not a mutation.**
     - In the worker logs for 25-28.09 the "got no response" lines - 0: none of its requests, neither read nor mutation, lost the connection.
     - The line "Request succeeded after a retry" was only in the output of a one-off script - this is `perfShopPlan` or a product read, the scripts have no other requests to Shopify.
     - The GraphQL client (`graphql.js`) retries after a drop only idempotent requests. The catalogue write mutations - `productUpdate` and `productVariantsBulkUpdate` (`writer.js`) - go with `idempotent: false`: without an answer - `OutcomeUnknownError`, no retry, and the edit is resolved by reading (D-048).
     - There is no violation, the question was not opened.
     - **Related.** `bulkOperationRunQuery` and `bulkOperationCancel` (`bulk.js`) are retried by default. They do not change the catalogue. A retry of an export start when the first one is already running is rejected by Shopify (userError); the sync job fails and is retried by the queue, the extra export arrives by itself.
     - For stage 5 this rule is mandatory: the bulk mutation `bulkOperationRunMutation` - only with `idempotent: false` and a check of `currentBulkOperation` before a retry. The export start goes there too. This is in the stage 5 plan.
  2. **The knex pool - one per process for all shop databases.**
     - The connection has no `database`, the shop database goes through `withSchema` (`pool.js`). 1,000 shops add no connections: web 20 + worker 20 = 40 of 200 per database server.
     - **Transactions** in `src/` - three places, all in `tenant.js`: `mirrorTransaction` (`writeProduct`, `writeProducts`, `deleteProducts`), `changes.createEdit`, `changes.discard`.
       - All queries inside them go through `trx`. `clockNow` is called before the transaction, `settleBatch` gets `trx`, `knex().raw` in it is a piece of the same UPDATE, not a separate query.
       - None takes a second connection. So a job holds at most one, and 10 jobs - at most 10 connections of 20.
     - I did not raise `DB_POOL_MAX`: the search is cheaper and more exact. When a job that holds a connection does not wait for a second, the pool does not lock up at any concurrency: extra jobs wait for a free connection, not for each other.
     - **The guard** - `tests/pool-one-connection.test.js`: a pool of one connection, all five transactional paths must pass (357 ms). A new transaction must get into this test.
     - **Reverse experiment:** a query outside `trx` inside a transaction with the same pool fails with `KnexTimeoutError` after 10,038 ms - the guard catches such a path.
  - 715 tests - Windows and `node:26-slim`.
  - **The worker was stopped 06:10:37-06:42:05 UTC (08:10:37-08:42:05 local).**

- **I-106** (2026-09-28; stage 5, step 1; by D-089, D-090 item 9). **The tool registry, one access check, "written by us".**
  1. **The tool description.** Core tools - `src/core/tools/tools.json`, extension tools - the filter `tools.registry` (item 5). Built by `buildToolRegistry` in `src/core/tools/registry.js`, on the model of the field registry.
     - The fields of section 1.2: `id`, `title`, `description`, `stage`, `levels`, `cost` {`points`, `unit`}, `preview`, `reversible`, `mcp`, `input`, `output`.
     - **Added on my own - `writes`:** `catalog` or `none`. Without it the rule of section 1.2 "writes to the catalogue - a preview is mandatory" cannot be checked at build time. A tool with `writes: catalog` without a preview or without the level `read+write` is not built.
     - Enumerations: `preview` - `none`, `cell`, `diff`; `reversible` - `false` or `journal`. New values will appear together with the tools that need them.
     - There is no `plans` in the description: that is stage 7 data by the plan id from the Partner API (Q-043, D-090).
     - `id` - Latin lowercase words through a dot, up to 64 characters: that is what `batches.tool_id` holds.
     - A bad core tool stops the process: our file, our error. A bad or duplicate extension tool is dropped with a warning, like a field.
     - There is only one core tool for now - `catalog.edit.inline`, a cell edit: `tier`, levels `read` and `read+write`, 1 point per product, preview `cell`, rollback `journal`, `mcp` false.
  2. **One check** - `checkAccess({registry, toolId, level, subject})` in `src/core/access/check.js`, asynchronous.
     - In stage 5 it checks three things: the tool is in the shop's registry, the level is offered by it, the tool is not `retired`. Otherwise - `AccessDeniedError` with the code `unknown_tool`, `level_not_offered` or `tool_retired`. The codes are part of the API answer.
     - Who asks - `{kind, id}`:
       - `person` - `sub` from the session token;
       - `system` - a job without an author;
       - `agent` will appear with MCP.
     - Rights (stage 6), plans, the lab and points (stage 7) will enter the same function, the callers do not change.
  3. **Who calls the check.**
     - **Web - `requireTool(toolId, level)`**, a middleware after the session middleware.
       - A core tool is checked at mounting: a typo stops the process instead of surfacing later as a 403.
       - The refusal - `403 {error: 'forbidden', reason: <code>}`.
       - `POST /api/changes` and `POST /api/changes/:id/resolve` - `catalog.edit.inline` at the level `read+write`; `GET /api/changes/status` - at `read`.
     - **`GET /api/tools`** - the shop registry, each tool has `access` for each level for the person from the token.
       - An unavailable tool stays in the list (section 1.4).
       - Schemas, `writes` and `mcp` are not given to the panel until there is MCP.
     - **The worker - before writing a batch.**
       - Checks the batch's tool at the level `read+write`. Old batches without `tool_id` get `catalog.edit.inline` for `inline_edit`.
       - The batch author (`actor`) goes as `person`, an empty one - as `system`.
     - **A refusal in the worker sends nothing.**
       - An edit in `pending` fails with the error "Not allowed: <code>".
       - An edit in `sending` could have gone out with an earlier attempt, so it is resolved, like any other, by a read (D-048): our value in Shopify - `applied` with a mark, the previous one - fails with a reason, someone else's - a conflict.
     - **The guard - `tests/tool-routes.test.js`.**
       - Reads `src/http/routes/*.js`: every `router.post|put|patch|delete` must have a guard from `requireTool` as its first handler. A write route that the pattern did not read also fails the test.
       - Exceptions - a list with reasons:
         - `api-prefs.js` - the table layout of a staff member;
         - `api-system.js` - install, shop state, Diagnostics actions in dev;
         - `ext.js` - extension routes; an extension's tool comes through `api.addTool`;
         - `webhooks.js`, `pages.js`, `root.js` - not `/api`.
       - Adding a file to the exceptions is a decision, not a fix.
       - The same test checks that the edit routes have the right tool at the right level.
  4. **The batch and "written by us"** - migration `tenant/005`.
     - **`batches.tool_id`** VARCHAR(64) NULL, index (`tool_id`, `created_at`).
       - Old `inline_edit` batches got `catalog.edit.inline` - on the live `sbe_t_1` there are 372.
       - `createEdit` without `toolId` does not create a batch: `TypeError`.
     - **`changes.remote_applied_at`** DATETIME(3) NULL - when Shopify wrote our edit, by Shopify's clock (D-050). It is not compared with `applied_at` (our clock).
       - The mutation went through - the product's `updatedAt` from the mutation answer is set.
       - The answer was lost, and the retry read our value in Shopify - the `updatedAt` of the node from the same read is set. For a variant field this is the variant's `updatedAt`, not the product's.
         - For this the comparison read now also takes `updatedAt`. The field is scalar, the price is the same: 1 requested / 1 actual point live.
         - If the node managed to change once more between our write and the read, the mark will be later than the write. For the count this does not matter; for future comparisons it must be remembered.
       - "Already was" - the new value is already in Shopify, there was no mutation and no earlier attempt either: `NULL`, free.
     - **The sign "an earlier attempt was"** - the edit is already in `sending` at the start of the turn.
       - An inaccuracy: this also covers a turn that failed between `markSending` and the mutation, if in the meantime someone set the same value in Shopify themselves.
       - This is a double rarity, and it errs in favor of the count. I did not add a "mutation went" mark for it.
     - **`batches.products_applied`** INT UNSIGNED - the number of distinct `product_id` among the batch's edits in `applied` with `remote_applied_at`.
       - Counted in `settle` by one query over the batch.
       - Old batches have 0: they have no marks, and whose write it was cannot be restored. There are no points until stage 7, nothing to recount.
  5. **Extensions.**
     - `api.addTool(tool)` - the filter `tools.registry` with the shop's enabling gate, like fields; `ext` = slug. A tool of a disabled extension does not get into the shop registry, and the check does not see it.
     - The loader's `createApi` is exported for a test.
     - Found on the way: `api.addFields` does not work - Q-047.
  6. **Checked.**
     - **732 tests, was 715:**
       - new files - `tool-registry` 5, `access-check` 5, `tool-routes` 3;
       - in existing ones - journal +1, write worker +3.
       - Run time: Windows 18.3 s, `node:26-slim` 74.6 s. The live queue counters before and after are the same.
       - After one of the full runs a key `sbe-test:bull:write:meta` was left under the test prefix. This is a cleanup race between parallel files, harmless (TROUBLESHOOTING, item 19).
     - **Reverse experiment - 14 breakages, each caught by a test:**
       - an edit route without a guard;
       - a mutation without a mark;
       - a lost answer without a mark;
       - "already was" with a mark;
       - counting edits instead of products;
       - counting edits without a mark;
       - a batch without a tool;
       - a refusal that the worker lets through;
       - an extension tool without a gate;
       - `retired` allowed;
       - a non-existent core tool mounted;
       - a comparison read without `updatedAt`;
       - a refusal drops `sending` without a read;
       - a refused edit is sent anyway.
     - **Live check, by the real path.**
       - The path: `scripts/perf-edits.js --count 1` -> `POST /api/changes` -> journal -> queue -> worker -> Shopify; polling - `GET /api/changes/status`.
       - Edits 376 and 377 - `applied`. The batches have `tool_id` = `catalog.edit.inline`, `products_applied` = 1.
       - `remote_applied_at` equals `updated_at_remote` of the product in the mirror: 13:12:12 and 13:19:43 UTC. Shopify's clock is compared with Shopify's clock.
     - **`GET /api/tools` on live web** - 200: the tool, both levels have `access` = true. Without a token - 401.
       - The call - through the HTTP API of the running web with a token issued as in `perf-edits` (D-078, author `perf-script`).
       - There is no button in the panel yet.
     - **The worker was stopped twice:** 12:51:01-13:11:20 UTC and 13:15:21-13:19:21 UTC (14:51-15:11 and 15:15-15:19 local).

- **I-107** (2026-09-28; by D-092). **How the day's journal is kept.**
  - The file - `docs/journal/YYYY-MM-DD.md`, the date is local. There was no journal in the repository before this. **Correction 28.09, 16:19:** the engineer's journal had been kept since 25.09 in scratchpad - `night-log.md`, by D-085, and STATUS referred to it. In the 15:51 report this was missed. By D-093 it was moved verbatim into `docs/journal/2026-09-25.md`...`2026-09-27.md` and into the morning of `2026-09-28.md`.
  - The time - from `date`: local, UTC in parentheses. For Rostislav this is local time, as in the STATUS block of the pause; UTC in parentheses - by the rule of the documents.
  - **Rostislav's messages - verbatim,** in a `text` block. The text is taken from the session transcript by a script, not retyped, so there are no typos. The check - the journal file contains the message in full.
  - **The hash in the last line of the report** - of the commit that recorded the report. A commit cannot refer to itself, so first the report is committed with "commit <hash>", and the second commit writes in the hash.
  - An instruction started before the rule (15:39) is recorded in the journal retroactively, with the item statuses at the time of the stop.

- **I-108** (2026-09-28; by D-091 item 1, Q-047). **`api.addFields` works.**
  - An extension's fields go through the filter `fields.registry` with the loader's gate, like `addTool`. They are in the shop registry only while the extension is enabled for the shop. A bad or duplicate field is dropped by the registry with a warning: the extension cannot override the core `price`.
  - The `ExtensionRegistry.fields` array was removed - nobody read it.
  - This does not change the behavior of a working shop: no extension calls `addFields`.
  - **Test** - `tests/fields-registry.test.js`, "api.addFields...". Reverse experiment - two breakages, both caught: the filter is not set; the filter is set without the gate.
  - 733 tests - Windows and `node:26-slim`. Web and worker were restarted by nodemon on saving `loader.js` at 16:00 local; there were no active jobs at that moment.

- **I-109** (2026-09-28; stage 5, step 2, the part without Q-048; by D-093, D-094). **Arithmetic, actions, selection, preview, time estimate.** Draft storage, routes and the interface wait for Q-048.
  1. **`money.js` - decimal arithmetic on BigInt** in the digits of the shop currency (`currencyDigits`).
     - From the mirror - `"142.8800"`, into the journal - `"142.88"`. A price with digits the currency does not have is not a price of this shop: `old_value_not_money`.
     - A percentage is computed exactly, rounding - once at the end, half up: 19.99 + 10% = 21.989 -> 21.99.
     - **Roundings - as in BEAR** (`woo-bulk-editor`, `draw_rounding_drop_down`), only exact, not on float:
       - `whole` - to a whole number, half up;
       - `up_0.05`, `up_0.10` - up to the step;
       - `.09` ... `.99` - the integer part and these cents. It can also lower the price: 12.99 with `.09` - 12.09, as in BEAR.
       - JPY - only `whole`; one digit - `whole` and `up_0.10`.
  2. **`bulk-ops.js` - the `bulk_ops` actions of a field**, only for an editable field.
     - Name: `set`, `prepend`, `append`, `replace` (all occurrences, case-sensitive).
     - Price: `set`, `increase_/decrease_percent`, `increase_/decrease_fixed`, `round`. For percentages and amounts - an optional `round`: one operation instead of two, as in BEAR.
     - Parameter limits:
       - text - up to 255 characters;
       - percentage - above 0, up to 4 digits after the point, increase up to 1,000%, decrease up to 100%;
       - amount - in the digits of the currency, not less than one unit of it.
     - A result below zero - `negative`, not 0.
  3. **`selection.js`.**
     - "Ticked" - ids without repeats, ascending, only what is in the mirror; deleted ones are counted in `missing`.
     - "All found" - the same search as the table's: it was moved to `tenant.js` as `searchedProducts`, so the table and the selection do not diverge.
     - The limit - 10,000 (Q-048 b): more - `too_many` with the number.
  4. **`preview.js`.**
     - An item: for a product field - the product, for a variant field - each variant of the selected products.
     - The new value goes the same way as one typed in a cell: field check, `change.value` (`entityId` - as a number, as in the edit API), check again. An extension refusal - `invalid` with its name.
     - The item outcome: `change`, `same` or `invalid` with a reason. A product will change if at least one of its items changes: this is the operation row and the point.
     - The time estimate - `estimateTime`, the upper bound of the plan, rounded up (S-70, D-094):
       - the operation's share - 80% of the refill;
       - 10 points per product;
       - no faster than 16 requests in flight at 1.65 products/s;
       - without bucket data - Standard, 100/s, and this is visible in the answer.
  5. **The bucket for the estimate - `budget.js`, the key `sbe:budget:<shop_id>` for a day.**
     - Written by the worker's GraphQL client after each answer with `throttleStatus` (`onBudget`). A write error goes to the DEBUG log, the request is not dropped.
     - Web reads it, does not go to Shopify for it.
  6. **`catalog.bulk.edit`** - in `tools.json`: preview - `read`, confirmation - `read+write`, 1 point per product, preview `diff`, rollback `journal`.
  7. **Checked.**
     - 749 tests, was 733, +16:
       - `operations-money` - 3;
       - `operations-bulk-ops` - 4;
       - `operations-preview` - 7, on MariaDB, shop 979;
       - `operations-budget` - 1, Redis;
       - `graphql-client` - +1.
     - Run: Windows 20.6 s, `node:26-slim` 74.5 s. The live queue counters before and after are the same.
     - **Reverse experiment - 12 breakages, all caught.** One - "a product whose items are all `same` counted as changed" - passed at first: the product total was not checked on such a product. The check was added to the name replacement test, after which it was caught.
     - **Live - the bucket, by the real path:** edit 378 through `perf-edits` (API -> queue -> worker -> Shopify) - `applied`. After the answer the worker wrote `sbe:budget:1` = `{maximumAvailable: 2000, restoreRate: 100}`, TTL 86,399 s. The preview was not checked live: there are no routes and interface yet (Q-048).
  8. **The worker was stopped** 14:34:29-14:45:21 UTC (16:34-16:45 local).
  - The roundings of item 1 were replaced by D-095 - I-110.

- **I-110** (2026-09-28; stage 5, step 2; by D-095). **The draft, an unlimited preview, routes, rounding up, the bulk edit panel.**
  1. **Rounding** (`money.js`).
     - The rules - `up_1`, `up_0.05`, `up_0.10`, endings `.09` ... `.99`. All are upward, not below the calculated price.
     - An ending - the nearest price with it not below the calculated one: 12.99 for `.09` -> 13.09.
     - To the digits of the currency - always, half up, and only this without a tick: the rule applies only if selected.
     - JPY has no rules: prices there are whole. The name `whole` from I-109 is gone.
     - Tests - for every kind, including an ending smaller than the current cents, and "without a tick - only cents".
  2. **Selection without a limit** (`selection.js`).
     - `openSelection` gives ids in portions in ascending order; the search reads the mirror by a cursor on id (`searchIdsAfter`).
     - The ticked rows come as a list from the person - we keep them in memory, the catalogue we do not.
  3. **The preview** (`preview.js`) - portion by portion. The rows of each portion go into the draft before the next one is read, a product is not split between portions. In memory - one portion and the totals.
  4. **The draft** - `tenant/006`, `operation_drafts` and `operation_draft_items`, the `drafts` repository in `tenant.js`.
     - An author has one draft per tool, `UNIQUE (actor, tool_id)`. A new preview first deletes the old one: rows in portions of 10,000, then the header.
     - The race of two previews of one author is won by the last. The late one gets 409 `replaced`, its orphan rows are cleaned by the hourly cleanup.
     - The lifetime - an hour by the database clock (D-050).
     - `removeExpired` - in the hourly shop reconciliation (`sync.js`), a cleanup error does not drop the reconciliation.
  5. **Routes** - `src/http/routes/api-operations.js`, `/api/operations`:
     - `POST /preview` and `GET /drafts/:id`, `/drafts/:id/items` - `catalog.bulk.edit` at `read`;
     - `POST /drafts/:id/confirm` - at `read+write`;
     - someone else's draft - 404;
     - confirmation: the number must equal "will change" (422 `count_mismatch` with the right number), the draft is ready (409 `not_ready`), not expired (410 `expired`), there is something to change (409 `nothing_to_change`). The operation itself is created by step 3 - for now the answer is `operation: null`.
  6. **The page and the panel.**
     - The checkbox column (`select`) belongs to the page, not to the field. Ticked rows live across the pages of one search, a new search clears them. There are "Select page" and "Clear selection".
     - The "Bulk edit" button opens the sidebar `public/app/bulk-edit.js`:
       - what to change: ticked or all found; the field; the action; the parameters; a tick for the rounding rule - only for percentages and amounts;
       - the preview: totals, reasons, the time estimate, rows by pages of 50 with tabs by outcome;
       - confirmation by number.
     - Everything from the shop - through `textContent` (D-057). Amounts and percentages are read in the admin language (`parseMoneyInput`, D-068). Strings - `bulk.*` in `en.json`.
  7. **Checked.**
     - 764 tests, was 749, +15: `operations-routes` 8, `bulk-edit-page` 4, `products-page` +1, `tool-routes` +1, preview +1 on portions. Run: Windows 21.5 s, `node:26-slim` 76.8 s. The live queues before and after are the same.
     - **Reverse experiment - 15 breakages, all caught.** Two passed at first:
       - the numbering of draft rows from zero in each portion - the route test fitted into one portion. A test of writing in two portions was added;
       - "a new search does not clear the ticks" - there was no check. A test of row ticking was added.
     - **Live, by the real path through the HTTP API** (S-72): the preview of the whole catalogue - 10,035 products, 2.2 s.
     - The interface was checked only on a fake DOM. Button -> API in a real browser - Rostislav's manual check.
  8. **The worker was stopped** 14:58:58-15:10:57 UTC (16:58-17:10 local). `tenant/006` was applied to `sbe_t_1` at 15:10:29 UTC.
- **I-111** (2026-09-28; stage 5, step 2; by D-096). **The interface of step 2 redone: checkboxes first, a bar of ticked rows, scrolling, a readable preview.**
  1. **The checkbox column is not a column of the saved order.**
     - The cause of the breakage: `prepare_cols_positions` in `public/ui/table` appends a column that is not in the saved order to the end. Rostislav's order was saved before step 2, so the checkboxes went last. On top of that the column widths summed to 103%, and the last one was clipped by the frame.
     - `pinSelectFirst` puts `select` first for any order. Reordering columns returns it to the first place, and `select` is not written into the saved order.
     - The column header has the page checkbox: ticked, half, or empty. `set_node` clears the cell, and the reorder arrows and the width handle go away with it. The "left" arrow of the second column is hidden in CSS.
     - Widths: checkboxes 40px, the other columns sum to 94%.
  2. **A bar above the table** (`.sbe-selection-bar`) at N >= 1: "Selected: N", "Bulk edit" with a pencil, "Clear selection". While nothing is ticked, the toolbar has "Bulk edit all found (N)"; with ticks this button is hidden.
  3. **Scrolling:** from 769px the table is its own scroll area, `max-height: calc(100vh - 220px); overflow: auto`. Both scrollbars are visible; the header and the checkbox column are pinned (`position: sticky`).
  4. **"Preview" -> "Image"** - `products.columns.preview` in `en.json`. The column key is the same: saved settings are not touched.
  5. **The panel:**
     - `sidebar.clear()` - there is no sidebar "Loading" above the panel anymore;
     - "Preview" and "Confirm" are primary buttons (`.sbe-primary`); "Clear selection", tabs and row pages are secondary (`.sbe-secondary`);
     - the shown tab is marked;
     - prices in the preview are written as in the table, in the shop currency: `formatMoney` is passed from `products.js`. Before - four mirror digits, `155.0000`;
     - headings and amounts do not wrap in the middle of a word;
     - the confirmation stands after the rows: they are visible before the number is entered;
     - if nothing changes, there is no time estimate.
  6. **"-200%" by D-096** - a preview with invalid rows, not a refusal of the whole operation. A decrease by a percentage is accepted up to 1000 (`PERCENT_MAX`); `applyPercent` gives a negative amount, and the row gets `negative` ("price below zero").
  7. **Checked:**
     - 766 tests on Windows and in `node:26-slim`, at step 2 there were 764. New tests: row ticking by D-096 (instead of the old one) and a preview where nothing changes; new checks in the page and panel tests;
     - reverse experiment - 11 breakages out of 11. One passed at first: "reordering gives the first place to another column" - a check was added. Another could not be caught by anything: the arrow-removal loop turned out to be superfluous (`set_node` clears the cell) and was removed;
     - in the real admin through Playwright - by D-096, item 6; the result is in the day's journal.
  8. **The worker was stopped** 18:32:19-18:38:36 UTC (20:32-20:38 local) - the edit of `money.js` and `bulk-ops.js`.
- **I-112** (2026-09-28; stage 5, step 3; by D-097, D-098, Q-050). **The operation and its queue, the bar, the history.**
  1. **An operation is a batch of kind `bulk_edit`.**
     - Statuses: `queued` -> `running` -> `done` / `done_with_errors` / `cancelled`.
     - "Stopping" is not stored: it is `running` with a stop mark.
     - The description - `batches.description` (`field`, `action`, `params`).
  2. **Queue decisions - one at a time:**
     - enqueueing, the overlap check, taking the next one and stopping go in a READ COMMITTED transaction under a row lock on `sync_state` with the key `operations_queue`;
     - web and worker decide the queue the same way;
     - the operation rows are created by one process at a time - the lock `lock:opstart:<shop_id>` in Redis with extension.
  3. **Rows - at the start** (D-071 item 7):
     - portions of 500 products, products are locked in ascending id;
     - the field's active edits are read under a lock, the rule is `planEdit` (D-064), as for a cell edit;
     - a product or variant that disappeared from the mirror after the preview gets a `failed` row with `error = 'gone'`;
     - rows go in the order of the selection;
     - a repeated portion creates nothing;
     - an interrupted start continues after the last product: the draft is still in place, the next `dispatch` - after confirmation, a stop, or once a minute from the write sweeper.
  4. **Stopping** (D-097 item 4):
     - an operation in the queue is removed at once, `cancelled`;
     - for a running one a mark is set, waiting rows are closed - `discarded`, `error = 'stopped'`, `replaced_by` empty. A row being sent is finished (D-048);
     - a stopped one ends as `cancelled`, even if it wrote something (`settleBatch`);
     - a start in progress sees the mark before every portion.
  5. **Overlap** (D-098 item 4): the products of the new selection are searched in the selection of another operation - while it waits or starts - and in its journal rows, by the same field. Both searches are by the per-product index.
  6. **The bar:**
     - `/active` - to all staff members, with the author and the place;
     - "~T left" - remaining products / the pace of the last minute, until the first pace - by the preview formula;
     - a finished one is shown for 24 h or until a person closes it. The closed state is remembered for them in `user_prefs` (`operations.closed_through`);
     - polling - 2.5 s while something is in the queue or running, otherwise 15 s (D-098 item 5).
  7. **Who started it** - "Started by you" or "Started by staff member <id>". Shopify gives the name through `read_users` only to Plus and Advanced (S-65); the general path is the online token of stage 6.
  8. **Rights:** stopping - at the write level of the tool, in stage 5 that is everyone (D-098 item 3); closing a finished one - at the read level.
  9. **Until step 4 operations are not written** (Q-050 item 3): `batches.open` and `forgotten` skip the kind `bulk_edit`.
  10. **Checked:**
      - 788 tests on Windows and in `node:26-slim`;
      - reverse experiment - 17 out of 17, one breakage passed at first - the display "1 of 1 (100%)" for an operation without rows, a check was added;
      - in the real admin - after Rostislav's sign-in, by D-096.
  11. **The worker was stopped** 21:29:34-21:55:23 UTC (23:29-23:55 local). `tenant/007` was applied to `sbe_t_1` at 21:52:39 UTC.
- **I-113** (2026-09-29; stage 5, step 4; per D-094, D-098 item 7). **Writing an operation in portions.**
  1. **The shop's turn:**
     - cell edits - as before, a quota of 5 s or 10 batches;
     - when none are left - one portion of the running operation;
     - after the portion, if the operation still has rows, the job goes to the end of the queue, as when the quota is exhausted (I-100).
     - A cell edit made during a portion waits only for that portion; an edit of another shop also waits one portion. Both cases have tests.
  2. **Portion size** - `⌈min(restore rate ÷ points per product, 16 ÷ round trip) × 5 s⌉`, from 1 to 250 products: Standard - 50, Advanced - 100, Plus - 134.
     - Points per product and the round trip are sliding values, from the operation's responses in this process. Before the first responses - 10 points and 0.6 s (S-70).
     - The restore rate - from Shopify's last response.
  3. **Portion rows** - the next K products with open rows, in ascending `product_id`.
     - The cursor is in process memory and never goes past an open row: a row waiting behind a cell edit and a row sent without a clear response fall into the next portion.
     - After a restart the cursor starts from the beginning.
  4. **Before the portion:**
     - stop check: waiting rows become `discarded` with `stopped`, rows being sent are finished;
     - access check, as for an edit batch: waiting rows become `failed` with the reason, sent rows are resolved by reading.
  5. **The portion:**
     - rows move to `sending` in one query. A row closed in the meantime by a cell edit or a stop is not sent;
     - reading `nodes` in chunks of 250 nodes, 1 point;
     - comparison - as for a cell edit (D-048);
     - mutations.
  6. **Sending** (`writer.sendPortion`):
     - **light response** - `id`, `updatedAt` and the operation's fields per the registry's `read_fragment` (D-094 item 2). For price - `productVariants { id price }`, for title - `product { id updatedAt title }`;
     - one mutation per product, no aliases, up to 16 in flight;
     - **threshold:** a request goes out only while `available − requested by requests in flight − its cost ≥ 50% of maximumAvailable`. All requests in flight are subtracted, so the estimate is cautious: Shopify has already charged part of them;
     - the first request of a document goes alone until the response tells its cost. The cost is the largest seen; the process remembers it;
     - a response without a clear outcome - `unknown`, the other requests go on;
     - throttling that outlives the client stops sending: responses already received are written, the error goes up.
  7. **Database - sequential:** responses are written to the journal and the mirror in a chain, one by one. The job holds one connection (I-105); this is checked by a test on a one-connection pool.
  8. **Mirror from a light response** - `mirror.writeFields`:
     - only a product that is in the mirror;
     - by the version rule, as an authoritative read with no event time;
     - written: the field's columns, the product's `updated_at_remote` and the price range;
     - the variant's `updated_at_remote` and `raw` are brought by the webhook of the same second. Nobody in `src/` reads `raw`.
  9. **"Written by us"** - the product's `updatedAt` from the response (Q-045, I-106).
  10. **End of the operation:**
      - `settle`, then `dispatch` of the next one; the write job returns for it;
      - web enqueues the write job when the operation has started - after confirmation or a stop;
      - the picker enqueues it for a running operation that has no open job, at any row age.
  11. **The shop is not active:**
      - open rows of the running operation - `failed` "The shop is not active", one query per 5,000 rows, no hook per row - the same as for cell edits in this branch;
      - queued operations - `cancelled`: a reinstall will not start them.
  12. **A worker log line per portion** - "Operation portion done", after 10 s - warn "slow". It contains:
      - products, written, errors, conflicts, waiting, unclear;
      - requests, peak in flight;
      - points requested and charged, bucket wait;
      - milliseconds per step.
      - No values in the line.
  13. **Along the way:**
      - the one-connection pool test now includes the step 3 transactions (queue, start) and `writeFields` - they were not there before;
      - five tombstone tests dated 22.09 failed on 29.09: the cleanup of tombstones older than 7 days by the database clock was deleting them at write time. The tests were given their own time (`now`); the code did not change;
      - the `bulk.confirmed` text no longer says "nothing is written".
  14. **Checked:**
      - 815 tests on Windows and in `node:26-slim`. New - `writer-portion.test.js` (9), in `write-worker` - 13 on operations, in `mirror-write` - 3 on `writeFields`, in the one-connection pool - the operation path through the worker, in the routes - the write job after start and after stop;
      - reverse experiment - 28 breakages out of 28 caught, the files came back byte for byte (md5);
      - live check through the real path and the measurement - in the journal of 29.09 and in S-73.
  15. **The worker was stopped** 11:21:38-11:59:09 UTC (13:21-13:59 local).

- **I-114** (2026-09-29; stage 5, steps 3-4; per D-099). **Findings of the check in the real admin - fixes.** Code - `10ad07d` and `20c8e59`, work log - journal of 29.09.
  1. **The bar shows the operation that finished last** (N3).
     - `operations.latestOver` - by `finished_at`, not by the largest number.
     - "Close" remembers the end time of the closed one: pref `operations.closed_until`, DATETIME text of the database clock. The former `operations.closed_through` (a number) is no longer read.
     - It was: an operation taken off the queue - with a larger number - hid the result of a running one that finished later. After "Close" - forever.
  2. **A press is not lost when the bar is redrawn** (N4).
     - `pressGuard` in `public/app/operations.js`: while a button is pressed inside the bar, "Details", the history or the products page, the redraw waits for the release and happens after the click.
     - Proven by an experiment in local Chromium: before the fix both presses of 3 s, during which a poll passed, were lost; after - all 4 got through.
  3. **Time to the end** (N1): the rate is the products of the last minute ÷ 60 s. The part of the minute before the operation started is filled with the preview rate (`estimateTime`).
     - At first: the divisor was a whole minute, and at the start the estimate was twice too high.
     - Then: the divisor was the operation's age, and in the first 25 s the estimate jumped: ~27, ~12, ~16 min at ~17. First the rows are created, then the bucket is full.
  4. **"1 product"** (N2): `tn()` in `public/app/api.js` takes the `…_one` string if the language has it; the strings are in `en.json`.
  5. **The progress bar in "Details"** - only for a running operation (N5).
  6. **The panel's cross** - the rule moved from `products.css` to `operations.css`, which is loaded on all pages (N6).
  7. **The history is re-read** when an operation has finished - by the `sbe:operation-over` event (N7).
  8. **Checked:**
     - 823 tests on Windows and in `node:26-slim`;
     - reverse experiment - 8 of 8 (`10ad07d`) and 2 of 2 (`20c8e59`);
     - local Chromium, 1677×940 - the admin frame at a 1920 window: all seven;
     - in the admin after the fixes - not checked: the Claude in Chrome extension is not connected (29.09, 16:36-16:49).

- **I-115** (2026-09-29; stage 5; per D-100). **UI check and operation scripts - in the repository.**
  1. **`scripts/ui-check/`** - `local.js`, `admin.js`, the `steps-*.js` steps, `exp-lost-click.js`, moved from `D:\projects\_claude\sbe-ui-check\`.
     - `.mjs` → `.js`: the package is ESM.
     - `playwright` - from the dependencies, project modules - by relative paths. No absolute paths.
  2. **Playwright** - `devDependencies`, exactly `1.63.0`: the same version that was taken from `claude-bear-mcp-video`, its Chromium 1243 is already installed. The package has no install script, `npm install` does not download the browser. In Q-049 I wrote the opposite - for 1.63 that is wrong.
  3. **Screenshots and logs** - `scripts/ui-check/shots/`, in `.gitignore`. Old screenshots moved there too; the paths in journals before 29.09 are the old ones (TROUBLESHOOTING).
  4. **The `admin.js` profile** - outside the repository: `%LOCALAPPDATA%\sbe-ui-check\profile` or `--profile`. A path inside the repository is rejected before the browser starts - the condition of Q-049. The `.gitignore` line is insurance.
  5. **The old profile and `en-1f05659.json`** - to the Windows Recycle Bin together with the emptied folder. `en-1f05659.json` is a copy of `git show 1f05659:languages/en.json`, byte for byte. I did not delete anything permanently: emptying the Recycle Bin is Rostislav's decision.
  6. **Operation scripts - from scratchpad to `scripts/`** per item 7 of the "Rule of recording": they are needed later - returning what was written after "Stop" until the rollback of step 6, and the acceptance measurements.
     - `perf-operation.js` - measurement and return (`--written-of`). Time is by the operation's marks in the database (message 14:33, item 1), not from "Confirm" to the poll.
     - `check-operation.js` - check against Shopify: written rows, rows cancelled by the stop, `products_applied`, `--undoes`. It merges three one-off scripts: `check-operation`, `check-stopped`, `back-to-was`.
  7. **Checked:**
     - experiment N4 from the new location - 4 presses of 4 got through;
     - `check-operation.js 404 --undoes 403` - 261 of 261;
     - `admin.js --profile scripts/ui-check/profile` - refused.

- **I-116** (2026-09-29; stage 5, step 5; per D-071 items 5-6, D-073, D-093, D-094, D-100 item 5). **Discrepancies with changes made outside Mintwort, and the event model.** Code - `07030ab`, `1a4a0bf`, `52b8817`, `523c2f5`; work log - journal of 29.09; live check - S-74.
  1. **`tenant/008`:** `discrepancies`, `events`, `batches.queue_held_at / queue_released_at / queue_released_by` (DATA_MODEL). The queue pause lives on the operation itself, not as a shop flag: it shows which operation holds the queue and who released it, and the pause is set in the same transaction as the end of the operation.
  2. **"Before write"** - `operations.conflict`: the operation row goes to `conflict`, the discrepancy row and the operation event are written in one transaction, READ COMMITTED, retry on a lock conflict. "Ours" is the row's "was", what the preview showed.
  3. **"After write"** - the rule `core/operations/discrepancies.js`, called by the `products/update` handler after the mirror is written:
     - also when the mirror already held the body: a job repeated after a failure finds the mirror already written, and the rule must still run; the key prevents a second row. Not called for a deleted product;
     - first a cheap filter by the database clock - operations that are running or finished no earlier than 60 min + 4 h of delivery retries + 15 min ago; if there are none, the rule reads nothing;
     - "ours" is the last word of the journal on the value from any batch, written by us or found already in place (I-106): a staff member who accepted someone else's value made it ours;
     - a discrepancy - the webhook's value ≠ "our" value (`sameFieldValue`, as in the comparison before writing), the webhook's `updated_at` > our last write and within the operation's window. All of it is Shopify's clock (D-050);
     - while a row is still waiting to be sent, the value is not checked: the webhook may be our own write in flight;
     - the same "their" value arriving in the next webhook of the product is not a new discrepancy (found by our own test: otherwise every product webhook would notify again and pause the queue again).
  4. **Pause:** an operation that finished with discrepancies holds the queue - once, at the moment of the end (a repeated `settle`, for example when a conflict was closed by hand, does not set it). An "after write" discrepancy that arrives after the end holds it again; a running next operation runs to the end. `claimNext` does not start a new one while the queue is held. "Continue the queue" - `POST /api/operations/queue/continue`, write level, like "Stop".
  5. **Events:** a common entry for any producer - `events.raise`; the same event opens again with new data - a "new notification". Discrepancies have one event per operation, `{batchId, values, before, after}`, with one reaction for now - `dismiss`.
  6. **API and UI:**
     - `/active` returns the holders, each operation with the number of its discrepancies; `GET /:id/discrepancies` - the report;
     - preview and draft - the warning `{days: 30, afterWrite}`;
     - the bar: "Queue paused" for all staff members, "Report", "Continue the queue"; a queued operation says what it is waiting for; the summary counts both kinds;
     - "Details": the tab "Discrepancies (N)"; "Less than a minute after our write" instead of "0 min" (found in the admin);
     - the bulk edit panel: advice to turn off the sync app for the duration, and, if there were any, how many values and after how many minutes other apps changed them over 30 days.
  7. **Second wave** after an operation on titles: nothing in the code - the rule lives only in the webhook handler, the reconciliation and the full sync write the mirror but not discrepancies, the queue does not stop. Checked at acceptance, on an operation over titles.
  8. **Known limits:**
     - someone else's edit whose webhook arrived while our next write of the same field is in flight is skipped; if there is no later webhook for the product, the discrepancy is not found;
     - ~~re-reading a product whose webhook body is truncated does not call the rule~~ - it does since 29.09, item 11;
     - Shopify's `updatedAt` is to the second: someone else's edit in the same second as our write is not visible (the strict "later", D-071 item 5);
     - **a webhook was lost** (D-101 item 3): someone else's edit within the operation window will be picked up by the hourly reconciliation - the mirror will be right - but it will not become a discrepancy: the rule lives in the webhook and in the refetch, not in the reconciliation.
       - **Proposal - accepted by D-102 item 2, done 30.09 - I-118, live check - S-76:** the same check on the reconciliation page. The reconciliation writes changed products in groups of the same mirror rows (`mapGroup` → `writeProducts`, `sync.js`), and `findAfterWrite` can be called for them, as in the refetch. The cost:
         - outside operation windows - one `watched()` query per page, an empty answer, nothing more;
         - inside a window - select with one query the page's products written by the running operations in the window, and call the rule only for them. Not one extra request to Shopify.
         - The window is counted by the change's `updatedAt`, so an edit found by the reconciliation an hour later is still in the window. The queue pause will come later than from a webhook: after the running operation, as from a late webhook.
         - Does not cover a reconciliation that turned into a full sync (more than 250 changes): that is handled separately, by the set of window products from the export.
  9. **Checked:** 841 tests on Windows and in `node:26-slim`; reverse experiment - 21 of 21, the two misses of the first run were holes in the tests and are closed; live check - S-74; admin - the bar and the report in Rostislav's Chrome (D-099); the warning and "Continue the queue" were not seen there - the extension window did not draw the frame, they were checked in local Chromium.
  10. **The worker was stopped** 17:42:52-19:33:28 (a `src/` edit and a break because of the limit) and 19:46:04-19:48:02 (reverse experiment).
  11. **The rule on the refetch** (D-101 item 2, 29.09): `runRefetch` (`src/workers/sync.js`) calls `findAfterWrite` right after writing the mirror - like the webhook handler, and also when the mirror already held the product, except a deleted one. The refetch is enqueued for a truncated webhook body (more than 100 variants, S-34) and for a product that did not fit on the reconciliation page. A test in `sync-worker`, reverse experiment 2 of 2, 842 tests. Code - `8709580`.
- **I-117** (2026-09-30; stage 5, step 6; per D-101 item 5, D-102 item 1, D-071 items 5 and 7, D-093, D-098 item 4). **Rollback of a bulk operation.** Code - `df16dff` (server), `d2a8b99` (UI), `beb5ffe` (values in currency digits); migration `tenant/009`; work log - journal of 30.09; live check - S-75.
  1. **A rollback is an operation of its own kind.**
     - Batch `kind = 'rollback'` (DATA_MODEL named it in advance), `tool_id = 'catalog.bulk.rollback'`, `rollback_of` - the operation being rolled back.
     - In everything that a "bulk operation" does (`OPERATION_KINDS`) - both kinds: the queue and its decisions, start, stop, the bar, the history, the "after write" discrepancy window, the queue pause. The cell-write path (`batches.open`, `forgotten`) excludes both.
     - The tool in the registry: cost 0, preview `diff`, `reversible: false` - there is no rollback of a rollback (D-102 item 1). The API refuses by the registry, the database - by kind.
  2. **Only what we wrote is rolled back:** `applied` with `remote_applied_at`. "Already was" (I-106) is not our write. A stopped operation - its written rows.
  3. **Preview** (`core/operations/rollback.js`) - by the mirror and the journal, in portions of products. A row's outcome:
     - `later` - the field has an edit newer than this row that is in force: `applied`, `pending`, `sending`. Conflicts and errors wrote nothing and do not count;
     - `change` - the mirror holds our "became": it will be returned;
     - `same` - the mirror already holds "was": no row;
     - `outside` - otherwise: another app;
     - `invalid`/`gone` - the product is gone.
     - The number of products that will be returned is confirmed; `products_total` is the same number.
  4. **Rows - at start** (D-071 item 7), under the product locks, by their own rules, not by D-064:
     - an edit of the field that appeared after the preview is neither replaced nor cancelled: the row is closed `discarded`/`later` - "Changed later in Mintwort", not a discrepancy;
     - `outside` - `conflict` with the mirror's value and a "before write" discrepancy of the rollback, one event for all;
     - `change` - `pending`: wait for our "became", write "was". The comparison before writing is the same as for any operation: someone else's value in Shopify is a conflict and a discrepancy.
  5. **Queue pause.**
     - Confirming a rollback of an operation that holds the queue releases its pause in the same transaction: `queue_released_by` - the rollback's author, `queue_released_for` - the rollback. "Continue the queue" leaves `queue_released_for` empty.
     - The queue then goes on in order.
     - A rollback that finished with discrepancies holds the queue itself, like any operation (D-071 item 5) - also when they are known from the preview.
  6. **Rollback values - in currency digits, as the journal stores them** (`journalValue`): the operation's "was" is the mirror's text "77.5400", and "Use $77.54" on a rollback conflict was rejected by the edit API as `decimals` (found by the live check, S-75). After the fix, "Use" on a rollback conflict - live 201 (S-76). **Since D-109 - one rule for everything that comes out of the mirror and the journal (I-121); `journalValue` removed.**
  7. **UI:**
     - "Roll back what was written" - on the finished operation's row on the bar and on the "holds the queue" row;
     - "Roll back" - in the history;
     - no buttons on a rollback; on an operation whose rollback is queued or running; on an operation whose last rollback ended `done` - the preview would say "nothing to return". A stopped rollback or one with discrepancies keeps the button, the API accepts such a rollback; **"no button after `done`" - replaced by D-127 (R-188, 27.10): the button stays, the preview will say if there is nothing to return;**
     - the preview is shared with bulk edit, `public/app/operation-preview.js`; preview styles are in `operations.css`: the rollback panel opens from any page;
     - rollback details open the operation being rolled back; operation details say who continued the queue and whether it was a rollback;
     - a stopped bar no longer starts polling after someone else's `refresh()`.
  8. **Checked:**
     - 857 tests on Windows and in `node:26-slim`;
     - reverse experiment: server - 22 of 22, UI - 13 of 13, values in currency digits - 2 of 2, button after a `done` rollback - 1 of 1;
     - live check - S-75;
     - the real admin - only the bar with the button: the preview did not open there, TROUBLESHOOTING item 34. The rest - in local Chromium through the real path.
  9. **The worker was stopped** 15:39:00-15:53:52 local, for a `src/` edit.
  10. **Items 3, 4 and the comparison before writing for the rollback are replaced by D-127 (I-167, 27.10):** there are no `later`/`outside` outcomes, rows are built by D-064, the write goes over any value.
- **I-167** (2026-10-27; per D-127; plan - STATUS "D-127 … Plan, round 2", accepted by the Revizor 27.10 19:45; R-164…R-169, R-178). **A rollback always returns "was".** Migration `tenant/019`.
  1. **Preview** (`core/operations/rollback.js`): outcomes `change` (the mirror does not hold "was"), `same` (already "was"), `invalid`/`gone`. `later`, `outside`, `latestInForce` - removed. The preview warning: "Every value this operation wrote goes back to what it was before the operation - whatever was changed since, in the Shopify admin, by another app or by another operation."
  2. **Rows - by the same `startPortion` as the operation** (R-164): outcomes `change` and `same` (R-166), by `plan` (D-064) - a waiting cell edit is replaced (`replaced_by`, its batch - `settleBatch`, the reserve is returned), rows stand behind a sending one by `after_id`; a cell edit after a rollback row replaces it. `old_value` - what the preview or the database of the replaced row showed. `startRollbackPortion`, `latestInForce`, `recordDiscrepancies` removed.
  3. **Queue:** `total` - rows `change` + `same`; `products_total` - products that will be returned according to the mirror, that is, the confirmed number (R-178 a). A rare "2 of 1": a `same` product that had to be written (Shopify had something else) counts as written. The intersection (D-098 item 4) for a rollback draft - by `change` and `same`.
  4. **Writing** (`compareAndSet`, `overwrite` for the `rollback` batch; R-167, R-178 b): no product - `failed`; Shopify already has "was" - `applied`, not sent (I-106); access check refused - `failed`; otherwise send, and if Shopify does not hold the row's own `old_value` - first rewrite `old_value` to what was read (`changes.overwriting`). Ordinary operations and edits - as they were (conflict).
  5. **Discrepancies:** the rollback preview no longer has them (`source = preview` is not written, `DISCREPANCY_COUNT_OF` and the event data - `{values, before, after}`); "after write" for the rollback itself - as before (D-071 item 5, D-104 item 3); the queue pause - from any of its discrepancies.
  6. **Old rows** of rollbacks with `error = 'later'` (91 on dev, rollbacks 411, 436, 486) - shown as "Replaced by a later edit" (`OLD_LATER`, R-178 c); the migration does not touch them.
  7. **Panel and texts:** no "Left alone…" summaries, no tabs, no `later`/`outside` outcomes, no `later` row status, no discrepancy label "Seen in the rollback's preview"; new `rollback.intro`. "Keep / Use" remain on conflicts of edits and operations.
  8. **`tenant/019`** (after the code - my argument, not D-116: D-116 item 2 says "first the migration, then the code that uses it"; here the opposite, because the old code writes `items_later` and would fail on the new schema, while the new code on the old one is harmless; R-187): draft items `later`/`outside` → `change`, ENUM `outcome` - `('change','same','invalid')`; `operation_drafts` without `items_later`/`items_outside`; the `preview` discrepancy (one, id 14) → `before_write`, ENUM `source` - `('before_write','after_write')`.
  9. **Tests:** `write-worker` - D-127 (a)-(i): A(10)→B(5)→rollback B→rollback A; A→B→rollback A; an edit in the admin (heard and not); `same`; product deleted; a waiting edit replaced, the next one does not break the journal, "Replaced by a later edit"; a sending one - rollback after it; rights taken away - `sending` does not go out. `rollback.test.js` - preview, confirmation (rows with `same`), replacement of a waiting edit, old `later`. `money-digits`, `points-spend` (R-80/R-89 - through a rollback row failure and Retry), `operations-page`, `operations-routes`, `discrepancies`.
  10. "Of any age" - as long as the journal rows live, 90 days (D-107); the question - Q-074.
- **I-118** (2026-09-30; stage 5; per D-102 item 2, proposal - I-116 item 8). **The "after write" discrepancy rule on the hourly reconciliation page.** Code - `94271a2`; work log - journal of 30.09; live check - S-76.
  1. **Why:** the webhook of someone else's edit within the operation window was lost - the edit is picked up by the reconciliation, and now it becomes a discrepancy of the operation, as from a webhook.
  2. **Where:** `readChangedPage` (`workers/sync.js`) - right after the page is written to the mirror, like the refetch after our own write (I-116 item 11). The page rows are the same as for a webhook body: current values and Shopify's `updatedAt` (`mapGroup`).
  3. **Cost** (`findAfterWriteOnPage`, `core/operations/discrepancies.js`):
     - outside operation windows - one query per page, `discrepancies.watched()`, and that is all;
     - inside a window - one more: which products of the page these operations wrote, `discrepancies.writtenAmong` - a portion by the index `(batch_id, product_id)`. Since 01.10 - `writtenOf` for all products of the page at once and `lastOf` for their values, two queries per page (I-119);
     - the rule - only for those products, with the window list already read;
     - not one extra request to Shopify.
  4. **Deleted** products of the page are not looked at by the rule, like the refetch's own deleted ones: `writeProducts` returns their ids (`tombstoned`), they do not enter the query.
  5. **The window** - by the change's `updatedAt`, Shopify's clock: an edit found by the reconciliation an hour later is still in the window. The queue pause - as from a late webhook: after the running operation, not in the middle.
  6. **A late webhook** of the same edit gives no second discrepancy: `lastTheirs` (I-116), checked live.
  7. **Does not cover** a reconciliation that turned into a full sync (more than 250 changes, D-051): an edit in the window whose webhook was lost will never become a discrepancy in such an hour. To do it - by the set of window products from the export, by a separate decision. ~~For now this is a known limit.~~ **Done: D-104 item 4, I-119.**
  8. **Checked:**
     - tests in `reconcile` (outside windows - one query; inside a window - only what the operation wrote, a discrepancy and a pause; a deleted one is not queried), `discrepancies` (`writtenAmong` on a real database), `mirror-write` (`tombstoned`);
     - 861 tests on Windows and in `node:26-slim`;
     - reverse experiment - 7 of 8. The miss - an extra "deleted" check in the loop: a deleted product does not enter the query, so it does not enter the response. The check was removed;
     - live check - S-76.
  9. **The worker was stopped** 16:44:10-16:49:34 local.
- **I-119** (2026-09-30 - 10-01; stage 5; per D-104 item 4, proposal - I-118 item 7). **The "after write" discrepancy rule on the full sync. The rule counts a group of products at once. `lastOf` takes the index.** Code - `7b342ea`; work log - journal of 30.09, section "D-104 item 4"; live check - S-77.
  1. **Why** (D-104 item 4): an operation on more than 250 products itself moves their `updatedAt`, and the next reconciliation returns the full-sync hour (D-051). Without the rule here, someone else's edit within the window of such an operation whose webhook was lost will never become a discrepancy. And big operations are the main case.
  2. **Where:** `collect` (`workers/sync.js`) - for every batch of 100 products written to the mirror, like the reconciliation page (I-118). Deleted ones (`tombstoned`) are not queried.
     - The list of operations in the window (`watched`) is read once per run; outside windows the rule asks nothing more.
     - The window ends of finished operations (`lastWrittenAt`) - once per run and operation.
     - How long the rule took - in the full sync state and in the "Full sync finished" line: `discrepancies {operations, found, ms}`.
  3. **The rule counts a group of products at once** (`findOn`, `core/operations/discrepancies.js`). Two queries for the whole group, however many products it has:
     - what the operations wrote - `writtenOf(batchIds, productIds)`, in portions of 250;
     - the last word of the journal on those values - `lastOf`.
     - A webhook and a refetch are a group of one product, a reconciliation page is its products, a full sync is a batch. `writtenAmong` removed: the page asks `writtenOf` at once.
  4. **`lastOf` - by `(entity, field)`:** `entity = ? AND field = ? AND entity_id IN (…)` per group, groups joined through OR, in portions of 250 keys.
     - A list of tuples `(entity, entity_id, field)` of two or more was read by MariaDB 12.3 with a full scan of the journal. On the live `sbe_t_1` (106,454 rows) - 104-113 ms per product webhook with 2-3 values, 137 ms for 228 values. The time grows linearly with the journal.
     - By `(entity, field)` - an index range: 2.8-2.9 ms and 18.5 ms.
     - This touched the webhook path since step 5. On an operation of 10,000 products - 9.67 webhooks/s × 0.104 s ≈ 1.0 s of database work per second, a whole core. Now 9.67 × 0.003 ≈ 0.03 s/s.
     - The live checks of step 5 do not show this: the operations there were 2-10 products.
  5. **Cost on the full sync:**
     - outside windows - one query per run: ~0%;
     - a window on the whole catalogue - by script, read only; operation 390, 10,000 products, 24,831 values. 2.4-2.8 s per 10,035 products, 24-28 ms per batch. 2.8 s per 58 s run = 4.8%;
     - live (S-77): a window of an operation on 260 products - 197 ms per 37.8 s run = 0.5%;
     - for comparison: product by product, as the reconciliation page called the rule before this fix - ~70 ms per product, ~700 s per 10,000.
  6. **Checked:**
     - tests in `sync-worker` - an export of 150 products, two batches:
       - outside windows - one question per run;
       - inside a window - discrepancies in both batches and a pause; windows and their ends are read once per run; the numbers are in the state;
       - a deleted product is not queried;
     - in `discrepancies` - `writtenOf` on many products and `lastOf` with mixed keys, on a real database, both across the portion boundary;
     - `reconcile` and the refetch - on the new `writtenOf`;
     - 866 tests on Windows and in `node:26-slim`;
     - reverse experiment - 13 of 13;
     - live check - S-77.
  7. **The worker was stopped** 17:47:21-00:20:22 local - an edit; from 18:03:10 to 00:16:01 the machine was in standby (TROUBLESHOOTING item 31, item 35). And 00:23:49-00:24:41 - reverse experiment.
- **I-120** (2026-10-01; stage 5; per D-106 item 1, D-107; D-073, D-071 item 1). **Journal cleanup by age.** Code - `77d3aba`, `81dc253`; migration `tenant/011`; work log - journal of 01.10; measurement - PERF, section 11; live check - S-78.
  1. **Age** - `JOURNAL_KEPT_DAYS = 90` by the database clock, `NOW(3)` (D-050).
  2. **The `journal_cleanup` job** of the `sync` queue, one per shop. The hourly tick enqueues it next to the reconciliation.
     - Without a shop lock: nobody writes old batches.
     - As a separate job, so that a long first cleanup does not delay the reconciliation.
  3. **What goes** - a batch finished before the age limit:
     - a cell edit - whole, batch and rows;
     - an operation and a rollback - the rows, while the batch stays with `purged_at` (D-107). The mark is set **before** the first deleted row - a rollback preview started earlier will be refused at confirmation. A cleanup interrupted after the mark finishes next time: such a batch is again "to be cleaned";
     - not touched: a batch whose row is the last edit of a field in `conflict` or `failed`, resolved by nobody (there is no newer edit of the same field); an operation that holds the queue;
     - `discrepancies` - by `detected_at`, `events` - by `updated_at`, open ones too (D-107); except those whose operation holds the queue. Deleted open ones go to the log, `warn`.
  4. **In portions:**
     - `DELETE … LIMIT 1000`, each in its own READ COMMITTED transaction: gaps are not locked;
     - a 20 ms pause between portions;
     - no longer than 20 s per run.
     - Batches - in ascending id by cursor: ones left in place are not met again in the same run.
  5. **API and UI:**
     - `purgedAt` in the operation view; `keptDays` in the history, "Details" and refusal responses;
     - rollback - 409 `purged`;
     - history - text under "Open" instead of "Roll back";
     - "Details" - text with the cleanup date, no tabs and no discrepancy count: "0" would say there were none.
  6. **Found by a screenshot, not by a test:** hidden tabs stayed on screen - their own `display: flex` overrode the `hidden` attribute. The fake DOM test missed it, Chromium showed it (lesson of D-096). A `[hidden]` rule was added, as for the bar.
  7. **Checked:**
     - tests - `retention` (shop database 976), `reconcile`, `rollback`, `operations-page`;
     - 875 tests on Windows and in `node:26-slim`;
     - reverse experiment - 21 of 21. The miss of the first run, "no age limit by `finished_at`", was a hole in the test, closed with a batch created long ago and finished recently;
     - measurement - PERF, section 11;
     - live check - S-78.
  8. **The worker was stopped** 13:14:19-13:25:26 local.
- **I-121** (2026-10-01; stage 5; per D-109). **Money in currency digits: one rule, one place.** Code - `f9b5444`; work log - journal of 01.10, section "14:06"; live check - S-79.
  1. **The rule** - `src/core/fields/validate.js`:
     - `moneyInDigits(value, currency)` - money in exactly the shop currency's digits: "499.3600" → "499.36", "5" → "5.00", in yen - no fractional part. Digits beyond the currency's are allowed only if they are zeros; otherwise `null` - the shop has no such price;
     - `outgoingValue(field, value, {currency})` - a field's value on output: money - so, and with non-zero extra digits - as is, without rounding. Other fields are not touched.
  2. **The place - the database layer**, `src/core/db/tenant.js`. Nobody goes to the database around it, so everything that comes out of the mirror and the journal comes out through `out` and `outColumn` in `createRepositories`. The shop's currency is passed by `createTenantContext`.
     - Mirror: `products.list`, `products.byId`, `variants.byProduct`, `mirror.fieldValue`. The new `mirror.fieldValues` returns a field's values for the operation and rollback preview instead of raw `.table()` calls.
     - Journal: `changeRow` (all edits), `drafts.items`, the start of an operation and of a rollback from a draft, `operations.items`, `discrepancies.ofOperation`, `lastOf`, `lastTheirs`.
     - A discrepancy's values are written the same way: the rule returns "their" value in the mirror's form - as a number.
  3. **Value check** (`checkMoney`) accepts extra zeros and returns the value in currency digits. "12" typed becomes "12.00" in the journal. The extension gets "0.00" in `change.value`, not "0" (HOOKS_AND_EXTENSIONS).
  4. **Removed** `journalValue` (rollback, I-117 item 6) and `asJournal` (discrepancies, gave "78.5").
  5. **The client did not change:** display by the admin language is the same, it just receives values in currency digits.
  6. **Checked:**
     - **`money-digits`** - shops 973 (USD) and 972 (JPY). One test per path from the database to an edit:
       - table → cell;
       - "Use" and `retry`;
       - operation;
       - rollback and "Use" on its conflict;
       - write to Shopify;
       - report;
       - yen;
       - drafts saved before D-109.
       - Plus a guard over 17 readers of the database layer, 18 checks: `mirror.fieldValue` - both the price and the range;
     - `field-validate` - the D-109 cases. 28 earlier tests moved to currency digits;
     - reverse experiment - 19 of 19. M16 was caught on the second run - after the guard was given a row in the mirror's form;
     - 893 tests on Windows and in `node:26-slim`;
     - live - S-79.
  7. **The worker was stopped** 14:18:33-14:40:02 local.
- **I-122** (2026-10-01; stage 5; per D-110, Q-052). **Each operation has its own pause.** Code - `e0b6baf`, `3868e8c`; work log - journal of 01.10, section "15:58"; check - S-82.
  1. **Database layer:** `operations.releaseQueue(actor)` replaced by `operations.releaseHold(id, actor)`. It releases the pause of one operation, under the queue lock; who and when - on the operation; `queue_released_for` is empty: this is a button, not a rollback.
  2. **API:** `POST /api/operations/queue/continue` - `{operationId}`:
     - without it - 400 `invalid_request`;
     - no such operation - 404;
     - does not hold the queue - 409 `not_held`;
     - the response - `{released, held, started}`: `held` - who still holds. The queue goes when no pauses are left (`claimNext`), as with a rollback.
  3. **Operation view:** a waiting one has `heldBy`, the ids of the holders. `/active` and `GET /:id` return it.
  4. **Page:**
     - a row's button sends its own operation;
     - a holding row has its number, "Operation #462". Without it two identical rows cannot be matched with the numbers in the waiting row - found in the real admin;
     - the waiting row and "Details" - "it waits: the queue is held by operations #462 and #463".
  5. **Checked:**
     - `operations-routes` tests: two pauses - the first button releases only its own, the queue stands; the second - the queue goes, each has its own; refusals;
     - `operations-page` test: rows with numbers, each button is its own operation;
     - reverse experiment - 8 of 8;
     - 896 tests on Windows and in `node:26-slim`;
     - admin and local Chromium - S-82.
  6. **The worker was stopped** 16:01:02-16:07:30 local.
- **I-123** (2026-10-02; stage 5, step 8; D-093, D-104 item 5, D-112 item 3, D-113). **Cleanup of the test catalogue - `scripts/delete-seed-products.js`.** A one-off script only for the dev shop, not a registry tool.
  1. **Refusals:** not development; not exactly one active shop; Shopify does not call the shop a partner dev store (`shop.plan.partnerDevelopment`, S-84).
  2. **Dry until `--confirm`.** Prints the number of products, how many have the `sbe-seed` tag - by the generator's batches `seed-<seed>` - and how many do not, and each product without the tag - with id, `updatedAt` and title.
  3. **The catalogue - by a bulk query from Shopify**, not from the mirror and not by search. The row count is checked against `productsCount` EXACT, otherwise nothing is decided.
  4. **Only a product whose tags are exactly `sbe-seed` is deleted**, by the tags from the same run.
  5. **Two numbers:** `--confirm` - how many will go, `--keep` - how many products have no tag. If either differs from what Shopify says now, nothing is deleted. `--limit N` - a trial on the first N by id.
  6. **One bulk `productDelete` mutation** (S-84). A run refusal - Shopify's response verbatim, then the person decides. The output has ids, numbers, times; no tokens and no signed URLs.
  7. **Tests** - `tests/delete-seed-products.test.js`, 9. Reverse experiment - 10 of 10; the first run missed "dry until `--limit`", the test was added.
  8. **The run - S-85.**
- UI: the scenario `scripts/ui-check/steps-gone.js` - preview of a rollback of an operation whose products were deleted (D-112 item 3).
- **I-124** (2026-10-02; stage 6, before step 1; Q-055, D-114). **`POST /api/system/sync` - development only.**
  1. The route is mounted when `config.isDevelopment`; its button is on the dev Diagnostics page. `GET /api/system/sync` (status) - in all environments.
  2. Before, POST was mounted everywhere and without a check: any staff member could enqueue full syncs. If a merchant needs "resync", it will be a tool (Q-055).
  3. **Test** `sync-interface`: in production and test POST → 404, GET → 200. The earlier POST checks run with the development config. Reverse experiment - 3 of 3: mounted everywhere, outside production, nowhere.
  4. 906 tests on Windows and in `node:26-slim`.
  5. **Live in dev:** POST through the running web → 202, job 531 → full sync 4.5 s.
  6. The worker was restarted by nodemon on a file save at 16:58:54, no jobs were running.
- **I-125** (2026-10-02; stage 6, step 1; D-114). **Online exchange probe - code.**
  1. **`auth.exchangeOnline(shopId, shopDomain, sessionToken)`** - exchange of an ID token for an online token. Returns only `associated_user`, `associated_user_scope`, `expires_in` from `session.onlineAccessInfo`; the token is neither stored nor returned.
  2. **Without the shop token lock.** A test caught it: a refresh waiting behind an exchange under the same lock reads the released lock with a stale token as someone else's failed refresh and gives up with `TokenRefreshUnavailableError` (`refreshUnderLock`). The lock gives no protection: the online token is thrown away, and an online exchange can invalidate the offline refresh token at any time, not only simultaneously with a refresh. This is what step 1 checks.
  3. **Dev-only routes:**
     - `POST /api/system/online-probe` - exchange with the session token of the person who pressed; the response and the log are signs (`onlineSigns`): fields, `sub` = id, email present, `email_verified`, `account_owner`, `collaborator`, name, `locale`, scopes, lifetime. No address, names, ids or token. A Shopify refusal - 502 and its status;
     - `POST /api/system/refresh-probe` - `auth.forceRefresh`, the product path; the response - `refreshed` and the reason: `refused` (Shopify did not accept the refresh token, the shop is `needs_reauth`) or `unavailable`.
  4. **Diagnostics** - the "Online token probe" section and two buttons; output through `textContent`.
  5. **Tests:**
     - `token-lifecycle` - 2 new: the exchange asks for an online token and stores nothing; a refresh during the exchange renews the token;
     - `online-probe` - 6: signs without personal data, response and log without address and token, 502, the refresh probe, both routes only in development;
     - the `fakes` and `shop-helper` guards caught fakes without `asAuth` and `ctx.shop` by hand - fixed.
     - Reverse experiment - 8 of 8: response with a person, log with a person, outside development, offline instead of online, online session saved, token in the response, `sub` without `String`, refusal as "temporary".
     - 914 tests, Windows and `node:26-slim`.
  6. **The worker was stopped** 17:06:53-17:20:28 local (D-058).
- **I-126** (2026-10-02; stage 6, before step 2; D-114 item 1). **Numbers in the UI - with a thousands separator, one rule. "Gone from the shop: N products (M values)".**
  1. **The rule - in `t()` and `tn()`** (`public/app/api.js`): every numeric argument is written by `formatNumber` by the admin language (`adminLocale`, S-50); strings are not touched.
     - The own formatters in `operations.js`, `products.js`, `bulk-edit.js` now go through `formatNumber`.
     - The concatenation `${reason}: ${count}` in the preview totals and the row selection label on the page - too.
  2. **Ids as strings:** six places in `operations.js` - `String(...)`. Otherwise "Operation #1,234".
  3. **Guards** (`tests/ui-numbers.test.js`):
     - `Intl.NumberFormat` without a currency - only in `api.js`;
     - `t()` and `tn()` do not get ids as numbers.
  4. **"Gone from the shop".** A product is gone from the shop if the mirror has no row for it. `drafts.byId` computes `products_gone` with a query over the draft items, `draftView` returns `productsGone`. The data model did not change.
     - A value that left with a variant while the product is alive does not count the product.
     - No gone products - "Gone from the shop: N values".
  5. **Tests:**
     - `ui-numbers` - 4;
     - `rollback` - +1: a variant deleted, the product in place - not counted;
     - expectations fixed in `rollback`, `operations-routes`, `operations-page`.
     - Reverse experiment - 7 of 7. 919 tests, Windows and `node:26-slim`.
  6. **UI:**
     - local Chromium, button → API, 1333 and 1920: "Gone from the shop: 10,000 products (24,831 values)", "Page 1 of 497", "Nothing would return: there is nothing to confirm.". Screenshots - `scripts/ui-check/shots/local-gone-numbers/`;
     - in the real admin the history opened with "1,000 of 1,000", then the frame froze (TROUBLESHOOTING item 34). Three attempts - the preview was not opened there.
  7. **Diagnostics (dev)** - as it was: service numbers and ids go there not through `t()`.
  8. **The worker was stopped** 17:28:02-17:45:42 local (D-058).
- **I-127** (2026-10-02; stage 6, step 2; D-112, D-114, D-115). **The shop's people and the rights model.** Time - Europe/Madrid.
  1. **Migration `tenant/012_access.sql`** - `people`, `access_subjects`, `access_rights`, `access_changes` (DATA_MODEL). The "owner saved the settings" flag is the option `access.configured`. Applied to `sbe_t_1` at 18:17:07.
  2. **`src/core/access/people.js`:**
     - `registerPerson` - online exchange and writing `people`;
       - without `force` - only if the `person:seen` mark in Redis (one hour) has expired;
       - with `force` - always;
       - under a person lock: page requests that arrive together give one exchange, the waiting ones take its response and do not repeat the failure;
       - a response about another person (`id` ≠ `sub`) is not saved;
       - an exchange failure - a warning with the status, no token; the record and the mark are not touched, the next request tries again;
     - `shopifyLevels(scope)` - `write_X` includes `read_X`, both forms (D-115 item 2);
     - `personLabel(person)` - name, otherwise email (we store it only if confirmed), otherwise id: "User #id" is written by the page (D-115 item 1).
  3. **Where the exchange is:**
     - `sessionMiddleware({register})` - every `/api/*` request, no more than once an hour. A registration failure does not fail the request;
     - `confirmDraft` in `api-operations.js` - before the start of both an edit and a rollback, `force` (D-115 item 3). Only when the number is confirmed.
     - `server.js` passes `personRegistrar`; without it - in tests - nobody is registered.
  4. **Rights from this are step 3:** "Shopify did not answer - the last saved rights", "never registered - a refusal with clear text". At step 2 there are no rights, nothing to check.
  5. **Tests:**
     - `people` - 9: Shopify levels, showing a person; exchange and write; an hour without a repeated exchange, `force` - always, after an hour - again; an unconfirmed email is not stored; exchange failure; a response about another person; four requests at once - one exchange; middleware.
     - `operations-routes` +1: confirmation exchanges again, `force`, before enqueueing; a refusal by number - without an exchange; a failed exchange does not stop the confirmation.
     - `provision` - the list of shop tables extended.
     - Reverse experiment - 10 of 10. 929 tests, Windows and `node:26-slim`.
  6. **Live, 18:17:52:** the first request of your session registered you. The email is saved (confirmed), name and `locale` present, owner - yes, collaborator - no, scope `write_products`; the Redis mark - for an hour. In the web log - one registration per several page requests, no email.
  7. **The worker was stopped** 18:04:44-18:17:10 (D-058).
- **I-128** (2026-10-02; stage 6, step 3; D-114, D-115, D-116). **Rights in one check.** Time - Europe/Madrid.
  1. **A subject's rights** - `rightsOf(ctx, subject, config)`, `src/core/access/rights.js`: the person from `people`, their `access_subjects` and `access_rights`, the option `access.configured`. Read once per request (`req.rights`) and once per worker portion.
  2. **Order in `checkAccess`:**
     - the tool exists, the level exists, it is not retired - as at stage 5;
     - system, `ACCESS_RIGHTS=open` - allowed;
     - no `people` row - `not_registered` (D-115 item 3);
     - owner - everything, lab ones too;
     - the cap (Q-056): `read+write` on a writing catalogue tool without `write_products` at the last exchange - `shopify_scope`. Checked before rights: if Shopify does not allow it, the person reads that, not "no right";
     - before the owner saves the settings (Q-057): `catalog.*` tools - by Shopify, the others - owner only;
     - after: the master checkbox - everything except lab ones (§1.5 item 2: until the shop turns them on, stage 7); otherwise the tool's row; otherwise `no_right`.
     - A person without rights read - `no_rights`: a forgotten read does not let everyone in. A request without a person (no `sub`) - nobody, not the system.
     - Agent: before settings - nothing, after - its rows, without the cap: there is no Shopify behind it. How it relates to a person - the MCP stage (§2.4).
     - "Catalogue tools" - the `catalog.*` namespace, an extension tool is there too.
  3. **`ACCESS_RIGHTS`** - `enforce` by default, empty too. `open` - only explicitly. Web and worker write the mode at start, `open` with a warning. Nothing needs to be added to Rostislav's `.env`. Tests default to `open` (`testEnv`): what they check is not rights; rights tests ask for `enforce` themselves.
  4. **Route guard** (`src/http/middleware/access.js`):
     - `requireTool` - a core tool or `ALL_TOOLS` ("everything": the owner or the master checkbox in force);
     - `requireCatalogTool` - the bar, Details, history, "Close" (Q-053);
     - `requireOperationTool` - Stop and "Continue the queue": the operation's own tool, edit or rollback;
     - the table and variants, `GET /api/system/sync` - `catalog.view`. Cell edits - only for those with `catalog.edit.inline` at `read`;
     - dev routes of Diagnostics and extension routes `dev_only` - `ALL_TOOLS`;
     - `/api/system/status`, `/api/tools`, `/api/prefs` - without a tool;
     - the `tool-routes` guard now requires protection for GET too; exceptions are in the test with reasons.
  5. **Confirming an operation and a rollback:** after the mandatory exchange the rights are read again and the check is repeated. Otherwise the "before start" exchange would decide nothing: the route guard passed before it. Shopify did not answer - the saved rights.
  6. **Worker:** a refusal on a portion - `requestStop(batch, null, {reason: code})`, the unsent is discarded, the operation ends `cancelled`, the queue goes on. A row in flight that Shopify did not write fails with "Not allowed: <code>", it is not finished: the refusal is in force. The reason is `batches.stop_reason`, `tenant/013`. A cell edit on refusal - as it was: fails with the reason.
  7. **Who started it** (D-116 item 1): `people.byIds` → in the operation view `actorLabel` and `queueReleased.byLabel` - `{kind: 'name' | 'email' | 'id', text}`. Client: name, otherwise email, otherwise "User #id" - on the bar, in Details (a new line), in the history, in "Queue continued by …".
  8. **Refusal texts** - `refusalText` in `public/app/api.js`: "never registered", Shopify rights, no right. On loading the table, Details and the history, in the preview and confirmation of an edit and a rollback, in a cell edit, on Stop and "Continue the queue". On refusal the bar hides and no longer asks (`polling`).
  9. **Registration:** after a failed exchange the next one without `force` - not earlier than a minute later (`person:failed`). Otherwise an unavailable Shopify and `perf-script`, which Shopify does not know, would cause an exchange on every request.
  10. **`catalog.view`** - in `tools.json`: only `read`, writes nothing, 0 points per request.
  11. **The rollout order was kept:** `tenant/013` was applied at 20:16:34, before the code edit (D-116 item 2).
  12. **`perf-script` in dev** - a row in `people` with scope `write_products`, data with no special path in the code. The script is in the journal of 02.10.
  13. **Tests:** `access-rights` - 12, `access-routes` - 10 (shop 970), `access-check` rewritten, `tool-routes` - GET, table, system; `write-worker` - +2, a refusal now stops; `people` +1, `config` +1, `operations-page` +4. 962 tests, Windows and `node:26-slim`. Reverse experiment - 32 of 32, in memory (I-129).
  14. **The worker was stopped** 20:16:50-21:04:27 (D-058).
- **I-129** (2026-10-02; stage 6, step 3). **Reverse experiment - by substitution in memory.** A Node module loading hook (`module.registerHooks`) replaces the module text inside the test process, the file on disk does not change (TROUBLESHOOTING item 23 and "Quick diagnostics").
  - Why: replacing a file in `src/` brought web up under nodemon on broken code. On 02.10, 18:10:00-18:10:56 - 11 restarts. Nobody can stop web: it is in Rostislav's `shopify app dev` window.
  - Checked: during the step 3 experiment, 20:54:51-20:57:47, web did not restart once. The md5 of the substituted files is unchanged. The hook's mark shows that every substitution was applied.
- **I-130** (2026-10-06; stage 6, fixes to step 3; D-117). Time - Europe/Madrid.
  1. **Refusal and Shopify unavailability** (`src/core/access/people.js`, `exchangeTrouble`):
     - unavailable - no response (network, 10 s timeout), 5xx, 429: the saved rights stay, the next exchange waits a minute (`person:failed`);
     - refusal - any other 4xx and a response about someone else: `exchange_refused` / `not_this_person`, the mark `person:refused` for a minute. An exchange that gave a token clears both marks;
     - `session.js` and the operation confirmation set `req.personRefused`, `rightsFor` carries it into the rights - the check refuses with `shopify_refused`. Both read and write are refused, the owner too.
  2. **Test subject:**
     - kind `test` (`TEST_SUBJECT_ID = 'perf-script'`, `check.js`), only with `NODE_ENV=development` - `session.js` sets `ctx.testSubject`, the worker takes `actorSubject(actor, config)`;
     - no exchange: `registerPerson` returns `test_subject` without reaching Shopify;
     - rights - its rows, `subject_kind = 'test'` (`tenant/014`), before and after the owner's settings; without the Shopify cap, without "not registered"; `ALL_TOOLS` - by its master checkbox;
     - the label - `{kind: 'test'}`, on the page "Test subject: perf-script";
     - the `people` row from 02.10 is deleted, the master checkbox is given (data, the script is in TROUBLESHOOTING);
     - it will not be on the Access page (step 4): there are people from `people`.
  3. **Q-061:** a person without `read_products` and `write_products` - `shopify_scope` for any `catalog.*` tool at any level. Non-catalogue tools - by settings.
  4. **Product table:** the `max-height` rule with vertical scrolling is removed from `products.css`, the sticky header too. Horizontal scrolling is the `data-table`'s own, the checkboxes on the left are fixed (D-096). `--sbe-opbar-height` is no longer needed - removed from `operations.js`.
     - **The note about horizontal scrolling is wrong:** it went away together with `max-height` (`base.css`: `data-table { overflow: visible }`). Restored at 13:16 - I-132 item 4.
  5. **The bar and "a day":** the code was right - operation 468 left the bar on 03.10 at 21:10. There was no test, one was written (`operations-routes`). "Hangs" - the first row of the history, where operations are kept for 90 days.
  6. **Texts:** `errors.shopify_refused`; `errors.shopify_scope` is now general: the cap closes reading too - "Your Shopify permissions don't allow this. Ask the store owner to change them in Shopify.".
  7. **Tests:** 973 on Windows and Linux, skip and todo - 0. Reverse experiment in memory - 24 of 24: the count is now `fail + cancelled`, F6 "without timeout" gives a cancelled test.
  8. **The worker was stopped** 11:42:21-11:53:59 (D-058); `tenant/014` was applied at 11:42:14, before the code (D-116 item 2).
- **I-131** (2026-10-06; stage 6, step 4; D-114, D-117 item 7). **The Access page and `access.manage`.** Time - Europe/Madrid.
  1. **Tool `access.manage`** - in `tools.json`, `CORE_TOOLS.ACCESS`:
     - `read` - people, their rights, the journal; `read+write` - change;
     - writes `none`, preview `none`, 0 points per change, `mcp: false`;
     - before the owner's settings - owner only (Q-057, as it was in `grantedLevel`).
  2. **API** `/api/access` (`src/http/routes/api-access.js`):
     - `GET` - the mode, tools, people and what the asker can grant;
     - `PUT` - save;
     - `GET /changes` - the journal.
     - What a person can do now is the same `refusalOf` of the single check, through `rightsFromRows` and `effectiveLevel`. The page has no rights logic of its own. The Shopify cap - `whyNotMore` = `shopify_scope`.
     - The rules - HOOKS §5. `PUT` changes only the named tools; every change has a journal row; the first save sets `access.configured`.
  3. **Search - on the page, not in the API:** `GET` returns all people at once. A shop has a handful of them, no more than 500 in one save. The server loses nothing from this: `PUT` checks the rights.
  4. **The page is an "all people × tools" table**, not "pick a person - their rights" from the step 4 plan. All changed rows are saved at once. With five tools and a handful of people this is clearer. As the number of tools grows, the table scrolls sideways, the person column is pinned.
  5. **"Last here" - a date without time.** The mark is the last successful exchange, and it happens no more than once an hour. At 12:32 the time showed "11:30": it promised a precision that does not exist. D-114 asked for a date.
  6. **At 1333 the table fits.** The "Manage access" column went past the edge of the 1090 px frame. "Last here" and "Products in Shopify" were moved under the name: the table is 1066 of 1066 px. With five dropdowns on substituted data - also no sideways scroll.
  7. **The panel hides what there is no right for:**
     - `toolAccess()` and `may()` - `public/app/api.js`, once per page;
     - the menu - `data-tool` on items, `nav.js`;
     - the table - checkboxes, "Bulk edit", cell and variant edits;
     - the bar and the history - Stop and "Continue the queue" at `read+write` of the operation's tool, "Roll back" - at `read` of the rollback.
     - The pages' rights are the parameter `access`, tests give their own.
     - A response without the tool list or an error - "we do not know the rights": nothing is hidden, the server decides.
     - Diagnostics is not hidden in the menu: it is a development-only page, its actions ask `ALL_TOOLS` on the server.
  8. **There is no test subject on Access**, it shows people from `people` (D-117 item 2). It cannot make the first save - `owner_first`.
  9. **Tests:**
     - `access-api` - 4, shop 969: the mode before settings, the first save, the rules, the journal by pages;
     - `access-page` - 8: words, who gives what, search, before and after settings, D-057, the menu, a response without a list;
     - hiding - in `products-page` and `operations-page`;
     - the Access route guard; the registry - `access.manage`.
     - 989 tests, Windows and `node:26-slim`, skip, todo, cancelled - 0. Reverse experiment in memory - 37 of 37.
  10. **Live:**
      - the real admin - the owner's Access before settings and the preview of the rollback of operation 390;
      - local Chromium at 1333 and 1920 - the page; hiding through the real path for the test subject cut down to `catalog.view`;
      - the first "Save" was not pressed - that is the owner's decision.
  11. **The worker was stopped** 12:03:18-12:24:37 (D-058). No migrations.
- **I-132** (2026-10-06; per Rostislav's message of 13:03). **The product table header follows the page; horizontal scrolling restored.** Time - Europe/Madrid.
  1. **The header**, when the page scrolls, stays under the operation bar while the rows go; then it leaves with the end of the table. Only at a width from 769 px, like the rest of the desktop layout. Narrower - cards.
  2. **Not `position: sticky`:** the table scrolls sideways itself, with fixed checkboxes (D-096), and `sticky` would stick to it. The header is moved by an animation on the page scroll (`animation-timeline: scroll(root block)`). The browser moves it together with the scroll, without lag. The header columns are above the row columns during sideways scrolling too: the header is in the same table.
  3. **`public/app/sticky-head.js`** measures the start and the path:
     - again on a table redraw, a change of the table, bar and `body` size, a width change;
     - on new values it restarts the animation - Chrome does not take new variable values into a running one (TROUBLESHOOTING item 38);
     - without scroll-driven animations (Firefox for now) it sets the same position itself on every scroll.
  4. **Horizontal scrolling** - `overflow-x: auto; overflow-y: hidden` on `#sbe-products-table`. It had not existed since the morning of 06.10 (I-130 item 4 - the note is wrong): `base.css` sets `data-table { overflow: visible }`.
  5. **Checked:**
     - local Chromium at 1333, 1920 and 820 - header top = bar bottom, 91 = 91, columns match; 700 - does not stick;
     - forced row width 1700 px - scrolls sideways, checkboxes on the left;
     - the real admin, Rostislav's settings (10 rows) - the header under the bar down to the bottom of the page, at the top in its place.
     - Tests: `sticky-head` - 6, `products-page` +1; 995 tests. Reverse experiment in memory - 10 of 10.
  6. The horizontal scroll bar is at the bottom of the table. Shift + wheel and a touchpad scroll sideways anywhere in the table.
- **I-133** (2026-10-06; D-119). **Option 1 and a probe of option 2.** Time - Europe/Madrid.
  1. **The rule** (`rights.js`, `grantedLevel`): before the owner's settings, any access to products in Shopify gives `read` on the catalogue tools. No access - nothing. A non-owner's write is refused with `no_right`, and with `read_products` earlier than that - with `shopify_scope`: the cap is checked first. After "Save" - the owner's settings under the cap, as it was.
  2. **Access:** "Products in Shopify" - "Has access" / "View only" / "No access" instead of "Can edit / Can view". Above the table - an explanation that Shopify reports only the general access to products, no role details, and who edits is decided here. The mode label before "Save" - "nobody but you edits through Mintwort…".
  3. **The probe** (`src/core/access/edit-probe.js`, development only):
     - `people.registerPerson` gives `auth.exchangeOnline` the probe function. It calls it with the online token right after the exchange and does not wait: the person's request is not delayed, a probe failure costs the exchange nothing;
     - the mutations are the light mutations of a bulk operation, `productVariantsBulkUpdate` with a price and `productUpdate` with a title, on `gid://shopify/Product/1` and `ProductVariant/1`;
     - to the web log - `Edit probe` with the signs `price` and `title`: outcome, code, field, a message no longer than 160 characters. The token is neither in the response nor in the log;
     - in production there is no function: `editProbe` gives `null`, `exchangeOnline` does not call it outside development.
     - Building it into the rights - only after OK (D-119 item 2).
  4. **Tests:** `edit-probe` - 3, `token-lifecycle` +1; rewritten for D-119: `access-rights`, `access-routes`, `access-api`, `access-page`. 999 tests, Windows and Linux. Reverse experiment in memory - 11 of 11; the substitution "the exchange waits for the probe" was caught by the test with a hang (cut off at the 300 s limit).
  5. **The worker was stopped** 13:49:29-14:00:35 (D-058).
- **I-134** (2026-10-06; D-121, D-122). **The probe as a per-field cap.** Time - Europe/Madrid.
  1. **Signs** - `people.shopify_edits_products`, `shopify_edits_prices`, `shopify_probed_at` (`tenant/015`, applied at 15:34:50, before the code).
     - The probe runs at every successful online exchange, the exchange waits for it: both mutations at once, up to 4 s for a response.
     - Verdicts: "Product does not exist" - yes; `ACCESS_DENIED` and anything unclear - no; no response, 5xx, 429, THROTTLED - the sign does not change. `NULL` - not checked: a non-owner does not write.
     - To the web log - `Edit probe` at debug level, without a token.
  2. **The probe is a request of a bulk operation portion** (D-122). `writer.js` builds the light mutation request in one place (`LIGHT_REQUESTS`): `sendPortion` sends it, and `lightRequest` gives it to the probe.
     - In `edit-probe.js` - only fields and values: `products` - title; `prices` - price 1.00 and compare-at price 2.00 (above the price, so the input is valid).
     - A test compares the probe with what the worker really sends: `sendPortion` has the same document and input, a cell edit (`send`) has the same mutation and input.
  3. **Field registry:** the key `probe`. The registry does not accept an editable field without it. The probe writes exactly the fields that name it (test). title - `products`; price and compare_at_price - `prices`; the others - `null`.
  4. **Rights** (`rights.js`):
     - before "Save" a writing catalogue tool is `read+write`, the other catalogue tools are `read`; the repeated cap in `grantedLevel` is removed (F4);
     - a cap per tool: the probe gave no field - `shopify_scope`;
     - a cap per field - `fieldRefusalOf`: `shopify_products`, `shopify_prices`, `shopify_unprobed`. Not a person - no cap.
  5. **Where the field is checked** - `checkAccess({field})`:
     - a cell edit, "overwrite", "retry";
     - confirming an operation and a rollback - now also without `registerPerson`;
     - the worker before a batch and a portion - the operation's field or the fields of the batch's open edits.
  6. **Responses and panel:**
     - `/api/tools` → `fields`; `/api/access` → `shopify.titles`, `prices`, `probedAt`;
     - a cell opens by field; in the preview - words in the place of confirmation;
     - Access - "Shopify lets them edit titles: …; prices: …"; the bar - "Stopped: the author's Shopify permissions no longer allow editing prices".
  7. **Tests** - 1014, Windows and Linux. Reverse experiment: the first time 38 of 49 (16:11-16:22), after D-122 - 51 of 51 (16:49-17:11, two runs).
  8. **A time-dependent test:** `edits of cells during an operation` failed under video rendering - 2197 ms against the usual 140-180. The second turn hit the 200 ms time quota. The test clock now stands still (`clock: () => 0`).
  9. **The worker was stopped** 15:35:23-16:04:40 and 16:32:24-16:38:00 (D-058).
- **I-135** (2026-10-06; Rostislav's message of 18:19). **A locked cell says why.**
  1. **`cell.js`:** a cell from `extra.locked` sends the event `data-table-cell-locked` on click (through `Helper.cast`, on `document`). It is marked with the class `data-table-is-locked`. The departure from the donor is noted in the file and in SOURCES.
  2. **`products.js`:**
     - `lockedCells` puts into `extra.locked` the fields that are edited in place but are not open to this person - with the reason's words. For both a product and a variant;
     - `sayWhyLocked` - one listener on `document` for both tables: shows the words in the app's message box (`message`, 6 s).
     - The box is a yellow warning ("Warning"), not a green "Notice": green reads as "saved" (message of 07.10, 11:06).
  3. **Words:**
     - Shopify does not let the field be edited - the field's refusal text (`errors.shopify_prices` etc.);
     - no right to cell edits - `products.locked_no_right`: "You can view this, but editing it needs the store owner's permission."
     - A field that nobody edits in place is not locked, only read - it stays silent.
  4. **Check:**
     - `products-page` tests (+3);
     - reverse experiment 7 of 7. At first 6 of 7: the page listener was left over from the side panel of the previous test. Now the test removes it, and the page must hang its own;
     - local Chromium at 1090 and 1677 px (admin 1333 and 1920): a test subject with cell edits at read, a click on the price - a box with words, the editor did not open, SKU is silent.
     - 1016 tests, Windows and Linux. The variant "Shopify does not let prices be edited" is seen only by a second staff member - Rostislav checks.
- **I-136** (2026-10-07; Rostislav's message of 11:35). **Two people with the same name.**
  1. `people.byIds` and `people.all` (`tenant.js`) mark `name_shared`: more than one person of the shop is called by this name. The name is compared case-insensitively and without surrounding spaces. `byIds` looks at all people, not only the requested ones: the bar's list may have one author, and the namesake is the owner.
  2. `personLabel` adds `also`: the confirmed email, otherwise the id. `personText` writes "Name (email)" or "Name (User #id)".
  3. So - everywhere a person is shown: the list of people and the change journal on Access, "saved by" in the mode text, "Started by" on the bar, in Details and the history, "who continued the queue".
  4. The email next to the name is visible to the same people who see it now for a person without a name (D-115 item 1).
  5. **The worker was stopped** 11:38:43-11:40:22 (D-058).
- **I-137** (2026-10-07; Rostislav's message of 12:57). **Before the write - the current value; write pause on the bar.**
  1. **The cell.** Before (stage 3, I-090) it showed the value of the open edit over the mirror while the edit was in progress. Bulk operation rows are such edits too, and the table showed the future price in advance. Now:
     - the cell value is `currentValue`: the mirror's, until the edit is written; the edit's, when `applied`. It is computed by the status of the edit itself; for one marked "replaced" - by the status of the new one;
     - the waiting one is `waitingValue`, `pending` or `sending`: a line under the value, "Waiting: …" or "Sending: …", in grey italics (`.sbe-edit-next`; the cell wraps the line - `flex-wrap` with such a line);
     - the editor and `seen` - still from the waiting value (`shownValue`): the next edit continues the chain (D-048).
  2. **The bar.** A running operation under a write pause (development, Diagnostics) - `writesPaused` in its view: "Waiting - writing paused", with no time estimate; the same in Details. The sign is set by `viewsOf` by the worker's rule: `writesPaused` from `write.js`, now an export.
  3. **Check:**
     - tests: +3, five `products-page` tests rewritten; reverse experiment 12 of 12; 1021 tests on Windows and Linux;
     - local Chromium, through the real path, only `sbe-seed`, 1090 and 1677 px. Under the pause a price edit - "$69.72" and under it "Waiting: $69.73"; the operation bar - "Waiting - writing paused" with no time. The operation was stopped before the pause was lifted - 0 writes. The edit was written by the lifted pause.
     - The layout was wrong the first time: the waiting line stood in the value line and was cut off. Fixed by wrapping.
  4. **The worker was stopped** 13:05:21-13:10:22 (D-058).
- **I-138** (2026-10-07; D-123 item 3). **Diagnostics - "everything" only.**
  1. The extension loader's `addPage` passes the menu item's `tool`, as for core items. Diagnostics names `'*'` (ALL_TOOLS).
  2. `GET /api/tools` returns `all` - one check with ALL_TOOLS (the owner or the master checkbox in force). `may(access, '*')` on the client goes by it; `nav.js` hides the item.
  3. The same circle sees it that the Diagnostics routes (`ext.js`) answer: the owner and the master checkbox. The request was "owner only"; the master checkbox by definition is "everything", and the routes answer it. Separating it - a separate decision.
  4. Tests: `access-page`, `extensions` +1, `access-routes`, `tool-access`. Reverse experiment 5 of 5. 1022 tests. Live - local Chromium (without the checkbox - no, with it - yes), the owner - the real admin.
  5. **The worker was stopped** 13:58:03-13:59:19 (D-058).
- **I-139** (2026-10-14; D-124 item 8, S-90; **fixed 16.10 per the Revizor's R-1**). **The Partner API version is `2026-07`, the same as the Admin API.**
  - It was: "`2026-10` - the documentation names only it; Partner API has its own version line". This is wrong.
  - Partner API is in the common quarterly list: "GraphQL Admin API, Customer Account API, Events, Function APIs, Partner API, …"; supported are 2026-01, 2026-04, 2026-07 (until 16.07.2027) and 2026-10 (https://shopify.dev/docs/api/usage/versioning).
  - `activeSubscription` is described under 2026-07 (https://shopify.dev/docs/api/partner/2026-07/queries/activeSubscription). One version for both APIs - fewer discrepancies; moving to a new one - together with the Admin API.
- **I-140** (2026-10-16; Rostislav's message of 17:15, AUTOPILOT §10). **The check before sending to the Director - `scripts/mail-check.js`.** Looks in the files to be sent for the values of the secret `.env` keys (8+ characters; narrowed on 16.10 - values like `NODE_ENV` gave false alarms), email addresses and tokens; prints only the file, the line and the kind of finding, not the text itself; exit 1 - do not send. The script is in the project repository, not in scratchpad: the step is repeated after every autopilot step (CLAUDE.md item 7). It is not put into the correspondence clone.
- **I-141** (2026-10-16; stage 7, step 1; R-23). **The Free month is a calendar month, from `first_installed_at`.** The k-th Free cycle starts on the same day of the month as the first install, k months later; a day that does not exist in the month (the 31st in June) - the last day of the month. The clock is the database's (`first_installed_at` is written by `NOW(3)`, D-053), the comparison is with `NOW(3)`. Not "30 days": "will renew on the 16th of each month" is clearer to the owner. `cycle_key` = `free:<k>`. **The boundary is at the same time of day as `first_installed_at`, in UTC** (the database clock is UTC, `pool.js`): month k starts at `first_installed_at + k months`, to the millisecond. The date on the badge "renews DD.MM" is shown in the shop's time zone (`Shop.ianaTimezone`) - step 5 (R-33).
- **I-142** (2026-10-16; stage 7, step 1; R-23). **Months of an annual plan - from the first direct request that saw the year.** For `ANNUAL` the Shopify cycle is a year (S-90), while points are monthly (D-089). Shopify's `startTime` cannot be compared with our clock (D-050). So the anchor is `NOW(3)` at the moment when a direct `activeSubscription` first returned a new `startTime` (`shop_points.paid_anchor_at`); the k-th month is k calendar months from the anchor, as in I-141. A new `startTime` (the next year) is a new anchor. `cycle_key` = `paid:<startTime>:m<k>`; for `EVERY_30_DAYS` - only `m0`. A top-up on an upgrade in the same cycle - `<cycle_key>:up:<handle>`.
- **I-143** (2026-10-16; stage 7, step 1; R-21). **Reserve model: the reserve is subtracted from the balance.** A reserve moves points from `balance` to `reserved`; `balance + overdraft_allowed` can be spent. A cut and a new cycle touch only `balance`, a running operation lives out within its reserve, there is no negative (D-124 item 2; `CHECK` in the table). Settlement: what was written is spent, no more than the reserve; the remainder is returned if the reserve is from the current cycle, otherwise it lapses (points do not carry over, §3.1) - with a `lapse` journal row.
  - **Clarified by the Revizor's round 2 (R-30):** a cut is `balance = min(balance, before)`, `before = max(0, Free points − spent in the Free cycle − held in this Free month)`: the month's result does not depend on the order of events. A reserve remembers the `cycle_key` and `free_cycle_index` of its time. Its `spent` at settlement goes only into the counters of its own cycle and its own Free month, if they are still current. Merging the trial with the first paid cycle moves open reserves to the new key - they continue.
  - **Clarified by round 3 (R-35, R-37), and so in the step 1 code:** "held" is counted differently - **a top-up by `cycle_key`** (reserves of the current cycle), **a cut by `free_cycle_index`** (all reserves of the current Free month, on any plan). Entering Free (any of the three paths) **switches the shop's cycle to `free:<k>`** with `cycle_allotted` = Free points. At settlement, the remainder of a reserve of the plan left in the same Free month is returned **no higher than the ceiling** `Free points − spent in the month − other held − free`, the rest is `lapse`. The Revizor's example (Free 500, trial 5,000, reserve 4,000, written 100) - 400 in both orders (test).
- **I-144** (2026-10-16; stage 7, step 1; R-25). **`src/core/db/points.js` is the only place where one transaction writes both `sbe_core` and the shop's database.** The primitives take the whole `shops` row and inside the transaction re-read it under a shared lock (`LOCK IN SHARE MODE`; fixed per R-37 - it was "FOR UPDATE") and check: the same `db_name`, the same `revived_count`, not `redacted`, server `default`; `ctx.points` is bound to the same row as `ctx.dbName`. ARCHITECTURE corrected.
  - **Clarified by round 2 (R-31):** `revived_count` is checked too - the old and the new shop database have one name (`provision.js:19-24`), only the generation tells them apart; the reserve's `db_generation` is from the locked row (`LOCK IN SHARE MODE`). A reserve - only for `active`; settlement and return - for `uninstalled` too. A repeated reserve key of a closed one or with different points - the refusal `reserve_conflict`. Lock order: `shops` → `shop_points` → `point_*` / `shop_plan_trials` → `points_ledger`.
- **I-145** (2026-10-16; stage 7, step 1; R-29). **Trial points - per plan, once.** Shopify counts trial days per plan over 180 days (offer-free-trials, checked 16.10). That a subscription gets a new `trialEndsAt` after a reinstall or extension is **a conclusion, not a quote**: the page does not say it (R-37), it is checked live (MANUAL-TESTS, stage 7). An accrual key by `trialEndsAt` would give full points for every piece of the trial. So `shop_plan_trials` stores `points_credited` and `points_spent` per plan: the first piece - the full trial points; the next ones - by `trial.on_resume` (Q-070).
  - **Clarified by round 3 (R-34), and so in the code:** the remainder is counted by the primitive `startTrial` itself under the locks - `max(0, credited − spent − held by reserves of this plan's trial)`, not by the calling code. For a continuous trial this equals the free balance, so the formula depends neither on the piece's key nor on whether `trialEndsAt` is new: a repeat with the same `trialEndsAt` after a cancel gives the remainder, not nothing. A trial piece **does not take away Free points**: `balance = max(balance, remainder)`. Open trial reserves move to the new piece - their remainder does not lapse. `full` - full points only for a piece that did not exist yet.
- **I-146** (2026-10-16; AUTOPILOT §3 item 7). **Three rounds with the Revizor - for each check of a step separately:** for the step plan (§3 item 1) and for the step code (§3 items 2–3). The plan of step 1 of stage 7 went through three rounds (the third without blockers - to work); the Revizor checks the code of step 1 in its own rounds. Otherwise the code of a step whose plan was discussed for three rounds would go out unchecked, while §3 item 3 requires calling the Revizor after the code.
- **I-147** (2026-10-16; stage 7, step 1; R-34…R-36). **Three transition primitives, not an accrual for every case:** `enterFree` - entering Free (trial cancelled, deletion on a paid plan, natural end of a paid plan): the shop's cycle becomes `free:<k>`, `cut` or `fresh` (`fresh` - once for each paid cycle that ended, key `free:<k>:after:…`); `rollFreeMonth` - the Free month rolls over while the shop is on a paid plan or a trial, without accrual (`free:<k>`, `allotted = 0`); `startTrial` - a trial segment (I-145). On Free the month rolls over by accrual (`accrueCycle` with `free`); `rollFreeMonth` on Free is refused with `on_free`. *Amendment per R-38 and R-41:* the shop's cycle after entry is a span `free:<k>:cut:<P>` or `free:<k>:fresh:<P>` (I-148), `after` is removed from the call; on Free `enterFree` does nothing.
- **I-148** (2026-10-16; stage 7, step 1; R-38). **The result of a transition does not depend on whether the reserve is settled before it or after.** The reference is "settled, then the cycle changed"; the reverse order gives the same.
  - Entering Free is a span with the key `free:<k>:<rule>:<P>`, where P is the cycle we left. The span differs from `free:<k>`: otherwise a reserve of an earlier Free span of the same month would count as "its own" and be returned without a ceiling. Example: Free reserve 400, the paid plan spent 300 in the month, leaving - 400 + 300 > 500.
  - `cut`: the remainder of the reserve of cycle P (of the same month or earlier ones) and of the reserve of the same Free month is returned up to the ceiling: `cycle_allotted − spent in the month (with this spend, if it belongs to the month) − held by the other reserves of the month − balance`. Checked by substitution; for one and several reserves this is exactly the reference; the Revizor proved it in general form (round 2 on the code). A spend of a reserve of a previous month does not go into the month. "Spent" means all spends of the month on any plan: `free_only` is not built (C-3, I-152), so R-44 is withdrawn.
  - `fresh` (Q-069, option 1) - only after a paid plan: balance = the Free points, without subtracting what is held; the month count starts from zero. Open reserves of the month get `free_cycle_index = NULL` - they count toward no month; their remainder burns with their cycle.
  - A reserve that survived two transitions in a row follows the same rules against the cycle it finds. A remainder never raises the balance above what this cycle gives: on Free - the month ceiling, on a trial segment - `max(B*, T*)` with growth (I-153). It may be below the reference; it may not be above. *Per R-49:* "not above" holds because the top-up erases the picture of the segment (I-153). *Amendment of 16.10 per R-43:* the earlier wording "not above the Free ceiling or burns" was wrong - the reserves of the trial itself were carried over to the new segment and returned in full. A trial reserve through "cancel → resume" now repeats the reference exactly (I-153).
- **I-149** (2026-10-16; stage 7, step 1; R-39). **Transactions of `points.js` - READ COMMITTED and retry on 1213 and 1020**, like the edit of `tenant.js` (I-092, D-072).
  - Under REPEATABLE READ, looking up a not yet existing reserve key with `FOR UPDATE` locked a gap of the unique index (S-57): the first reserves of two different shops in the same gap waited for each other's insert.
  - The snapshot was held only because before the first lock there were only locking reads (replacing with "without `.forShare()`" gave 1020).
  - READ COMMITTED takes no gap locks and holds no snapshot. Everything of one shop queues on its `shop_points` row, so plain reads after it see what the previous one left.
  - Opening a shop by two processes at once locks the `shops` row for writing: the `shop_points` row to queue on does not exist yet. The second waits and finds the first one's row - both with the same first cycle and with a different one. *Amendment per R-46 (a):* "the second rereads after the cycle key" did not help with different first cycles - the second got 1062.
  - Retries are written to the log (`debug`) and counted (`pointsRetries()`), as in `tenant.js` (R-46 b).
  - The test is six rounds: three openings (in even rounds one has a paid first cycle) and four reserves of two shops at once; retries - 0. One more test - shop/redact in the middle of a spend.
- **I-150** (2026-10-16; stage 7, step 1; R-40 R2). **A manual movement on Free moves the month ceiling too** (`cycle_allotted += delta`).
  - Without this, subtracting the balance in the ceiling (needed for the precision of I-148) would eat a manual support accrual, and would return what was spent.
  - With this, the manual movement is "on top of the Free points": the reserve of the plan we left does not touch it. Example in the test: cut to 0, support +100, reserve settlement → 500, as in the reference. Without shifting the ceiling - 400, without subtracting the balance - 600.
- **I-151** (2026-10-16; stage 7, step 1; R-38). *Replaced by I-153 (R-43).* **A trial segment takes from the remainder of the cycle that left as much as it added itself.**
  - The segment starts with `max(B, T)`. The reference for a reserve of the cycle that left, with remainder L: `max(B + L, T)`.
  - Hence: of what such reserves leave, the first `max(0, T − B)` is taken by the segment, the rest is returned. This is `shop_points.carry_key` and `carry_absorb` (core/006).
  - It differs from the former "burns" when T < B + L: resuming with a small remainder, `on_resume = none`, a manual accrual on Free.
  - A new cycle and entering Free reset the carry. A top-up, merging and extension of the same trial keep it.
- **I-152** (2026-10-16; stage 7, step 1; remark of the Director C-3, approved by Rostislav on 16.10, 20:12 - as relayed by the Director). **The switch in `config/business.json` has only the built variants.** **Do not change without Rostislav** (R-54): this is his decision about scope, recorded by the engineer; QUESTIONS-ROSS has a request to confirm it so that D-… can be written. **Confirmed on 17.10 - D-126.**
  - This is: a safe default (AUTOPILOT §4), recommended by the engineer and the Revizor, decided by Rostislav. The rest is not built: each variant is one more branch in the code that counts money, with its own tests and reverse experiment.
  - Where the safe and the recommended coincide, there is no decision - no key, the rule is in code and here:
    - cancelling on a trial is always a cut (`leave_to_free.on_trial_cancel` removed, Q-068 option 2 not built);
    - "spent in a Free month" - all spends since its start on any plan (`free_cycle.spent_counts` removed, `free_only` not built; the field `free_only_spent` deleted, core/007);
    - the next trial segment - the remainder of the trial (`trial.on_resume` removed, `none` and `full` not built, Q-070).
    - a direct plan request on confirming a bulk operation - always (`plan_check.direct_on_bulk_confirm` removed per R-52: `true` is the default, recommended and the letter of D-124 item 3, `false` is nobody's).
  - Both variants remain for `trial.own_cycle` (Q-066), `leave_to_free.on_paid_end_early` (Q-068), `leave_to_free.on_paid_cycle_end` (Q-069), `plan_check.direct_on_cell_edit` (D-124 item 3). Numeric keys are untouched.
  - A removed key in the file makes the start fail with words: what is built and which question (`src/core/points/business.js`, `NOT_BUILT`). In QUESTIONS-ROSS, the variants not built read "not built; if you choose it, I will write it, about N h".
- **I-153** (2026-10-16; stage 7, step 1; R-43, instead of I-151). **A trial segment remembers the cycle it left, and a reserve opened before the segment is settled first against that picture.**
  - What it remembers (core/007, `shop_points.carry_*`): the key of the cycle left; the balance then - B*; the points of the segment - T*; the last reserve of the shop; if Free was left - its month, ceiling (`cycle_allotted`) and spent in the month.
  - A reserve opened before the segment is settled as it would have been settled before it:
    - against the picture: its own cycle - the whole remainder (ΔB = L); Free - the ceiling `freeBack` by the snapshot; otherwise 0;
    - if it is a reserve of this same trial - the trial remainder grows by L (ΔT = L): `remaining` = accrued − spent − held.
    - Return: `max(B* + ΔB, max(0, T* + ΔT)) − max(B*, max(0, T*))`. B*, T* and the spent in the snapshot grow - the next reserve sees what the previous one left. *Amendment per R-50:* T* is stored without clipping - below 0 if the trial spent points that were accrued to it manually; it is clipped only in the maximum.
  - Trial reserves are no longer carried over to a new segment. Each segment has its own key `trial:<handle>:<trialEndsAt>:<n>`: the same `trialEndsAt` after a cancel is a new segment, not the old one (otherwise a reserve of the old segment would be "its own" and would be returned in full).
  - Checked by substitution and tests: "cancel → resume" in three orders (4 900), with a manual accrual in between (500, not 800), with a change of the Free month (4 900), two trial reserves (5 300, not 5 500), a trial of another plan, two Free reserves at the start of a trial - settlement and release (5 300).
  - A new cycle, entering Free and a top-up erase the picture; merging keeps it. A new segment draws it again. *Amendment per R-49:* a top-up raises the balance to `max(B, A' − spent − held)`, and a return by the old picture would lie on top of it. Now a reserve opened before the segment burns after a top-up - no more than the settlement before it would have given.
  - *Amendments per R-48 and R-51 (16.10, after round 3):*
    - The next segment is the same trial: `spent_in_cycle` = spent by the trial over all segments. A spend of an old trial reserve, settled on a segment or on a merged paid plan, goes there too (`continuedTrial`). A top-up also holds the open reserves of the trial the cycle is merged with. Otherwise extension or resume → merging → top-up gave an extra 4 900.
    - A copy of a trial that has already become a paid cycle (`trialEndsAt` not later than the start of the paid plan - Shopify's clock with Shopify's clock; or the paid plan is merged with this segment) is not a new segment: `started: false, stale: true`. This is an assumption until the live check (R-56, plan of step 4).
- **I-154** (2026-10-16; stage 7, step 2; plan - three rounds of the Revizor, R-58…R-69). **The plan and the lab of a shop are in one access check, after the rights of people, for all subjects.**
  - The shop registry reads "availability" - the plan and the enabled lab tools (`shopAvailability` in `src/core/tools/registry.js`):
    - once per shop context (in web - a request, in the worker - a job turn, about 5 s), cached on the `ctx` object;
    - only when the check asks: the registry does not touch the database for a list;
    - a failed read is an exception: 500 in web, a job retry in the worker. No default plan and no empty lab - otherwise a database failure would stop an operation for good (R-62 c).
  - **The plan by the subscription copy:** `trial` and `active` - by handle; `none`, `frozen` and no copy - the default plan.
    - `frozen` is an **assumption by analogy** (R-64): the meaning of freezing is not described in App Pricing. For the old Billing API: "if a merchant stops paying their bills, or closes their store, then Shopify suspends the recurring app charge" (Partner API 2026-07, `SubscriptionChargeFrozen`). Unpaid is the safe value; after unfreezing the plan will return.
    - A handle that is not in the file - the default plan and a warning once per process.
  - **Order:** rights of people and field ceiling → plan and lab. The refusal itself says whose reason it is: rights - the panel hides; plan or lab - shows (§1.4, R-58). `/api/tools`: `access` - rights of people; `refusal`, `lab`, `plans`, `plan` - alongside.
  - **The lab is decided only in `checkAccess`** (R-61): the main checkbox gives rights to a lab tool too, while whether it is enabled is decided by the shop. The exception in `rights.js` is removed.
  - **`system`** gets a refusal by plan: the plan is a property of the shop. `ACCESS_RIGHTS=open` opens the rights of people, not the plan.
  - **Rollback** (`catalog.bulk.rollback`) is never `not_in_plan` (§1.5 item 6, §3.3).
  - **A running operation when the tool left the plan** stops at the next portion, as on a right revoked. What was written stays, the reserve remainder follows the settlement rules.
    - Why it does not "live out", as with the points cut (I-143): I-143 protects an operation from a cut of *points* - it runs in its own reserve. Here *access* disappears, and access is decided by the plan, like the rights of people.
    - A rollback of what was written goes through.
  - **A registry without a shop** (no `ctx`) - refusal `no_plan`, like `no_rights` when rights are not read.
  - **An extension route that is not `dev_only`** - refusal at mounting (R-59). The path "route → its tool → check" comes with the first such extension.
- **I-155** (2026-10-17; stage 7, step 3; plan - two rounds of the Revizor, R-76…R-96). **Points are spent through a reserve in the spend transaction and settled by what was written.**
  - **The reserve is in the transaction that creates the spend** (`tenant.js`: `operations.enqueue`, `changes.createEdit`, through `ctx.points.within`). A batch of an operation or a paid edit cannot be created without a reserve, neither by a route nor by a test. A shortage is `NotEnoughPointsError`: the transaction rolls back, nothing is created; routes answer 409 `not_enough_points` `{needed, available}`.
    - A repository without a shop row (`createRepositories(…, {shop})`) makes no spends.
    - Lock order: rows of the shop database (queue lock, draft, batch, product, edit) → `shops` (S) → `shop_points` → `point_reserves` → `points_ledger`.
    - The shop's numbers are opened (`ensurePoints`) **before** the spend transaction, in its own transaction (R-83): opening takes `shops` FOR UPDATE.
  - **The price is data** (R-85): `cost.points` of the tool from `tools.json` (for a cell edit and a bulk operation - 1 per product, for a rollback - 0). Reserve = price × products. At price 0 - a reserve of 0 (R-91), the worker's check is one for all `bulk_edit`.
  - **Settlement is by what was written** (R-77): distinct products `applied` with `remote_applied_at` not NULL - the rule `products_applied` (`settleBatch`). "Already so" (I-106) is free.
    - Sum = (reserve / products in the reserve) × written. The denominator is `batches.products_total`, for an edit - 1. Not more than the reserve.
  - **Settlement is one idempotent function** `settleOverReserves` (`src/core/points/settle.js`). It reads the rows of the shop database through `ctx.repo.spending`, before its own transaction: for a finished spend they are final (R-95).
    - It is called by: the worker after a turn; `stopOperation`; the sweeper once a minute - by `shop_points.reserved > 0`, with the whole shop row, from the injected `repo` (R-78, R-82 a); `shop/redact` - `all`, before the database is deleted.
    - Reserves of an old generation and of a shop without a database are released by the sweeper (`releaseStaleReserves`).
  - **Replacement and leaving a conflict** (R-79, R-80, R-89):
    - first the reserve of the replaced or resolved cell edit is returned, then the reserve of the new one is set - in one transaction;
    - a row of an operation or a rollback has no reserve of its own: the batch pays for it, by what was written;
    - Use and Retry of a `bulk_edit` row - 1 point;
    - leaving a conflict or an error of a rollback row is free, even at zero. The whole chain is free too: the row being resolved is a rollback row or an edit without a reserve row;
    - cell edits created before step 3 have no reserve, and leaving their conflict is also free - a one-time leak; in the live database there are no unresolved latest field edits in `conflict` or `failed` (the Revizor's SELECT of 17.10, 01:48).
  - **History** (R-81, R-90): `reserve`, `spend`, `release` - by the author of the batch (`subjectOfActor`; the test subject is a person), with the tool, batch and edit. `lapse` - by `system`: the remainder burns at the cycle change.
  - **`no_reserve`:** a `bulk_edit` operation without an open reserve - a stop with this reason (a safety net). The worker does not check cell edits by reserve.
  - **Reserves of edits are deleted together with the edits** - in the journal cleanup, by id, only closed ones (R-96). The reserve has no term of its own: an unresolved conflict lives in the journal longer than the term, and the freeness of leaving it asks its reserve. Without the cleanup - ≈ 12 MB a year for a busy shop.
  - **Return after redact** (R-94): `markShopActive({revived})` - the transition to `active`, `db_name` and the growth of `revived_count` in one UPDATE after provisioning.
  - **Tests** run on their own copy of `sbe_core` - `sbe_t_core`. It is created by the global setup `node --test --test-global-setup` and deleted after the run; `testConfig` without `SBE_TEST_CORE` refuses (R-76, R-82, R-92).
- **I-156** (2026-10-17; stage 7, step 4a; plan - three rounds of the Revizor, R-104…R-123). **Time is caught up under the `shop_points` lock, the subscription copy is ordered by the moment of the request.**
  - **The main rule of step 4.** Every points transition is decided under the `shop_points` lock and by what is in the database under the lock, not by an answer in hand. Lock order: `shops` (S) → `shop_points` → `shop_plans` → `point_cycles` / `point_reserves` → `points_ledger`. For this the primitives have variants `…Within(trx, …)`: `accrueWithin`, `rollFreeMonthWithin`, `enterFreeWithin`, `startTrialWithin`, `savePlanWithin`. The earlier functions are wrappers with their own transaction.
  - **`catchUpWithin`** - the Free month the shop is in now (`freeMonthAt` from the anchor). On Free it comes with points, on a paid plan and a trial - without them. The choice is by the row under the lock (R-107 a).
    - `accrueWithin` with `free` for a shop not on Free - refusal `not_on_free`.
    - `now` is a moment of our clock instead of `NOW(3)`: for tests and for executing the leaving in time order (4c). A moment earlier than the month of the row changes nothing.
  - **Where it catches up:** in `ensure` (in its own transaction, after opening), in spend transactions before the reserve (`enqueue`, `createEdit`: `within.catchUp`), as the first step of every transition (4b, 4c). In the spend transaction it does not take `shops` FOR UPDATE, so R-83 does not interfere.
    - A "not enough" refusal is by the points of the new month, and the month stays rolled over: `ensure` caught it up, while the spend transaction rolled back.
    - Catching up inside the spend transaction closes only the window between `ensure` and the transaction - milliseconds, if the month boundary falls into this window. Tests do not catch it (reverse experiment T1, T2): a test cannot place the month boundary into this window.
    - **Why it is not dangerous without it** (D-122; the Revizor, R-124). A month boundary in this window - the reserve is made from the remainder of month k: not more than 500 − spent in k. Month k+1 then gives 500 by reset, and what the reserve did not spend burns (the rule of step 1, I-143) - the shop gets no more than the norm. A refusal by the remainder of the old month passes on a retry milliseconds later: the next `ensure` is already in k+1. The call is kept - it is the main rule of the step, and the same call will close the window for `leave_at` (4c).
  - **The subscription copy** (R-56 a, R-112): `requestedAt` = `requestMoment()` - `NOW(3)` of the database before the request; required. `checked_at` = `requestedAt`.
    - No row - `INSERT IGNORE`; there is one - `UPDATE … WHERE checked_at < requestedAt`. The answer returns `{applied, plan}`; with `applied: false` nothing follows (R-104).
    - `noteShopPlanFailure(…, {requestedAt})` - the same order.
  - **The anchor of the paid cycle** is not passed (R-109 e, I-142): a new `startTime` - `NOW(3)`, the same one - the earlier anchor. A passed `anchorAt` is refused with `bad_anchor`.
  - **`top_up` on a trial segment** - refusal `top_up_on_trial` (R-56 d).

- **I-157** (2026-10-17; stage 7, step 4b; plan - three rounds of the Revizor). **Partner API on the twin: the answer and its consequences in one transaction, the shop number is stored.**
  - **Connector** `src/connectors/shopify/partner.js`.
    - `PARTNER_API_TOKEN` and `PARTNER_ORG_ID` in `.env` - both or neither (checked at start). Without them - `not_configured`, nothing goes out.
    - A failure is only a code: `not_configured`, `no_shop_id`, `no_app_id`, `rate_limited` (429 and "Too many requests"), `timeout` (5 s), `network`, `bad_answer`, `graphql`. No token, no body, no headers.
    - `copyOfAnswer`: `null` → `none`; without `currentBillingCycle` with `trialEndsAt` → `trial`; otherwise `active`; the plan is the first non-empty `items[].handle`; `pending_handle` - from `pendingUpdate.items`.
  - **Limiter** `partner-limit.js` (R-110, R-117): one Lua script, a hash `{w, n}` with a window by Redis `TIME`, the expiry is set by every call; 3 slots per window.
    - Priorities: high - ceiling 3, waits up to 1 s; medium - ceiling 2, up to 2 s; low - ceiling 1, does not wait.
    - No slot in time - `rate_limited`, the earlier copy.
  - **`appId`** - Admin `app { id }` (`CURRENT_APP`), once per process, in the closure of `createPlanCheck` (not a global variable).
  - **`shopId`** - `shops.shopify_shop_id` (migration `core/008`). It is written by `refreshShopCurrency` in the same request as the currency (`shop { id currencyCode }`), as a separate attempt: a failure of one does not hinder the other. `shop/redact` zeroes it.
  - **`applyAnswer`** - one transaction (R-104).
    - Steps: `sameShop` (active, uninstalled) → `shop_points` FOR UPDATE → the earlier copy FOR UPDATE → `savePlanWithin`. Not applied - nothing. Applied - `catchUpWithin`, then `followAnswerWithin` by the written copy and the row under the lock.
    - A "live" answer is trial or active with handle ≠ `plans.default` (R-120); the rest in 4b - nothing (leaving is 4c).
    - Transitions: a trial segment; a new key - `reset` or `join` (`trial.own_cycle`), `after_trial` in both (R-56 b), `paid` always (R-56 c); the same cycle on Free - return (R-105); the same cycle, a higher plan - `top_up`; a lower one - nothing.
  - **R-56 b:** "the trial segment has already become a paid one" - only by `point_cycles.after_trial`. The comparison `trialEndsAt <= paid_cycle_start` is withdrawn: the documentation does not promise that the paid plan starts no earlier than the end of the trial. `join` writes `after_trial` = `joinedWith` by default.
  - **Return into the same cycle** (R-105, R-114, R-121, R-127, R-128):
    - spent - `spent` of the settled reserves of the cycle, of its trial (R-48; test R-127) and of Free with `created_at` ≥ the start of the points month: `paid_anchor_at` + `paid_month_index` months (for an annual plan - not the anchor of the year, R-128 a); held - the open ones of the same;
    - balance = **max(0, plan points − spent − held)** - it is set like the numbers of any cycle, not "no lower than before" (R-128 b, round 2 of the code). Free points accrued while the shop was on Free do not pass into the paid cycle (§3.1): otherwise every Free month boundary would give up to +500 above the norm. Example - the test: 5 000, spent 4 800, leaving, a Free month (+500), return - 200, not 500;
    - open Free reserves after the start of the month pass into the cycle;
    - the key is `<key>:back:<n>`, `allotted` is the balance the return set.
  - **`startTrialWithin`** admits `uninstalled` too: the answer about a deleted shop is executed, the numbers wait for its return (the Revizor's note of 04:15).
  - **The moment of the request** (R-130, round 2 of the code): the connector takes the database's `NOW(3)` (`moment`, in `server.js` - `requestMoment`) after the limiter issues a slot, right before `fetch`, and returns it with the answer `{copy, requestedAt}` and with the error (`PartnerError.requestedAt`). A request that did not go out (`not_configured`, no number, no slot) is marked with the moment of the failure.
  - **Attempt limit per shop** (R-129, round 2 of the code): one attempt per shop and way per interval (`ATTEMPT_GAP_MS`: confirmation and edit - 10 s, opening and return - 60 s), whatever the outcome - a failure too. Redis `SET … PX … NX` (`keys.partnerAsked`); not passed - `checked_recently`, nothing sent and nothing marked. Otherwise a shop that gets a 409 again and again or keeps opening a page would occupy high-priority slots of everyone else, exactly when they are few. `POST /api/system/plan/check` holds to this limit, `planStale(1)` is removed.
  - **The plan in the answer** (R-131 a): the first non-empty `items[].handle`. `SubscriptionItem.handle` is "the plan or event handle": while there are no usage prices, all items are the plan. When overage comes through usage (D-124 item 7), the plan is the item without `usage`.
  - **Where it is asked** (`src/core/points/plan-check.js`, `checkPlanQuietly` - the check's own trouble does not hinder what called it):
    - confirming `bulk_edit` - high, before the second access check, then `forgetShopAvailability`;
    - the confirmation guard (`requireTool` with `onPlanRefusal`) - high, only on a `not_in_plan` refusal by the old copy: a shop that has just raised its plan does not get a refusal. A refusal by rights of people asks nothing. One time per request (`req.planChecked`);
    - rollback - never;
    - opening (`/api/system/status`) - medium, if the copy is older than `copy_max_age_minutes` or missing, without waiting;
    - `POST /api/system/plan/check` - return from the plans page, high, one attempt a minute per shop (the limit above), `catalog.view` for reading;
    - cell edit - low, only with `direct_on_cell_edit: true`.
  - `PLAN_CHECKED_VIA` + `edit`.

- **I-158** (2026-10-17; stage 7, step 4c; plan - three rounds of the Revizor, R-114…R-123). **Leaving for Free by one path, freezing by the feed, the feed and the daily sweep in the worker.**
  - **`core/009`:** `shop_points.leave_at` (our clock) and `leave_rule` (`cut` / `fresh`); `shop_plans.frozen` and `frozen_event_at` (Shopify's clock).
  - **The answer sets the leaving, time executes it** (R-116):
    - `applyAnswer` → `followAnswerWithin`: the answer is not "live" (no subscription or plan `plans.default`, R-120) after a live earlier copy (R-115 a) → `setLeavingWithin` writes the moment and the rule;
    - `catchUpWithin` executes a leaving that has come first, in time order: roll over to the month of leaving on the earlier cycle → `enterFreeWithin` by the rule → roll over to the current month already on Free, with accrual;
    - if the row was already rolled further than the month of leaving (the decision came late, R-122), the cut goes to the month the row is in now: `max(0, Free − spent − held)`, without a ceiling by remainder, under both rules - and `fresh` (R-135 a: otherwise the spends of this month from the paid remainder would be forgiven); the history row on growth - `accrual`;
    - the moment has already passed - executed in the same transaction of the answer (`followed: 'left'`).
  - **Moment and rule** (R-106 b, c, R-123; only our clock, D-050):
    - when it left: `shops.uninstalled_at` if later than `checked_at` of the earlier copy, otherwise `NOW(3)`;
    - end of the cycle: `paid_anchor_at` + (`cycle_end_at` − `cycle_start_at`) of the earlier copy - for both periods (R-123);
    - a trial segment → when it left, `cut` (C-3);
    - paid and `cancel_at_end_of_cycle`, or `pending_handle` = `plans.default`, or left no earlier than the end of the cycle (the copy was late) → end of the cycle, `on_paid_cycle_end` (`cut` / `fresh`);
    - otherwise → `on_paid_end_early`: `cut` - when it left; `keep_until_cycle_end` - the end of the cycle, for an annual plan - the end of the points month (Q-068, a)), `cut`.
  - **A live answer cancels the leaving** (R-115 b): any - a new cycle, a trial, a return, `top_up`, "the same cycle".
  - **Freezing** (R-108, Q-073 option 1 - a working assumption):
    - the mark is set and removed only by the feed (`applyFreezeEvent`) in the order of `occurredAt`; no copy - an empty one is written (`none`, `checked_at` - the epoch), the next answer will lie on top;
    - `frozen` is no longer a copy status (`PLAN_STATUSES`); the ENUM value stays until removal - code before migration (D-116);
    - while frozen: a new cycle and `top_up` are not accrued (`followed: 'frozen'`), availability is the default plan (I-154).
  - **R-132:** the return into the cycle takes manual movements (`points_ledger`, `manual`) since the start of the points month into account; a return with a minus in the history - `cut`.
  - **A deleted shop:** `openShopPoints` admits `uninstalled`. The app id is stored in Redis without expiry (`keys.partnerAppId`): a deleted shop has no token to read it with.
  - **The worker** (`src/workers/plan.js`), queue `sync`; jobs are dispatched before the handler's guards (R-118):
    - `plan_check` - the shop is `active` or `uninstalled`: `ensure` (catch up the time), then `checkPlanQuietly`. Skipped if there is no shop, it is `redacted` or being installed;
    - `plan_sweep` - once a day all active ones, spread over the day, low priority;
    - `partner_feed` - once per `feed_interval_seconds`, only with a configured Partner API (otherwise the schedule is removed).
    - Attempt intervals: `uninstall`, `feed` - 60 s, `daily` - an hour.
    - Deduplication (R-134, round 2 of the code): the sweep has its own mark (`plan_check-<shop>-daily`) and the urgent ones (`plan_check-<shop>-now` - deletion, feed). With one mark, a delayed check of the sweep (up to a day ahead) suppressed the urgent ones: BullMQ drops a job while a job with the same mark is not finished, a delayed one too.
    - Plan jobs share the `sync` queue with the catalogue sync (one job at a time in dev): the feed and the check after deletion wait behind a long full sync, up to ~40 s. Money is not touched by this - the moment of leaving is taken from `uninstalled_at`. A queue of its own - in IDEAS.
  - **`app/uninstalled`** → `shop.uninstalled` → `plan_check` with `via: 'uninstall'`. Deletion itself does not decide the plan (R-18 a); a failure to enqueue goes to the log.
  - **The feed** (`src/core/points/feed.js`):
    - no cursor - the newest event becomes it, the old one is not executed; the feed was empty - this is remembered (`polled_at` without a cursor), and the next read goes from its start: the first event of the app is executed (R-136 a);
    - more than 500 events (5 pages × 100) in the 5 min overlap window would stop the cursor (R-136 b): at 1 000 shops - about 100 events a day, far from this;
    - then - from the cursor minus 5 min, old first, not more than 5 pages of 100;
    - what is read in the overlap is filtered out by id;
    - the shop - by the number `ShopReference.id` in `shopify_shop_id`, otherwise by domain;
    - subscription and shop-link events, `CHARGE_RECURRING` - a reason to ask; `SUBSCRIPTION_FROZEN` / `_UNFROZEN` - also a mark;
    - money of one-time charges, usage, credits, earnings - no consequences; an unknown type - to the log.

- **I-159** (2026-10-17; stage 7, step 5a; plan - two rounds of the Revizor, R-138…R-141). **Points and plan for the panel - `GET /api/points`; history; the lab switch; Stop and Continue without the plan.**
  - **`renewal`** (R-138) - `readRenewal` in `points.js`, the dates are computed by the database. Only for display, nothing is decided by it. Order of the check:
    1. leaving;
    2. Free - and when frozen: `catchUpWithin` does not hold the Free month by it;
    3. freezing of paid and trial;
    4. trial: its own cycle or join;
    5. paid: end of subscription, another plan from the next cycle, a regular top-up, a copy without dates.
  - The end of a paid cycle is one function `paidCycleEnd` for `readRenewal` and `setLeavingWithin`: the anchor `paid_anchor_at` plus the length of the cycle by Shopify (R-123).
  - **The shop's plan** - one rule `currentPlanOf` in `business.js`, taken by both the access check (`registry.js`) and the panel: a live subscription that is not frozen - its plan, otherwise the default plan.
  - **`low` for a cycle without points** (paid, joined to a trial, Q-066) is counted from the points of the plan. Otherwise the last points of such a cycle would never be "low".
  - **The app handle** - Admin `app { handle }` in the same request as the id. The id is stored without expiry, the handle - for a day (`keys.appHandle`): it names a page, not money, and a rename is picked up within a day. It is read without the Partner API too. Of the wrong form (`^[a-z0-9][a-z0-9-]*$`) or not read - `plansUrl: null`. That `App.handle` is the same handle as in the address of the plans page is an assumption. Its live check is in 5b (R-141).
  - **History** - in the shop database (`points_ledger`), repository `ctx.repo.ledger.page`. Names of people - `subjectLabel`, as in the Access journal.
  - **Lab** - `PUT /api/tools/lab`. After switching, the access check in the same request reads the lab again (`forgetShopAvailability`).
  - **R-69:** `checkAccess({…, plan: false})` - only the rights of people. Only `stopping` and `continuing` in `api-operations.js` set it. The guard's description says `plan: false`, and `tests/tool-routes.test.js` sees it.
  - **R-142:** a failed read of the handle sits in Redis as `'-'` for 5 minutes: `/api/points` is called by every page.

- **I-160** (2026-10-17; stage 7, step 5b; plan - two rounds of the Revizor). **The points panel.**
  - **`public/app/points.js`** - one read of `GET /api/points` per page; the strip, the preview and the home page take it from there. It is reread after confirmation (`refreshOperations`) and when an operation has finished.
  - **The banner** - `#sbe-points-banner` in `layout.html`, under the operations strip, on every page. Red at `low` - the decision of D-124 item 5, "red banner". A warning one - when frozen. The plans button opens the managed pricing page in `_top`.
  - **Dates** are formatted by the browser (`Intl`, the admin's language) - in the seller's time zone, not UTC (Revizor, 06:26).
  - **Return from the plans page:** whether `plan_handle` is in the page address - then `POST /api/system/plan/check` and the points again. The value is not read and goes nowhere (D-125).
  - **Preview:** "Uses N points; M will be left"; for a rollback - "This costs no points". On a shortage, in the place of the confirmation there is a block with three ways out (D-124 item 5), there is no field for a number.
  - **The time estimate line says "API units", not "points":** in the same preview "points" are ours. Found from the screenshot of 17.10.
  - **Plan refusals:**
    - `refusalText` knows `not_in_plan`, `lab_off`, `no_plan` and does not say "ask the store owner";
    - `toolAccess` stores `refusals` and `plans` from `/api/tools`;
    - "Bulk edit" outside the plan - visible, inactive, with the reason next to it, with the plans and a button;
    - cells outside the plan are locked, the reason is on press.
  - **History** - a table for `may('*')`. Columns: when, change, available after, held after, what, who, note. Entries without a person are shown as "Mintwort".
  - **Lab** - a section on Access from `/api/tools` (`lab` not `null`). It switches `access.manage` to `read+write`; on failure it returns the checkbox.
  - **"Wait for renewal"** (R-146) is offered only if the renewal can cover the operation. Otherwise - "Waiting won't help: even a full renewal brings N points" and two ways out.

- **I-161** (2026-10-17; R-143 (a), answer to C-6; plan - the Revizor, 07:07). **A `fresh` executed late counts spends from the moment of leaving.**
  - `catchUpWithin` passes `enterFreeWithin` the moment of leaving: `since` = `leave_at`, our clock.
  - **The `fresh` branch, if `afterItsMonth` is not set:**
    - open reserves of the month created before `since` burn with the cycle (`free_cycle_index` = NULL) - as before;
    - those created at `since` and later stay in the month;
    - balance = max(0, Free − spent by those settled since `since` − held by those open since `since`); `spent_in_cycle` = `free_cycle_spent` = spent since `since`.
  - **When this matters.** Only with a late answer: `leave_at` is set retroactively (end of the cycle) and executed at once. When executed on time there are no such reserves - every spend first catches up the time. Then all is as before: 500, 0, 0.
  - A reserve at `since` and later, settled already on Free, returns the remainder up to the month ceiling (`freeBack`, the same month). The result is Free − all spends since the moment of leaving, in any order (test, both orders).
  - **Assumption:** a settled reserve lives longer than the answer is late. `forgetSettled` deletes reserves only by the journal's term - this is days, while an answer is late by minutes or a day.
  - `cut` and the late month (R-135 a) are unchanged.

- **I-162** (2026-10-17; stage 8, step 1; plan accepted by the Revizor 08:24). **Inbox: tool, API, repeated notification.**
  - **The core tool `inbox.events`:** `read` and `read+write`, 0 points, `writes: none`, in all plans (`"*"`). It is not from `catalog.*`. So before the owner's settings it is only with the owner, and after the first save it is `none` for staff members until the owner gives it (R-153). The hint to the owner is step 2.
  - **Visibility** - `visibleSources(req)` in `api-events.js`:
    - the main checkbox or the owner (`ALL_TOOLS`) - everything;
    - otherwise `platform` and the registry tools that the person can read by rights of people (`plan: false`): what a tool has already said stays visible after it leaves the plan.
    - The filter is `whereIn('source', …)` in the query. An empty list is turned by knex into a false condition.
  - **Snoozed** returns without a job: the view `open` takes `status = 'snoozed' AND snoozed_until <= NOW(3)`.
  - **`raiseEvent({reopen})`:**
    - `always` - the earlier behaviour, and also resets `reacted_count`;
    - `when_more` - `SELECT … FOR UPDATE` by the key. 0 - an open or snoozed one becomes `resolved`, `resolved_by: 'system'`; one closed by a person stays theirs; no new one is created. Greater than `reacted_count` (NULL = 0) for a not open one - open, a new notification. Otherwise only the data is updated; `updated_at` of an open one does not move: a new notification only on opening.
    - Returns `raised` / `kept` / `resolved` / `none`.
  - **A reaction** - under the event lock: only from the `reactions` list, only to `open` or `snoozed`; `reacted_count` = `data.count` at the moment of the reaction; `snooze` - 1 or 7 days, by the database clock.
  - The retention term of events (90 days by `updated_at`) is unchanged. A dismissed check that holds longer will go with the term, and the next check will create it again, open - a reminder once in 90 days.
  - R-155: the first insert of a key is `INSERT IGNORE`, then the row is reread under the lock. A reopened one gets a new `updated_at` and goes first.

- **I-163** (2026-10-17; stage 8, step 2). **The Inbox page.**
  - **Page and menu.** `/app/inbox` (`pages.js`), a menu item with `data-tool="inbox.events"` between Operations and Access.
  - **The open counter in the menu.** Only in the page's own menu (`.sbe-nav`): the Shopify App Bridge menu draws by the words of the link. The Inbox page updates the counter after every reaction (`setInboxCount`).
  - **Tabs** Open, Snoozed, Closed. Open has a number.
  - **The event text** - by type from `en.json`; an unfamiliar type - "source: type".
  - **What became of the event** is said by the tab, not by the row status: a snoozed one whose term has passed, in Open - without "snoozed until". The browser clock is not compared with the database clock (D-050).
  - **Reactions** - only from the event's `reactions`, only with `inbox.events` at `read+write`, in Closed - none. Discrepancies have "Details": the details of the operation on the discrepancies tab.
  - **A hint on Access (R-153)** - `unsharedTools(state)`: tools, other than `access.manage`, that no staff member except the owner has. Only to the owner, only when the settings are in force. A yellow note under the settings line.
  - **The queue in the discrepancy text (R-156 a).** For the event `operation.discrepancies` the API returns `queueHeld`: whether the operation holds the queue now (`operations.held()`), not at the moment of the event. For other events - `null`. The phrase "the next operation is waiting" - only at `true`. Holds are read only if the page has discrepancies.
  - **Access at 1090 (R-156 b).** Tool headings wrap to two lines; the "Person" column - from 180 px. Seven tools fit in a frame of 1066 without scrolling. More tools - sideways scrolling, "Person" stays in place.
- **I-164** (2026-10-17; stage 8, step 3). **Catalogue checks.**
  - **The core tool `catalog.checks`** (`CORE_TOOLS.CHECKS`): only `read`, 0 points, writes nothing; the source of check events. It is from `catalog.*`. Before the owner's settings it is seen by whoever Shopify opened products to. After the first save it stays with whoever had it (like the other catalogue tools), and for new people - `none`.
  - **`products.has_description`** (`tenant/018`): 1 - there are words, 0 - empty, NULL - we do not know.
    - Reading - `mirror_extras.product.has_description: "description(truncateAt: 1)"`, so the field is in the export, the page, the product read and the mutation answer.
    - Webhook - `body_html`: tags and comments are removed, entities decoded (`&nbsp;`, `&ensp;`, `&emsp;`, `&thinsp;`, `&#160;` - space; zero-width - nothing; others - a visible character), then trim and zero-width characters (`descriptionHtmlHasWords`, R-154).
    - A source that did not say (no key) - NULL. On write such a NULL does not erase what is known: `COALESCE(VALUES(has_description), has_description)` in both mirror write branches (`KNOWN_STAYS`).
    - Not a table column and not an editable field (R-154).
  - **What is counted** (`ctx.repo.checks.catalog()`, the mirror only). Products not `ARCHIVED`; `UNLISTED` counts.
    - No photo - `image_url` NULL or empty.
    - Price 0 - there is a variant with `price = 0`.
    - Empty description - `has_description = 0`; with it - how many are known (`checked`) of all (`total`).
    - Each check has a number and the first 5 products by id `{id, title}` (`CATALOG_CHECK_SAMPLE`). 7 queries on the mirror.
  - **Events.** Types - `catalog.no_image`, `catalog.zero_price`, `catalog.no_description`. Key - `catalog.checks:<name>`. Source - `catalog.checks`, severity `info`, reactions `dismiss` and `snooze`, `reopen: when_more`. While not all descriptions are known, the description event counts only the known ones - for example, right after the migration it is 0 and is not raised.
  - **The job `catalog_checks`** (queue `sync`; `runCatalogChecks` in `workers/sync.js` - I did not create a folder of its own in `src/core`).
    - It is enqueued after a full sync and after a reconciliation that read the mirror. A reconciliation that only asked for a full sync does not enqueue it - that sync will do it itself. A queue failure goes to the `warn` log, the run does not fail.
    - Deduplication `{id: catalog_checks-<shop>, ttl: 30 min}` - throttle (R-151, S-92). **Half an hour, not an hour** (`CATALOG_CHECKS_EVERY_MS`):
      - the term counts from enqueueing, and the reconciliation enqueues checks seconds after the hourly tick;
      - with a term of an hour, last hour's key would still hold in those seconds, and the checks of every second hour would be dropped;
      - at first 55 minutes stood. The Revizor (R-157 a): with many shops, the reconciliation of a given shop in the `sync` queue shifts by minutes from hour to hour, and 55 minutes would not be enough;
      - 30 minutes: a drop only on a shift of more than half an hour. A full sync within half an hour after the checks is still held back;
      - cost: at worst two runs an hour, 14 SELECTs on the mirror.
    - Test: the term is shorter than the hour of the reconciliation by at least 5 minutes.
    - **An urgent full sync does not wait for the backfill** (R-157 b). The backfill is enqueued with the same dedup id as any full sync of the shop. A request without priority - reinstall, "Sync now", reconciliation - merges with the waiting backfill. The waiting job is then moved from `prioritized` to the ordinary list (`changePriority({priority: 0})`, BullMQ 6.3.8 `changePriority-7.lua`) - in `enqueueFullSync` and in the button (`requestFullSync`). A running one is not touched. The order test is on a real queue.
    - The `info` log "Catalog checked" - only when an event was raised or closed.
  - **Description backfill** (`backfillDescriptions`).
    - If after the checks not all descriptions are known - a full sync with `reason: description_backfill` and `priority: 100`. It goes after all jobs of the queue without priority (S-92), and with `sync` concurrency 1 the shops go one at a time.
    - No more than once a day per shop, by the database clock: `sync_state.description_backfill {queuedAt, unknown, times}`.
    - When all are known - nothing. There is no "done" mark: the condition is the numbers themselves.
    - After the backfill the description event will update at the next hourly check, because the check after the sync itself is held back by the term.
    - Cost: one bulk export of the shop. By S-6x, 10 035 products were read in 45–320 s, ~28 points.
  - **The panel.** Texts by type (`inbox.type.catalog_*`); for descriptions - "Descriptions checked so far: N of M" (while `checked < total`). The first products as a list, the title as text (D-057), without a title - "Product #id", then - "and N more".
- **I-165** (2026-10-17; stage 8, step 4). **Lab notices** (foundations §1.5 items 3, 5; R-154).
  - **Registry.** A tool of stage `lab` or `retiring` may have `lab: {notice, exitsAt, toPlans}`:
    - `notice` - the words of the yellow banner, not empty;
    - `exitsAt` - a day `YYYY-MM-DD` in UTC, a real one (2026-02-30 is a refusal);
    - `toPlans` - a list of plan handles, may be empty.
    - The check is in `validateTool`. The core with an error does not start, an extension tool is discarded.
    - For other stages `lab` is a refusal.
  - **Warning.** If the day is closer than `lab.exit_notice_days` (`business.json`, 10), when the registry is built a `warn` is written "A tool leaves sooner than the notice owed to the shops" - once per process for a tool and a day. The process clock: this is a word to the author of the date, it is compared with nobody's time.
  - **The stage transition on the day of leaving is a manual registry edit** (R-154): `lab` → `tier` in `tools.json` or in the extension description, plus the plan in `business.json`. **The `lab` field is deleted at that**: it is forbidden for `tier` (R-158). The date only announces and switches nothing by itself.
  - **Round 1 amendments (Revizor, 10:28):**
    - **Stale notices are closed (R-158).** On every run, even when there are no leaving tools, open and snoozed `lab.exit` / `tool.retiring` whose key is not in the current set are closed by themselves (`resolved`, system; `ctx.repo.events.resolveStale`). This covers a moved day, a stage changed by hand, a disabled extension. One dismissed by a person stays theirs. The job's answer is `{notices, closed}`.
    - **No token needed (R-159).** `lab_notices` does not pass the token guard (`requireUsableShop`): the job does not go to Shopify. A shop in `needs_reauth` is looked at as usual, the job is not postponed and does not pile up past the dedup term. A departed or inactive shop - `ignored`.
    - **The window margin is one constant (R-160).** `LAB_NOTICE_MARGIN_MS` = 1 day (`registry.js`) for both the window and the warning threshold. Test: `LAB_NOTICES_EVERY_MS` + the tick hour ≤ the margin. Test: a leaving tool that is not in the shop's plan - `none`.
    - **The warning threshold (R-161 a)** - `exit_notice_days` plus the window margin: a day closer than 11 days → `warn`.
    - **The day has passed, the stage is the same (R-161 b)** - its own `warn` once per process: "A tool's day to leave has passed, its stage is the same: change it in the registry". `GET /api/tools` then returns `labNotice: null`: the banner does not talk about a day that has passed. The dev sample will behave exactly so after 26.10.
  - **The job `lab_notices`** (queue `sync`, `runLabNotices` in `workers/sync.js`).
    - It is enqueued by the hourly tick for every active shop, with dedup for 6 hours (`LAB_NOTICES_EVERY_MS`, throttle).
    - Why not in the daily plan sweep, as the plan allowed: `plan_check` is built without `hooks`, that is, without the shop's extension tools, and the shop's place in the sweep floats within a day.
    - Load: at 1 000 shops - up to 4 000 jobs a day, each builds the shop's registry and reads its lab in one query. Against the hourly reconciliations (24 000 jobs a day) this is 17% by count. By time: 4 000 × ~20 ms = 80 s a day of the 86 400 s of one `sync` thread = 0.1%. 20 ms is an estimate; the live job time is in the journal.
  - **To whom and when.**
    - A lab tool - to the shop that enabled it; a leaving one (`retiring`) - to the shop whose plan opens it (`onPlan`).
    - The window - from `exit_notice_days` + 1 day to the day of leaving. The extra day covers the job's step, so a notice never comes later than 10 days ahead.
    - The clock is the database's (D-050).
  - **The event.** `lab.exit` / `tool.retiring`; the source is the tool itself, so it is seen by whoever can read it; `warning`; `dismiss`, `snooze`.
    - Key - `lab:<tool>:exit:<day>` / `tool:<tool>:retiring:<day>`: a new day is a new notice.
    - `when_more` with the number 1 - one notification; a dismissed one stays so.
    - After the day or after the tool is switched off the number is 0 - an open one closes by itself.
    - `data` - `{count, notice, exitsAt, toPlans}`.
  - **The panel.**
    - `GET /api/tools` returns `labNotice: {notice, exitsAt, toPlans} | null`.
    - `labNotice(tool)` and `exitDayText(day)` in `public/app/api.js` - a yellow banner: the words, the day, the plans, as text only. It is drawn by the Lab section on Access, and an extension's own page may too.
    - Inbox: "The lab tool “X” leaves the lab on {day}. After that it is part of these plans: Paid. {notice}".
  - **The dev tool** `diagnostics.lab.sample` - in the `diagnostics` extension (`dev_only`, only in development). It does nothing, the day is `2026-10-26`, the plan is `paid`. After that day its event closes by itself; for a new check the day is edited by hand.
- **I-177** (2026-10-28; check against the App Store, `docs/APP-STORE-READINESS.md`). **A webhook delivery whose job could not be enqueued does not stay recorded.** It was: `webhook_log` got a row, `queue.add` failed (Redis unavailable) → 500, the row stayed → a Shopify retry with the same `X-Shopify-Webhook-Id` was taken as a duplicate (200, no job) - the event was lost silently, including the mandatory `shop/redact` ("Complete the action within 30 days", privacy-law-compliance). Now in the route's `catch` the row of this delivery is deleted (`forgetWebhook(config, id)` - by the row id and only while `status = 'queued'`, so a row of another delivery is not touched); if this fails too - an error row with `webhookId` and `redeliveryAccepted: false`, the delivery is enqueued by hand. A double job cannot happen: `jobId` = webhook id. **Added per R-252:** without Redis, ioredis refuses not at once but after 10–74 s (`maxRetriesPerRequest: 20`), when Shopify has already counted the failure (5 s per request) and may have sent a retry. So the enqueueing is limited by `QUEUE_TIMEOUT_MS` = 3 s (a race with `add`): longer - the row is deleted, the answer is 500 within 5 s. A late `add` may still land - the job is then one (`jobId`). Tests: `tests/webhook-route.test.js` - over HTTP (failure at once, `add` does not answer, failure after a successful enqueue, an error of the deletion itself) and `tests/webhook-log-prune.test.js` - the real `recordWebhook`/`forgetWebhook` on a copy of core (only its own row, only `queued`). Reverse experiment 7 of 7 (the earlier "equivalent" substitution is caught by a test with a `log.info` failure, R-253 a).
- **I-179** (2026-10-28; D-128, plan v2 - STATUS "D-128 - preview in the background: plan, version 2"; R-256…R-260). **The preview of a big operation is in the background.**
  - **The boundary is in rows** (`PREVIEW_INLINE_MAX_ROWS`, 20 000 by default, `.env`; 0 - everything in the background, for the live check).
    - A product field - the products of the selection.
    - A variant field - `COUNT` of its variants with variant filters (`searchVariantCount`, `idsVariantCount`): since 15.10.2025 a product has up to 2 048 variants.
    - A rollback - the rows of the operation (`operations.writtenCount`).
    - One boundary for search, marked rows and rollback.
  - **The queue `preview`** (`QUEUE_PREVIEW`, `PREVIEW_CONCURRENCY` = 2). Its own, not `sync`, by the Revizor's answer: `sync` is one executor, and a full sync would hold someone else's preview.
  - **The job `preview_build`.** `jobId` = `preview-<shop>-<draft>`, one attempt, the data is only the shop and the draft. Code - `src/workers/preview.js`; one build for both paths - `src/core/operations/build.js`: `buildBulkDraft` and `buildRollbackDraft` over the earlier `computePreview` and `computeRollbackPreview`, which now have `onPortion`.
  - **The draft is the job's state** (`tenant/023`): `progress_products`, `progress_total` (M - the job's own count), `progress_at` (DB clock), `failure`, `status` + `failed`.
  - **Job behaviour.** At start it erases the rows of its draft: a retry after stalled starts from seq 0. After a portion - progress while `status = 'building'`; 0 rows - the draft was replaced, a quiet end. An error - `failed` / `internal`.
  - **The route.** A preview and a rollback above the boundary → 202 and a draft without an estimate. Enqueueing longer than 3 s or with an error → draft `failed` / `not_queued`, answer 503 `preview_not_queued`. GET of a building one → only the draft with `progress {done, total, stuck}` (`stuck` - `idle_seconds` ≥ 60 by the DB clock) and, for a rollback, the operation. Confirming a not-ready one - the earlier `not_ready`.
  - **Marked rows.** The ids lie in the draft's `selection.ids` in full (D-095, no limit); `draftView` does not give them out.
  - **The page.** `awaitBuilt` and `buildingText` (`operation-preview.js`): polling every 1.5 s; stops on a form change (F-1) and a closed panel.
- **I-178** (2026-10-28; security check, Revizor R-261 - blocker). **A webhook signature does not distinguish a webhook from other signatures of the same secret.** The client secret signs not only webhooks: the ID token - HS256 over `<header>.<payload>`, the admin load address - `hmac` over the query string. A pair "bytes + their HMAC" from these passes `verifyHmac` (`Buffer.from(…, 'base64')` accepts base64url too); the topic and the domain are in unsigned headers, and `shop/redact` does not read the body. Any merchant with the app could send `shop/redact` with the domain of someone else's shop and delete its database. There is no separate key for webhooks - Shopify signs. The fix is to bind the headers to the body (`bodyRefusal` in `src/http/routes/webhooks.js`, before the record and the queue, 400 `invalid_body`): the body is a JSON object (a Shopify webhook is always JSON; the signed part of a JWT and a query string are not); for `shop/redact`, `customers/redact`, `customers/data_request` `shop_domain` is required and equals the header (privacy-law-compliance: "\"shop_domain\": \"{shop}.myshopify.com\""); for `app/uninstalled` `myshopify_domain`, if present, equals the header. We do not make it required: in the example of the webhook reference 2026-07 for `app/uninstalled` there is `"myshopify_domain": null` (checked by the Revizor, 28.10). Why the body is always JSON - delivery-structure: "Shopify sends an HTTP POST with a JSON payload in the request body." The test is `webhook-route.test.js` (R-261): forgeries from an ID token and from the `hmac` of the load address, a foreign and a missing domain, an array → 400, nothing recorded and nothing enqueued; real kinds pass. Reverse experiment - 5 substitutions, all caught. There was no live check by forgery (on someone else's shop - not allowed; on dev - only with an `sbe-seed` shop, postponed).
- **I-176** (2026-10-28; remark of the Director C-11). **An unknown plan handle - not silently.** The money rule is as before: a handle that is not in `plans.handles` of `config/business.json` is taken as the default plan (Free; `planOf`). The new part is in `plan-check.js` (`noteUnknownHandle`), where all Partner API answers meet (the direct check; the feed only enqueues checks): for **every** answer with such a handle - an `error` row with the handle and the shop; for the first answer with this handle, for all processes at once - a second `error` row "OWNER SIGNAL: …" with the field `signal: plan_handle_unknown`. Once per handle is held by the Redis key `partner:unknown-handle:<handle>` (`SET NX`, no expiry). The same for the handle of a pending plan change (`pendingHandle`): the next cycle is accrued by it. **Where to signal while there is nowhere:** there is no channel to the service owner (mail, alerts) yet - it will come with the production server, its choice is not mine. Until then the signal is a log line with the mark `OWNER SIGNAL` and the field `signal`: it is found by one command `grep "OWNER SIGNAL" logs/*.log`, and a future alert subscribes to the `signal` field. I do not put a row into the shop's Inbox: the Inbox is for the merchant, while the handle is fixed by the service owner. The proposal is IDEAS "Alerts to the service owner". To repeat the signal after a fix: `DEL` the key. The test is `partner.test.js` (C-11); reverse experiment 5 of 5.
- **I-175** (2026-10-28; stage 7, big check; R-244, S-90). **The Partner API feed window - both edges.** `events` gets `occurredAtMin` (cursor − 5 min) and `occurredAtMax` = `occurredAtMin` + 365 days (`FEED_WINDOW_MS` in `partner.js`) - the widest window Shopify allows. Before, a single `occurredAtMin` went, and Shopify closed the window at "+30 days or now": after 30 days without events the cursor did not move, and the feed never saw new ones. The top is counted from the cursor, that is, on Shopify's clock; our clock is not compared with it (D-050). **Limitation:** after 365 days without a single event of the app the window is empty again and the cursor stands. Moving it without our clock is impossible (we do not know where Shopify's "now" is); the shops' plan is meanwhile held by direct checks (`activeSubscription` - opening, confirmation, the daily sweep, D-124 item 3), the feed is only an acceleration and the freeze mark (Q-073). Without a cursor (the feed was never read) - both edges are empty, Shopify gives the last 30 days, as before. The test is a stand-in Partner API with the documented defaults: an event 40 days after the cursor is read (`plan-jobs`).
- **I-174** (2026-10-28; stage 9, step 4; plan - STATUS "Step 4" with amendments R-213). **Table filters.** One form for the list, the count, the selection and prefs - `parseFilters` (`src/core/operations/selection.js`): `{status: [...], vendor, product_type, tag: {value, has}, price_min, price_max, compare_at: 'set'|'empty', sku_empty: true}`, an unknown key is a refusal (a silently dropped filter would widen the operation). One predicate with the search - `searchedProducts(search, filters)` (`tenant.js`); a variant filter selects a product by at least one variant and narrows the variant rows in the preview draft (`variantIdsMatching`), a table row with it carries `variants_matching` - "2 of 3 variants". A tag - as a whole word in "a, b", case-insensitive, `NULL` tags - "no tags". Filters are stored in the staff member's table layout (`/api/prefs/table-cols/products`, key `filters`); what is stored and can no longer be read - "no filters", not an error. Hints - `GET /api/products/filter-values` (view right): vendors and types - `DISTINCT` up to 200, tags - from the first 5 000 products with tags by `id`, for each `LEFT(tags, 2000)` (`TAG_TEXT_READ`; a cut tag is discarded), each tag once case-insensitively, alphabetically by one `Intl.Collator`, up to 200 (R-231: the read is limited for any catalogue); vendor and type - equality without `LOWER` (case-insensitive comparison is given by the collation `utf8mb4_unicode_ci`, the indexes work); an input field with `datalist`, not a cut list (R-213 d). In the row, the status is one of four or "Any" (the server accepts a list - for the API); the row does not offer "type is empty", although the server accepts `product_type: ''` (NULL and `''`): an empty row field means "no filter", and a special value like "(none)" in the hints would mix with real types - IDEAS "Filter row: type is empty" (R-241 c). Changing filters clears the marked rows, like a new search (D-093); filters are visible at "Bulk edit all found" ("Filters: …") and in the bulk edit panel; a selection of any kind carries them (R-213 b, e). Live - journal 28.10 "02:55"; admin - M9-3 item 6.
- **I-173** (2026-10-28; stage 9, step 2b; R-212 d, e; S-95). **Compare-at price.** Registry: `editable`, `probe: prices` (the same mutation as the price, D-122), `probe_confirmed: false` (until experiment 3 of M9-2); actions - as for the price, plus "Clear" (`null` - S-95: clears) and "Set from the price, raised by a percent" (`from_price`: the variant's price **from the mirror at the moment of the preview**, + %, optionally a rounding rule; the comparison before writing is by compare-at only). ±%, ±amount, rounding on an empty compare-at - `invalid` `empty` ("there is no value to change"), not "the same" (R-212 d); without a price - `no_price`. Compare-at not above the price (including equal) is **not a refusal**: Shopify accepts it but shows no discount (help.shopify.com, sale pricing) - the row is `change` with `reason: at_or_below_price` ("Will change (not above the price - no sale shown)") and a count in the preview totals (`totals.notes`, migration `tenant/021` - `operation_drafts.notes`). Live - journal 28.10 "02:24".
- **I-172** (2026-10-28; stage 9, step 2a; plan - STATUS "Step 2" with amendments R-212; S-95). **SKU and barcode, the `inventory` probe.** Migration `tenant/020` (`people.shopify_edits_inventory`) - applied before the code. `FIELD_PROBES` - `products`, `prices`, `inventory`; the `inventory` probe is `productVariantsBulkUpdate` with `inventoryItem.sku` and `barcode` on a nonexistent product (the same request the worker writes, D-122 item 2); the verdict is stored, read by rights (`rights.probes.inventory`; "can write anything" takes it into account too), shown on Access as the third answer ("SKUs and barcodes"). Registry: `sku` - editable, `probe: inventory`, not confirmed, "Set / Clear / Replace"; `barcode` - a new registry field (before - `mirror_extras`; the mirror column existed since `001_init`), the same. Write: `to_remote: empty_for_null` for both - "Clear" goes as `""` (S-95: clears; `null` was checked only on an empty one). The cell edit for variant fields is not in this step.
- **I-171** (2026-10-28; stage 9, step 1b; R-221, R-222). **Cell edit: status, vendor, type** (tags - no: there is no Tags column in the table, R-222; tags are edited by a bulk operation). Cell targets - `PRODUCT_CELL_FIELDS` (`public/app/changes.js`), only when the column is shown. An empty edit value (`null` - a cleared type) is a value, not "no edit" (`editValue`); a waiting empty one - "Waiting: —" (R-221 a). For the plugin's list there is a departure in `public/ui/table/cell.js`: focus on the list, Escape and leaving close without an edit (R-221 c). Vendor and type - the plugin's input field, like the title; status - its list (`public/ui/table/ae/select.js`): `extra.editable_types.status = 'select'`, the cell value `{value: 'DRAFT', options: {ACTIVE: 'Active', …}}`, the seen value (`seen`) is raw, as the mirror stores it. The save path is common (`saveCell` → `/api/changes`), the rights are the same (until experiment M9-2, cells are closed to a non-owner with the words `shopify_unprobed`). Live - journal 28.10 "01:26"; admin - M9-3 item 5.
- **I-170** (2026-10-28; stage 9, step 3; Revizor's answer 2 of 27.10 23:33, S-95). **Tags.** The write is a replacement of the list, `productUpdate(tags)`; the new list is computed from the mirror at the moment of the row. The value in the journal is a string "a, b" brought to Shopify's form (`tagList`: trimmed, empty dropped, duplicates case-insensitive - the first spelling stays, sorted case-insensitively), so that "became" matches what Shopify will return. "The same" - the set, case-insensitive. Actions: "Add tags" (one already present in any case is not added; nothing new - outcome "the same", costs no points), "Remove tags" (in any case), "Replace all tags with" (empty - clear). An empty input for add/remove is a refusal `invalid_tags`. A tag ≤ 255 characters, no control characters; the number of tags is not limited (Plus - no limit, R-208 d). The `products` probe writes `tags` too; the flag `probe_confirmed: false` - until experiment M9-2. In the preview and details, text values wrap (`valueClass`, `sbe-value-text`) - a long list of tags broke the titles by letters (live 28.10 00:55); their headings are on the left; the row status in the details ("Written") does not break. **Clearing tags** ("Replace all" with an empty one, Remove of the last) goes as `tags: []` (`string_to_tags`, test through `lightRequest`, R-219) - **checked only by tests**: it cannot be removed live without removing `sbe-seed`; ProductUpdateInput (2026-07): "Updating `tags` overwrites any existing tags that were previously added to the product." Checked live: Add and **Remove in another case** (`SBE-Probe-Tag` → Remove `sbe-probe-tag`, operations 514/515). **Limitation (R-241 d): Mintwort does not change the case of a tag** - "Replace all" `Sale` for a product with `sale` gives "Already so" (the same set case-insensitively; Shopify itself treats tags case-insensitively - "Tags are not case sensitive", S-94). To change the spelling - "Remove" and then "Add" in two operations.
- **I-181** (2026-12-03). **Running on your own computer.**
  - `docker-compose.local.yml`: the small MariaDB profile and a `tunnel` service, a Cloudflare quick tunnel (`cloudflare/cloudflared:2026.11.2`) to `web:8150`. It gives Shopify a public HTTPS address with no account and no domain.
  - A quick tunnel's address changes on every start; a named tunnel with your own domain gives a fixed one.
  - `scripts/make-env.mjs` writes `.env` and generates the secrets without printing them. It runs in `node:26-slim` through Docker, so the computer needs no Node.
  - Verified live on Windows with Docker Desktop: install on a development store, the first full sync by itself.
  - Shopify now requires "Enable bulk queries" under the app's Access requests (Dev Dashboard); without it a full sync fails with "Access denied for bulkOperationRunQuery". It is re-enabled after 31 days without a bulk query.
  - The guides say so.
- **I-180** (2026-12-02; D-129, the open version). **Deployment on one server and the public copy.**
  - **Ports.** In `docker-compose.yml` the ports of MariaDB, Redis and web are bound to `127.0.0.1`: on a VPS the database is not visible from outside. Docker bypasses ufw, hence this, not firewall rules. On Windows development does not change - it already goes to 127.0.0.1.
  - **Production** - `docker-compose.prod.yml` on top of the main file.
    - MariaDB gets `docker/mariadb/my.small.cnf`: buffer pool 256M, `flush_log_at_trx_commit=1`, `performance_schema=OFF`. Checked: with it MariaDB starts and takes ~102 MB without load.
    - Web has no port on the host (`!reset`, Compose ≥ 2.24).
    - Caddy (`caddy:2.10-alpine`, `docker/caddy/Caddyfile`) - HTTPS for `APP_DOMAIN` with Let's Encrypt.
    - Caddy is not checked live: there is no domain here.
  - **`APP_DOMAIN`** is added to `.env.example`. Only compose reads it; the app does not.
  - **The public copy** - `scripts/public/make-public-copy.ps1`: only files tracked by git, by a list.
    - Not included: `.claude/`, its own `CLAUDE.md`, `README-ROSS.md`, the journal, AUTOPILOT, STATUS, RESUME, PLAN, SOURCES, TROUBLESHOOTING, QUESTIONS-ROSS, MANUAL-TESTS, ROSS-CHECKLIST, APP-STORE-READINESS, IDEAS, `mintwort-*.md`, RESEARCH_TASK, `scripts/ui-check/`, `tests/claude-hooks.test.js`.
    - Included are the project documents ARCHITECTURE, DATA_MODEL, HOOKS_AND_EXTENSIONS, DECISIONS, PERF: code comments refer to them.
    - Two files are substituted: `shopify.app.toml` - by the template `scripts/public/shopify-app-template.toml` (without Rostislav's Client ID, `automatically_update_urls_on_dev = false`); `CLAUDE.md` - by the English `scripts/public/CLAUDE.md`.
  - **License** - MIT in `package.json` (LICENSE was created by Rostislav in the repository).
- **I-169** (2026-10-28; stage 9, step 1; Revizor's answer 1 of 27.10 23:33, S-95). **Product fields: status, vendor, type.** Step 1 is split: **1a** - registry, value check, probe, rights, write, bulk edit; **1b** - cell edit (a status drop-down inside the plugin's table is a separate D-096 risk, with its own edit and check). A new registry flag `probe_confirmed` (`true` by default): for status, vendor, type - `false`; the field is written in the request of its probe (`products` - `title`, `status`, `vendor`, `productType`, D-122 item 2), but `probeOfField` for an unconfirmed probe answers `null` → a non-owner gets `shopify_unprobed` (D-121 item 2) until experiment M9-2; after the experiment - `probe_confirmed: true` by a data edit. Status is type `enum` (`one_of` of four, `required`); vendor - `required`, without "Clear" (S-95: Shopify replaces `""` with the shop name); type - "Clear" = `""` (`empty_for_null` in the field map: Shopify skips `null`); for the rows `""` and `null` are one value (`sameFieldValue`), so that a cleared type gives no false "will change".
- **I-168** (2026-10-27; stage 9, step 6; R-208 e). **Client version.** `src/http/client-version.js`: the version is the first 16 characters of sha256 over the paths (from the project root) and the contents of the files of `public/`, `languages/`, `ext/*/ui`, `ext/*/languages`. Not the start time: nodemon restarts web on every save of `src`. In dev - the signature (names, sizes, modification time) is looked at no more than once in 2 s, the content is rehashed only when it changes; in production - once. The version is in `window.SBE.clientVersion` (the page) and in the header `X-SBE-Client-Version` of every `/api` answer (including 401); `api.js` (`noteClientVersion`) - a different version → one banner "Mintwort has been updated…" with a "Reload" button; a page without its own version (before this step) - nothing. The polling of the operations strip (15 s) brings the header without extra requests. The test is `tests/client-version.test.js`; reverse experiment 16 of 16; live - journal 27.10 "23:46"; admin - M9-1. The wiring in `server.js` - a test through `createApp` (`tests/http-responses.test.js`, R-211; substitutions W1, W2 are caught). **Caveat (R-210):** in production static files are served with `maxAge: '1y', immutable`, and the module addresses `/app/*.js` have no version - "Reload" will take a fresh HTML but old modules from the cache: the banner goes away, the code stays old. Until the first deployment - IDEAS "Page module cache in production" (the client version in the module address).
- **I-166** (2026-10-27; Rostislav's instruction of 17.10 "10:50" item 3; documentation - S-93). **A Claude Code hook: bans on editing `src/` while the worker is running and on in-place file editing.**
  - `.claude/settings.json`, `PreToolUse`, Node scripts in `.claude/hooks/`.
  - **`guard-src-edit.js`** (`Edit|Write|NotebookEdit`):
    - the file is in the project's `src/` and the worker is running → refusal: the reason, the PID, what to do (D-058, TROUBLESHOOTING item 19);
    - the worker is a `node.exe` process with `src/worker.js` or `worker:dev` in the command line (`Get-CimInstance Win32_Process`; on Linux - `ps`). About 0.5 s, and only for `src/` files; outside `src/` processes are not looked at (~40 ms);
    - the process list is not read → refusal (a failure is closed).
    - Only `src/`, as in the instruction. nodemon of the worker also watches `ext/` and `languages/` - a question to the Revizor whether to extend.
  - **`guard-inplace-edit.js`** (`Bash|PowerShell`), refusal:
    - `sed`/`gsed` with `-i` (including `-Ei`, `-i.bak`) or `--in-place`;
    - `perl`/`ruby -i` (in a bundle of keys up to the key with an argument: `-pi` - yes, `-Mstrict` - no);
    - `awk -i inplace`;
    - `node -e`/`-p`, if the code writes files (`writeFile*`, `appendFile*`, `createWriteStream`, `copyFile`, `rename`, `unlink`, `rm`, `truncate`);
    - `python -c`, if the code writes;
    - `Set-Content`, `Add-Content`, `Out-File`, `Clear-Content`, `[IO.File]::Write*/Append*` - anywhere, outside the project too: the place of writing is not parsed, output to a file - by redirection;
    - the code of `bash -c`, `sh -c`, `powershell -Command` is parsed the same way.
  - The command is split into words with quotes. Text in quotes (a commit message, a `grep` pattern) is not taken for a command. The redirection `>` is not an in-place edit, allowed.
  - Known gaps: the text of a heredoc is parsed as commands; the redirection `>` into a project file is not caught.
  - The test is `tests/claude-hooks.test.js` (6): forbidden and allowed commands, the hook's answer (code 2 and a reason / 0), `src/` paths, finding the worker by process lines, a file outside `src/` without polling processes. Reverse experiment 4 of 4: a disabled `perl -i` check, without parsing `bash -c`, without `worker:dev`, `src` without `/`.
  - **Round 2 (27.10, per R-170…R-173 of the Revizor)** - replaces the description above:
    - **Structure.** The rules are pure functions of `.claude/hooks/guard-lib.js`; the entries are `guard-src-edit.js` (`Edit|Write|NotebookEdit`) and `guard-shell.js` (`Bash|PowerShell`; the earlier `guard-inplace-edit.js` is deleted). The decision takes the process list as a parameter - tests substitute "worker is there", "not", "the list throws" (R-170). Both hooks have `onFailure: "block"`, timeout 15 s: a script crash and a timeout are a refusal (R-171).
    - **Guarded folders** - `--watch` from the `worker:dev` script in `package.json` (now `src`, `ext`, `languages`; not read - the same three). An edit of `languages/en.json` on 27.10 18:07:27 UTC restarted the worker - the argument (R-172). Comparison is case-insensitive (NTFS).
    - **Any edit of the guarded folders while the worker is running is a refusal** with the PID; the process list not read - refusal:
      - `Edit`, `Write`, `NotebookEdit`;
      - commands: `cp`/`mv`/`ln`/`install`/`Copy-Item`/`Move-Item` into them (the target is the last argument or `-Destination`), `rm`/`rmdir`/`patch`/`Remove-Item`/`New-Item`/`Rename-Item`/`mkdir` on them, redirection `>`/`>>` and `tee` into them, `git checkout|switch|restore|reset|stash|merge|pull|rebase|cherry-pick|revert|apply|am|clean` in the project folder (by `cwd`, `cd` in the same command and `git -C`);
      - `touch` is allowed: it is used to restart the worker on purpose (TROUBLESHOOTING); `git pull` in a clone of the mail - outside the project, allowed.
    - **In-place editing is always a refusal:** as above, plus `bash -lc`/`sh -ec` (a bundle of keys with `c`), `powershell -EncodedCommand` (decoded), a command name in quotes (`"sed" -i`), `sed -i""`, PowerShell aliases `sc`/`ac` (only in PowerShell), `xargs sed -i`; **redirection `>`/`>>`/`2>`/`&>` and `tee` into a project file** (D-115 item 6: `cat >> docs/… <<'EOF'`); `/dev/null`, `$null`, `NUL` and files outside the project - allowed.
    - **What is not taken for a command:** a word not in the command position (`grep -rln Set-Content docs`, `git log --grep Set-Content`), text in quotes, a heredoc body (cut out before parsing), a multi-line command is split by lines.
    - **Variables in the target path** are expanded from the environment (`$X`, `${X}`, `$env:X`, `%X%`). An unknown one at the start of the path (set by the same command: `D=…; cp a $D/b`) - the target is unknown, not judged; an unknown one further on - the path stays relative and is judged.
    - **The reason of the refusal** hints: put the text in quotes; the command output - to a file outside the project (in PowerShell 5.1 `>` writes UTF-16 - Write).
    - Stricter than D-058 ("broad edit"): the hook rejects any edit of the guarded folders while the worker is running - this is what the instruction of 17.10 "10:50" item 3 says. A line about it in CLAUDE.md was proposed by the Revizor (R-173) - I edit CLAUDE.md only on Rostislav's word, I asked him.
    - **Tests** `tests/claude-hooks.test.js` - 9 (decisions with a stand-in list, folders from `package.json`, paths and case, refusals and allowed commands, edits of the guarded folders by commands, words and redirections, the hooks' answer as a process). **Reverse experiment - 14 of 14** (substitutions in copies in the scratchpad, not in `.claude/hooks`: a broken hook with `onFailure: "block"` would close all tools; `scratchpad/hook-mutate.mjs`, `hook-mutate.txt`). 17 commands executed in this session - 0 refusals, and with the worker (`hook-real-commands.mjs`).
  - **Round 3 (27.10, per R-174…R-177 of the Revizor):**
    - **heredoc (R-174):** only the body is cut out - the lines after the line with the tag up to the end line; the line with the tag itself is parsed: `cat <<'EOF' > docs/…`, `>> …`, `| tee …`, `&& sed -i …` - refusal.
    - **backslash (R-175):** as in the real shell. In PowerShell `\` is a letter (a Windows path), the backtick escapes; in bash outside quotes `\` escapes, in double quotes - only before `$` `` ` `` `"` `\`; bash backticks are a separate command. `Remove-Item src\x.js`, `Copy-Item … -Destination D:\…\src\x.js`, `cp x "D:\…\src\x.js"` - refusal; the path in the reason is as written.
    - **commands (R-176, R-177):** wrappers `timeout N`, `nice -n N`, `stdbuf`, `eval`, `xargs` with value options (`-I {}`, `-0`…); the commands `find -exec|-execdir|-ok`; `mv`/`Move-Item` - both the source and the target; `cp -t DIR`, `--target-directory=`; `rsync`; `dd of=` (into a project file - always a refusal); `git rm`, `git mv` - an edit of the tree. Allowed are `git stash list|show`, `git restore --staged` (without `--worktree`), `git checkout -b`/`switch -c` without paths.
    - The redirection check inside `guardedChange` is removed: dead (a redirection into the project is rejected earlier by the in-place rule; the Revizor's substitution R12 showed it).
    - **Real process reading (R-176):** the test spawns a process with `src/worker.js` in its command line and waits for its PID in the list and in the refusal reason; in `node:26-slim` there is no `ps` - it waits for a refusal.
    - **Tests - 13** (Windows and `node:26-slim` - 13 of 13). **Reverse experiment - 36 of 36** (`scratchpad/hook-mutate.mjs` → `hook-mutate.txt`): my 14 and the new 11 (N1…N11), plus the Revizor's substitutions R1–R8, R10, R13, R14 on the new code. At first it was 33 of 37: R3 (`> NUL`), R8 (`-destination` in lowercase with the path not last), R13 (`cd` before a nested shell) - without tests, added; R12 - dead code, removed.
    - **Known gaps** (the hook does not see them): a program that writes files itself (`node script.mjs`, `npm run …`, `cmd /c copy …`, `tar -x -C src`, `robocopy`); shell aliases and functions; a path assembled at run time (`$(…)` in the target); `git` with `--git-dir`/`--work-tree`. Against them - the rule D-058 and D-115, while the hook is a guard on ordinary paths.
  - **After round 3 (27.10, R-180…R-182; accepted by the Revizor with open items):**
    - **Loops and blocks (R-180):** in the command position the shell words `do then else elif while until if ! { } done fi esac` are skipped; in PowerShell `{` and `}` are separators (the block `ForEach-Object { … }`, `foreach (…) { … }`, `if (…) { … }`, `& { … }`).
    - **`cd` for the in-place rule too (R-181):** the target of a redirection, `tee`, `dd` is read from the directory after `cd` in the same command (the hook's cwd may be outside the project). The redirection check in `guardedChange` is not needed: the in-place rule rejects a redirection into the project even without the worker, and now after `cd` too. (The word "dead" in round 3 was wrong: with cwd outside the project it worked - R-181.)
    - **Parsing (R-182):** the heredoc tag - only outside quotes, `<<<` is not a heredoc, a tag with `-`; line continuation (`\`+newline, in PowerShell a backtick); `$(…)` and backticks **in double quotes** of bash are parsed as commands (in single quotes - text); `eval`/`Invoke-Expression` - their words are parsed as code; `find -exec … {}` - `{}` is read as the start paths of `find`; `find … -delete` - an edit of the start paths; `git -c x=y` and `-C dir` - values are skipped (`-C` changes the repository); `checkout -b`/`switch -c` with a start point - an edit of the tree; `Copy-Item -Destination:path`.
    - **Clarification of the round 3 wordings:** "backticks are a separate command" - outside quotes and in double ones; `eval` - parsed in quotes too.
    - **Tests** - 16 (Windows 16 of 16). **Reverse experiment - 52 of 52** (`scratchpad/hook-mutate.mjs`, a copy in `scratchpad/hookdev`: M1–M14, R1–R8/R10/R13/R14, N1–N11, K1–K16); at first K7 was not caught - the substitution was wrong (the escape branch glues `\`+newline anyway), redone to the earlier behaviour - caught. 17 commands of the session - 0 refusals.
    - The edit went in a copy (`scratchpad/hookdev`), into the project - by copying the checked files: a broken `guard-lib.js` with `onFailure: "block"` would close the tools to the Revizor too.
  - **Round 5 (27.10, R-190…R-193):**
    - **Comments (R-190):** `#` at the start of a word outside quotes - to the end of the line, both in word parsing and in the heredoc search; PowerShell `<# … #>`. **Safety net:** a quote not closed by the end of the command is a refusal ("a quote is not closed…"): the shell will not execute such a command, and what is after the quote the hook would take for text.
    - **Directories (R-191):** segments have the depth of `( … )` / `$( … )` and a pipeline flag; `cd` acts inside its subshell, `cd` in a part of a pipeline shifts nothing, `pushd`/`popd` - a stack; one rule for the in-place edit and for the guard of folders (`walker`).
    - **The Revizor's substitutions (R-192):** a test for each of S5, S10, S11, S12, S17, S20, S21; on the new code his `rv/hook-mutate4.mjs` - everything that applies is caught (for S9, S10, S11, S23 the anchors went with the rewrite; S10, S11 - their own tests).
    - **R-193:** a heredoc body that is read by the shell, `powershell`, `node` or `python` (`bash <<EOF`, `cat <<EOF | sh`, `node --input-type=module <<EOF`, `python - <<EOF`) is judged as code; the tag is a whole word without quotes (`EOF.`, `'EOF'x`, `END-X`); `function f { … }`, `coproc`; the target of `cd` is expanded from the environment (`cd "$CLAUDE_PROJECT_DIR"`), an unknown one - the directory is unknown, the path is not judged; nested `$(…)` in double quotes - with bracket counting; PowerShell `"$(…)"` - code; `${env:X}` - a variable, not a word break.
    - **Tests** - 20 (Windows and Linux). **Reverse experiment - 69 of 69** (M, R, N, K + L1–L17; at first L4, L14, K6 were not caught - weak examples: a block comment without an apostrophe, a nested `$(` with a redirection, a tag with a hyphen without quotes; added). 17 commands of the session - 0 refusals.
    - **Known gaps** (remain): a program that writes files itself (`node script.mjs`, `npm run`, `cmd /c`, `tar -C`, `robocopy`); aliases and functions declared earlier in the session; a path assembled at run time; a heredoc for programs other than those named; `eval` with a variable. The wordings are clarified: "`eval`" - its words are parsed; "backticks" - a command outside quotes and in double ones.
  - **Round 6 (27.10, R-191, R-196, R-197):**
    - **Subshells (R-191 a):** every `( … )` / `$( … )` has its own number (`groups`); the next one starts from the parent's directory at the moment of entry, not from where the previous one went: `(cd C:/tmp && ls) && (rm src/x.js)`, `(cd C:/tmp) | (rm src/x.js)` - refusal.
    - **PowerShell (R-191 b):** `( … )`, `$( … )`, a pipeline and `{ }` blocks do not isolate the directory - `Set-Location` there moves the session: `(Set-Location src); Remove-Item x.js`, `Set-Location src | Out-Null; …`, `$null = $(Set-Location src); …` - refusal (the round 5 regression is removed).
    - **`Push-Location`/`Pop-Location` (R-191 c)** - like `pushd`/`popd`.
    - **The Revizor's substitutions (R-196):** a test for each of N3, N10, N14, N20, N22, N24, and for N27 (the heredoc body for PowerShell is judged as PowerShell: `sc` is `Set-Content`; on the copy his `rv/hook-mutate5.mjs` was not caught and is harmful). His N7, N8, N10 - the anchors went (the code was rewritten), their essence is my L5, P8. `hook-mutate.mjs` **appends** the results under a heading with the time.
    - **PowerShell here-string (R-197):** `@'…'@` and `@"…"@` - text up to a line starting with the closing; an apostrophe inside opens nothing (there was a false refusal "quote is not closed"); `$( )` in `@"…"@` - code; an unclosed one - refusal.
    - **Hook tests** - 22. **Reverse experiment - 83 of 83** on a copy (`HOOK_SRC`; P1–P14 added for the new code, L5, L6 re-anchored). Session commands - 0 refusals. Live (the worker is running): `(cd C:/tmp && ls) && (rm src/probe-r191.js)` and PowerShell `Push-Location src; Remove-Item probe-r191.js` - refusal.
    - **Known gaps (R-197, added):** a string for the shell - `bash <<< "sed -i …"`, `echo "sed -i …" | bash` (the hook does not know that `bash` reads stdin as code); `node <<'EOF'` with `execSync("sed -i …")` - writing through a child process; `cd $UNKNOWN && echo x > docs/a.md` - on purpose: the directory is unknown, the path is not judged (otherwise - false refusals on every `cd "$TMP"`).
    - **False refusals (known, left):** `node <<'EOF'` or `python - <<EOF` that write a file anywhere, including in the scratchpad - a refusal: the hook does not read the path in the program's code. Workaround - the script as a file through Write and `node <file>`.
  - **Round 7 (27.10, R-203, R-204):**
    - **The Revizor's substitutions of round 6 (R-203):** one case each for G9 (a group is judged from the directory its own `cd` led it to: `tee`, `dd`, `bash -c` inside a group), G17 (`sl`), G18 (`chdir`), H1 (no here-string in bash), H3 (the closing of a here-string - only from the start of a line), H7 (`@"…"@`). His `rv/hook-mutate6.mjs` on a copy: not caught are only his harmless G1, G2, G5, G7, G12, H2, H5; for G7, G8 the anchors are rearranged for the code of `cd -`, G8 is caught.
    - **`cd -` (R-204):** every level has a previous directory, `cd -` returns there; a subshell starts with the parent's previous directory. My substitutions Q1–Q4 - caught; `hook-mutate.mjs` - 87 of 87.
    - **Known gaps (R-204, added):** the `pushd` stack of the hook is one for all subshells (in bash each has its own copy): `pushd C:/tmp; (pushd D:/); popd; rm src/x.js` - a miss; PowerShell `'src' | Set-Location` - the hook does not read a path from a pipeline.
  - **Round 8 (28.10, R-209 - a regression of round 7):** `walker` knows the shell. **PowerShell 5.1:** `Set-Location -` / `cd -` looks for a folder "-" and does not change the directory - the hook too; `cd` without an argument - does not change. **bash:** the previous directory (OLDPWD) is set by **every** cd, pushd, popd - to the same directory, `cd .`, `cd` without an argument (leads home; home is unknown - the path is not judged further); `cd -` without OLDPWD and popd on an empty stack change nothing. The test "cd -: PowerShell stays…; bash goes back… (R-209)" - P1, P2, B1–B4, popd on an empty stack, bare `cd`; on the code `356c434` it fails. Reverse experiment `hook-mutate.mjs` - 91 of 92 (Q5–Q9 new, L7 re-anchored); **Q5 "PowerShell `cd -` moves" is equivalent**: in PowerShell the previous directory is never remembered, `cd -` does not move anyway. His `rv/hook-mutate7.mjs` as a copy (`rv-mine/`): not caught are only the harmless G1, G2, G5, G7, G12, H2, H5 and Q6 (of the same kind as G7: the group numbers are unique); his Q1, Q4, Q5 - the anchors went, the essence is covered by my Q2, Q4, Q6. Live: PowerShell `Set-Location C:\Windows; Set-Location <project>; Set-Location -; "x" > docs\probe-r209.md` - refusal.
  - **Round 9 (28.10, R-214, R-215):** the `src` guard under PowerShell `cd -` / bare `cd` - its own cases (`Remove-Item`, `Copy-Item` into `src` after `Set-Location -`; bare `cd`); `cd ""` in bash does not move the directory, sets OLDPWD (the round 8 regression is removed). Substitutions Q10 (the call of `walker` in `guardedChange` without the shell - his T5), Q11 (`cd ""` home) - are caught; `hook-mutate.mjs` - 93 of 94 (Q5 is equivalent). Live: `Set-Location C:\Windows; Set-Location <project>; Set-Location -; Remove-Item src\probe-r214.js` - refusal.
    - **Known gaps (R-215 b):** a failed cd (`cd C:/missing; …` to a nonexistent folder; `cd X || …`, PowerShell `Set-Location C:\missing; …`) - the directory stands, while the hook thinks it left (checking that the target exists - false refusals on `mkdir X && cd X && …`, so I do not do it); `pushd` without an argument (bash swaps the two top folders of the stack - the hook stands still); `cd ~-` (this is OLDPWD - the hook does not expand it). In the tests `C:/tmp` is a model: there is no such folder on the machine.
## OPEN QUESTIONS

(Claude Code writes here everything that affects architecture, the data model, security or dependencies, and waits for Rostislav's answer. Format: number, stage, question, options, recommendation.)

Q-067 closed by decision D-125 (16.10, 18:09): yes — `plan_handle` is not a source of the plan; foundations §3.7 and §4 corrected.

**Q-073, Q-074, Q-075 — full texts in `docs/QUESTIONS-ROSS.md`** (the options, the recommendation and the working assumption are there too; R-248):
- **Q-073** (stage 7; money) — the subscription was frozen (Shopify stopped charging): what happens to the points. Recommendation and assumption — 1 (the new cycle is not paid, we do not take back what was already paid).
- **Q-074** (stage 7, D-127, D-107) — rollback "of any age" and the 90-day journal retention. Recommendation and assumption — 1 (keep 90 days).
- **Q-075** (stage 9, S-96; architecture) — the bulk edit preview on a very large catalogue: one HTTP request of ~40 s for 100,000 products against the proxy limit. Recommendation — 2 (preview in the background) before rollout to large shops; assumption — 1.
- **The case of the plans in Partner Dashboard** (handles `free` and `paid`) — also in QUESTIONS-ROSS: an unknown handle is treated as Free (I-154).

<details>
<summary>Archive: wording of the closed question Q-067 (closed by D-125)</summary>

**Q-067** (stage 7; **money, a discrepancy with a decision — `plan_handle` from the return address does not change the plan**; recorded 16.10 from R-13 of the Revizor). The plan of stage 7 (step 2) and S-89 say: the plan of a shop comes only from the Partner API response; the return address from the plans page only triggers a direct `activeSubscription`, and `plan_handle` is not written to the copy.
- **Why.** `plan_handle` is an ordinary address parameter; the documentation does not say whether it is signed (https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing). A shop on Free can open the return address with the `plan_handle` of a paid plan itself and get 5,000 points.
- **What it conflicts with.** D-090 item 2: "we take the state from the return parameters after the plan is chosen and from the Partner API"; foundations §3.7 and §4: "the copy is updated by the return parameters". Foundations outranks DECISIONS (CLAUDE.md), so this is a question, not a silent correction.
- **Options:** 1 — confirm: the return parameters only trigger a check, the source is the Partner API; correct foundations §3.7 and §4. 2 — keep it as in foundations (the copy from `plan_handle`) and accept the risk of forgery.
- **Recommendation — 1** (the engineer and the Revizor). Working assumption — 1. Not urgent: until the live check of the plans (Q-064), forgery can only be checked by a test.

</details>

**Q-070** (stage 7; **money — how many points when a trial of the same plan resumes**; recorded 16.10 from R-29 of the Revizor). Uninstalled → installed → chose Paid again; or the trial was extended ("Extra trial days" — "applied to their subscription automatically"). Shopify keeps the remainder of the trial days per plan for 180 days (https://shopify.dev/docs/apps/launch/billing/offer-free-trials). How many points to give for such a piece of the trial?
- **Options** (`trial.on_resume` in `config/business.json`):
  1. `remaining` — the remainder of the points of the trial of this plan: granted minus spent in earlier pieces minus held by its reserves; for the whole trial — no more than a continuous one. Stored in `sbe_core.shop_plan_trials` (I-145). What happens: one who spent 4,600 of 5,000 on the trial and came back gets 400; one who spent nothing gets 5,000 again; the Free points are not taken away (`max`).
  2. `none` — nothing new, the remainder after the cut (Q-068). The bad side: with `trial.own_cycle = false` the first paid month is not granted, and the one who paid sits almost at zero.
  3. `full` — the full points every time. The bad side: unlimited points for all 17 days of the trial.
- **Recommendation — 1** (the Revizor and the engineer). By default until the answer — 1. What Shopify does after 180 days is not documented. Nothing is blocked (step 4).

**Q-069** (stage 7; **money — the paid plan ended by itself in the middle of a Free month**; recorded 16.10 from R-24 of the Revizor). The Free month runs from the first install (I-141), say from the 1st. The paid plan ended on the 5th: the downgrade takes effect at the end of the paid cycle (S-89). D-124 item 2 says "from the new cycle — the points of the new plan", but the new Free month starts on the 1st. What happens from the 5th to the 1st is not decided; Q-068 covers only leaving not at the end of a cycle.
- **Options:** 1 — `fresh`: Free points at once (500), on the 1st — 500 again; 2 — `cut`: 500 minus what was spent since the start of the Free month (by `free_cycle.spent_counts`) — one who spent more than 500 on the paid plan sits at zero until the 1st.
- **Parameter:** `leave_to_free.on_paid_cycle_end` in `config/business.json`; by default until the answer — `cut` (fewer points, AUTOPILOT §4).
- **Recommendation — 1** (the Revizor and the engineer): the paid points for the paid cycle are spent, and 500 Free points cost no money. Nothing is blocked.

**Q-068** (stage 7; **money — the points remainder when leaving for Free not at the end of a paid cycle**; recorded 16.10 from R-16 of the Revizor; **rewritten 16.10 from R-17, R-18 (b, c)**). There is no rule for two cases:
- **cancellation during the trial** — D-090 item 6: "cancellation during the trial: there was no paid cycle, so Free at once", but what happens to the points remainder is not said;
- **uninstalling the app on a paid plan and reinstalling.** The balance is in `sbe_core` (D-090 item 8) and survives both the uninstall and `shop/redact`.
- **What Shopify tells the merchant** (the help page, common to app payments; App Pricing and the Billing API are not separated there): "Uninstalling a paid app cancels future recurring charges, but you might still be billed for the current billing cycle"; "If you want to request a refund, contact the app developer before uninstalling" (https://help.shopify.com/en/manual/apps/uninstalling-apps; checked 16.10). For the Billing API: "When an app is uninstalled, Shopify automatically cancels the subscription", "A credit isn't applied to cover the cost of the rest of the billing period", "Merchants can reinstall and use the app for the remainder of the billing period" (https://shopify.dev/docs/apps/launch/billing/manual-pricing/subscription-billing; checked 16.10). There is no automatic refund; a refund is the developer's decision, that is, Rostislav's.
- **Options:**
  1. **Cut in both cases.** The remainder — down to the Free points minus what was spent in the current Free cycle, not below 0; a reinstall does not give it back. The bad side: a paying customer who uninstalled and installed the app again (a frequent support step) loses the paid points; this conflicts with what Shopify tells the merchant and with D-124 item 2 ("downward — until the end of the paid cycle everything stays as it was").
  2. **The remainder until the end of the paid cycle in both cases**, no new grants. The bad side: the trial had no paid cycle — this conflicts with D-090 item 6. The cost of implementation: the term of the remainder is the end of the cycle by Shopify's clock, and it cannot be compared with ours (D-050) — a way without comparison is needed (R-18 d).
  3. **Trial — cut, paid — until the end of the paid cycle.** Follows directly from D-090 item 6 and D-124 item 2. There is no abuse: the remainder of a paid plan is what was paid for; if Rostislav refunds the money on request, he removes the points too, by a manual movement.
- **"Spent in the Free cycle"** (R-18 b) — what is subtracted on a cut. Example: install 01.01, Paid from 05.01, 4,000 spent, leaving for Free on 20.01:
  - a) all spending since the start of the current Free cycle on any plan — 4,000 → the remainder is 0 until the new Free cycle on 01.02;
  - b) only spending on Free — 0 → the remainder is 500.
- **Parameters** (`config/business.json`, AUTOPILOT §4; R-18 c): `leave_to_free.on_trial_cancel` and `leave_to_free.on_paid_end_early` — `cut` or `keep_until_cycle_end`; `free_cycle.spent_counts` — `all_since_cycle_start` (a) or `free_only` (b). **By default until the answer** — `cut`, `cut`, `all_since_cycle_start`: fewer points, safe for money; what was not given can be topped up by a manual grant, what was given cannot be taken back. There are no paying customers before launch.
- **Recommendation:** the Revizor — **3** (he withdrew his earlier "1"). The engineer — **3**, "spent" — (a). The move to Free is confirmed only by a direct `activeSubscription` (`null` or Free), not by the `app/uninstalled` webhook and not by the feed (R-18 a, step 4).

**Q-064** (stage 7, step 0; **irreversible — the distribution method of SBE Dev**; recorded 14.10). App Pricing and `activeSubscription` work only for public apps (S-89, S-90). The distribution method is chosen once and cannot be changed. What it is for SBE Dev, our records do not say. First Rostislav looks: Dev Dashboard → SBE Dev → Home → the Distribution card.
- **What the card can show** (branches added 16.10, R-2 of the Revizor):
  - "Public" — there is no question;
  - "Custom" — option 1 is impossible (the choice is irreversible), only 2 remains;
  - no card at all — "Distribution card appears only for apps that belong to a Partner organization" (https://shopify.dev/docs/apps/launch/distribution/select-distribution-method): the app is not in a partner organization, option 1 is impossible, only 2 remains;
  - the method is not chosen — the options below.
- **And one more condition:** the dev shop is in the same partner organization as the app. Otherwise not all plans are available on it, only the free ones and those marked "free to test" (S-89).
- **Options, if the method is not chosen:**
  1. **Make SBE Dev public.**
     - The listing is a draft, it is not sent for review. The plans are in draft, and are tested on a dev shop for free (S-89).
     - Mintwort later is a separate app or a rename of SBE Dev (D-020 allows both).
  2. **Leave SBE Dev alone, create the future public Mintwort app now.**
     - The plans belong to it. But then there is a second app in the dev shop and a second CLI config, while the live check of stages 1–6 was done on SBE Dev.
  3. **Postpone the live check of the plans** until the public app exists. Stage 7 — on tests with a fake Partner API.
     - Violates "Analysis rules" item 5: not checked by the real path.
- **Recommendation — 1.** It is the only way to check App Pricing and the Partner API before launch on what already works. The public method publishes nothing by itself.

**Q-065** (stage 7; **architecture — "a fresh plan check before every spend" (D-124 item 3) and the Partner API limit**; recorded 14.10). The plan of a shop is known only to the Partner API (S-89). It has 4 requests per second per client — for all shops at once (S-90).
- **Calculation.** A person edits a cell about once per 5 s — that is 0.2 requests/s. 4 / 0.2 = 20 people at the same time across all shops — and the limit is exhausted. After that, 429, and by the plan we keep the last copy. That is, under load the "fresh" check silently becomes a copy.
- **Options:**
  1. **Literally:** `activeSubscription` before every confirmation and every cell edit. Works on a dev shop, does not with ~20 people editing at once.
  2. **An event feed for all, and a copy.**
     - Once a minute — one `events` request for the whole app: 1 / 60 = 0.017 requests/s, that is 0.4% of the limit.
     - On a `SUBSCRIPTION_*` or `RELATIONSHIP_*` event — `activeSubscription` for that shop only.
     - Before a spend: the remainder is always fresh (it is ours, checked in the same transaction as the reserve); the plan comes from the copy, lagging no more than a minute plus the feed delay (to be measured on a dev shop).
     - The confirmation of a bulk operation, which is rare, additionally gets a direct `activeSubscription`.
     - The paths of D-124 item 3 stay: the return, opening (older than an hour), the daily sweep.
  3. Like 2, but without the direct request on confirmation.
- **What the copy risks.** The plans differ only in points (D-124 item 4). The downgrade to Free takes effect at the end of the cycle (S-89), so a minute of lag changes nothing.
  - The App Pricing documentation does not speak about cancellation (corrected 16.10, R-3; it said "the downgrade and the cancellation — from the end of the cycle"). The Partner API has both `SUBSCRIPTION_CANCELED` and `cancelAtEndOfCycle` / `SUBSCRIPTION_CANCELLATION_SCHEDULED` — a cancellation happens both at once and at the end of the cycle. The feed catches it, as it does the freeze (`SUBSCRIPTION_FROZEN`); uninstalling the app is caught also by the `app/uninstalled` webhook. The conclusion does not change: the lag is up to a minute plus the feed delay.
- **Recommendation — 2.** The load on the Partner API does not grow with the number of shops and people.

**Q-066** (stage 7; **points of the trial period**; recorded 14.10). D-124 item 2: a plan change — as at Shopify. At Shopify the trial is a separate segment: it has `trialEndsAt`, and `currentBillingCycle` is `null`. The first paid cycle starts after the trial (S-90). By §3.6, on the trial the shop gets the points of the plan.
- **Options:**
  1. **The trial is its own cycle, as at Shopify:** 5,000 at the start of the trial (17 days) and 5,000 at the start of the first paid cycle. In the first ~47 days — up to 10,000.
  2. **The trial and the first cycle are one:** 5,000 at the start of the trial, the next grant at the start of the second paid cycle. Then the first ~47 days give 5,000, and this conflicts with "the cycle is only by Shopify".
- **Recommendation — 1.** Simpler and literally "as at Shopify". The extra points are a gift of the trial: they cost us no money, only Shopify's write points.
- **The consequence of option 2** (added 16.10, R-6): a shop that spent its points on the trial pays for the first month and gets not a single new point for ~30 days.
- **Parameters** (AUTOPILOT §4, `config/business.json`): two keys — "the trial is its own cycle" (yes/no) and "how many points on the trial" (a number; by default — the points of the plan). By default until the answer — option 2 (fewer points): what was not given can be topped up by a manual grant, what was given cannot be taken back.

Q-063 closed by decision D-121: option 1 — the probe as a cap by field; the signs "edits products" and "edits prices"; before the first "Save" — rights by the probe.

<details>
<summary>Archive: wording of the closed question Q-063 (closed by D-121)</summary>

**Q-063** (stage 6; **security, data model, one check — whether to build in the probe with an online token**; recorded 06.10, D-119 item 2). The experiment S-88: the probe tells apart "does not edit", "edits titles but not prices" and "edits both" — "Edit price" too, writing nothing. For now (D-119) writing is only by the owner's settings, and the Shopify scope limits only "has access to products or not".
- **Options:**
  1. **The probe as a cap, by field.**
     - On every successful online exchange — once an hour and always on the confirmation of an operation — two probes: `productUpdate` and `productVariantsBulkUpdate` with a price. The answer is two signs in `people`, "edits products" and "edits variants", and when it was checked. Migration `tenant/015`.
     - The cap of Q-056 looks at the field on writing: the title is the products sign, the price is the variants sign. The check receives the field: on confirmation, in the worker before a portion, on a cell edit. This changes the input of one check (`checkAccess` + `field`).
     - `/api/tools` answers per tool "writing is available" if at least one field can be edited. A refusal on a specific field comes in plain text: "Your Shopify permissions don't allow editing prices".
     - Any answer other than the expected ones means "not allowed", with a warning in the log. Shopify unavailable — the signs stay as they were, like the scope (D-117).
     - Before the first "Save" — still view only (D-119): the probe only narrows.
     - On Access, instead of "Has access" — "Shopify: titles — yes/no, prices — yes/no".
  2. **The probe, coarse:** one sign — writing only if both probes say "allowed". The input of the check does not change. The minus: one who edits titles in Shopify but not prices edits nothing through us — stricter than Shopify.
  3. **Do not build it in:** D-119 stays, the owner decides; the probe is removed from the code.
- **The risk of 1 and 2.** The order "the right before the input" is not documented (S-88). If Shopify changes it, everyone will get "Product does not exist" on a nonexistent product, and the probe will say "allowed" to a person with the "View only" role. Then the cap stops narrowing, and what remains is what we have now under D-119: the owner's settings decide. That is, it will not get worse than now.
- **The cost of 1 and 2.** Two mutations per exchange: about 20 points an hour per person (and 20 more on every confirmation) at a restore rate of 100/s = 360,000 an hour. Calculation: 20 / 360,000 = 0.006%.
- **Recommendation — 1.** The main operation is prices, and only option 1 tells "Edit price" apart as Shopify does. If it is not the time to change the input of one check, 2 as an intermediate step. I did not change the code; the probe stays in development only and writes only to the log.

</details>

Q-062 closed by decision D-119: option 3 — option 1 at once, then a live experiment for option 2 (development only, writing nothing; build it in — after OK).

<details>
<summary>Archive: wording of the closed question Q-062 (closed by D-119)</summary>

**Q-062** (stage 6; **security — a person's right to edit products in Shopify**; recorded 06.10, D-118). The cap of Q-056 and the transition of Q-057 rest on `associated_user_scope`. Shopify computes it by a coarse model: the role "Products — View only" gives `write_products` (S-87). Therefore:
- **before the owner's first "Save"** a staff member whom Shopify does not allow to edit products gets `read+write` on the catalogue tools on our side. Live on 06.10: a cell edit, the checkboxes, "Bulk edit";
- **after "Save"** the cap does not limit him: the owner's settings decide. If the owner gave write, the person writes through our offline token, although his role in Shopify forbids the edit.

The one reliable answer from Shopify: a request with the person's online token is checked against his rights (`ACCESS_DENIED`), for `productUpdate` and `productVariantsBulkUpdate` — "The user must have a permission to update products / product variants". The rights cannot be learned by a query: `StaffMember` is only with `read_users`, Plus and Advanced (S-65, S-87).

- **Options:**
  1. **Writing only by the owner's settings, the Shopify scope only limits.**
     - Before the first "Save" a non-owner has no more than `read` on the catalogue tools: he looks, makes a preview, but does not edit and does not confirm. Writing only when the owner gives it on Access.
     - The cap stays: no scope for products — no catalogue (Q-061); `read_products` — without writing.
     - Access: the column "Products in Shopify" says what Shopify reported, and that Shopify reports no details of the role — the owner decides.
     - The price: the Q-057 branch in `rights.js`, texts, tests. No requests to Shopify are added.
     - The minus: after "Save" a person to whom the owner gave write writes even if his role in Shopify is view only. This is the owner's decision, the page says so.
  2. **Ask Shopify with the person's online token on every exchange** — once an hour and on the confirmation of an operation.
     - Right after the exchange, while the token is in memory, a request that needs the right "update products / product variants" but writes nothing. `ACCESS_DENIED` — without writing, and the cap is honest again.
     - Unknown, a live experiment is needed:
       - whether Shopify checks the right before the input data. For example, `productVariantsBulkUpdate` with an empty list of variants or with a nonexistent product: otherwise the question cannot be asked without writing;
       - how "Create and edit" and "Edit price" map to "update products" and "update product variants".
     - The price: two small requests per exchange. 20 points an hour per person at a restore rate of 100/s = 360,000 an hour — 20 / 360,000 = 0.006%.
     - The minuses:
       - a mutation instead of a question, and an order of checks that is not documented. An answer other than the expected one is to be read as "without writing";
       - a cell edit is written later, by the worker, with the offline token — so the right is as of the last exchange, no older than an hour, as now (Q-060).
  3. **1 now, 2 after the live experiment.**
     - 1 closes the hole at once and does not depend on anything undocumented.
     - The experiment for 2 is in development only: when a person is registered — a probe, only the sign goes to the log (`ACCESS_DENIED`, an input error code or success). Rostislav opens the app as himself and as a second staff member, and we look at the log.
     - If the probe is reliable, the cap reads it. Whether to give write from Shopify before "Save" is then decided by Rostislav.
  4. **Write with the person's online token.** Impossible for background operations: the worker has no token, and we do not store it. I do not recommend it.
- **Recommendation — 3.**
- **While there is no decision:** the second staff member has `read+write` on our side right now (Q-057, `write_products`). Do not edit from his login. There are no writes from him, checked 06.10 at 13:27.

</details>

Q-061 closed by decision D-117 item 6: the cap applies to reading too — without `read_products` and `write_products` there is neither `catalog.view` nor the catalogue tools, even with a checkbox.

<details>
<summary>Archive: wording of the closed question Q-061 (closed by D-117)</summary>

**Q-061** (stage 6, step 3; **security — reading the catalogue without `read_products` in Shopify**; recorded 02.10). The cap of Q-056 limits only writing: "without `write_products` — no higher than `read`". So a person whom Shopify does not let even look at products (`associated_user_scope` is empty) gets `read` on the catalogue after the settings are saved, if the owner puts a checkbox or the main checkbox for him. Before saving, such a person does not see the catalogue: by Q-057 only `read_products` gives `read`, an empty scope gives nothing.
- **Options:**
  1. As now, by the letter of Q-056: reading by the owner's settings, the cap only on writing.
  2. The cap on reading too: without `read_products` at the last exchange — `none` on the catalogue tools, whatever checkboxes are set. "Our rights on top of Shopify's" — no wider in writing or in reading.
- **Recommendation — 2.** The owner, when giving a checkbox, sees the person on his Access page and may not know that products are closed to him in Shopify. The Access page (step 4) will say why the checkbox does not work.
- Done by 1. Option 2 is one line in `src/core/access/rights.js` and a test; step 4 does not depend on the answer.

</details>

Q-060 closed by decision D-116: option 1 — leave it, the boundary is written in ARCHITECTURE §4; the strip and Details show who started the operation.

<details>
<summary>Archive: wording of the closed question Q-060 (closed by D-116)</summary>

**Q-060** (stage 6; **security — Shopify rights of an operation after confirmation**; recorded 02.10). A person's rights in Shopify (`associated_user_scope`) come only by an online exchange, and it needs the person's ID token — from his browser. The worker does not have it. There is no server path for all shops either: `staffMembers` is only with `read_users`, for Plus and Advanced (S-65).
- **So "before the start of a bulk operation" (D-115 item 3) means at the confirm button** (step 2, I-127). The start in the worker comes later — when the queue reaches the operation.
- **What step 3 will do:** the worker before every batch and portion checks the author's rights — against the Access page and the cap by the last saved Shopify scope (Q-056). While the author has the app open, an exchange happens at least once an hour: what was cut in Shopify reaches the operation in about an hour, and it stops as on Stop (D-114 item 3).
- **What remains:** the author confirmed and closed the app, then the rights in Shopify were cut. The new scope will not reach us until the author logs in again: an operation in the queue starts, a running one will go to the end.
- **Options:**
  1. Leave it so, write the boundary in ARCHITECTURE. Such an operation can be stopped at once by our own means — Stop or the rights on Access: the worker sees them on every portion.
  2. The worker does not start an operation if the author's last exchange is older than an hour. Stricter, but the operation waits until the author opens the app again.
- **Recommendation — 1.** The author confirmed when he had the rights; our levers — Stop and Access — act at once. Option 2 hits the ordinary case: confirmed and closed the app. Step 3 does not depend on the answer: option 2 is an addition to it.

</details>

Q-053…Q-059 closed by decision D-114: Q-053 — the strip and the history for those who have `read` on at least one catalogue tool; Q-054 — a separate tool `catalog.view`; Q-055 — `POST /api/system/sync` only in development; Q-056 — a cap by `write_products` from `associated_user_scope` on every exchange; Q-057 — before the owner saves the settings, on Access the rights from Shopify, after — his settings, new ones `none` (correction of foundations §2.1, §2.6); Q-058 — no higher than one's own level, nobody changes the owner's rights; Q-059 — `access_changes`, not cleaned by the 90 days.

<details>
<summary>Archive: wording of the closed questions Q-053…Q-059 (closed by D-114)</summary>

**Questions on the plan of stage 6 (rights), 2026-10-02.** The plan — STATUS, "Stage 6 — rights: work plan"; the material — journal 02.10, "Stage 6 — material".

**Q-053** (stage 6; **rights — the operations strip and the history at `none`**). D-098 item 3: "The strip is visible to all staff members". But `/api/operations/active` and the history are closed by the `read` right on `catalog.bulk.edit` — at `none` the strip will disappear.
- **Options:**
  1. The strip and the history — to everyone who opened the app: this is the state of the shop, not a tool.
  2. To those who have at least `read` on any tool that writes the catalogue.
  3. Strictly by `read` on the tool of the operation itself.
- **Recommendation — 2.** A person without rights to the catalogue has nothing in the app, the strip is of no use to him. And a person with the right to edit cells must see that an operation is running: otherwise his edit will stand in the queue without explanation.

**Q-054** (stage 6; **rights — reading the catalogue**). The products table (`GET /api/products`) is outside the registry for now. By §1.1 every action is a tool, by §2.1 `none` means "no tool".
- **Options:**
  1. A separate tool `catalog.view`, `read` only.
  2. The table — to those who have `read` on at least one catalogue tool.
  3. To everyone.
- **Recommendation — 1:** explicit, and the owner can give "view only".

**Q-055** (stage 6; **security — full sync in prod**). `POST /api/system/sync` is mounted in all environments without a check: any staff member can start a full sync. Its button exists only on Diagnostics, and that is a dev extension.
- **Options:**
  1. The route — only in development, like its button.
  2. A separate tool `catalog.sync` (`read+write`).
  3. Only for the owner and "access management".
- **Recommendation — 1.** If a merchant needs a "resync" button, then a tool.

**Q-056** (stage 6; **security — Shopify rights and ours**). Writing goes with the shop's offline token. So a staff member without the right to products in Shopify will be able to edit products through us, if our rights allow it. Shopify gives `associated_user_scope` — "the intersection of your app's scopes and that user's permissions".
- **Options:**
  1. A cap: `read+write` on the tools that write the catalogue — only with `write_products` in `associated_user_scope`; otherwise no higher than `read`, and the rights page says why.
  2. No cap: the owner decides with checkboxes, the page warns.
  3. No cap and no warning.
- **Recommendation — 1.** "Our rights act on top of Shopify's rights" (§2.6) I read as "no wider than theirs". `associated_user_scope` is updated on every online exchange, once in 24 h.

**Q-057** (stage 6; **rights — an owner who has not opened the app**). Under `enforce` full access belongs to `account_owner`. If the owner has not opened the app (an agency installed it), there is nobody to manage access: the others have `none`.
- **Options:**
  1. Leave it so. The app asks: "the shop owner — open the app once".
  2. The first to open gets "access management" until the owner appears.
- **Recommendation — 1.** Option 2 hands the keys to a random first person.
- Decided by D-114 item 4 (transition: the rights from Shopify until the settings are saved). **The transition changed by D-119 (06.10):** before saving, only the owner edits, the others — no higher than `read` (S-87).

**Q-058** (stage 6; **rights — escalation**). Can a person with "access management" give more than he has himself, and change the rights of another such person? §2.4 forbids this only to agents.
- **Options:**
  1. No higher than one's own level; nobody changes the owner's rights.
  2. Any rights except the owner's.
- **Recommendation — 1:** the same principle as for agents.

**Q-059** (stage 6; **data model — the journal of rights changes**). Who changed whose rights and when is not described in the documents.
- **Options:**
  1. The table `access_changes` in the shop database, visible to the owner.
  2. An event in `events`.
  3. Do not write it.
- **Recommendation — 1:** short and separate from the events; erased together with the database on `shop/redact`.

</details>

Q-052 closed by decision D-110: the "Continue the queue" button on a row releases the pause of its own operation only; a waiting operation says which operations hold it.

<details>
<summary>Archive: wording of the closed question Q-052 (closed by D-110)</summary>

**Q-052** (stage 5, to D-071 item 5; **interface and API — "Continue the queue"**; 2026-10-01). **The button is on every row that holds the queue, and releases the pauses of all.**
- **What was found.** Acceptance, part 1 (S-80): the queue was held by two operations, 447 and 450. On the strip there are two rows "Queue paused", each with its own "Continue the queue" button. Rostislav pressed it on one — both pauses were released (`released: 2`).
- **How it works.** `POST /api/operations/queue/continue` releases all pauses at once (`releaseQueue`): one queue — one pause, D-071 item 5. And the confirmation of a rollback releases the pause of **its own** operation only (`queue_released_for`). Two ways — with different reach.
- **Why this is bad.** The pause of the second operation is released although nobody opened its report. And the record shows it as released by this person.
- **Options:**
  1. **Each operation has its own pause.** The row button releases the pause of its own operation only (`POST /queue/continue {operationId}`). The queue goes on when no pause is left — as with rollback.
     - The change: the route, one function of the database layer, the strip passes the id, tests.
     - The check in the real admin — D-096.
  2. **One button for the whole queue.** The holding operations — one "Queue paused" block, each with its own "Report", and one button with the text "continues the queue for all N operations". The API does not change, only the strip is edited.
- **Recommendation: 1.**
  - Each pause is the agreement to the discrepancies of one operation by someone who saw its report.
  - The row button does what is written on the row — that is how Rostislav understood it too.
  - Who continued is visible exactly for each operation — in the same way as for rollback.
- **Does not block:** part 2 of the acceptance and everything else do not depend on this question.

</details>

Q-051 closed by decision D-106: the journal cleaning by D-073 — in stage 5, before the end of the acceptance; no lower bound of the history.

<details>
<summary>Archive: wording of the closed question Q-051 (closed by D-106)</summary>

**Q-051** (stage 5, to D-105 item 2; **data model — the journal retention**; 2026-10-01). **There is no cleaning of the journal by age, and reading the history of a value grows without limit.** The measurement — PERF, section 10.
- **What was accepted and what was not.** D-073 accepted the history term — 90 days. By D-071 item 1:
  - cleaning in the hourly tick;
  - a batch is deleted whole;
  - except a batch whose row is the last edit of a field in `conflict` or `failed`, resolved by nobody.
  
  The cleaning did not make it into the code or into the plan of stage 5: the journal is never cleaned now.
- **What grows.** There is no full scan of the journal on the hot paths, even at 2.2 million rows. But three queries read the whole history of a value, and their time grows with its depth:
  - the discrepancy rule (`lastOf`): 100 products — 14 ms at ~3 history rows per value, 55 ms at ~85;
  - the preview and the start of a rollback (`latestInForce`): the preview of an operation on 10,000 — 1.43 → 1.89 s;
  - overlaying the journal on a list — 1–2 ms per page.
- **Calculation.** A shop with a daily operation over the whole catalogue:
  - with the 90-day cleaning — no more than ~90 rows per value. The rule on a full sync after such an operation: 101 batches × 55 ms ≈ 5.6 s per run of 46–58 s = 10–12%;
  - without cleaning, after a year — 365 rows per value: 101 × ~236 ms ≈ 24 s per run of ~50 s = ~48%. And the journal is ~9 million rows, ~2.4 GB.
- **Proposal:**
  1. **Do the cleaning by D-073 in stage 5, before the end of the acceptance:**
     - the hourly tick, a whole batch, in portions;
     - the exception — by D-071 item 1;
     - tests; a measurement on `sbe_t_960`.
     - A rollback of an operation older than the term becomes impossible — as intended (D-071 item 1: "90 days cover a quarter").
  2. **Do not make a lower bound of the history in the rule now.**
     - What it is: `lastOf` with `id >=` the row of the observed operation. On a fresh operation 43.1 → 7.4 ms (×5.8), and the rule stops depending on the depth.
     - Why not now: the bound rests on an assumption — for one value, Shopify's write time grows together with the id. In prod it holds, the write of one value goes in turn (D-064). But the schema does not guarantee it.
     - With the cleaning the ceiling is 10–12% of one run after a big operation.
- **Waiting for Rostislav's decision:** item 1 — whether to do the cleaning now, item 2 — whether the bound is needed.

</details>

Q-049 closed by decision D-100 — option 2: scripts in `scripts/ui-check/`, Playwright is a dev dependency, screenshots go to a folder from `.gitignore`. Done — I-115.

<details>
<summary>Archive: wording of the closed question Q-049 (closed by D-100)</summary>

**Q-049** (stage 5, step 2, to D-096; **dependencies, folder structure**; 2026-09-28). **Where to keep the interface check through Playwright.** It does not block the work: the check runs from its current place.
- **Now** — `D:\projects\_claude\sbe-ui-check\`, outside the repository (TROUBLESHOOTING, "Quick diagnostics"). Playwright is taken from another project, `claude-bear-mcp-video`. This is enough, but:
  - the scripts are not under git;
  - if that project is deleted, the check stops running;
  - "Analysis rules", item 6 makes the check part of every step with an interface.
- **Options:**
  1. Leave it as is.
  2. Scripts — into the repository, `scripts/ui-check/`. Playwright — a dev dependency with a pinned version. `npm install` in dev downloads Chromium, about 150 MB; Playwright does not reach prod (`npm ci --omit=dev`).
  3. Scripts — into the repository, Playwright — outside, the path to it from `.env`.
  - In all three the **browser profile and the screenshots are outside the repository**: the profile holds the Shopify session.
- **Recommendation: 2.** The scripts live under git next to the code they check, and do not depend on someone else's folder.

</details>

Q-050 closed by decision D-098 — yes on all three items: `tenant/007`, the draft of a confirmed operation holds the selection until the start, before step 4 the operation does not write to Shopify.

<details>
<summary>Archive: wording of the closed question Q-050 (closed by D-098)</summary>

**Q-050** (stage 5, step 3, to D-097; **data model**; 2026-09-28). **What `tenant/007` changes and what an operation does before step 4.** An operation is a batch, its rows are created at the start from the frozen selection (plan of stage 5, step 3).
1. **`batches`:**
   - status `queued`;
   - `description` JSON — what was started: field, action, parameters, the number of products and values. From it the strip row ("Price +100%, rounding .89 — 100 products") and the history;
   - `products_total` — N in "37 of 100". X already exists — `products_applied` (I-106);
   - `stop_requested_at`, `stopped_by` — when and by whom it was stopped. "Stopped" is the existing status `cancelled`.
2. **`operation_drafts.batch_id`.** The draft of a confirmed operation holds its frozen selection until the start:
   - such a draft has no expiry: an operation can wait in the queue longer than an hour;
   - "one draft per author per tool" (D-095) — only among unconfirmed ones. Otherwise a new preview by the same author would replace the selection of an operation waiting in the queue. Done by a generated column `open_key = IF(batch_id IS NULL, 1, NULL)` and a unique key `(actor, tool_id, open_key)`;
   - after the rows of the operation are created, the draft is deleted.
3. **Before step 4 the operation does not write to Shopify** (D-097: "after step 4 Confirm really starts the operation").
   - The rows are created, the operation goes to "Running", but the current write path skips the batches of operations. Otherwise it would write them whole by one shop job, bypassing the portions and the turns of step 4.
   - So in step 3 "Running" means "0 of N". Stopping closes the waiting rows, an operation in the queue is removed.
   - "Completed" and the filling bar will appear for the first time in the screenshots of step 4. The screenshots of step 3 show "in the queue No. 2", "running 0 of N", "stopped", "Details", the history.
   - The other way is to write in step 3 by the current path: ~1.45 products/s (S-64), and the shop job holds writing for the whole operation, and manual edits wait for its end. I do not recommend it.
- **Recommendation:** as in items 1–3.
- **Does not wait for an answer** (the engineer's decisions, I-112):
  - the strip and its polling;
  - "Details" and the history;
  - stopping is available to everyone who sees the strip: at stage 5 access is open to all, rights are stage 6;
  - the closed strip is remembered per person on the server, in `user_prefs`.

</details>

Q-048 closed by decision D-095 — option 1, the tables in the shop database, with additions: one active draft per author per tool, no limit on the selection.

Q-047 closed by decision D-091 — option 1: `addFields` through the `fields.registry` filter with gates, like `addTool`; the implementation — I-108.

Q-040…Q-046 closed by decision D-090 — all by the recommendation, with clarifications to Q-040, Q-041, Q-043, Q-044, Q-046. Q-039 closed by decision D-087: fixed, the implementation — I-103. Q-025 closed by decision D-086: option 2, the implementation — I-101. The observation S-43 helped: redact does not come after a reinstall.

<details>
<summary>Archive: wording of the closed question Q-048 (closed by D-095)</summary>

**Q-048** (stage 5, step 2; **data model**). **Where to keep the frozen selection from the preview to the confirmation and what is confirmed by the number** (D-093: the selection is frozen at the moment of the preview, the confirmation by the number matches its size).
- **Storage options:**
  1. **Two tables in the shop database**, migration `tenant/006`:
     - `operation_drafts` — the header: tool, field, action, parameters, how it was selected (a search or a list of ids), author, the preview totals (total, will change, same value, invalid), `created_at`, `expires_at`;
     - `operation_draft_items` — product, variant, "was", "will be", outcome (`change`, `same`, `invalid` with a reason).
     - A draft lives an hour, the expired ones are cleaned by the hourly tick.
     - On confirmation (step 3) a batch and the journal rows are created from the `change` rows in portions of 500 (D-071 item 7), the draft is deleted.
     - Volume: 10,000 products × ~2.5 variants × ~150 B ≈ 4 MB per draft, lives an hour.
  2. **Redis with a TTL**, the JSON of the draft. No migration, but:
     - 10,000 products — 1–3 MB in one key, and the paged view "was → will be" reads it whole;
     - Redis for us holds queues and locks, not shop data; a Redis restart loses the draft.
  3. **Do not store, recompute on confirmation** — violates D-093: between the preview and the confirmation the selection can change.
- **Recommendation: 1.**
- **Together with it:**
  - a) **what is confirmed by the number.** The frozen selection is the products that will change: these are the rows of the future operation and its points. The staff member enters their number. The products that "will not change" (the same value or invalid) are shown in the preview separately, are not part of the operation and cost no points;
  - b) **the limit of the selection at stage 5** — 10,000 products, the measured scale. More — by a separate decision after the measurements of step 4;
  - c) **the draft belongs to the author:** the one who made the preview can confirm, and only while the draft has not expired.
- **While there is no answer,** in step 2 I do what does not depend on it: the money arithmetic, the actions on values, resolving the selection against the mirror, the preview calculation without storage, the tool in the registry, refilling the basket in Redis for the time estimate. The storage of the draft, the routes of the preview and the confirmation and the interface — after the answer.

</details>

<details>
<summary>Archive: wording of the closed question Q-047 (closed by D-091)</summary>

**Q-047** (stage 5, step 1; **the public API of extensions**; blocks nothing). **`api.addFields` does not work.**
- In HOOKS_AND_EXTENSIONS, §3, it is recorded as "an addition to the field registry". In fact it puts the fields into the `registry.fields` array of the loader, and nobody reads this array.
- The fields of an extension reach the registry only through the `fields.registry` filter — that is how they are added.
- I found it while making `api.addTool` as a model (I-106).
- **Options:**
  1. Make `addFields` the same way as `addTool`: the `fields.registry` filter with the enabling gate at the shop. This is three lines and a test.
  2. Remove `addFields` from the API and from the document, keep one path — the filter.
- **Recommendation: 1.** It is easier for an extension, and the method will start doing what the document promises. The fields, like the tools, will end up only in the registry of the shops where the extension is enabled.

</details>

<details>
<summary>Archive: wording of the closed questions Q-040…Q-046 (closed by D-090)</summary>

**Q-040** (foundation, D-089 §4 and §3.7; **external dependency**). Where to take the subscription state from.
- By the document the copy is updated by the subscription webhook and the check at login. But App Pricing has no subscription webhooks (S-66). The documented path is the Partner API.
- **Options:**
  1. **Partner API.**
     - `activeSubscription` when the app is opened, with a cache per shop — for example, 10 min.
     - Plus a periodic pass over `events` — cancellations and freezes after which the merchant did not return to the app.
     - Plus `plan_handle` from the return URL from the plans page.
     - A new external dependency: the Partner API client is created by the organization owner, the token and the organization id go to `.env`. The limit is 4 requests per second for all shops, so the cache is mandatory.
  2. **Admin API `currentAppInstallation.activeSubscriptions`.** Cheaper and without new keys. But it is not documented for App Pricing, and the migration page tells us to move away from it.
  3. **Only the return URL.** It does not see cancellation and freeze.
- **Recommendation: 1.** At the points stage, check on a dev shop whether the Admin API sees the App Pricing subscriptions. If it does, it is good as a cheap first check, and the Partner API stays the source of truth. In §4 of the document replace "webhook" with "Partner API".

**Q-041** (stage 5). **What to write a bulk operation to Shopify with:** portions of ordinary mutations or a bulk mutation with JSONL. The numbers, losses and manual edits for each option are in the plan of stage 5, STATUS. **Recommendation: portions.**

**Q-042** (stage 5). **Rollback of a bulk operation** — in stage 5 or after it, as in PLAN.
- **Recommendation: in stage 5.** The write path is the same: a generated operation "new → old" with a comparison before writing. A bulk edit without rollback is the main fear of a seller (brief, §3.1).

**Q-043** (the points stage). **Where to keep the mapping "plan → points and tools" and the stages of the tools.**
- **Options:**
  1. JSON in the repository: a check at startup, a change by a deployment. It does not touch the logic, as §3.2 requires.
  2. A table in `sbe_core`: a change without a deployment, an editing interface is needed.
- **Recommendation: 1 at the start**, a table — when the admin panel appears.

**Q-044** (the points stage). **The Free refill and a plan change in the middle of a month** — a proposal for §3.5.
- **Free — from the date of the first activation of the shop,** once a month on the same day, by the `sbe_core` clock.
  - Why: the same as for paid ones — the Shopify cycle runs from the subscription. A new shop does not get a double grant at the end of the month. The load is spread out.
  - The alternative — a calendar month. The caption is simpler: "on the 1st". But a shop that installed the app on the 30th will get 500 points twice in two days.
- **Upward transition** (Free → Paid): at once 5,000 instead of the Free remainder — the points do not accumulate. The new cycle is the Shopify cycle. The reserves of running operations are kept.
- **Downward transition** (Paid → Free): the paid remainder — until the end of the paid cycle, as Shopify keeps the plan until the end of the period (`pendingUpdate`). Then Free with 500.
- **Clocks:** the paid cycle is compared only with Shopify's clock — a new `currentBillingCycle` is not equal to the previous one, so grant. Free — the `sbe_core` clock (D-050).

**Q-045** (the points stage; a question from D-077). **An edit that the worker resolved by reading after a lost response** (`sending` → `applied`, D-048): whether to count it as written by us and whether to spend a point.
- **Recommendation: yes.** The value in Shopify matched our new one, and the mutation most likely went through. Otherwise every disconnect gives a free write.
- "Already was" — the comparison before sending saw the new value, and there was no mutation — free.

**Q-046** (the rights stage). **The list of people and the owner — the online token exchange when the app is opened.**
- The price: one extra request to Shopify per staff member once in 24 h.
- The documentation has no name, only the email — the dropdown may show the email without a name.
- `staffMembers` does not suit all shops: `read_users` is given by Shopify on request, and only for Plus and Advanced (S-65).
- **Recommendation: do it so.** Check live the fields of the response and the equality `sub` = `associated_user.id` as the first step of the rights stage.

</details>

<details>
<summary>Archive: wording of the closed question Q-039 (closed by D-087 — fixed, I-103)</summary>

**Q-039** (stage 4, after readiness for acceptance; mirror integrity; **does not block the acceptance of stage 4**, but concerns the decision about `webhook` concurrency 2–4). A mirror write that runs at the same time as the deletion of the same product returns the deleted product to the mirror — next to its tombstone. Found 2026-09-26, when I was working out what a `webhook` concurrency above 1 would change.

**Cause.**
- `writeGroups` (`src/core/db/tenant.js`) first reads the tombstones with an ordinary `SELECT` (`tombstoneVerdicts`), then locks the product row (`existingVersions`, `FOR UPDATE`).
- `deleteProducts` deletes the variants, the product and writes the tombstone in one transaction.
- In READ COMMITTED (Q-037) a deletion committed between these two steps of the write is not seen by the write. And the row to lock is gone: the product goes as a new one and is inserted.

**Experiment** — `tombstone-race-lab.mjs` in the scratchpad, a one-off database `sbe_t_977`, deleted. The write is the real `repo.mirror.writeProduct`. The deletion is the statements of `deleteProducts` in its order and in READ COMMITTED, opened by hand so that the order is exact.

| case | result |
|---|---|
| 1. `products/update` by webhook against a deletion | the write waited for the deletion and inserted the product: it is in the mirror, the tombstone next to it |
| 2. a sync page read **before** the deletion | the same, although by I-039 it must be rejected |
| 3. control: the deletion committed before the write | rejected, `tombstoned` |

Checked by experiment on the mirror layer; by the real path, two queue jobs, — no.

The live mirror `sbe_t_1` on 26.09, 19:05 local: 5 tombstones, all from 22–24.09; products with a tombstone — 0. The race did not happen live, but there were only five deletions in all that time — this is no argument that it is rare.

**Who can collide with whom.**
- **Now.** Deletion is done by the `products/delete` webhook (the `webhook` queue, concurrency 1), the end of a full sync and a re-request that did not find the product (`sync.js`). Writing is done by the sync page, the re-request, the reconciliation, the mutation response — the `sync` and `write` queues. The window is milliseconds: the deletion transaction has to cover the gap between two write queries of the same product.
- **With `webhook` concurrency 2–4** (`PERF.md`, section 9, item 3) a pair of webhooks for one product is added: `products/update` and `products/delete` in a row, an edit and at once a deletion.

**Consequences.** The deleted product is visible in the table, and its edit will fail in Shopify. It heals itself: the daily count sees the mirror larger by 1 and queues a full sync (`daily_count_mismatch`, `sync.js`). That is, up to 24 h, and only if the discrepancy is not cancelled by a counter-error of the opposite sign.

**Options.**
1. **The order in `writeGroups`:** first `FOR UPDATE` of the product rows, then the tombstones. In the same experiment:
   - a product that the mirror holds — the write waits for the deletion and rejects the product: the race is closed;
   - a product that was not in the mirror (created and deleted between syncs) — not closed: there is nothing to lock.
2. **Cleaning in the hourly tick:** the `products` rows and their variants that have a tombstone are deleted, with a log entry.
   - In the committed state "a product and a tombstone" occurs only from this race: an authoritative read that removed the tombstone removes it in the same transaction that writes the product (I-039).
   - The query goes over the tombstones, and there are few of them: they are kept 7 days.
3. **Full closing** — a common lock key for writing and deleting: a named lock per product, or the deleted product stays as a row with a mark. This is a change of the data model, I do not propose it.

**Recommendation: 1 + 2 and a test by the real path.** 1 closes the frequent case at once, 2 heals the remainder in an hour rather than a day. The change is `tenant.js` and the reconciliation tick, that is, with the worker stopped (D-058). `webhook` concurrency, if it is raised, — after this change.

</details>

<details>
<summary>Archive: wording of the closed question Q-025 (closed by D-086 — option 2, I-101)</summary>

**Q-025** (stage 1, step 10; correspondence and data integrity; **does not block the acceptance of stage 1**). A late `app/uninstalled` after a quick reinstall marks a live shop as deleted, and D-053 does not see it. Found when working out the clocks for S-42; the defect is older than D-053, D-053 does not make it worse.

**Scenario:**
1. The worker is down (a deployment or a crash), the web works.
2. The merchant uninstalls the app. The web accepts `app/uninstalled`, answers 200 and puts a job in the queue.
3. The merchant at once installs the app again and opens it. On our side the shop is still `active`: the uninstall is not processed. So `/status` does not start the install — `installed_at` does not move, the token is not exchanged.
4. The worker comes up and processes the old uninstall: the shop becomes `uninstalled`, the token is deleted, `uninstalled_at` = the moment of processing, that is, already **after** the reinstall.

**Consequences:**
- until the next opening of the app the shop is `uninstalled` on our side, although the app is installed: product webhooks are ignored (D-047), there is no reconciliation;
- if `shop/redact` comes in the meantime (48 h after the uninstall), D-053 **will execute** it — the shop is not `active` — and erase the database of a working shop. A full sync will return the mirror, our own data will not come back.

The next opening fixes the first (I-065 → install → full sync) and defuses the second: `installed_at` becomes later than `uninstalled_at`.

**Why our clocks do not help here.** None of our marks knows about the reinstall: the shop has never left `active` on our side, so from our side there was no reinstall.

**Options:**
1. **Accept as is.** Three things must coincide: a down worker, a reinstall in this window and not a single opening before redact. Besides, S-43 will show whether Shopify sends redact after a reinstall at all; if not, only the first consequence remains, and the opening fixes it.
2. **A mark by Shopify's clock.** Store in `shops` the largest `iat` of a verified ID token — this is Shopify's clock; a new column, written when the app is opened, only if the value grew. A job `app/uninstalled` whose `X-Shopify-Triggered-At` is earlier than this `iat` is not applied: it belongs to the previous install — `ignored` with a note and a warn. Shopify's clock is compared with Shopify's clock, D-050 is not touched. The support: a deleted app does not open in the admin, so an ID token issued after the deletion means a reinstall. A token issued before the deletion has an `iat` earlier than it, and the rule does not fire.

3. **Without clocks — one request to Shopify with the current token** (Rostislav's proposal, 2026-09-23). On `app/uninstalled` make one cheap request to the Admin API with the stored token. If it passes — the app is installed, the uninstall is late: do not apply it, record `ignored` with a note. A refusal with 401 — the uninstall is real.
   **Analysis.** By the documentation, uninstalling the app cuts off the access of all its tokens: "Requests then return `401`" (S-21). In the scenario above what we have in the database is exactly the token issued **before** the uninstall: when the app was opened after the quick reinstall the shop was `active` on our side, and there was no exchange. A request with it will return 401, and the late uninstall will be applied — exactly the case that must be caught. The option is right only if after the reinstall we already have a new token.
   **How to strengthen it** so that the new token exists: when the app is opened, in `/api/system/status`, we hold a verified ID token. If Shopify rejects the stored token, this is a reinstall or a revocation. Then at once an exchange and a new install — `installed_at` moves. The cost is one Admin API request per opening of the app (1 point), it can be done no more than once per N minutes. Together with option 3 this closes the scenario without comparing clocks. If Shopify is unavailable at the moment of the check on `app/uninstalled`, retry the job, and after the attempts are exhausted — apply the uninstall, as now.
   Incidentally about option 2: it compares `X-Shopify-Triggered-At` with the `iat` of the ID token — Shopify's clock with Shopify's clock, and not with our `installed_at`. Rostislav's remark that the time from a Shopify header cannot be compared with our `installed_at` is thereby observed.

**Recommendation:** 1 for now. Come back after S-43: if redact comes after a reinstall, do option 3 with the strengthening before prod — it does not depend on any clocks. Otherwise — option 2.

</details>

<details>
<summary>Archive: wording of the closed question Q-038 (closed by decision D-073 — stage 4 by PLAN, load, Q-037 as the first step; bulk operations — stage 5)</summary>

**Q-038** (PLAN; order of stages; 2026-09-24, from D-071 and D-072; **does not block stage 3**). Which stage is bulk operations?

**Discrepancy:**
- in PLAN stage 4 is "test catalogue and load": a product generator, a run on 10,000, the report `PERF.md`. Bulk operations with a preview and a count confirmation stand in the section "After stage 4 (do not start without a separate decision)" — next to filters, rollback, the scheduler, MCP and billing;
- D-071 is called "principles for stage 4 (bulk operations)", and D-072 puts Q-037 "as the first step of stage 4".

**Options:**
1. **As in PLAN.** Stage 4 is load, and Q-037 is its first step: concurrent mirror writes will show up there, and that is where to measure them. Bulk operations are the next stage, by D-071. Add its section to PLAN with the scenario tests of D-071.
2. **Stage 4 is bulk operations** by D-071. Load — before them or inside them.

**Recommendation: 1.** Stage 4 gives the numbers on which bulk operations are built: the write throughput (100 edits in a row), the cost of reads, the size of a journal row (D-071, item 1), the time to create the operation rows (item 7). And Q-037 is natural to check under load.

After the answer I will correct PLAN and the references in D-071 and D-072. The scenario tests in PLAN — at the same time: now they are recorded in D-071.

</details>

<details>
<summary>Archive: wording of the closed question Q-037 (closed by decision D-072 — READ COMMITTED for the mirror write, version comparison in the upsert, transaction retry on 1213 and 1020; as the first step of stage 4)</summary>

**Q-037** (mirror — stage 1 code, load — stage 4; data integrity; found 2026-09-24 at step 6 of stage 3; **does not block stage 3**). Two concurrent mirror writes on MariaDB 12 knock down one of the two.

**Facts.**
- **Reconnaissance** — the script `mirror-concurrency.mjs`, a one-off database `sbe_t_989`, deleted. 20 pairs of concurrent `mirror.writeProduct` each:
  - one product twice — one of the two fails with `ER_CHECKREAD` in 20 pairs of 20;
  - two new products — `ER_LOCK_DEADLOCK` in 20 pairs of 20.
- **The cause is the same as for edits (I-092, S-57).** The mirror write transaction runs in REPEATABLE READ.
  - It begins with an ordinary read of the tombstones, from which the snapshot is built. Then `SELECT … FOR UPDATE` over the products (the version rule, D-049). A row changed by another write after the snapshot gives `ER_CHECKREAD`.
  - For new ids the same selection locks the primary key gap. Shopify ids grow, so two new products fall into one gap — a deadlock.
- **Who writes the mirror concurrently.** Inside one queue writes go one at a time, different queues of one shop collide:
  - a webhook — the `webhook` queue, one job at a time;
  - reconciliation and full sync — the `sync` queue, one job at a time;
  - the write worker, from a mutation response — the `write` queue, two jobs.

  An example — a mutation response and a `products/update` webhook of the same product.
- **For now the data converge.** The webhook or reconciliation job is retried: 5 attempts. A failed write from a mutation response goes to the log, and a webhook follows. In the live queues there are no such failures yet — 54 webhooks, 47 syncs, 151 writes (`retried-jobs.mjs`, read only).
- **At stage 4** a bulk edit of 500 products will give 500 mutation responses and 500 webhooks. Concurrent writes will become the norm, the attempts will be spent and run out.

**Options:**
1. **READ COMMITTED for the mirror write transactions**, as for an edit (I-092).
   - The version rule rests on `FOR UPDATE` over existing rows, and READ COMMITTED locks them the same way.
   - A new id without a gap lock will be seen as absent by both writers. The mirror write is an upsert (`INSERT … ON DUPLICATE KEY UPDATE`), and the second will overwrite the first without comparing versions. So the version comparison is needed in the upsert itself — as a condition in `ON DUPLICATE KEY UPDATE`.
2. **A transaction retry on 1213 and 1020** in the `core/db` layer: two or three times with a short pause. A common safety net for all transactions, but it does not remove the cause: under load the retries pile up.
3. **`innodb_snapshot_isolation = OFF`** in the server setting — in dev and in prod. It restores the behaviour before 11.6.2: `ER_CHECKREAD` goes away, the gap deadlocks remain.

**Recommendation: 1 and 2 together, before stage 4, as a separate step.**
- A test of concurrent writes of one product and of two new ones, on the model of the reconnaissance and the new journal test.
- Check the version rule under concurrent writing too: the newer wins in any commit order.
- Option 3 — no: it is a setting outside the code, easy to lose when moving the server.

</details>

<details>
<summary>Archive: wording of the closed question Q-036 (closed by decision D-064, item 6 — both columns in tenant/004, an index for finding a waiting edit, no more than two active edits per field)</summary>

**Q-036** (stage 3, step 1 — the journal; data model; 2026-09-24, from D-064, items 3.2–3.3). Where to store "replaced" and the queue per field.

**What D-064 requires to store:**
- **"Replaced".** Edit A is closed with the status `discarded`, and staff member A must see "replaced", not just closed. By the status `discarded` alone one cannot tell "replaced by another edit" from "took the Shopify value" on a conflict.
- **The queue per field.** The second edit waits for the end of the first and when sending takes the expected value from its outcome. For this the second must know whom it stands behind.
  - It cannot be derived after the fact. An edit of the same field closed yesterday is not the "first" for today's: today's compares with what the staff member saw in the mirror.
  - So the link must be written at the moment of creation.

**Options:**
1. **Two columns in the same migration `tenant/004`, next to `batches.started_at`:**
   - `changes.replaced_by BIGINT UNSIGNED NULL` — the id of the edit that replaced this one. A non-empty value on `discarded` means "replaced".
   - `changes.after_id BIGINT UNSIGNED NULL` — the id of the edit of the same field behind which this one stands in the queue.
   - When sending, the expected value is computed along the `after_id` chain:
     - the predecessor is `applied` → its `new_value`;
     - `failed`, `conflict` or `discarded` → the expected value of the predecessor itself, and for the first in the chain — its `old_value`;
     - `pending` or `sending` → the edit waits, the job is postponed.
2. **Without a schema:**
   - "Replaced" — as a mark in `changes.error`;
   - the queue — by searching for the previous edit of the field by time.

   The `error` column is meant for the error text. And time does not answer the question "was the first still in progress when the second was created": closed edits other than `applied` have no end mark.

**Recommendation: 1.** Two columns, NULL by default. No indexes are needed: rows are looked up by id. I will correct DATA_MODEL together with the migration.

This question holds only step 1, the journal. The `public/` edits, Q-034 and 408 do not depend on it and go first.

</details>

<details>
<summary>Archive: wording of the closed question Q-035 (closed by decision D-064 — NOW(3); a queue per field with the expected value at sending; "replaced"; a write pause on Diagnostics; correct the documents)</summary>

**Q-035** (stage 3, to the work plan; 2026-09-24). Five places where the documents are silent or disagree. The answer is needed together with the OK on the plan, the STATUS section "Stage 3 — work plan".

1. **The clock of `batches.created_at` and `started_at`.**
   - DATA_MODEL (`batches`) and D-050 (the item on stage 3) say: "set from the process".
   - The clarification of D-050 of 2026-09-23 says: what one process writes and another compares is MariaDB's `NOW(3)`. This is exactly such a case: `created_at` is written by the web, `started_at` by the worker, and their difference is the wait time in the queue.
   - **Recommendation:** both — `NOW(3)`. For `created_at` this is already the column default. Correct DATA_MODEL and the line of D-050.
2. **Re-editing a field when its change is already `sending`.** DATA_MODEL describes only the replacement of `pending`.
   - (a) A refusal with a clear text: "the value is still being sent, try again in a second". Answer 409.
   - (b) A new change in `pending` with `old_value` equal to the `new_value` of the one being sent. The next run will send it, and compare-and-set will itself sort out the outcome of the first sending:
     - it went through — the values will match, and the new one goes out;
     - it did not go through — there will be a conflict, and the staff member will see what is in Shopify.
   - **Recommendation: (b).** The rule becomes "no more than one `pending` per field" — one `sending` can run next to it. The staff member does not run into a refusal.
3. **The author, when staff member B edits a field that staff member A has not yet sent.** The author is stored only on the batch, in `batches.actor`. If the `new_value` of A's `pending` is replaced, B's edit will be written as A's.
   - (a) An edit by another staff member moves A's `pending` to `discarded` and creates its own change in its own batch, with the same `old_value`. The same staff member changes `pending` in place.
   - (b) An `actor` column on `changes` — this is a new migration.
   - **Recommendation: (a).** The schema does not change, the rule of one active change stays, every row has its own author — through the batch. The acceptance item "in `changes` the old and new value and the author" is held that way.
4. **How to check the "conflict" item live.** A window between an edit in the table and the sending is needed.
   - (a) Pause the `write` queue with the script from TROUBLESHOOTING item 19 for the time of the edit in the admin.
   - (b) A "write pause" switch on the Diagnostics page, like the pause of product webhooks (D-045). Rostislav sets the window himself, without me.
   - **Recommendation: (b).** The `diagnostics` extension is for development only, it is not in prod.
5. **The documents I will correct after the OK:**
   - ARCHITECTURE, section 9: on `app/uninstalled` "the shop's jobs are removed from the queues". In the code it is different: a job of an inactive shop ends as `ignored` at start. I propose to correct the document to match the code. For `write` — the same, and the changes of such a batch go to `failed` with the reason "the shop is not active".
   - ARCHITECTURE, the file tree: `api-products.js` — "list, search, edit". The plan moves editing into a separate `api-changes.js`: it has its own three routes and its own status polling.
   - HOOKS_AND_EXTENSIONS, the registry example: the converters `decimal_string_to_number` and `number_to_decimal_string`. In the code they are called `money_to_number` and `number_to_money`.

</details>

<details>
<summary>Archive: wording of the closed question Q-034 (closed by decision D-064 — option 1, Redis prefixes from the environment, as the first step of stage 3)</summary>

**Q-034** (test infrastructure; found 2026-09-24 at I-082; **I recommend deciding before stage 3**). The tests share Redis with the running app: both keys and queues.

**How it works now.** The prefixes are hard-coded in `src/config.js`: keys — `sbe:`, queues — `sbe:bull`. `testConfig()` builds the same config, the same Redis from docker-compose.

**What has already happened.** The first run of the new test put the full sync job of the test shop 77 into the live `sync` queue (job 188). The live worker would have skipped it — there is no such shop in `sbe_core` — but I removed it by hand.

**What else can happen:**
- The tests take the locks `sbe:lock:token:1` and `sbe:lock:sync:1`: the test shop has the same id 1 as the live one. And `token-lifecycle` before and after a run erases all `sbe:lock:token:*`. If a test coincides in time with a token refresh or a reconciliation of the live shop, the live process will see a foreign or a vanished lock.
- At stage 3 the `write` queue appears. A write job accidentally put by a test will be taken by the live worker.

**Options:**
1. **Prefixes from the environment:** `REDIS_KEY_PREFIX` and `REDIS_QUEUE_PREFIX`, by default `sbe:` and `sbe:bull`. `testEnv()` sets `sbe-test:` and `sbe-test:bull`. A change of `config.js`, `.env.example`, `tests/helpers/env.js`. Works on any Redis, including managed and in a cluster.
2. **A separate Redis database for tests:** `REDIS_DB`, in tests — 1. One setting separates everything at once, including keys that someone forgets to prefix. But in a cluster and at some managed Redis services there is only one database, so in prod this lever may not exist.
3. **Leave it** and keep to the rule "tests do not put real jobs".

**Recommendation: 1**, before stage 3. The change is small, but it is the config and `.env.example` — hence a question to Rostislav. A broad `src/` change, with the worker stopped.

</details>

<details>
<summary>Archive: wording of the closed question Q-033 (closed by decision D-062 — `needs_reauth` only on a Shopify refusal, a network failure is a deferral of the job)</summary>

**Q-033** (D-033, tokens; found at stage 2, 2026-09-24; **does not block the acceptance of stage 2**). A network failure during a token refresh sets `needs_reauth` on the shop, as if Shopify had rejected the refresh.

**What happened:**
- 2026-09-23 at 22:55:37 UTC the access token of shop 1 expired. The hourly reconciliation 176 went to refresh it.
- The request did not reach Shopify: `fetch failed`, the machine was falling asleep.
- `src/connectors/shopify/auth.js` treats any error of `shopify.auth.refreshToken` as a refusal. The shop got `needs_reauth` with the reason `refresh was rejected: fetch failed`, 22:55:45 UTC.
- For 13.5 hours the worker postponed the shop's jobs, every 5 minutes.
- The flag was cleared by the token exchange when the app was opened, 2026-09-24 at 12:26:15 UTC. Reconciliation 176 passed at 12:28:50 (S-49).

**Why this is a discrepancy with D-033.** By item 4 `needs_reauth` is set if the refresh token has expired or the refresh was rejected. A network failure is not a refusal: the refresh token is alive until 2026-12-22, and a retry after the network recovers would have passed.

**Consequences in prod.**
- A failure of the network or DNS of our server at the moment of a token refresh stops the shop's sync until the app is opened: both reconciliations and product webhooks.
- A token lives an hour, so every working shop refreshes it about once an hour. A failure will mark every shop whose refresh fell on it.
- A shop where the app is opened once a week will stand a week with a stale mirror.

> **Correction (2026-09-24, I-082).** "And product webhooks" above is wrong. On `needs_reauth` product webhooks are not postponed: their handlers do not need the Admin API (`TOPICS_NEEDING_SHOPIFY` is empty). The `sync` jobs are postponed — reconciliations, full syncs, re-requests.

**Options:**
1. **Tell a refusal from a failure.**
   - `needs_reauth` — only when Shopify answered and refused: a 4xx answer to the refresh request, except 429.
   - Network, timeout, 5xx and 429 — an ordinary error: the job fails and is retried by its own delay. Reconciliation has 5 attempts.
   - Check against the documentation which answers Shopify gives to a revoked or expired refresh token, before the change.
2. **Leave as is.** The flag is cleared when the app is opened.

**Recommendation: 1.** A change in `auth.js` and a test for a network failure during refresh — a separate step after the acceptance of stage 2, with the worker stopped (D-058).

</details>

<details>
<summary>Archive: wording of the closed question Q-032 (closed by decision D-061 — `shopify.config.locale`, and without it or with a wrong tag — the browser language)</summary>

**Q-032** (stage 2, step 7; showing the price and the date; raised by Rostislav 2026-09-23 and waiting for his decision). Which locale to format the price with, and probably the "Updated" date too.

**Now:**
- `public/app/products.js` formats the price through `Intl.NumberFormat` (D-060), and "Updated" through `Intl.DateTimeFormat` (D-059).
- The locale is not passed: `formatPrice` and `formatUpdated` have a `locale` parameter, but the page does not set it. So the browser language is used.
- If the Shopify admin language of the staff member is different, the format disagrees with it: in `en-US` the price is `$1,234.50`, in `de-DE` — `1.234,50 $`.

**Rostislav's proposal:** take the locale from the `locale` parameter of the Shopify admin, and if it is absent — the browser language.

**What to check before the change.** The App Bridge rules are checked against the documentation, not from memory (CLAUDE.md); the result is S-48.
- What Shopify passes as `locale`: the staff member's language in the admin or the shop's language, and in what form — `en` or `en-US`.
- Where to take it from on the page:
  - `shopify.config.locale` from App Bridge — on the client, a change only in `public/`;
  - the `locale` parameter in the URL with which Shopify opens the app. We must check whether it reaches the products page on transitions through our menu. If it does not, it will have to be passed through the server — that is `src/` or `views/`. Then the value from the URL gets into the page, and the input must be validated.
- With any source, check the tag: `Intl.getCanonicalLocales` in `try/catch`, on an error — the browser language.
  - Without the check a wrong tag crashes `Intl.NumberFormat` with `RangeError`, and the table is not drawn at all.

**Options:**
1. **The admin locale, and if absent — the browser language** (Rostislav's proposal). One locale for both the price and the date. The time zone of the date stays the browser's (D-059).
2. **As now — the browser language.** Do nothing. The discrepancy occurs only if the admin language and the browser language differ.

**Recommendation: 1.**
- The source — `shopify.config.locale`, if the documentation confirms that it is the admin language.
- The change is only in `public/app/products.js`, the worker is not stopped.
- Do it after the live check of the D-060 edits, so as not to change the page in the middle of it.

</details>

<details>
<summary>Archive: wording of the closed question Q-031 (closed by decision D-060 — currencyCode at install, at the start of a full sync and once a day; display through Intl.NumberFormat)</summary>

**Q-031** (stage 2, step 7; shop data and a new request to Shopify; blocks only the currency sign next to the price).
- **Rostislav's decision:** take the currency from `sbe_core.shops.currency`, return it once in the metadata of the list response, and show it next to the price through `Intl.NumberFormat`.
- **Found:** the column exists but is empty. The shop has 1 `NULL`, and no code writes it (S-46). The response can only return what someone puts there.
- **Where to get it:** `shop { currencyCode }` is `CurrencyCode!` in 2026-07 (S-46). One field; the request costs 1 point. The bucket is 2,000 points, restore 100 per second (S-30).

**Options for when to write it:**
1. **On install and at the start of every full sync.** Install is web, right after the token exchange; full sync is the worker, and it runs on install, reinstall and on the button. The write goes to `sbe_core.shops.currency`. A shop's currency changes rarely, and the next full sync will pick it up.
2. **Option 1 plus once a day** together with the daily reconciliation count (D-051). That is 1 point a day: 1 / 8,640,000 points that flow in per day is nothing. This way a currency change is visible within a day at the latest.
3. **A subscription to the `shop/update` webhook.** It needs a change to `shopify.app.toml` and `shopify app deploy`: more motion for a rare event.

**Display, in any option:**
- the list response carries `currency` once, next to `total`: `"EUR"` or `null`;
- the page writes the price through `Intl.NumberFormat(undefined, {style: 'currency', currency})`. Decimal places: no fewer than is usual for the currency and no more than 4, so a price from `DECIMAL(18,4)` is not rounded on display;
- until the currency is known, the price is shown as now, as a number.

**Recommendation: 2.** The change is wide (`auth.js` and `workers/sync.js`, `core-repo.js`, the list route), so it goes in with the worker stopped. Do it after Rostislav finishes the manual check and D-056: web restarts and a worker stop would get in its way.

</details>

<details>
<summary>Archive: wording of the closed question Q-030 (closed by decision D-059: the "Updated" column last, with sorting; time in the browser's time zone, down to minutes)</summary>

**Q-030** (stage 2, step 5; a discrepancy inside PLAN; blocks only sorting by date in the interface).
- PLAN, stage 2, task 2: sorting by title, **modification date** and price. The API can do it: `orderBy=updated_at` (I-077).
- Task 3 lists the columns: preview, title, status, vendor, type, price, SKU. **A date column is not among them.**
- The donor's table sorts with a button in the column header (`header.js`, `data-table-order-col-data`). It has no separate sort selector. So without a date column there is nothing to sort by date with in the interface.

**Options:**
1. **An "Updated" column**: the modification date in Shopify, last in the row, with a sort button in the header, like title and price. The donor's table code does not change. The merchant sees which products changed recently.
2. **A sort selector above the table**: a "title / date / price" list next to the search. The columns are as many as in PLAN, but an element appears that the donor does not have, and sorting ends up in two places: in the headers and in the list.
3. **Sorting by date in the API only**; there is none in the interface until later stages.

**Recommendation: 1.** This way the table sorts the way the donor's does, in one way for all three keys, and the modification date is useful in a catalogue on its own. If you agree, the column is added to the core's `products.table.columns` after SKU; its key `updated_at` matches the sort key.

</details>

<details>
<summary>Archive: wording of the closed questions Q-027, Q-028 and Q-029 (closed by decision D-057: all four places by the cell.js rule and a rule for create_element; Nunito from the npm package @fontsource/nunito; at stage 2 only column positions)</summary>

**Q-027** (stage 2, step 2; security; does not block stage 2). Besides the cell and the sidebar heading (D-055, item 4), the ported library inserts a string as HTML in four more places. Found during the port (I-073).
- **`Helper.create_element(type, attrs, content)`**: a string `content` goes to `innerHTML`. The donor also draws its own markup through it: icons in the table header, `&nbsp;` in pagination, a `<span>` in the switcher. So it cannot be switched over to text entirely.
- **`ae/link.js`**: the link label through `create_element`, that is, as HTML.
- **`ae/select.js`**: the labels of the list options also go through `create_element`. Such a list will arrive at stage 3 with an edit of, for example, vendor, and merchant data will end up in the label.
- **`message()`** in `lib/functions.js`: the notification text goes through `innerHTML`.

And one place is not about security but about data corruption. `ae/textarea.js` puts the value through `create_element`. Inside `<textarea>` markup is not parsed, but character references are expanded: `&amp;` in the value becomes `&`. A product description at stage 3 is HTML with many such references.

At stage 2 our code does not pass merchant data to these places. The products page (step 5) builds its elements through `textContent`, and the formatting test (step 6) will check that.

**Options:**
1. **Do not touch until stage 3.** When `Select`, `Link` and `Textarea` receive merchant data, the same rule as D-055, item 4 applies. The label is text, the `textarea` value goes through `.value`, the deviation from the donor is recorded.
2. **Fix now, in step 2:**
   - `link.js` and `select.js`: labels through `textContent`;
   - `message()`: text by default, HTML only with an explicit flag;
   - `textarea.js`: value through `.value`;
   - leave `create_element` alone: the donor's markup goes through it. The rule for our code is not to pass merchant data to it.
   Each place is a few lines, as in `cell.js`, plus tests on a DOM stub.

**Recommendation: 2.** The change is small, and the protection will be ready before the first edit at stage 3, so it cannot be forgotten.

**Q-028** (stage 2, step 2; external dependency; blocks only the font matching the plugin). `botoscope.css` loads the Nunito font from Google Fonts: `@import url("https://fonts.googleapis.com/css2?family=Nunito…")`. Nunito is the font of the table rows (`data-table-row > *`), tabs and input fields.
- The import is not ported into `base.css`: it is a request from the merchant's admin to a third-party server, and such a decision is not mine (I-073).
- For now a system sans-serif font stands in place of Nunito. Where Nunito had no fallback font, `sans-serif` is added.

**Options:**
1. **Bring back the import from Google.** Every opening of the app gives the merchant's IP address to Google. In Germany such embedding has already been held to violate GDPR (Munich court, 2022).
2. **Host the Nunito files ourselves**, in `public/ui/fonts/`, and connect them through `@font-face`. The font's licence, SIL OFL 1.1, allows it. The files are needed from Rostislav: my network access is limited to a list of domains (D-019), and Google Fonts is not on it.
3. **Keep the system font.** The look will differ from the plugin.

**Recommendation: 2**: the look of the plugin and no external requests.

**Q-029** (stage 2, step 2; PLAN diverges from the donor; blocks the prefs contract in step 4). PLAN, stage 2, task 4: "Column positions and widths are saved for the staff member". Acceptance checks only reordering.
- **The donor cannot change a column's width.** In `header.js` the handle moves when dragged, but the lines that would change the width are commented out. Where saving should be, there is `//todo: save data on server`.
- There is nothing to save yet. For widths to exist, width change has to be added to `header.js`: new code in a file that SOURCES says to take as is.

**Options:**
1. **Add width change by dragging and saving to prefs.** Along the way, remove the listeners the header accumulates on `document` (I-073).
2. **At stage 2 save positions only.** The prefs API accepts widths too from the start: numbers within limits, per plan. Width change goes to IDEAS.

**Recommendation: 2.** Acceptance checks reordering. There is nothing to save for a width that cannot be changed, and the API will be ready for it.

</details>

<details>
<summary>Archive: wording of the closed question Q-026 (closed by decision D-055: every word as a substring plus SKU by prefix; the percentage of option 3 brought to one figure per D-055, item 2)</summary>

**Q-026** (stage 2, step 1; search in the products table; blocked only the search in step 4). How to search "by title and SKU". DATA_MODEL assumed FULLTEXT on `title`. The S-44 measurement showed: FULLTEXT is faster but loses what the merchant will search for.

**Options** (median / p95 on 10,000 products, database without HTTP):
1. **Words as substrings + SKU by prefix (C4).** Every word of the query is contained in the title, in any order, case-insensitive; or the whole query is the beginning of the SKU of some variant.
   - Finds parts of words, short tokens, "2-in-1", SKU in full and by prefix.
   - 15.4 / 34.8 ms: 12% of the stage 4 budget.
   - Does not find the middle of a SKU. Is noisy on stop words.
2. **FULLTEXT + SKU by prefix (C1)**, as in DATA_MODEL.
   - 21.6 / 52.0 ms: with `OR` the optimizer leaves FULLTEXT without an index.
   - Loses parts of words (`board`: 0 of 2,882), short tokens, "2-in-1".
   - Splits a SKU with a hyphen into words and mixes in other products' titles.
3. **Plus the middle of a SKU (C3: title or SKU as a substring).** 60.1 / 113.5 ms: 113.5 / 300 = 38% of the budget, for a rare case. C3 is the closest of the measured ones: the combination "option 1 plus SKU as a substring" was not measured, and C3 searches the title as a whole phrase. *(Corrected per D-055, item 2: it said "C3, S-SUB … 114–139 ms — 46%", which mixed two options; 139 ms and 46% are the p95 of S-SUB alone, SKU without title.)*

**Recommendation: 1.** The merchant searches the way they see the title, and "board" without snowboards looks like a broken search. The time fits the budget with room to spare. The FULLTEXT index does no harm; removing it is a separate decision. On catalogues much larger than 10,000, substring search will run into linear growth (S-44); that goes to IDEAS.

</details>

<details>
<summary>Archive: wording of the closed question Q-024 (closed by decision D-053: skip only for a shop reinstalled after this uninstall, with a new column first_installed_at)</summary>

**Q-024** (stage 1, step 10; security and compliance). What to do with `shop/redact` if the shop installed the app again within 48 hours after uninstalling it.

**What is known.** "48 hours after a store owner uninstalls your app, Shopify sends a payload on the `shop/redact` topic" (https://shopify.dev/docs/apps/build/compliance/privacy-law-compliance). The page does not say whether this send is cancelled if the app was reinstalled earlier.

**How it is now.** The handler performs redact for any known shop and does not look at the status: it deletes the database, the token, the log. If Shopify sends redact after a reinstall, we will wipe the data of a **working** shop. The shop will come back to life on open (D-040), and the mirror will be returned by a full sync. But our own data (the stage 3 change journal, staff settings, extension tables) will not come back.

**Options:**

1. **Always perform, as now.** Literal and simple; the risk is wiping the data of a working customer.
2. **Do not perform redact for a shop in status `active`.** Redact comes only after an uninstall, and since the shop is `active` again, it has been reinstalled since. Instead of wiping: a warn and a log row with a mark, for example `compliance_action = 'shop_redact_skipped_reinstalled'`: proof that the demand was received and why it was not performed. The risk: if Shopify requires wiping even after a reinstall, we will not do it. But the merchant is using the app again at that moment and needs the data.
3. **Find out by experiment.** The reinstall in step 10 is exactly such an experiment: will redact come after 48 hours. For a dev shop the cost is the loss of dev data, all of it recoverable.

**Recommendation:** 2, and observe (3) at the same time. The question is legal, so the decision is Rostislav's. Until the decision, a reinstall in step 10 is possible: for a dev shop the worst outcome is a database wiped and created anew after 48 hours.

</details>

<details>
<summary>Archive: wording of the closed question Q-023 (closed by decision D-052: both options, with an exception for mandatory webhooks)</summary>

**Q-023** (stage 1, step 9; from Rostislav's remark on S-40). The `sync` queue permanently shows `failed 1`: job 11 of 2026-09-22 20:55 (`fetch failed`, I-051). A number that never changes trains you not to look at the column.

**The fact that explains it.** Keeping failed jobs for 7 days was declared back at stage 0: `removeOnFail: {age: 7 days}` in `core/queue.js`. But BullMQ performs it lazily. The cleanup by age (`removeJobsByMaxAge`) runs inside `moveToFinished`, that is, only when the next job falls into the same list (`moveToFinished-14.lua`, lines 181-182). In a healthy queue nothing fails, and the old failure stays forever. Job 11 will go only if another `sync` job fails after 2026-09-29.

**Options:**

1. **Show context next to the counter:** the time and a short reason of the last failure and how many failed in the last 24 hours, for example "1 · last 22.09 20:55, fetch failed · in the last day 0". We lose nothing. It costs one extra queue request on the page.
2. **Make the declared 7 days real:** the hourly tick also calls `queue.clean(7 days, 1000, 'failed')` for every queue.
   What we lose after 7 days:
   - the job data: for `sync` it is the shop and the reason, a small thing; for `webhook` it is the body of the delivery, the only copy we keep;
   - `failedReason` with the stack and the number of attempts;
   - the ability to restart the job by hand.
   What remains:
   - the `webhook_log` row with status `failed` and the error text: 30 days;
   - the record of the failed run in `sync_state`: until the next run;
   - the worker log: as long as it is kept.
   Repeating a week-old delivery is pointless anyway: Shopify retries by itself for 4 hours (S-33), and reconciliation will re-read the product's state.

**Recommendation: both.** The first makes the column readable, the second makes the declared retention real. The period is 7 days, as already declared; it matches the 7 days of tombstones.

</details>

<details>
<summary>Archive: wording of the closed question Q-022 (closed by decision D-051; the time threshold was rejected in favour of a budget threshold)</summary>

**Q-022** (stage 1, step 8; from S-36 and S-37). How to arrange reconciliation so that a mass shift of `updated_at` does not drown it, and where to take the mark X from.

**The cost of the ARCHITECTURE mechanism** is a paged products query with `updated_at:>X`, upsert. A page carries variants: 250 products × 250 variants cost 442 points (S-37). For 10,000 changed products:

- pages: 10,000 / 250 = 40;
- points no more than 40 × 442 = 17,680. By points: (17,680 − 2,000 in a full bucket) / 100 per second ≈ 157 s ≈ 2.6 min. This is an upper bound, if the actual cost equals the requested one;
- by latency: 40 × 0.3 s = 12 s.

For comparison, my I-022 scheme (pages without variants plus a follow-up request for every product): 10,000 × 0.3 s = 3,000 s = 50 min by latency.

**The fork**, as Rostislav proposed: first `productsCount(query: "updated_at:>X", limit: null)`, 10 points (S-37). We get the number K.

**The threshold, by time:** pages while their time does not exceed the time of a full sync.

- Time of pages: ⌈K / 250⌉ × 4.4 s. This is the worst case: the bucket is empty and a page costs all 442 points, that is, 442 / 100 per second = 4.4 s. In fact the first four pages come from a full bucket (4 × 442 = 1,768 < 2,000), so the simplification shifts the choice towards the export.
- The export time T_full is the duration of this shop's last full sync, `sync_state.full_sync.durationMs`. This is duration against duration, D-050 is not affected. It grows by itself with the catalogue and with the export speed at Shopify, so there is no need to measure it in advance.
- Threshold: K* = 250 × T_full / 4.4 s ≈ 57 × T_full (T_full in seconds).
  - Now T_full = 3.5 s → K* ≈ 57 × 3.5 ≈ 200; the whole catalogue is 15 products, so always pages.
  - A catalogue of 10,000 with T_full of, say, 60 s (a conditional figure, the real one will come from stage 4) → K* ≈ 57 × 60 ≈ 3,400; a night shift of all 10,000 → export.
- Why the worst case and not 0.3 s by latency. The actual cost of a page of 250 products has not been measured: the shop has 15 products. And the bucket is shared with the stage 3 write: pages that drink it dry delay the merchant's edits, while the export costs 10 points. Stage 4 will measure the actual cost of a full page, and the 4.4 s can then be refined.
- No completed full sync → a full one right away: it is needed anyway.

**The mark X: here I see an error in my own wording**: the note "for step 8" in D-050 and ARCHITECTURE §7. "X from the mirror's `updated_at_remote`", read as "the maximum over the mirror", loses missed webhooks. Example: the webhook of product A at 10:00 is missed, the webhook of product B at 10:05 arrives → the maximum is 10:05 → X = 10:05 − margin. With a margin under five minutes A will never get into reconciliation, and the daily count will not notice it: an edit does not change the number of products.

I propose: X = **the upper mark of the last authoritative read**: the largest `updatedAt` among the products read by the last full sync or reconciliation, minus a margin of 15 minutes. This is Shopify's clock, stored in `sync_state`, and webhooks do not move it. The margin is for the case where the search by `query` lags behind the write: the documentation does not describe it, so a margin, not something to rely on. The D-050 rule does not change: Shopify's clock is compared with Shopify's clock.

**Recommendation:**

1. Pages with variants 250 × 250 instead of I-022: this is the ARCHITECTURE mechanism itself. Products with more than 250 variants are read in full by the same follow-up request as a truncated webhook (D-043).
2. The fork through `productsCount` with the threshold K* ≈ 57 × T_full.
3. X is the upper mark of the authoritative read minus 15 minutes; fix the note in D-050 and ARCHITECTURE §7 after the answer.

</details>

<details>
<summary>Archive: wording of the closed question Q-021 (closed by decision D-050)</summary>

**Q-021** (stage 1, step 7; raised by a live delivery, S-32). The ARCHITECTURE §7 rule "an event with `updated_at` older than `updated_at_remote` is ignored" does not distinguish events of the same second.

**The fact.** `updated_at` in the body has one-second precision. When a product was created in the admin, a pair arrived: `create` (event 20:06:00.877) and `update` (20:06:01.784) with the **same** `updated_at` 20:06:01. Shopify does not guarantee order, so this pair may arrive in reverse order. Then:

- the rule "skip if `updated_at` ≤ the mirror" will discard the second one to arrive, even if it is newer;
- the rule "skip if strictly less" will apply the second one to arrive, even if it is older.

Both are correct only with a lucky order. An edit will break on this rarely, but a product creation will break systematically: a same-second pair came with every creation from the admin that we have seen.

**What there is for ordering.** `X-Shopify-Triggered-At` comes on every delivery, with nanoseconds, and Shopify itself recommends it for ordering. But it cannot be compared with `updated_at`: these are different scales (the event is 20:06:00.877 and its `updated_at` is 20:06:01, that is, later than the event itself).

**Options.**

1. **A column `products.remote_event_at DATETIME(6)`**: the event time of the last applied webhook (recommended). The rule: apply if the body's `updated_at` > `updated_at_remote`; on equality, only if `X-Shopify-Triggered-At` > `remote_event_at` or `remote_event_at` is empty (the row was written by an export or a follow-up request, which have no such time); otherwise skip. The scales are not mixed: seconds are compared with seconds, event times with event times. The cost is 8 bytes per product and one column in the migration, zero API requests.
2. **A follow-up request on equal seconds.** No schema, the GraphQL response is the truth. The cost calculation: a follow-up request for a product cost 10 points (experience S-34, 150 variants). An import of 10,000 new products gives 10,000 same-second pairs → 10,000 × 10 = 100,000 points; at a restore of 100/s that is 100,000 / 100 = 1,000 s ≈ 17 minutes, during which the shop's bucket is busy with only this. I do not recommend it.
3. **Leave it as in ARCHITECTURE**, with a strict "less". An error on a same-second pair is fixed by the nearest reconciliation (step 8, at least once an hour). Simple, but it is a deliberate window of wrong data of up to an hour.

Step 7 can be done before the answer: everything else in the handlers does not depend on it, and the time comparison will be in one function. Until the answer the ARCHITECTURE rule stands there (option 3).

</details>

<details>
<summary>Archive: wording of the closed question Q-020 (closed by decision D-046)</summary>

**Q-020** (stage 1, step 6, raised by the implementation of D-044). On a live shop the rule "the count did not match → the run is failed" will fire not only on defects.

What is implemented now, exactly per D-044: deletion is allowed if the operation is `COMPLETED`, orphans are zero, parsed = `rootObjectCount` **and** parsed = `productsCount` at `precision = EXACT`. Otherwise nothing is deleted, a warn with both figures goes to the log, and the job is marked `failed`.

**Where this will diverge from life.** An export of a catalogue of 10,000 products takes minutes. If during that time the merchant (or their import app, or a scheduler) adds or deletes even one product, `productsCount` will diverge from the content of the file, with a perfectly sound export. This can be told apart from a real defect: with drift the file is **internally consistent** (parsed = `rootObjectCount`, orphans zero), and with truncation it is not. The code already distinguishes them as `count_drift` and `file_short` (I-035).

**Why this is bad is not the cost.** The calculation (same units, over the same interval): a ten-minute run is 10 points for the start plus ~120 for polling = 130 points; over the same 10 minutes 600 s × 100/s = 60,000 points flow into the bucket. **130 / 60,000 = 0.22%.** The point is not the budget.

What is bad is something else: on an active shop **a full run may never finish successfully**. And the deletion of vanished products happens only in a successful run, so products deleted in Shopify will stay in the mirror forever, and on top of that every run will be recorded as `failed`, so the "it broke" signal will stop meaning anything.

Options:

1. **Leave as is.** Honest and simple; the risk is higher.
2. **Separate the two cases** (recommended): `file_short` remains an error and `failed`. With `count_drift` the run is recorded as successful but **without deletion**: the mirror is updated, deletion is postponed to the next run, `sync_state` and Diagnostics show "catalogue synced, deletion skipped: the catalogue changed during the export". Deletion will sooner or later happen in a run that hits a quiet moment.
3. **A tolerance for drift:** delete if the discrepancy is no more than N products. I do not recommend it: N is exactly the number of products that can be wiped out by mistake.

Option 2 does not weaken D-044 in the main point: **in any doubt nothing is deleted**. What changes is only whether an ordinary catalogue change counts as a breakdown.

</details>

<details>
<summary>Archive: wording of the closed questions Q-016 and Q-017</summary>


**Q-016 (stage 0, GDPR and security). Should a shop in status `redacted` come back to life on an ordinary request to `/api/system/status`?**

An observation from a live shop: `shop/redact` ran in full (database deleted, token deleted, the shop's log wiped, the row moved to `redacted`), and about 10 minutes later opening the app brought the shop back: `installOrRefreshShop` returned the row to `installing`, performed the token exchange, created the database again and set `active`. Confirmed by timestamps: the tables of the new database were created at 18:11:28, the token was issued at 18:11:28.518, the first record in `ext_diagnostics_events` is 18:11:31.

**The observed case was legitimate.** Rostislav confirmed: the app really was installed in the shop again (`shopify app dev` reinstalled it). That is, the token exchange went through because the app really stands on the shop, not by bypassing anything, and exactly the path from D-025 worked: on reinstall the row returns to `installing` and gets a new database. No leak happened here.

The question remains because **we cannot tell these two cases apart**. An embedded app has no separate install step: opening with a verified ID token is the install. If the app was NOT reinstalled, and a browser tab with a fresh ID token remained, the code will go the same way. True, Shopify should reject the token exchange for a removed app, so the protection is probably there, but it is someone else's, and we do not rely on it explicitly anywhere or check that it exists.

The argument for the current behaviour: a returning merchant simply opens the app and it works. The argument against: an erasure request is a legal demand, and bringing a `redacted` shop back to life should at least be made visible.

Options: (a) leave as is; (b) do not come back to life from `redacted` without a confirmed reinstall, for example require a fresh `app/uninstalled` → install, or check the install through the Admin API before provisioning; (c) come back to life, but record the fact separately and visibly.
Recommendation: (c) at least, and discuss (b). It is not worth leaving it with no trace at all.

**Q-017 (stage 0, GDPR). `shop/redact` deletes its own record in the log.**

`handleShopRedact` calls `deleteWebhookLogForShop(domain)`, and `finishWebhook` then tries to mark the row of the same delivery as `done`, but it is already gone. Consequences:

1. **no trace** of the fact that redact was handled is left in the database; there is only a line in the app log;
2. `finishWebhook` silently updates zero rows;
3. deduplication by `webhook_id` for this delivery stops working: a repeat from Shopify will go through again. The operation is idempotent (`DROP DATABASE IF EXISTS`, a repeated `markShopRedacted`), so there is no harm, but the protection disappears.

Item 1 is unpleasant specifically from the GDPR point of view: proof that the demand was fulfilled usually has to be kept. The log row contains the shop domain, the delivery identifiers, the topic and the time; there is no personal data of buyers in it.

Options: (a) leave; (b) delete the shop's records but keep the record of the redact itself with status `done`; (c) delete all records and start a separate erasure log table in `sbe_core` (domain, time, what was deleted).
Recommendation: (b), the minimal change, restores both the trace and the deduplication. If a more formal compliance log is needed, (c).

</details>

Q-001…Q-012 are closed by decisions D-016…D-031, Q-013 and Q-014 by decisions D-032 and D-033, Q-015 by decision D-039 (as worded in Rostislav's answer), all of 2026-09-22.

<details>
<summary>Archive: wording of the closed question Q-015</summary>

**Q-015 (stage 0, security). Confirm the `frame-ancestors` fallback.**
Per D-039, when the shop's domain could not be determined from the verified context, from `?shop`, or from `?host`, a fallback policy is served. This is a security decision, and under CLAUDE.md those are not mine to make; it was done at once because the alternative `'none'` made the app impossible to load (S-20).
The proposal was `https://admin.shopify.com https://*.myshopify.com`.

**Rostislav's answer:** narrow it to `frame-ancestors https://admin.shopify.com`. The mask `*.myshopify.com` allows embedding by any Shopify shop, while the admin is always on `admin.shopify.com`; the shop's storefront does not embed the app. If a real scenario turns up where there is nothing to determine the domain from and the shop domain is needed, show it, and then bring it back.

I made an error of judgement here: I assumed a merchant might open the app from the old address `<shop>.myshopify.com/admin`, and put in the mask "just in case". I had no real case, and "just in case" is a poor basis in a security policy.

</details>

<details>
<summary>Archive: wording of the closed questions Q-013 and Q-014</summary>

**Q-013 (stage 0, data model). The webhook deduplication key in DATA_MODEL was chosen wrongly.**
`webhook_log.event_id VARCHAR(128) UNIQUE` is described as "the event identifier from the header, for deduplication". By the documentation (S-08) these are two different things:
- `X-Shopify-Webhook-Id` is **unique per delivery**, and it is the one meant for spotting repeats;
- `X-Shopify-Event-Id` **links deliveries produced by one merchant action**, and comes the same across several subscriptions.

If UNIQUE is put on `event_id`, then one merchant action that produced deliveries on two subscriptions (for example `products/update` and something else at the next stages) will give a uniqueness conflict, and the second delivery will be silently dropped as a "duplicate". That is a lost event, not deduplication. At stage 0 there is one subscription and the symptom will not show, but at stage 1 there will be more subscriptions.

Proposal: rename the column to `webhook_id VARCHAR(128) UNIQUE` (the value of `X-Shopify-Webhook-Id`) and add a separate `event_id VARCHAR(128) NULL` **without** UNIQUE, with an ordinary index: it is useful for seeing in the log which deliveries were produced by one action.
Options: (a) as proposed; (b) keep one column, but switch it to `X-Shopify-Webhook-Id` and rename it; (c) leave as is.
Recommendation: (a).

**Q-014 (stage 0, authentication and security). Expiring offline tokens add a mechanism that is not in ARCHITECTURE.**
By S-05 we must request `expiring: true`, which means the access token lives **1 hour**, not forever. ARCHITECTURE, section 4, describes the install as if the token is obtained once and after that simply read from the database. That is not enough: a worker running at night with no merchant session will get a 401 an hour later.

What needs to be added, and this is architecture, not a detail of implementation:
1. **A token refresh module** (I propose `src/connectors/shopify/token.js`): a function `getAccessToken(shopId)` that returns a valid token and, when needed, refreshes it by `refresh_token` and saves the new pair.
2. **A new Redis lock** `sbe:lock:token:<shop_id>`. The documentation directly forbids doing refresh and token exchange for one shop at the same time: each operation invalidates the result of the other. DATA_MODEL, section 3, has no such namespace; it must be added there.
3. **Fields in `shop_tokens`:** `expires_at` and `refresh_token_enc` stop being "if applicable" and become NOT NULL; `refresh_token_expires_at` (90 days) is also needed, to see when the refresh token has expired and a full token exchange is needed.
4. **Behaviour on a 401 from the Admin API** in the worker: refresh the token once and repeat the request; if it is still 401, consider the shop as needing a reinstall and mark it. There is no such status now.
5. The lifetime is taken from `expires_in` of the response, not hardcoded; we refresh in advance, with a margin (I propose 5 minutes before `expires_at`).

Options: (a) put all of this into stage 0 at once: the install touches the same files anyway, and without item 4 stage 1 will run into a 401 on the very first night sync; (b) at stage 0 only save `expires_at` and `refresh_token_enc`, and move the refresh to the start of stage 1.
Recommendation: (a). The cost is small, while postponing means that all of stage 1 will be written on top of a knowingly incomplete authentication.

</details>