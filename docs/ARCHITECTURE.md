# ARCHITECTURE — SBE

## 1. What we are building

A catalogue data processing service. A merchant installs the app from the Shopify App Store, opens it inside the Shopify admin (iframe), sees a table of their products and edits them. Later an AI agent connects to the same service over MCP.

The key idea: **the core knows nothing about Shopify**. The core works with its own neutral product model, its own field registry, its own change journal. Shopify is the first connector. Later a WooCommerce connector or one for another platform can stand next to it without rewriting the core.

## 2. Components

```
                 Shopify Admin (iframe)
                        │  App Bridge: session token (JWT)
                        ▼
┌──────────────────────────────────────────────────────────┐
│ web process (src/server.js, Express 5)                   │
│  - pages: Nunjucks layout + native JS UI                 │
│  - /api/*   : session token check → shop context         │
│  - /webhooks: HMAC check → write to queue → 200          │
└───────────────┬──────────────────────────┬───────────────┘
                │ knex/mysql2 (one pool)   │ BullMQ
                ▼                          ▼
        MariaDB                         Redis
        ├─ sbe_core      (central)      ├─ queues
        ├─ sbe_t_1       (shop 1)       ├─ locks
        ├─ sbe_t_2       (shop 2)       └─ cache
        └─ ...
                ▲                          ▲
┌───────────────┴──────────────────────────┴───────────────┐
│ worker process (src/worker.js)                           │
│  - sync:    full export (bulk query), reconciliation     │
│  - webhook: handling incoming events into the mirror     │
│  - write:   sending changes to Shopify                   │
└──────────────────────────┬───────────────────────────────┘
                           │ Admin GraphQL API
                           ▼
                        Shopify
```

Two processes from one codebase: `web` and `worker`. Web never goes to Shopify to write and never runs long operations: it only puts jobs in the queue. One exception: the token exchange at first install runs in web, because without it the shop does not exist in the system. Also in web: the repeated offline exchange when the shop is in `needs_reauth`, and, from stage 6, the online exchange of a person: at least once an hour and before a bulk operation starts (D-115 item 3, `core/access/people.js`). The online token is not stored — only the data about the person is needed. The ID token exists only in the person's own request, so this exchange cannot move to the worker.

## 3. Repository structure

```
sbe/
  CLAUDE.md
  docs/                      project documents
                             (donor sources live OUTSIDE the project, in
                              D:\projects\_claude\sbe-reference\ — see SOURCES and D-035)
  docker-compose.yml         mariadb + redis (+ profile full: web + worker)
  docker/mariadb/my.cnf      MariaDB settings
  docker/mariadb/init/*.sql  creating the app user and sbe_core (root, only at first start)
  Dockerfile                 app image (for staging/prod and for running tests)
  shopify.app.toml           app config (created/linked by Shopify CLI)
  shopify.web.toml           how the CLI starts the web process in dev
  .env.example
  package.json
  config/
    business.json            settings of the service owner: plans and points, trial, leaving for Free, threshold, plan
                             checks, overage, lab (AUTOPILOT §4; stage 7). No secrets; edited by Rostislav
    business.README.md       what each key means
  src/
    server.js                web bootstrap
    worker.js                worker bootstrap
    config.js                reading and checking .env (we fail at startup if something is missing)
    core/
      log.js                 logger with levels and shop context
      hooks.js               filters and actions (see HOOKS_AND_EXTENSIONS.md)
      crypto.js              AES-256-GCM encrypt/decrypt
      redis.js               ioredis client, key namespaces, locks
      queue.js               BullMQ queue definitions
      db/
        pool.js              the single knex pool to MariaDB (no database in the config)
        core-repo.js         access to sbe_core
        tenant.js            creating the shop context and tenant repositories
        provision.js         creating/dropping a shop's database
        migrate.js           migration runner (core, tenant, ext)
        points.js            plans and points: the copy of the subscription and the numbers in sbe_core + the history in the shop database,
                             in one transaction (stage 7; I-144)
      points/
        business.js          reading and checking config/business.json at startup (stage 7)
      fields/
        registry.js          loading and extending the field registry
        fields.json          description of the core fields
        validate.js          checking a value against the field rules (stage 3)
      changes/
        journal.js           creating changes, batches, statuses
      tools/
        registry.js          tool registry: descriptions, assembly for a shop (stage 5)
        tools.json           description of the core tools
      access/
        check.js             the single access check: tool, level, who is asking (stage 5), people's rights (stage 6), the shop's plan and lab (stage 7)
      operations/            bulk operations (stage 5): money.js - decimal arithmetic for money,
                             bulk-ops.js - actions on a value, selection.js - selection,
                             preview.js - "was → will be" and the time estimate, budget.js - the bucket in Redis
      extensions/
        loader.js            loading extensions, enabling per shop
    connectors/
      shopify/
        api.js               initialising @shopify/shopify-api, the pinned API version
        auth.js              session token check, token exchange, token storage
        graphql.js           client aware of throttle (cost, restoreRate)
        queries/             .js files with GraphQL documents
        bulk.js              starting a bulk query, downloading and streaming parse of JSONL
        webhooks.js          HMAC, deduplication, routing topics to the queue
        mapper.js            Shopify ⇄ the core's neutral model
        writer.js            applying changes (compare-and-set, mutations)
        fields.map.json      mapping of core fields to Shopify fields
    http/
      middleware/
        csp.js               frame-ancestors for embedding
        session.js           Bearer session token → req.ctx
        access.js            requireTool: a route as a tool at a level, through the single check (stage 5)
      routes/
        pages.js             /app, /app/products, /app/settings ...
        api-products.js      list, search; unsent edits on top of the mirror
        api-changes.js       edit: creation, statuses, the two conflict actions (stage 3)
        api-tools.js         the shop's tool registry with access for the person (stage 5)
        api-operations.js    bulk operation: preview into a draft, draft rows, confirmation (stage 5)
        api-prefs.js         user settings (column positions)
        api-system.js        sync status, progress
        webhooks.js          /webhooks/:topic
    workers/
      sync.js
      webhook.js
      write.js
  ext/
    diagnostics/             the first extension (see PLAN, stage 0)
  migrations/
    core/NNN_*.sql
    tenant/NNN_*.sql
  views/
    layout.html              common page frame
    partials/                head, nav, flash
    pages/                   products.html, settings.html ...
  public/
    ui/                      the ported UI library (table, sidebar, popup, notifications)
    css/
    app/                     app page code: api.js, products.js, tabs.js, ext-loader.js,
                             bulk-edit.js - the bulk edit panel (stage 5)
  languages/en.json          interface strings
  scripts/
    seed-products.js         test catalogue generator (stage 4)
    perf-edits.js            measuring the writing of edits (stage 4)
    perf-operation.js        measuring a bulk operation and restoring what was written (stage 5)
    check-operation.js       checking an operation against Shopify (stage 5)
    ui-check/                interface check through Playwright (D-100); screenshots - ui-check/shots/, outside git
  tests/
```

## 4. Authentication and installation

An embedded app, the modern Shopify scheme: **managed installation + token exchange**.

1. Scopes are declared in `shopify.app.toml`. At the start: `read_products`, `write_products`. Nothing more without a decision by Rostislav.
2. The merchant opens the app. The `/app` page is served with the `shopify-api-key` meta tag and the App Bridge script from the Shopify CDN.
3. The frontend gets a session token through App Bridge (`shopify.idToken()`) and sends it in every request to `/api/*` in the header `Authorization: Bearer <token>`.
4. The `session.js` middleware checks the token with `@shopify/shopify-api`, takes from it the shop domain (`dest`) and the staff member's identifier (`sub`).
5. If the shop has no valid offline access token: a token exchange is performed, the token is encrypted and saved in `sbe_core.shop_tokens`. Then provisioning of the shop's database and queueing of the full sync job. All of this runs under the Redis lock `lock:install:<shop_domain>`, idempotently.
6. The shop context is put in `req.ctx` (see section 6). From then on the code works only with it.

To check against the documentation: the exact name of the App Bridge function that gets the token, token exchange support in `@shopify/shopify-api` for the pinned version, the requirements for offline tokens (expiring or not). Record the result in DECISIONS.

### Token lifecycle

We request **expiring** offline tokens (`expiring: true`): public apps must move to them before 1 January 2027, and new ones can no longer get non-expiring tokens (S-05). So the access token lives about an hour, and "got it once, then read it from the database" does not work — the night worker would get a 401 an hour later.

**Single access point.** Only `getAccessToken(shopId)` from `connectors/shopify/auth.js` hands out the token. No other module reads `shop_tokens` or decrypts the token. The function itself decides whether the current token is good, refreshes it if needed and returns a ready string.

**Refresh threshold.** If less than **5 minutes** remain until `expires_at`, the token is considered unfit and is refreshed. The lifetime is taken from `expires_in` in the Shopify response, not hardcoded.

**Lock.** Refresh and token exchange run under `sbe:lock:token:<shop_id>`. The documentation explicitly forbids running them at the same time for one shop: each operation invalidates the result of the other, and one of the two received tokens arrives already invalid. Whoever did not get the lock **waits for it to be released and rereads the token from the database**; it does not do a second refresh. The token exchange at install runs under the same lock.

**Which mechanism when.**

| situation | what we do |
|---|---|
| there is an active merchant session (a request from the admin) | token exchange by the current ID token |
| no session (worker: sync, write, webhooks) | refresh by the stored `refresh_token` |

Each refresh returns a **new** access token and a **new** refresh token. Both are saved, together with `expires_at` and `refresh_token_expires_at`.

**Reaction to a 401 from the Admin API.** On a 401 the `graphql.js` client makes **one** forced refresh and **one** retry of the request. If the retry also returned 401, the shop gets `shops.auth_state = 'needs_reauth'`.

**`needs_reauth`** is set in three cases: a repeated 401; the refresh was rejected by Shopify; `refresh_token_expires_at` is already in the past.

Behavior in this state:

- the **worker** does not take the shop's jobs but postpones them (the job goes back to the queue with a delay). Data is not lost: as soon as access is restored, the queue continues from the same place;
- the **interface**, when the app is opened, performs a new token exchange by the session token — this needs no action from the merchant, because we already have the ID token. Success clears the flag, and the postponed jobs continue;
- if access could not be restored, the interface shows a clear message, not an empty page and not a technical error.

Header for all app pages:
`Content-Security-Policy: frame-ancestors https://<shop_domain> https://admin.shopify.com;`
The shop domain is taken from a verified parameter, not from arbitrary input.

### People and their rights in Shopify (stage 6; D-115, D-116)

- **A person — by the online exchange** of the ID token of their own request (S-86): at least once an hour and always on confirming a bulk operation and a rollback (`core/access/people.js`). The online token is not stored. `people` holds what Shopify said about the person, `associated_user_scope` and the probe answers.
- **The person's rights from Shopify are as of their last successful exchange.** Only web can exchange, in the person's own request: the worker has no ID token, and there is no server-side path for all shops either (`staffMembers` is only Plus and Advanced, S-65).
- **An exchange without a token is one of two things** (D-117 item 1):
  - Shopify is unavailable — no connection, 10 s timeout, 5xx, 429: the stored rights apply;
  - Shopify refused — 400, 401, 403 and other 4xx, an answer about another person: this is a refusal, `shopify_refused`. The person's requests in this minute and the confirmation of an operation are refused.
- **What a person can edit — by the probe with their online token; the probe is a cap per field** (D-121, S-88; `core/access/edit-probe.js`).
  - **How.** Right after every successful exchange web sends, on behalf of the person, the same mutations we write with, against a nonexistent product:
    - "edits products" — `productUpdate` with title;
    - "edits prices" — `productVariantsBulkUpdate` with price and compare-at price (D-122).
  - **One source** (D-122). The probe request is built by the same code that builds the worker's mutation: `lightRequest` in `connectors/shopify/writer.js`. The probe is a request for a portion of a bulk operation for its own fields. If the way we write a field changes, the probe changes with it.
  - **The answer.** Shopify checks the right before the input. "Product does not exist" — maybe; `ACCESS_DENIED` — no. Nothing is written, the token lives only in this call.
  - **Storage.** The answers go in `people`. If Shopify is unavailable, the previous ones stay. Not yet checked — does not write.
  - **Every editable field in the registry has its probe** (`fields.json`, `probe`): title — `products`, price and compare-at price — `prices`. The probe writes exactly the fields that name it.
    - A field without a verified probe is written by nobody except the owner (`shopify_unprobed`). Today these are SKU, status, vendor, type and tags — and we do not write them.
    - A new field means a new probe in a live experiment before release.
  - **Where the field is checked.** One check (`checkAccess` with `field`):
    - on a cell edit, on "overwrite" and "retry";
    - on confirming a bulk operation and a rollback;
    - in the worker before every batch and portion — by the author's last exchange. A refusal stops the operation with a reason, as with Stop.
  - **The probe only narrows:** it does not widen the owner's settings after "Save". The cap by tool: if there is not one field that Shopify lets them edit, there is no write at all.
  - **Risk.** Shopify does not document the order "right before input" (S-88). If Shopify starts checking the input first, both probes will answer "can" for any role and stop narrowing.
    - Until the first "Save", a non-owner with access to products then gets writing of both fields, as with one scope before D-119. After "Save" only the owner's settings decide.
    - How to notice: the "View only" role must get `ACCESS_DENIED` on both probes. Repeat the S-88 experiment when moving to a new API version.
- **`perf-script` is a development test subject**, not a person (D-117 item 2): there is no exchange, its rights are its rows (`subject_kind = 'test'`). It does not exist in production.
- **Boundary (Q-060, D-116).** Rights were cut in Shopify, and the person closed the app — until their next sign-in we will not know: their operation in the queue will start, the running one will go to the end.
- **Our levers act at once:** Stop and the rights on the Access page. The worker checks the author's rights before every batch and portion; if they were taken away, the operation stops as with Stop (D-114 item 3). So that the owner knows whom to stop, the strip and Details show who started the operation.
- **The Access page** is the tool `access.manage` (stage 6, step 4): who can use which tool, and the change log.
  - Until the owner has saved the settings — what Shopify lets the person edit, by the probe (Q-057, D-121). "Edits prices" — prices, "edits products" — titles, otherwise only viewing and preview. The page says exactly this and shows the people who have already opened the app, with what each can do now.
  - **The Shopify scope only restricts.** `associated_user_scope` does not carry the role's granular rights: the "view only" role gives `write_products` (S-87). So it does not say "can the person edit" — the probe says that. On Access each person has "Shopify lets them edit titles: yes; prices: no" or "not checked yet".
  - The first save is the owner's only. It leaves everyone their current rights as settings. After that a new person has no rights until they are given.
  - Nobody changes the owner's rights, nobody except the owner changes their own, nobody gives above their own (Q-058).
- **The panel hides what there are no rights for** — menu items, checkboxes and "Bulk edit", cell editing, Stop, "Continue the queue", "Roll back". `GET /api/tools` asks for the rights, once per page. The server checks everything anyway; without an answer the panel hides nothing.
  - The same answer carries the fields: whether each can be written and why not (D-121). A cell opens by the field.
  - A cell of a field that is edited in place, if it is closed to this person, says why on click, in the app's popup window — a yellow warning (messages of 06.10, 18:19, and 07.10, 11:06). Shopify does not let them edit the field — the per-field refusal text; we have no right — "the owner's permission is needed". A field that nobody edits in place (SKU and others) stays silent.
  - In the preview, in place of the confirmation — why it cannot be done: we have no right (D-120) or Shopify does not let them edit this field.

## 5. Databases

MariaDB, one instance at the start. **A central database + a database per shop.**

- `sbe_core` — shops, tokens, database routing, the webhook log, schema versions.
- `sbe_t_<shops.id>` — the data of one shop: the catalogue mirror, the change journal, settings, extension tables.

The shop database name is built only from the numeric `shops.id`. The shop domain does not get into the database name.

**One connection pool for all databases.** `database` is not set in the knex config. Every query to shop data goes with an explicit database name: `knex('products').withSchema(ctx.dbName)`. Only the `src/core/db/tenant.js` layer does this. Any other module gets ready repository functions and never sees knex itself.
- **One exception — `src/core/db/points.js`** (stage 7, I-144): the points numbers in `sbe_core` and the row of their history in the shop database are one transaction through two schemas of one pool (D-090 item 8). The primitives take the whole `shops` row and inside the transaction check it: the same `db_name`, the same `revived_count` (the database generation: the old and the new database of a shop have one name), not `redacted`, server `default`. A shop on another server — refusal: it will not have such a transaction.
  - From stage 7, step 3 (I-155) the `points.js` primitives also run inside the `tenant.js` transactions that create a spend: `operations.enqueue` (a batch of a bulk operation) and `changes.createEdit` (a cell edit) reserve points through `ctx.points.within`. The spend and its reserve are committed together. The `sbe_core` schema is addressed only by `points.js`, while the shop database rows for the calculation `src/core/points/settle.js` reads through the repository (`ctx.repo.spending`) — the exception does not grow.
  - Lock order in such transactions: shop database rows → `shops` → `shop_points` → `point_reserves` → `points_ledger`. Opening the shop's numbers (`ensurePoints`, `shops` FOR UPDATE) comes before the spend transaction, as its own transaction.
  - From step 4 (I-156, I-157) every points transition is decided under the `shop_points` lock by what is in the database: `shops` (S) → `shop_points` → `shop_plans` → `point_cycles` / `point_reserves` → `points_ledger`. The first step of each such transaction is to catch up the time (`catchUpWithin`: the Free month).
- **The shop's plan is known only to the Partner API** (stage 7, step 4b; S-89, S-90, D-125). The connection is `src/connectors/shopify/partner.js` (`activeSubscription`, the token and organization are in `.env`), the request limiter for all processes is `partner-limit.js` (Redis, a 1 s window by Redis's clock, 3 slots, three priorities). The direct request is made by `src/core/points/plan-check.js`: the moment of the request is `NOW(3)` before it, the answer and its consequences are one transaction `applyAnswer` (`points.js`), a failure is a code in the copy and the previous copy. Where it is asked: confirming a bulk operation (the guard — also on a `not_in_plan` refusal by the old copy), opening the app with an old copy (without waiting), returning from the plans page (`POST /api/system/plan/check`), a cell edit with `direct_on_cell_edit`. Rollback does not ask.
  - In the worker (step 4c, `src/workers/plan.js`, queue `sync`, before the shop guards): checking the shop after `app/uninstalled` (by the shop number, without a token), after a feed event and in the daily sweep; the Partner API feed once per `feed_interval_seconds` (`src/core/points/feed.js`) — only when the Partner API is configured. Leaving for Free is set by the answer, executed by time (`catchUpWithin`, I-158).
  - The points and plan panels are served by `GET /api/points` (step 5a, I-159; `src/http/routes/api-points.js`, the shape is `src/core/points/view.js`): what happens to the points next (`readRenewal`), whether there are few, the address of the managed pricing plans page. The history of movements is `GET /api/points/history`, for the owner.

**Routing.** In `sbe_core.shops` a shop has `db_host_key`. At the start all shops are on `default`. When a large customer needs to move to a separate server, `db_host_key` changes and a second pool appears. The code above the `db/` layer does not notice. For now only `default` is implemented, but the `getPool(dbHostKey)` interface is laid down at once.

The `default` host comes from `.env` (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`) and is not stored in the `db_hosts` table: otherwise `sbe_core` could not be read without a connection. `db_hosts` contains only additional servers, and `getPool(key)` for `key !== 'default'` takes them from there (D-023).

**Rights of the app's DB user:** full rights on `sbe_core` and on the databases by the mask `sbe\_t\_%`, nothing else. No global rights. In MariaDB the right on databases by mask also gives `CREATE DATABASE` / `DROP DATABASE` for names matching the mask, so provisioning needs no separate privileged user. The app user and the `sbe_core` database are created by a MariaDB init script with root rights (`docker/mariadb/init/*.sql`, run by the container at first start); the root password is known only to docker-compose, the app does not see it (D-022).

**Migrations** — our own runner `src/core/db/migrate.js`:
- SQL files `migrations/core/NNN_name.sql`, `migrations/tenant/NNN_name.sql`, `ext/<slug>/migrations/NNN_name.sql`.
- Each database has a table `schema_versions (component, version, applied_at)`. `component` = `core` | `tenant` | `ext:<slug>`.
- `npm run migrate` applies core to the central database, then tenant to all shop databases one by one.
- Ext migrations: `npm run migrate` applies an extension's migrations only to the databases where the extension is enabled. Extensions with `core: true`, and in `NODE_ENV=development` also with `dev_only: true`, are considered enabled for everyone and are migrated to all databases (D-026, D-027).
- Enabling an extension for a single shop goes only through `enableExtension(ctx, slug)`: first the extension's migrations for this shop's database, then the flag in `options.extensions.enabled`. If a migration failed, the flag is not set, and the extension stays disabled. So for an enabled extension its tables always exist (D-027).
- A failure on one shop does not stop the others. At the end there is a report: how many databases were updated, which failed and on which migration. A repeated run continues from the point of failure.
- Each migration file runs in a transaction where MariaDB allows it. DDL in MariaDB commits implicitly, so migrations are written so that a repeated run after a partial failure is safe (`IF NOT EXISTS`, checks).
- **Order at deployment — first the migration, then the code that uses it** (D-116 item 2). `npm run migrate` over all databases, then the new web and worker: old code does not notice new tables and columns, while new code on an old schema fails.
  - Dropping a table or column is the other way round: first the code that no longer uses it, then the migration. The principle is the same: no running process works with a schema it does not know.
  - In dev it is the same: the migration before the first edit of `src/` that uses it (TROUBLESHOOTING item 37).

MariaDB settings (`docker/mariadb/my.cnf`): InnoDB, `utf8mb4` / `utf8mb4_unicode_ci`, `innodb_file_per_table=1`, increased `table_open_cache`, `open_files_limit`, `innodb_open_files` (there will be many databases, each with its own table files), `innodb_buffer_pool_size` to fit the RAM. Propose the concrete values and record them in DECISIONS.

**The binlog is off, or `binlog_format` = ROW or MIXED, not STATEMENT** (D-072, S-58). Edit transactions run in READ COMMITTED (I-092), and InnoDB does not write STATEMENT for them — `ERROR 1665`. Web and worker check this at startup and do not start with such a server (I-093).

## 6. Shop context

Every handler (HTTP, worker, hook) gets a context object:

```js
ctx = {
  shop: { id, domain, status, plan },   // from sbe_core.shops
  userId,                               // staff member from the session token (null in the worker)
  dbName,                               // 'sbe_t_<id>'
  repo,                                 // tenant repositories: products, variants, changes, options, prefs, syncState
  log,                                  // logger bound to the shop
}
```

The context is created by one function `createTenantContext(shopId)` in `tenant.js`. No code builds it by hand.

## 7. Catalogue mirror

We keep our own copy of the shop's products and variants. The table in the interface, filters, search and calculations work on the mirror. Only writes go to Shopify.

**The main rule of the model:** the mirror's columns hold the **confirmed state of Shopify**. Unsent edits live in the `changes` table and are shown in the interface on top of the confirmed values. Thanks to this, webhooks always simply write Shopify's truth into the mirror, and the problem of the "echo" of our own edits does not arise.

**Full sync** (`workers/sync.js`):
1. `bulkOperationRunQuery` with products and variants (fields — by `fields.map.json`).
2. We catch completion with the `bulk_operations/finish` webhook, plus status polling as a safety net.
3. The JSONL is downloaded and parsed **as a stream, line by line** (a catalogue can be hundreds of megabytes). Variants are attached by `__parentId`.
4. Writing to the mirror in batches (upsert). Products that are not in the export are deleted from the mirror.
5. Progress is written to `sync_state` and is visible in the interface.

**Webhooks** `products/create`, `products/update`, `products/delete`:
- HMAC → deduplication by the event identifier from the header → job into the `webhook` queue → 200 at once.
- The worker compares `updated_at` from the event with `updated_at_remote` in the mirror. An older event is ignored (webhooks can arrive out of order). `updated_at` is accurate to the second, so two webhooks of **one product** with equal `updated_at` are ordered by `X-Shopify-Triggered-At` (column `remote_event_at`, D-050). The rule "old does not overwrite new" holds for all write paths — webhook, export, re-fetch (I-044).
- **Timestamps of different clocks are never compared** (D-050): Shopify's clock (`updated_at`, `X-Shopify-Triggered-At`) only among themselves, ours (`synced_at`, run start, tombstones) only among themselves.
- A deleted product does not come back to life: a deletion leaves a tombstone (`product_tombstones`), and a late `create`/`update` of the same id is dropped. A write that runs at the same time as a deletion rereads the tombstones after the write with a locking read (Q-039, I-103).
- Check the webhook body format on a real delivery and save samples in `tests/fixtures/`.

**Reconciliation** (reconcile): once an hour (the worker's scheduler) and when the app is opened, if more than an hour has passed since the last reconciliation. Order (D-051):

1. `productsCount` with the filter `updated_at:>X` — the number of changed products K, 10 points.
2. K ≤ 250 → one page of these products **together with variants**, upsert as the truth. A page of 250 × 250 costs no more than 442 points of requested cost (S-37).
3. K > 250 → full sync: by budget it is cheaper at any size — 10 points against a bucket shared with the merchant's writing.

Once a day — a comparison of the product counts; on a discrepancy — full sync.

The mark X is **on Shopify's clock**: Shopify compares it with its own `updated_at`. X is the upper bound of the last authoritative read minus 15 minutes: for reconciliation it is the largest `updatedAt` of the page read, for full sync — the moment its export was created (I-059). Webhooks do not move X: otherwise a missed edit would end up below the mark forever. "Has an hour passed since the last reconciliation" is the opposite — our time against ours (D-050).

**Catalogue checks** (stage 8, step 3; I-164). After a full sync and after a reconciliation that read the mirror, the worker puts a `catalog_checks` job in the `sync` queue. No more than once per 30 minutes per shop: deduplication with a time limit (R-151, R-157, S-92).
- The job reads only the mirror: no photo, price 0, empty description; archived products do not count.
- It raises three Inbox events of the source `catalog.checks` (`when_more`).
- While descriptions are not known for all products (`products.has_description` is NULL), once a day it puts a full sync with a priority below all jobs in the queue. An urgent full sync of the same shop raises it into the ordinary list.
- The checks do not go to Shopify.

**Lab notices** (stage 8, step 4; I-165). The hourly tick puts a `lab_notices` job in the `sync` queue for every active shop, no more than once per 6 hours per shop. The job builds the shop's registry: the core and the enabled extensions. If a lab or leaving tool has an exit day, the shop that has it gets an Inbox event `exit_notice_days` + 1 day ahead. The job does not go to Shopify.

## 8. Writing changes

The flow of one edit:

1. The UI sends the edit: product/variant, field, new value, **the value the user saw** (`old_value`).
2. The route is a use of the tool `catalog.edit.inline` at the level `read+write`: before the handler it is let through by the single access check (`requireTool`; HOOKS_AND_EXTENSIONS, section 5; I-106). The server checks the field against the registry (editable or not, type, validation).
3. The value passes the `change.value` filter (extensions may change or reject it). This happens **before** the change is saved, so the user sees the final value.
4. A batch with the tool (`tool_id`) and a record in `changes` with status `pending` are created. The answer goes to the UI at once. If the field already has an unsent change, the DATA_MODEL rule applies (D-064): replacing one's own `pending`, "replaced" for someone else's, a queue on the field behind `sending`.
5. A `write` job goes to the queue — **one per shop, not per batch** (I-100, D-086): deduplication by shop, `keepLastIfActive`.
   - While the shop's job is waiting, a new edit does not add a job: the waiting one will find its batch too.
   - While the job is running, a new edit leaves exactly one continuation.
6. The worker takes the lock `lock:write:<shop_id>` (one active writer per shop) and makes a **turn**: the shop's open batches strictly from oldest to newest — in the order of the server's edits (D-064), whichever batch queued the job.
   - **The turn's quota** is 5 s or 10 batches. With a remainder the job releases the lock and puts itself at the end of the queue. Another shop's edit waits not for the whole flow of a busy shop, but for one of its turns.
   - The lock is taken — this is the continuation of a job that is still running: it is postponed by 2 s.
   - A Diagnostics pause in the middle of a turn keeps the job with a remainder in the queue (D-069).
   - **Before every batch — the same access check:** the batch's tool, `read+write`, the batch's author. On a refusal nothing is sent: `pending` fails with a reason, while `sending` is first decided by a read, as in item 10 (I-106).
7. **Compare-and-set:** the worker reads the fields' current values from Shopify with one `nodes(ids: [...])` request. If the current value ≠ `old_value`, the change gets status `conflict` and is not sent. The comparison is by the field's value, not by the product's `updatedAt`: a change of stock or of another field is not a conflict.
   - **Except rollback** (D-127, I-167): a rollback row is written over any value; if there is not its `old_value` there, `old_value` first becomes the value that was read. A rollback has no conflict; an access check refusal is `failed`, like for all.
8. Mutations: `productUpdate` for product fields, `productVariantsBulkUpdate` for the variant fields of one product. Check the exact signatures for the pinned API version.
9. Success → status `applied`, the values from the mutation response are written into the mirror. Error → `failed` with the text. Actions `change.applied` / `change.failed`.
   - "Written by us" is `changes.remote_applied_at`, Shopify time: `updatedAt` from the mutation response or from the read that decided a lost response.
   - If the new value was already in Shopify and nothing was sent, the edit is also `applied`, but without the mark.
   - `batches.products_applied` — distinct products with the mark, the basis of the stage 7 points (DATA_MODEL; I-106).
10. A mutation that got no clear response — no answer, 5xx — is not retried blindly: the edit stays `sending`, the turn ends on it, and the next attempt resolves it by a read from Shopify (D-048, I-089). For a shop with a batch that has lain more than a minute without a job, the picker queues the job again — one per shop (D-066, I-100).

**Throttling.** The `graphql.js` client reads from every response the request cost and the bucket state (`currentlyAvailable`, `restoreRate`) and waits itself if the budget will not suffice for the next request. On a `THROTTLED` error — a retry with backoff. Limits differ across Shopify plans, so the client hardcodes nothing and only reacts to the responses.

**Conflict** in the interface: the row has two actions — "take Shopify's value" (the change is closed) and "overwrite" (a new change is created with `old_value` = the current Shopify value).

**The preview of a large operation — in the background** (D-128, I-179). The worker's queues: `webhook`, `sync`, `write` and `preview`. The preview of a bulk edit or rollback is built in the web request while it has no more than `PREVIEW_INLINE_MAX_ROWS` rows (20,000 ≈ 1.2 s; S-96). Rows are counted like this: for a product field — the products of the selection, for a variant field — its variants, for a rollback — the operation's rows. If more, the route writes a `building` draft, puts a `preview_build` job in the `preview` queue and answers 202.
- The job reads only the mirror and the draft, it does not go to Shopify. Its concurrency is `PREVIEW_CONCURRENCY`, by default 2.
- After each portion the job writes progress by the database's clock. The page polls the draft and writes "Preparing the preview: N of M products".
- A draft with no movement for 60 s is shown by the page as waiting for background work.
- The job was not queued within 3 s — the draft is `failed`, the answer is 503.
- A queue of its own, not `sync`: one shop's long sync does not hold another shop's preview.

## 9. App removal and GDPR

- `app/uninstalled` → the shop is `uninstalled`, the token is deleted. The shop database stays for now. The shop's jobs are not removed from the queues: an inactive shop is checked when the job starts, and it ends `ignored`. `write` is the same, and the shop's open edits go to `failed` with the reason "shop is not active" (D-064).
- **A late `app/uninstalled` is not applied** (Q-025, option 2; D-086, I-101).
  - When the app is opened (`/api/system/status`), the `iat` of the verified ID token is written to `shops.last_id_token_iat` — only forward.
  - An `app/uninstalled` whose `X-Shopify-Triggered-At` is earlier than this mark belongs to a previous installation: a removed app cannot be opened. The delivery is `ignored` with the note `skipped: app opened again at <time>`, plus a warn.
  - Both marks are Shopify's clock (D-050). If one of them is missing — the removal is applied, as before.
  - This happens when the worker was down during a removal and a quick reinstall. Without this rule a working shop would be listed as `uninstalled` until the next opening.
- `shop/redact` (comes later) → the shop's row in `sbe_core.shops` stays as a **tombstone**: `status = 'redacted'`, `db_name = NULL`. Physically deleted: the shop database (`DROP DATABASE sbe_t_<id>`), the `shop_tokens` row, this shop's `webhook_log` records. The fact of deletion is written to the log. The `shops` row is kept so that the `redacted` status has a carrier and a trace is left for audit; after anonymization it has no personal data. On reinstall the same row returns to the status `installing` and gets a **new** database (D-025).
- **Exception for a reinstalled shop (D-053).** If after the removal that the `shop/redact` refers to the shop installed the app again — `status = 'active'` **and** `installed_at > uninstalled_at` — the redact is **not executed**: its data is again the merchant's live data. The database, token and journal stay. The delivery is recorded as `ignored`, with `compliance_action = 'shop_redact_skipped'` and the note `skipped: shop reinstalled at <time>` in `webhook_log.error`, plus a warn in the log with both dates. In all other cases — one of the dates is missing, the shop is not `active`, the install is older than the removal — the redact is executed as described above. Both dates are MariaDB's clock, `NOW(3)` (D-050): they are written by different processes, possibly on different servers. `uninstalled_at` is written on `app/uninstalled` and is not erased on reinstall; `installed_at` — on every transition to `active`.
- `customers/data_request`, `customers/redact` → we do not store customer data. Answer 200, a record in `webhook_log`.
- All three compliance webhooks are mandatory and are registered in `shopify.app.toml`.
- A failed compliance webhook job is an unfulfilled legal requirement. Such jobs are **never deleted automatically**: neither the weekly cleanup of failed jobs nor the log cleanup applies. The Diagnostics page shows them separately, in red, until they are handled manually (D-052).

## 10. Interface

- The server part of the page: the Nunjucks frame `views/layout.html`, built **on the site engine's frame** (D-029, SOURCES section 3), with the App Bridge key meta tag, CSS, navigation. CSS is included with ordinary `<link>` tags, without inlining critical CSS (D-030).
- Navigation in the left menu of the Shopify admin through the App Bridge navigation element (check the element's name in the current App Bridge documentation). Menu items are assembled by the filter `nav.items`, so extensions can add their own pages.
- The client part: the UI library ported from the Botoscope plugin (table, cells, sidebar, popup, notifications, blue theme). All requests go through `public/app/api.js`: it gets the session token from App Bridge and calls `/api/*`.
- Interface strings come from `languages/en.json`, delivered to the browser as one JSON in the page.
- The interface must work at phone width: the mobile styles from the Botoscope plugin are kept.

## 11. Logs

`core/log.js`: levels `debug | info | warn | error`, every line carries `shop_id` if there is a context. In dev — colored output (chalk), in prod — JSON lines. Tokens, request bodies with tokens and authorization headers are never logged.

**Files** (D-076, D-078, I-097): every console line also goes to the file `<LOG_DIR>/web-YYYY-MM-DD.log` or `worker-…`, the day is by UTC, no colors in dev and JSON in prod. Kept for `LOG_RETENTION_DAYS` days: by default 14 in dev, 30 in prod. **Of the merchant's data the log has only the shop domain and ids.** A database error is written as a code and a number: its text carries SQL with values.

**Levels of frequent lines** (D-080): every request to Shopify — DEBUG; the result of a write job — INFO, and over 3 s — WARN.

## 12. Development environment

- `docker compose up -d` brings up MariaDB and Redis.
- In dev the app is started through `shopify app dev` on the host (Windows). The CLI brings up the tunnel, updates the app URL and passes environment variables (key, secret, URL) to the web process. We do not run the app itself inside a container in dev: the CLI passes the environment and the tunnel to the process on the host, and wrapping it in a container on Windows adds friction for no benefit.
- The worker in dev is started with a separate command `npm run worker` on the host.
- `Dockerfile` and the `full` profile in compose are needed for staging/prod and for running tests in a Linux container.
- Creating the app: through the Shopify CLI **without the React Router template** (the no-web-template variant or linking the config to an app in the dashboard). Our own `shopify.web.toml` specifies the commands that start our Express. Check the exact CLI command against the documentation and record it in DECISIONS.
