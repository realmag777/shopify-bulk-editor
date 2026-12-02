# HOOKS_AND_EXTENSIONS — SBE

Modularity as in BEAR: the core holds the common flow, and everything extra is plugged in as an extension that hooks in through hooks. If the hooks are not enough, a hook is added to the core (through a question in DECISIONS), and no workaround is written.

## 1. Hooks (`src/core/hooks.js`)

The base is `GlobalHooks` from the Botoscope engine (`sbe-reference/botoscope-engine/lib/global_hooks.js`), with fixes:

1. **Bug in the original:** `add()` removes an existing hook with the same priority. Two extensions with the default priority overwrite each other. In the new version, several callbacks with the same priority are allowed; the order is by priority, then by registration order.
2. Two kinds of hooks:
   - `addFilter(name, fn, priority = 10)` / `await applyFilters(name, value, ctx, ...args)` — the value passes along the chain, and each callback returns a new value.
   - `addAction(name, fn, priority = 10)` / `await doAction(name, ctx, ...args)` — a notification, the result is ignored.
3. All callbacks are async and are called one after another with `await`.
4. Error isolation:
   - an error in an **action** is logged with the extension name and does not interrupt the other callbacks;
   - an error in a **filter** breaks the chain and is thrown outward with the extension name. For write-path filters (`change.value`) this means the edit is refused with a clear message, not an unverified value written silently.
5. `removeFilter/removeAction(name, fn)` — removes a specific callback, not the whole hook.
6. The shop context `ctx` is always the second argument. Hooks are registered once at process start, not per user (unlike `Hooks` in the Botoscope engine, which kept hooks per chat_id).

## 2. Core hooks at stages 0–5

| name | type | where it is called | value / arguments |
|---|---|---|---|
| `fields.registry` | filter | building the shop's field registry | array of field descriptions; an extension adds its own through `api.addFields` or this filter |
| `tools.registry` | filter | building the shop's tool registry — on every access check: tool routes, `GET /api/tools`, the write worker before a batch (stage 5, I-106) | array of tool descriptions; an extension adds its own through `api.addTool`, section 5 |
| `nav.items` | filter | rendering the page frame | array of menu items |
| `products.table.columns` | filter | products list API | array of table columns |
| `products.list.query` | filter | products list API | query specification (filters, sorting) |
| `change.value` | filter | creating a change, BEFORE saving; and the bulk operation preview — for each new value (stage 5, step 2) | the new value — already validated by the field's rules. Money is a string with the digits of the shop currency: a typed "0" arrives as "0.00", in yen — "1200" (D-109). args: `{entity, entityId, field, oldValue}`. A refusal in the preview makes the value "invalid", with the extension name |
| `shop.installed` | action | after provisioning | — |
| `shop.uninstalled` | action | `app/uninstalled` | — |
| `sync.completed` | action | end of a full sync | `{products, variants, durationMs}` |
| `change.applied` | action | after a successful write | `changes` record |
| `change.failed` | action | after an error or conflict | `changes` record |

An example of a `change.value` filter is in `ext/diagnostics`, dev only (stage 3, step 5, I-091). It rejects a price of 0 in any spelling: `0`, `0.00`, `-0`. The refusal is a thrown error with text from the extension's strings; the edit API answers 422 `{error: 'refused', extension: 'diagnostics', message}`, and the page shows that text. The filter passes other fields and other prices through unchanged.

## 3. Extensions

Folder `ext/<slug>/`:

```
ext/<slug>/
  manifest.json
  index.js           export default { register(api) {...} }
  migrations/        NNN_*.sql, only ext_<slug>_* tables
  ui/app.js          client module (optional)
  languages/en.json  strings (optional)
```

`manifest.json`:
```json
{
  "slug": "diagnostics",
  "name": "Diagnostics",
  "version": "0.1.0",
  "core": false,
  "dev_only": true,
  "requires_core": ">=0.1.0"
}
```

- `core: true` — always enabled for all shops.
- `core: false` — enabled for a shop through `options.extensions.enabled`.
- `dev_only: true` — loaded only when `NODE_ENV=development`. In dev such an extension counts as **enabled for all shops automatically**, with no entry in `options.extensions.enabled` (D-026). In `NODE_ENV=production` it is not loaded at all, and the value of `core` does not matter for it.
- Custom extensions for a specific client: `ext/custom_<slug>/`, always `core: false`, enabled only for the needed shop.

### Enabling an extension for a shop

Enabling goes **only** through `enableExtension(ctx, slug)` (D-027):

1. the extension's migrations run for this shop's database (`ext/<slug>/migrations/NNN_*.sql`), with a record in `schema_versions` for the component `ext:<slug>`;
2. only if the migrations passed, the slug is added to `options.extensions.enabled`.

If a migration fails, the flag is not set and the extension stays disabled. The rule gives an invariant: **an enabled extension always has its tables**, and the extension's code must not check whether its tables exist.

Disabling (`disableExtension(ctx, slug)`) removes only the flag. The `ext_<slug>_*` tables stay — data is not lost when the extension is enabled again, and is deleted together with the shop's database.

`npm run migrate` applies ext migrations only to databases where the extension is enabled. Extensions with `core: true`, and in dev also with `dev_only: true`, are migrated into all shop databases, because they are enabled for everyone by definition.

The loader `src/core/extensions/loader.js`:
- finds folders in `ext/`, reads manifests, imports `index.js` **through dynamic `import()`**, no `eval` (as it was in `classes/extensions.js` of the Botoscope engine);
- calls `register(api)` once at process start;
- wraps every extension callback: if the extension is not enabled for the shop from `ctx`, the callback is skipped and the value is returned unchanged. So enabling and disabling an extension for a shop **does not require a process restart** (the Botoscope engine required `pm2 restart`, which must not be done here);
- a failure of one extension's `register()` is logged and does not stop the others from starting.

The `api` object the extension receives:
```js
api.addFilter(name, fn, priority)
api.addAction(name, fn, priority)
api.addRoute(method, path, handler)      // mounted under /api/ext/<slug>/..., already behind the session token check
api.addPage(path, template, navItem)     // page /app/ext/<slug>/... inside the common frame
api.addFields(fieldsArray)               // fields in the field registry: the fields.registry filter with a gate (D-091)
api.addTool(tool)                        // a tool in the tool registry (section 5), stage 5
api.log                                  // logger labelled with the extension
```

Client side: the page gets the list of enabled extensions with a UI and loads their modules through dynamic `import()` from `public/app/ext-loader.js` (the idea is from `assets/js/botoscope.js` of the plugin). The extension's static files are served at `/ext-assets/<slug>/...` only for files from `ext/<slug>/ui/`.

## 4. Field registry (the "explainer")

`src/core/fields/fields.json` describes the fields of the core's neutral model. It is the single source of truth for the table, validation, future bulk operations and future MCP tool descriptions.

```json
{
  "key": "price",
  "entity": "variant",
  "type": "money",
  "label": "Price",
  "description": "Selling price of the variant in the shop base currency.",
  "editable": true,
  "probe": "prices",
  "edit_view": "input",
  "sortable": true,
  "filterable": true,
  "bulk_ops": ["set", "increase_percent", "decrease_percent", "increase_fixed", "decrease_fixed", "round"],
  "validation": { "min": 0 }
}
```

Types at the start: `string`, `text`, `money`, `integer`, `enum`, `tags`. The `description` field is written in plain human language, so that an AI agent understands it: what the field stores, in which units, which limits apply.

At stages 0–4 the registry has: `title`, `status`, `vendor`, `product_type`, `tags` (product) and `sku`, `price`, `compare_at_price` (variant). Editable at stage 3: only `title` and `price`. **From stage 9** `status` (four values with `UNLISTED`), `vendor`, `product_type`, `tags`, `compare_at_price`, `sku` and the new field `barcode` (variant) are editable too — I-169…I-173.

`probe` (D-121) — which probe, run with the person's online token, says whether they can write this field (`FIELD_PROBES`: `products`, `prices`, `inventory`; §5, "Field cap"). It is required for an editable field: a probe name or `null` — the probe is not verified, and only the owner writes the field. Today: `title`, `status`, `vendor`, `product_type`, `tags` — `products`; `price` and `compare_at_price` — `prices` (D-122); `sku` and `barcode` — `inventory` (I-172). A probe writes exactly the fields that name it — with the request that the write code builds (`lightRequest` in `writer.js`). A new editable field means a new probe in a live experiment before release.

`probe_confirmed` (stage 9, I-169; D-121 item 2) — `false` until the field's probe is confirmed by the roles experiment in a real shop (MANUAL-TESTS M9-2): the verdict of such a field's probe does not open the field to a non-owner, `probeOfField` answers `null` — only the owner writes (refusal `shopify_unprobed`). No key means `true` (confirmed fields of stages 3–8: `title`, `price`). Not a `boolean` — the registry does not accept the field (`registry.js`). Removing the flag after the experiment is an edit of the registry, not of the code. Today it is `false` for all new fields of stage 9.

`src/connectors/shopify/fields.map.json` describes where the field lives in Shopify:
```json
{
  "price": {
    "graphql_path": "ProductVariant.price",
    "read_fragment": "price",
    "write": { "mutation": "productVariantsBulkUpdate", "input_key": "price", "group_by": "product" },
    "to_core": "money_to_number",
    "to_journal": "money_to_decimal",
    "to_remote": "number_to_money"
  }
}
```

`to_journal` — the form in which the value lies in the change journal and is compared at compare-and-set. It is set where it differs from the mirror's form: the price in the journal is a decimal string, in the mirror a number (I-087, I-089). Without `to_journal`, `to_core` is used.

The core knows nothing about this file. A new platform is a new connector with its own mapping file.

The ideal model for the registry is `sbe-reference/woo-bulk-editor/data/fields.php` (keys `type`, `editable`, `edit_view`, `sanitize`, `direct`). The principle is carried over, not the PHP array.

## 5. Tool registry and the one access check (stage 5)

Every action of the product is a tool, described once (D-089; `docs/mintwort-platform-foundations.md`, §1–2). An action that is not in the registry cannot be done. The implementation of step 1 of stage 5 is I-106.

**Description** (`src/core/tools/tools.json` for the core):
```json
{
  "id": "catalog.edit.inline",
  "title": "Edit a cell",
  "description": "Changes one field of one product or variant from the products table. ...",
  "stage": "tier",
  "levels": ["read", "read+write"],
  "cost": {"points": 1, "unit": "product"},
  "writes": "catalog",
  "preview": "cell",
  "reversible": "journal",
  "mcp": false,
  "input": {"type": "object", "...": "..."},
  "output": {"type": "object", "...": "..."}
}
```

- `id` — lowercase Latin words separated by dots, up to 64 characters.
- `description` is written so that an agent understands it: it is also the tool's documentation in MCP.
- `stage`: `lab`, `tier`, `retiring`, `retired` (§1.5).
- `levels`: `read` or `read` and `read+write`.
- `writes`: `catalog` or `none`. A tool that writes to the catalogue must have a preview and the level `read+write` — without them the description does not build.
- `preview`: `none`, `cell`, `diff`. `reversible`: `false` or `journal`.
- The description has no plans: they are stage 7 data (Q-043).

**Building** — `buildToolRegistry({hooks, ctx, log})` (`src/core/tools/registry.js`), for the shop from `ctx`:
- core tools — from JSON; an error in it stops the process;
- then the `tools.registry` filter. A bad or duplicate extension tool is dropped with a warning.

**An extension tool:**
```js
api.addTool({id: 'myext.report.stale', title: '...', description: '...', stage: 'lab', levels: ['read'],
  cost: {points: 0, unit: 'report'}, writes: 'none', preview: 'none', reversible: false, mcp: false,
  input: {type: 'object'}, output: {type: 'object'}});
```
It goes through the `tools.registry` filter with the shop's enabling gate. A tool of a disabled extension is not in the shop's registry, and the access check does not see it. The description has the field `ext` — the slug; for the core it is `null`.

**One check** — `checkAccess({registry, toolId, level, subject, rights, field})` (`src/core/access/check.js`). The panel, the API, the worker and, from stage 8, MCP ask it. There is no other check.
- Stage 5: the tool is in the shop's registry, the level is offered by it, the tool is not `retired`. A refusal is an `AccessDeniedError` with the code `unknown_tool`, `level_not_offered`, `tool_retired`.
- **People's rights — from stage 6** (step 3). The caller reads the subject's rights — `rightsOf(ctx, subject, config)` from `src/core/access/rights.js` — and passes them in. A person or agent without read rights gets the refusal `no_rights`: a forgotten read must not let everyone in. Refusals:
  - `not_registered` — the person has never gone through the online exchange (D-115 item 3);
  - `shopify_refused` — Shopify refused the exchange in this request or in the last minute: 4xx, except 429 (D-117 item 1). Shopify being unavailable — no connection, timeout, 5xx, 429 — is not a refusal: the saved rights apply;
  - `shopify_scope` — the Shopify cap (Q-056, D-117 item 6): without `read_products` and `write_products` — any catalogue tool; without `write_products` — writing to the catalogue. Also writing to the catalogue if the probe gave the person no field at all (D-121): `write_products` does not mean "can edit" (S-87);
  - `no_right` — the rights do not give the tool at this level. Until the owner saves the settings, non-catalogue tools are refused this way — they belong only to the owner (Q-057).
- **Field cap** (D-121). Who writes the field is told by the probe with the person's online token (`core/access/edit-probe.js`, ARCHITECTURE §4). A caller that knows the field passes `field`. At the level `read+write`, after the tool, the field is checked — `fieldRefusalOf` in `rights.js`. Refusals:
  - `shopify_products` — Shopify does not let the person edit products, and the field is on the `products` probe (title, status, vendor, product_type, tags);
  - `shopify_prices` — the same for prices, the `prices` probe (price, compare_at_price);
  - `shopify_inventory` — the same for SKU and barcode, the `inventory` probe (sku, barcode; stage 9, R-227 d — the refusal wording exists in advance, before the flag is removed);
  - `shopify_unprobed` — the field has no verified probe or it is not confirmed by an experiment (`probe_confirmed: false`): only the owner writes.
  - A non-person — a test subject, the system, later an agent — is not capped: there is no Shopify behind it.
  - `field` is passed by: the cell edit, "overwrite" and "retry" (`api-changes.js`), the confirmation of a bulk operation and of a rollback (`api-operations.js`), the worker before a batch and a portion (`workers/write.js`).
- **The field probe is in the field registry** (`src/core/fields/fields.json`, key `probe`; `FIELD_PROBES`, `probeOfField` in `registry.js`). For an editable field the key is required: a probe name or `null` — not verified. Without it the registry does not accept the field. An extension field has no probe yet: the first writing extension will bring its own probe and its own experiment.
- `ALL_TOOLS` (`'*'`) is not a tool but "everything at once": the owner or the master checkbox is in force. Diagnostics actions in development ask for it.
- **Test subject** (`TEST_SUBJECT_ID = 'perf-script'`, D-117 item 2) — a subject kind `test`, only in development: the `sub` of script tokens. There is no exchange, the rights are its row. In production a request with this `sub` is a person that Shopify did not register: `not_registered`.
- `ACCESS_RIGHTS=open` (`.env`) opens people's rights — only an emergency rollback (D-114 item 4). It does not open the shop's plan and lab (R-68). By default — `enforce`.
- **The shop's plan and lab — from stage 7** (step 2; I-154), after people's rights and the field ceiling, **for everyone, the system included**: the plan is a property of the shop, not of the person.
  - The shop's registry reads "availability": the plan from the subscription copy (`trial`/`active` — by handle; `none`, `frozen`, no copy — the default plan) and the enabled lab tools (`lab_tools`). Once per shop context: in web per request, in the worker per job turn. Only when the check asks. A failed read is an exception, not a refusal.
  - Refusals: `lab_off` — a lab tool is not enabled by the shop; the owner and the master checkbox get a refusal too (§1.5 item 2). `not_in_plan` — the tool is not in the shop's plan (`config/business.json`). `no_plan` — the registry was built without a shop (`ctx`).
  - Rollback (`catalog.bulk.rollback`) is never `not_in_plan`: rolling back what was done always works (§1.5 item 6).
  - The order shows whose reason it is: people's rights — the panel hides the tool; plan or lab — it shows it with the reason (§1.4).
- Points (stage 7, step 3) enter the same function.

**A route** in web gets a guard from `src/http/middleware/access.js` in front of the handler. The rights are read once per request and lie in `req.rights`. Guards:
- `requireTool(toolId, level)` — a core tool or `ALL_TOOLS`;
- `requireCatalogTool(level)` — any `catalog.*` tool: the strip, Details and history (Q-053);
- `requireOperationTool(level, {from})` — the operation's tool taken from the request: Stop and "Continue the queue".

A refusal is 403 `{error: 'forbidden', reason}`. A route under `/api` — reads too, from stage 6 — does not pass the guard test `tests/tool-routes.test.js` without a guard. The exceptions are listed in the test with reasons.

**Extension routes** (`api.addRoute`) are not checked by the guard test — they are in `ext.js`, and `requireTool` accepts only core tools.
- A `dev_only` extension route asks for `ALL_TOOLS`: Diagnostics turns webhooks and writing off and shows privacy webhook failures of all shops (stage 6, step 3).
- There are no writing extensions yet, and they write through the core's journal anyway (§1.3). The check path by their tool will appear together with the first such extension.
- **Guard** (stage 7, step 2; R-59): an extension route that is not `dev_only` — `extRouter` refuses at mount time, the process does not start. Without its own tool such a route would answer any person of a shop that enabled the extension, bypassing the plan and rights. The plan list in `business.json` names only core tools — `tier` tools from extensions in plans are in IDEAS.

**`GET /api/tools`** — the shop's registry: each tool has `access` for each level for the person from the session token. An unavailable tool stays in the list (§1.4).
- `access` — **people's rights** (from stage 7 — R-58): `true` if the one check did not refuse or refused only by plan or lab (`SHOP_REFUSALS`).
- From stage 7, step 2: `refusal` — the code of the one check by levels, or `null`; `lab` — `on` / `off` for a lab tool, `null` for the others; `plans` — the plans of `business.json` where the tool is open (for a lab tool and for rollback — all: foundations §1.5 item 1, §1.2; whether a lab tool is enabled — field `lab`). One rule with the guard — `onPlan` in `check.js` (R-70, R-75). The response has `plan: {handle, known}` of the shop. The text "available on plan …" and the action buttons by `refusal` are step 5 (R-63).
- The panel asks for it once per page (`toolAccess()` and `may()` in `public/app/api.js`) and hides what there are no rights for. A tool outside the plan stays in the menu: its `access` is `true`. A menu item names its page's tool — `tool` on the `nav.items` item, attribute `data-tool`; `public/app/nav.js` removes the item. The server checks anyway.
- A response without the tool list, or an error, means "rights unknown": the panel hides nothing.

**Points in the API** (stage 7, step 3; I-155):
- The preview of a bulk operation and its draft (`POST /api/operations/preview`, `GET /api/operations/drafts/:id`), the preview of a rollback and its draft — field `points: {needed, available, enough}`. `needed` = the tool's price (`cost.points` of the registry) × the products that will change; for a rollback — 0. Reading is free.
- Confirming an operation (`POST /api/operations/drafts/:id/confirm`), a cell edit (`POST /api/changes`), leaving a conflict and retry (`POST /api/changes/:id/resolve`, `overwrite`, `retry`) — if there are not enough points, **409 `not_enough_points` `{needed, available}`**, nothing is created. Leaving a failure of a rollback row (`retry`) is free even at zero; rollback rows have no conflicts — it writes over (D-127).
- The texts and the three exits ("narrow the selection", "wait for the top-up", "a higher plan") are in the panel, step 5b.
- **The plan is asked from Shopify** (stage 7, step 4b; I-157): before confirming a bulk operation — the server itself, the API response does not change because of it (a Partner API failure — the previous copy, the confirmation goes on). `POST /api/system/plan/check` — the return from the plans page: ask now, one attempt per minute per shop (otherwise `failure: 'checked_recently'`), `catalog.view` for reading. The response is `{checked, failure?, plan: {handle, status} | null}`; `plan_handle` from the return address is not read (D-125). Calling it from the panel is step 5.
- **`GET /api/points`** (stage 7, step 5a; I-159) — the shop's points and plan for the panel. Guard — any catalogue tool for reading, like the operations strip (Q-053). The numbers catch up with time before the response (`ensure`).
  - Response: `{balance, reserved, available, cycle: {kind, handle, allotted}, renewal, low, lowPercent, upgrade, plan, plansUrl}`.
  - `renewal` — `{kind, at, points}` or `null`: what will happen to the points next, by the shop's state (R-138). Kinds: `ends`, `free_month`, `frozen`, `trial_end`, `after_first_paid_cycle`, `paid_cycle`, `paid_month`. `at` — ISO or `null`. For `trial_end` it is Shopify's clock, for display only. The order and meaning — `readRenewal` in `points.js`.
  - `low` — available ≤ `low_points_warning_percent`% of the cycle's points. For a cycle without points (a paid one attached to a trial) — of the plan's points.
  - `upgrade` — `business.json` has a plan with more points than the current one: the button "Upgrade plan", otherwise "Change plan" (R-140).
  - `plan` — `{handle, known, status, frozen, checkedAt, checkedVia, failure, failedAt}`. `checkedAt: null` — there is no copy or it is empty, from the feed (1970): "not checked".
  - `plansUrl` — `https://admin.shopify.com/store/<shop>/charges/<app>/pricing_plans` (managed pricing). The app's handle is read by Admin `app { handle }` with the shop's token and kept in Redis for a day. Not read — `null`, no button.
- **Inbox — `/api/events`** (stage 8, step 1; I-162; foundations §5). A core tool `inbox.events`: `read` — to see, `read+write` — to respond.
  - `GET /api/events?view=open|snoozed|closed&page=` — new notifications on top, 50 per page. The response is `{view, total, page, perPage, rows}`, a row is `{id, source, sourceTitle, type, severity, status, reactions, data, createdAt, updatedAt, snoozedUntil, resolvedAt, resolvedBy}`. `resolvedBy` is `{kind: 'system'}` (closed itself) or as the person is shown.
  - `GET /api/events/count` — `{open}`: the open ones, including snoozed ones whose time has passed.
  - `POST /api/events/:id/dismiss`, `POST /api/events/:id/snooze {days: 1|7}` — only the reactions from the event's `reactions` (otherwise 400 `reaction_not_offered`), only for an open or snoozed one (otherwise 409 `not_open`). `apply` and `delegate` are not built — 400 `reaction_not_built`.
  - **Who sees:** an event is visible only if there is a right to read its source, by people's rights (the plan does not hide what was said). A `platform` event is visible to everyone with the Inbox. The owner and the master checkbox see everything. The filter is in the query — pages and the counter are the person's own (R-153). Someone else's event — 404, not 403.
  - **The producer** raises an event through `ctx.repo.events.raise({source, type, severity, key, reactions, data, reopen})`. `reopen: 'always'` (default) — open again; `'when_more'` — by `data.count`, from the number of the person's reaction, at 0 close itself (`resolved`).
  - `inbox.events` is not from `catalog.*`: before the owner's settings (Q-057) it belongs only to the owner, after them — `none` until the owner gives it (R-153).
  - The `operation.discrepancies` events have one more field in the row, `queueHeld`: whether the operation holds the queue now (R-156 a). For the others — `null`.
  - **Lab announcements** (stage 8, step 4; I-165). A tool of stage `lab` or `retiring` can say when it leaves: `lab: {notice, exitsAt: 'YYYY-MM-DD', toPlans: [handle]}` in the description (`addTool` of an extension or `tools.json`).
    - A shop that has the tool gets the event `lab.exit` (lab) or `tool.retiring` from the source — the tool itself, `exit_notice_days` + 1 day before the exit day, once; after the day it closes itself.
    - `GET /api/tools` returns `labNotice`.
    - On its own page the extension draws a yellow banner with the helper `labNotice(tool)` from `public/app/api.js`: `tool` is a row of `GET /api/tools` (`toolAccess().tools`), the result is an element or `null`.
    - The stage change itself is an edit of the description on the exit day.
  - **Catalogue checks** (stage 8, step 3; I-164) — a core producer, the source is the tool `catalog.checks` (`read` only). Types — `catalog.no_image`, `catalog.zero_price`, `catalog.no_description`, keys — `catalog.checks:<name>`, `info`, `dismiss` and `snooze`, `when_more`. `data` is `{count, products: [{id, title}]}` (the first 5 by id); descriptions also have `checked` and `total`. Counted by the job `catalog_checks` of the `sync` queue over the mirror, no more than once per 30 minutes per shop.
- **`GET /api/points/history?page=`** — point movements, new on top, 50 per page: `{total, page, perPage, rows}`. A row is `{id, at, kind, balanceDelta, reservedDelta, balanceAfter, reservedAfter, cycleKey, toolId, batchId, changeId, who, note}`. `who` — as the person is shown (`subjectLabel`), `{kind: 'agent', text}` or `null` (system). Only the owner and the master checkbox (`ALL_TOOLS`, `read+write`; foundations §3.5). A page that is not a number — 400 `invalid_page`.
- **`PUT /api/tools/lab` `{toolId, enabled}`** — the shop enables or disables a lab tool (foundations §1.5 item 2). Who and when — in `lab_tool_changes`. Guard — `access.manage` at `read+write`. Not a lab tool — 400 `not_lab_tool`, a body of the wrong shape — 400 `invalid_request`. The response is `{toolId, lab: 'on' | 'off'}`.
- **Stop and "Continue the queue"** (step 5a; R-69) are checked only by people's rights (`requireOperationTool(…, {plan: false})`). They write nothing and spend nothing. Otherwise an operation of a tool that left the plan would hold the shop's queue. Every portion of an operation is checked against the plan in the worker (I-154).
- `fields` in the response (D-121) — for each editable field `{write, why}`: whether it can be written and the refusal code. The panel opens the cell and offers the confirmation per field (`mayWriteField`, `fieldRefusalText` in `public/app/api.js`).

**`access.manage` and `/api/access`** (stage 6, step 4; D-117 item 7) — who in the shop can use which tool.
- A core tool: `read` — the people, their rights and the journal, `read+write` — to change. It writes nothing in the shop, 0 points. Before the owner's settings (Q-057) — only the owner has it.
- `GET /api/access`:
  - whether the owner's settings are in force, by whom and when saved;
  - the shop's tools;
  - the people from `people` — their settings, what each can do now (the answer of the one check) and where the Shopify cap limits them;
  - what the asking person can grant.
- `PUT /api/access` — `{people: [{userId, allowAll, tools: {toolId: 'none' | 'read' | 'read+write'}}]}`. In one transaction, each change is a row in `access_changes`. Rules:
  - the first save — only the owner (`owner_first`), it introduces the settings;
  - nobody changes the owner's rights (`owner_rights`), nobody changes their own except the owner (`own_rights`);
  - above one's own level and the master checkbox without one's own — not allowed (`above_own_level`, Q-058).
- `GET /api/access/changes?page=` — the journal, 50 per page, new on top.
- An extension's tool appears on the page by itself, from the shop's registry. The extension has no separate rights API.
