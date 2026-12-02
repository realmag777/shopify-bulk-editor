// Shop context and tenant repositories.
//
// This is the only module that addresses a shop database. It does it through
// withSchema(ctx.dbName) on the shared pool, which is why the pool has no
// `database` in its connection config (ARCHITECTURE, section 5).
//
// The database name always comes from sbe_core, looked up by a shop id that has
// already been verified - never from a request. Every handler, worker and hook
// receives a ready-made ctx and never builds one by hand.

import {getPool, readServerClock} from './pool.js';
import {getLogger} from '../log.js';
import {readJson, writeJson} from './json.js';
import {withTransactionRetry} from './retry.js';
import {pointsOf, NotEnoughPointsError, subjectOfActor} from './points.js';
import {coreToolCost} from '../tools/registry.js';
import {loadCoreFields} from '../fields/registry.js';
import {outgoingValue} from '../fields/validate.js';

// Rows per INSERT. Large enough that a full sync is not a round trip per
// product, small enough to stay well inside max_allowed_packet once `raw`
// carries a whole product node.
export const UPSERT_CHUNK = 250;

// Columns an upsert overwrites. `id` is the key and is not among them; every
// other column is written, so a product that lost its vendor in Shopify loses
// it here too rather than keeping a stale value forever.
const PRODUCT_COLUMNS = [
  'gid', 'title', 'handle', 'status', 'vendor', 'product_type', 'tags',
  'variants_count', 'price_min', 'price_max', 'image_url', 'has_description', 'raw',
  'updated_at_remote', 'remote_event_at', 'synced_at',
];

// Columns a source may not know - null: what the mirror knows stays. A
// webhook without body_html says nothing of the description (stage 8, step 3).
const KNOWN_STAYS = new Set(['has_description']);
const incoming = (trx, column) => (KNOWN_STAYS.has(column)
  ? trx.raw('COALESCE(VALUES(??), ??)', [column, column])
  : trx.raw('VALUES(??)', [column]));

const VARIANT_COLUMNS = [
  'gid', 'product_id', 'title', 'sku', 'barcode', 'price', 'compare_at_price',
  'position', 'selected_options', 'inventory_item_id', 'raw',
  'updated_at_remote', 'synced_at',
];

// The version rule of compareVersions as SQL, for ON DUPLICATE KEY UPDATE:
// true when the row being inserted - VALUES() - is to replace the one stored.
// Used only for products this transaction did not find in the mirror (see
// upsertNewer), where VALUES(remote_event_at) is exactly the incoming event
// time compareVersions would be given: a webhook's, or null for a read.
const NEWER_THAN_STORED = [
  '(`updated_at_remote` IS NULL OR VALUES(`updated_at_remote`) IS NULL',
  'OR VALUES(`updated_at_remote`) > `updated_at_remote`',
  'OR (VALUES(`updated_at_remote`) = `updated_at_remote`',
  'AND NOT (VALUES(`remote_event_at`) IS NOT NULL AND `remote_event_at` IS NOT NULL',
  'AND VALUES(`remote_event_at`) <= `remote_event_at`)))',
].join(' ');

// The order the conditional upsert assigns in. MariaDB assigns left to right,
// and a column named after its own assignment reads the new value. So every
// other column goes first, under a condition on the old version; then
// remote_event_at; then updated_at_remote. Its condition reads the new
// remote_event_at, but only in the tie-break - and on a tie of updated_at the
// assignment writes the value the column already holds.
const PRODUCT_COLUMNS_VERSION_LAST = [
  ...PRODUCT_COLUMNS.filter((column) => column !== 'updated_at_remote' && column !== 'remote_event_at'),
  'remote_event_at',
  'updated_at_remote',
];

function chunk(rows, size = UPSERT_CHUNK) {
  const out = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

// A Date in MariaDB's DATETIME(3) text form, UTC - the form the mapper produces,
// so a row written by a sync and a row written by a webhook compare as text.
// It formats; it does not tell the time. The time for anything another process
// compares comes from the database (repositories' clock, D-050), so there is
// deliberately no default here: a bare call would be this process's clock.
export function dbDateTime(at) {
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) {
    throw new TypeError('dbDateTime needs a valid Date - take it from the database clock');
  }
  return at.toISOString().replace('T', ' ').replace('Z', '');
}

// How long a tombstone is kept (D-049). Shopify redelivers a failed webhook for
// up to four hours (S-33); seven days is 168 h / 4 h = 42 times that window.
export const TOMBSTONE_RETENTION_DAYS = 7;

// The driver may hand a DATETIME back as a Date or as a string depending on
// its settings. Tombstone decisions compare timestamps, so both sides are
// brought to the same string form first.
function asDbDateTime(value) {
  if (value instanceof Date) return dbDateTime(value);
  return String(value);
}

// Which of two versions of one product is newer: 'apply' or 'older'.
//
// The rule of ARCHITECTURE section 7 - "an older event is ignored" - refined by
// Q-021, in one function, because every path that writes a product has to obey
// it: a bulk export snapshotted before a change and written after the change's
// webhook would otherwise roll the product back.
//
// Two keys, and BOTH are Shopify's clock. Neither is ever compared with a time
// taken on our side (D-050):
//
//   1. `updated_at` - `{updatedAt}` - one-second precision (S-32). Strictly
//      newer applies, strictly older loses.
//   2. Only on a tie, and only when BOTH sides came from webhooks:
//      X-Shopify-Triggered-At - `{eventAt}`. Two webhooks of the same product
//      and the same second are ordered by when Shopify triggered them, not by
//      when they happened to reach us.
//
// Where the second key is missing on either side - the row was written by an
// export or a re-fetch, which have no event time, or a header was absent - a
// tie is applied, which is the rule as ARCHITECTURE states it.
export function compareVersions(incoming, existing) {
  if (!existing || existing.updatedAt === null || existing.updatedAt === undefined) return 'apply';
  if (incoming.updatedAt === null || incoming.updatedAt === undefined) return 'apply';

  const mine = asDbDateTime(incoming.updatedAt);
  const theirs = asDbDateTime(existing.updatedAt);

  if (mine > theirs) return 'apply';
  if (mine < theirs) return 'older';

  if (incoming.eventAt && existing.eventAt) {
    return incoming.eventAt > existing.eventAt ? 'apply' : 'older';
  }
  return 'apply';
}

// What remote_event_at a written row carries.
//
// A webhook writes its own event time: the row now reflects that event. An
// authoritative read (export, re-fetch) has no event time; it keeps the stored
// one only while updated_at stays in the same second - so that a late webhook
// of that second can still be recognised as older - and clears it the moment
// updated_at moves on, because an event time only means something next to the
// second it belongs to.
function nextEventAt({incomingUpdatedAt, eventAt, authoritative}, existing) {
  if (!authoritative) return eventAt ?? null;
  if (!existing || !existing.eventAt) return null;
  return asDbDateTime(incomingUpdatedAt) === asDbDateTime(existing.updatedAt)
    ? existing.eventAt
    : null;
}

// ─── The product list (stage 2) ───────────────────────────────────────────────

// The escape character of every LIKE the list writes, named in the statement
// itself (D-055 item 3). Not the backslash: a backslash is also an escape for
// the driver and for the server's string literals, and three layers agreeing
// on one character is more than this needs.
export const LIKE_ESCAPE = '!';

// A piece of the user's search as a LIKE pattern for itself and nothing more:
// % and _ lose their wildcard meaning, and so does the escape character.
// "50%" finds "50%", not "500"; "A_B" finds "A_B", not "AXB".
export function likeEscape(text) {
  return String(text).replace(/[!%_]/g, (c) => `${LIKE_ESCAPE}${c}`);
}

// What a row of the product table needs from `products`. The rest of the row -
// the SKU and price of a single-variant product - comes from `variants`.
const LIST_COLUMNS = [
  'id', 'title', 'status', 'vendor', 'product_type', 'variants_count',
  'price_min', 'price_max', 'image_url', 'updated_at_remote',
];

export class ShopNotReadyError extends Error {
  constructor(message, shopId) {
    super(message);
    this.name = 'ShopNotReadyError';
    this.shopId = shopId;
  }
}

// An edit of something the mirror does not hold: deleted in Shopify, or never
// there. The edit API answers it with 404 (stage 3).
export class NotInMirrorError extends Error {
  constructor(entity, entityId) {
    super(`${entity} ${entityId} is not in the mirror`);
    this.name = 'NotInMirrorError';
    this.entity = entity;
    this.entityId = entityId;
  }
}

// A change asked for what its state does not allow (stage 3): a conflict or a
// failure resolved twice, or in a way meant for the other - `not_resolvable` -
// or overwritten or retried when a newer edit of its field already exists -
// `superseded`. The edit API answers 409 with the code.
export class ChangeStateError extends Error {
  constructor(code, changeId) {
    super(`Change ${changeId}: ${code}`);
    this.name = 'ChangeStateError';
    this.code = code;
    this.changeId = changeId;
  }
}

// A field's active edits: at most one sending and one waiting behind it (D-064).
const ACTIVE_CHANGE_STATUSES = Object.freeze(['pending', 'sending']);

// The isolation of the transaction that makes an edit (createEdit, I-092).
export const EDIT_ISOLATION = 'read committed';

// How long the draft of a mass operation waits for its confirmation (D-095).
export const DRAFT_LIFE_SECONDS = 3600;

// The option that says the owner's settings of rights are in force (Q-057;
// tenant/012): {by}, its own updated_at - when.
export const ACCESS_CONFIGURED = 'access.configured';
// A draft's items are removed this many at a time.
const DRAFT_DELETE_CHUNK = 10_000;

// The kind of a mass operation's batch (stage 5, step 3); an edit of a cell is
// 'inline_edit'. The write path takes these batches a portion at a time after
// the edits of cells (step 4), never as a batch of edits.
export const OPERATION_KIND = 'bulk_edit';
// The kind of the rollback of one (stage 5, step 6; DATA_MODEL): an operation
// in every other way - the queue and its rule of overlap, the bar, the stop,
// the details, the history, the window of discrepancies, the hold (D-101
// item 5). Only a bulk_edit is rolled back, never a rollback (D-102 item 1).
export const ROLLBACK_KIND = 'rollback';
// What "a mass operation" is to the queue and everything around it.
export const OPERATION_KINDS = Object.freeze([OPERATION_KIND, ROLLBACK_KIND]);
// An operation over: what may be rolled back.
export const OPERATION_OVER = Object.freeze(['done', 'done_with_errors', 'cancelled']);
// The row of sync_state whose lock orders the decisions of a shop's queue of
// mass operations - one at a time, whichever process, web or worker, takes
// them (D-071 item 3, D-098 item 2).
const QUEUE_LOCK_KEY = 'operations_queue';
// Products per transaction of an operation's start (D-071 item 7).
export const OPERATION_START_PORTION = 500;
// A stop discards the rows not sent yet this many at a time.
const STOP_DISCARD_CHUNK = 5_000;
// Why a row of a stopped operation was discarded (D-093; plan of stage 5,
// step 3): no new status, the reason in `error`, `replaced_by` empty.
export const STOPPED = 'stopped';
// Why a row was not made from its selection: the product or variant is gone
// from the mirror since the preview.
export const GONE = 'gone';
// The reason a rollback's row was left alone before D-127 - its field edited
// later through Mintwort. No row gets it any more; the rollbacks made before
// keep it, and a later edit did come after the row, so it is shown as one
// replaced by a later edit (R-178 c).
const OLD_LATER = 'later';
// The preview's outcomes a rollback makes rows of (D-127): the values that
// return and the ones the mirror holds as before already - for every product
// and field the operation wrote. `invalid` makes none.
const ROLLBACK_ROW_OUTCOMES = Object.freeze(['change', 'same']);

// The window in which a change made outside Mintwort to a value an operation
// wrote is the operation's discrepancy (D-071 item 5): from the operation's
// write of the product to its last write plus this many minutes, on Shopify's
// clock (D-050).
export const DISCREPANCY_WINDOW_MINUTES = 60;
// How long, by the database's clock, an operation over is still looked at for
// such changes: its window, the four hours Shopify goes on delivering a
// webhook again (S-33), and a margin.
export const DISCREPANCY_LOOK_MINUTES = DISCREPANCY_WINDOW_MINUTES + 4 * 60 + 15;
// The event an operation's discrepancies raise (mintwort-platform-foundations,
// §5): one per operation, its key below. Its only reaction for now is dismiss -
// tools to resolve discrepancies are a decision of their own (D-071 item 5).
export const DISCREPANCY_EVENT = 'operation.discrepancies';
// Where a discrepancy was found, as the counts name it: before the write (the
// comparison), after it (a webhook, a reconciliation). A rollback's preview no
// longer finds any (D-127); tenant/019 moved the one it found to before_write.
const DISCREPANCY_COUNT_OF = Object.freeze({before_write: 'before', after_write: 'after'});
export const discrepancyEventKey = (batchId) => `operation:${batchId}:discrepancies`;
// The term of the journal (D-073; D-071 item 1): a batch over longer ago than
// this, by the database's clock, leaves it - an edit of a cell whole, a mass
// operation and a rollback keeping their batch row, marked purged_at (D-106
// item 1, D-107). Discrepancies and events go after the same term
// (core/changes/retention.js). By the plan of the shop - later (D-071 item 1).
export const JOURNAL_KEPT_DAYS = 90;
// How much an event matters, and what may be done about one (§5).
export const EVENT_SEVERITIES = Object.freeze(['info', 'warning', 'critical']);
export const EVENT_REACTIONS = Object.freeze(['apply', 'delegate', 'snooze', 'dismiss']);
// The inbox's three views (stage 8, step 1): open - and snoozed whose time is
// up, by the database's clock; snoozed still; closed - by a person or by
// itself (`resolved`, tenant/017: its producer no longer finds it, R-152 b).
export const EVENT_VIEWS = Object.freeze(['open', 'snoozed', 'closed']);
export const EVENT_CLOSED = Object.freeze(['applied', 'delegated', 'dismissed', 'resolved']);
// How a producer raises an event again (R-152 a): `always` - opened again
// whatever became of it (an operation's discrepancies); `when_more` - opened
// again only when `data.count` is above what it was when a person reacted,
// and closed by itself (`resolved`) at 0 (the catalogue checks).
export const EVENT_REOPEN = Object.freeze(['always', 'when_more']);
// How long an event may be snoozed, in days (the inbox's buttons).
export const EVENT_SNOOZE_DAYS = Object.freeze([1, 7]);
// How many products a check of the catalogue names in its event (stage 8,
// step 3): the first by id; the rest is the count.
export const CATALOG_CHECK_SAMPLE = 5;
// The filter bar's tag suggestions (stage 9, step 4; R-231): how much of each
// product's list is read - a few dozen tags, not up to 250 of 255 characters -
// and one collator for their order, made once: localeCompare with options
// builds one on every call, 68 times slower on 18,000 tags.
export const TAG_TEXT_READ = 2000;
const TAG_ORDER = new Intl.Collator('en', {sensitivity: 'base'});

// The isolation of every transaction that writes the mirror (Q-037, D-072).
// Under REPEATABLE READ the locking read of the versions held also locked the
// gap where a new product's row would go, and two writers of two new products
// - a webhook and a mutation's answer, two creations - each held the gap and
// waited for the other's insert: a deadlock, one write in two in a test of 20
// pairs. A plain read first made the snapshot, and on MariaDB from 11.6.2 a
// locking read of a row changed after it failed with ER_CHECKREAD - the same
// product written twice at once. READ COMMITTED takes no gap locks and has no
// such snapshot. Rows the mirror holds are still locked by the read FOR UPDATE
// until commit; a product it does not hold is kept safe by the version rule
// inside the upsert (upsertNewer).
export const MIRROR_ISOLATION = 'read committed';

// A change that ended without reaching Shopify and waits for someone to decide:
// a conflict (take Shopify's value, or overwrite) or a failure (dismiss, or
// retry). Only these are closed by hand (I-087, I-088).
const UNRESOLVED_CHANGE_STATUSES = Object.freeze(['conflict', 'failed']);

// A change the table still has to show when it is a field's latest: active -
// its value over the mirror's - or unresolved.
const OPEN_CHANGE_STATUSES = Object.freeze([...ACTIVE_CHANGE_STATUSES, ...UNRESOLVED_CHANGE_STATUSES]);

// What a value read from the mirror or the journal is (D-109): a field of the
// registry by its key - a journal row names its field, and a field's key is
// its mirror column (core/fields/registry.js) - or a product's price range, the
// lowest and highest of its variants' prices.
let coreFields = null;
const fieldOfKey = (key) => (coreFields ??= new Map(loadCoreFields().map((field) => [field.key, field]))).get(key) ?? null;
const PRICE_RANGE = new Set(['price_min', 'price_max']);
const MONEY = Object.freeze({type: 'money'});
const fieldOfColumn = (column) => (PRICE_RANGE.has(column) ? MONEY : fieldOfKey(column));

// A change as the rest of the application sees it: ids as numbers, the JSON
// values parsed - the one way, core/db/json.js (I-086) - and handed out by
// `out`, the way every value leaves the journal (createRepositories, D-109).
function changeOf(row, out) {
  if (!row) return null;
  const id = (value) => (value === null || value === undefined ? null : Number(value));
  return {
    ...row,
    id: Number(row.id),
    batch_id: Number(row.batch_id),
    entity_id: Number(row.entity_id),
    product_id: Number(row.product_id),
    replaced_by: id(row.replaced_by),
    after_id: id(row.after_id),
    old_value: out(row.field, readJson(row.old_value)),
    new_value: out(row.field, readJson(row.new_value)),
    remote_value_at_conflict: out(row.field, readJson(row.remote_value_at_conflict)),
  };
}

function tenantTable(config, dbName, name) {
  return getPool(config, 'default').withSchema(dbName).table(name);
}

// A person's name as people are told apart by it: first and last, trimmed,
// any case - '' for none (people.byIds, people.all).
const nameKey = (row) => [row.first_name, row.last_name].map((part) => String(part ?? '').trim()).filter(Boolean).join(' ').toLowerCase();

// The names more than one person of these rows goes by.
function sharedNames(rows) {
  const counts = new Map();
  for (const row of rows) {
    const key = nameKey(row);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count > 1).map(([key]) => key));
}

// Repositories handed to the rest of the application. They close over dbName,
// so no caller ever sees a schema name, let alone chooses one.
//
// `log` hears of transactions run again after a lock conflict; a shop's context
// passes its own, bound to the shop. `currency` - the shop's (D-060), null
// until Shopify has been asked: the digits money leaves in. `shop` - the
// shop's row of sbe_core.shops (stage 7, step 3; I-155): a paid spend - the
// batch of a mass operation, the edit of a cell - is made in the same
// transaction as its reserve of points, so a repository without the row makes
// none.
function createRepositories(config, dbName, {log = null, currency = null, shop = null} = {}) {
  const t = (name) => tenantTable(config, dbName, name);
  const knex = () => getPool(config, 'default');
  const repoLog = log ?? getLogger(config);
  const points = shop ? pointsOf(config, shop) : null;
  const spendingPoints = () => {
    if (!points) throw new Error(`The repository of ${dbName} has no shop row: it makes no spend of points`);
    return points;
  };

  // Values as they leave the mirror and the journal (D-109): money in the
  // currency's digits - "499.36", not the mirror's DECIMAL(18,4) "499.3600" -
  // whatever form it is kept in; anything else as it is (validate.js,
  // outgoingValue). Every reader below that hands out a field's value hands it
  // out through these, so the API, a preview, a report, «Use», a rollback and
  // the write to Shopify all get the one form, and a value handed out is one
  // the edit API takes back.
  const out = (fieldKey, value) => outgoingValue(fieldOfKey(fieldKey), value, {currency});
  const outColumn = (column, value) => outgoingValue(fieldOfColumn(column), value, {currency});
  const changeRow = (row) => changeOf(row, out);

  // A transaction that is run again when the server rolls it back for a lock
  // (retry.js). Only for work that stays inside the database.
  const retried = (operation, run) =>
    withTransactionRetry(run, {
      onRetry: ({attempt, error}) =>
        repoLog.debug('Transaction run again after a lock conflict', {operation, attempt, errno: error.errno}),
    });

  // A mirror write: READ COMMITTED, and run again after a lock conflict.
  const mirrorTransaction = (operation, work) =>
    retried(operation, () => knex().transaction(work, {isolationLevel: MIRROR_ISOLATION}));

  // Inside a transaction the same table has to be addressed through the
  // transaction object, or the statements run on a different connection and the
  // transaction protects nothing.
  const tx = (trx, name) => trx.withSchema(dbName).table(name);

  // An event as its readers take it, or null.
  const eventRow = (row) => (row ? {
    ...row,
    id: Number(row.id),
    reactions: readJson(row.reactions),
    data: readJson(row.data),
    reacted_count: row.reacted_count === null || row.reacted_count === undefined ? null : Number(row.reacted_count),
  } : null);
  // The events of one view of the inbox (EVENT_VIEWS), of `sources` (null -
  // all; none - nothing: knex makes an empty whereIn false). A snoozed event
  // whose time is up is open again, by the database's clock - no job turns it.
  const eventView = (query, view, sources) => {
    if (!EVENT_VIEWS.includes(view)) throw new TypeError(`An inbox view is one of ${EVENT_VIEWS.join(', ')}, not ${view}`);
    if (sources !== null) query.whereIn('source', sources);
    const now = knex().raw('NOW(3)');
    if (view === 'open') return query.where((open) => open.where('status', 'open').orWhere((back) => back.where('status', 'snoozed').where('snoozed_until', '<=', now)));
    if (view === 'snoozed') return query.where('status', 'snoozed').where('snoozed_until', '>', now);
    return query.whereIn('status', EVENT_CLOSED);
  };

  // A draft's items a portion at a time: a draft of a large catalogue is
  // hundreds of thousands of rows, too many for one statement (D-095). The
  // number removed.
  async function removeDraftItems(draftId) {
    let removed = 0;
    for (;;) {
      const n = await t('operation_draft_items').where({draft_id: draftId}).limit(DRAFT_DELETE_CHUNK).del();
      removed += n;
      if (n < DRAFT_DELETE_CHUNK) return removed;
    }
  }

  async function removeDraft(draftId) {
    const removed = await removeDraftItems(draftId);
    await t('operation_drafts').where({id: draftId}).del();
    return removed;
  }

  // A draft a newer preview replaces: the draft at once, of its items at most
  // one chunk now - the rest of a large one is left to the hourly sweep of
  // orphans (drafts.removeExpired), not to the person waiting for the new
  // preview. 638 857 items took seconds of that request (S-97, D-128).
  async function replaceDraft(draftId) {
    await t('operation_draft_items').where({draft_id: draftId}).limit(DRAFT_DELETE_CHUNK).del();
    await t('operation_drafts').where({id: draftId}).del();
  }

  // A decision of the shop's queue of mass operations, one at a time whichever
  // process takes it: the row QUEUE_LOCK_KEY of sync_state locked for the
  // length of the transaction (D-071 item 3, D-098 item 2). Run again after a
  // lock conflict; nothing in it leaves the database.
  const queueTransaction = (operation, work) =>
    retried(operation, () => knex().transaction(async (trx) => {
      await trx.raw('INSERT IGNORE INTO ??.?? (`state_key`) VALUES (?)', [dbName, 'sync_state', QUEUE_LOCK_KEY]);
      await tx(trx, 'sync_state').where({state_key: QUEUE_LOCK_KEY}).forUpdate().first('state_key');
      return work(trx);
    }, {isolationLevel: EDIT_ISOLATION}));

  // The shop's operations queued or running: the running one first, then the
  // queue in the order the server took them, by id (D-071 item 3).
  const activeOperations = (from) =>
    from('batches')
      .whereIn('kind', OPERATION_KINDS)
      .whereIn('status', ['queued', 'running'])
      .orderByRaw('`status` = ? DESC', ['running'])
      .orderBy('id')
      .select('*');

  // How many products of the draft's selection an operation already changes:
  // in its own selection while it waits or starts, or in its journal rows
  // (D-098 item 4). Both by an index on the product. The items that make rows:
  // `change`, and a rollback's `same` too (D-127).
  async function overlapWith(trx, draftId, batchId) {
    const mine = await tx(trx, 'operation_drafts').where({id: draftId}).first('action');
    const theirs = await tx(trx, 'operation_drafts').where({batch_id: batchId}).first('id', 'action');
    const making = (draft) => (draft?.action === 'rollback' ? ROLLBACK_ROW_OUTCOMES : ['change']);
    const [mineOut, theirsOut] = [making(mine), making(theirs)];
    const [rows] = await trx.raw(
      'SELECT COUNT(DISTINCT `i`.`product_id`) AS `n` FROM ??.`operation_draft_items` AS `i`'
      + ` WHERE \`i\`.\`draft_id\` = ? AND \`i\`.\`outcome\` IN (${mineOut.map(() => '?').join(', ')}) AND (`
      + ` EXISTS (SELECT 1 FROM ??.\`operation_draft_items\` AS \`j\` WHERE \`j\`.\`draft_id\` = ? AND \`j\`.\`outcome\` IN (${theirsOut.map(() => '?').join(', ')}) AND \`j\`.\`product_id\` = \`i\`.\`product_id\`)`
      + ' OR EXISTS (SELECT 1 FROM ??.`changes` AS `c` WHERE `c`.`batch_id` = ? AND `c`.`product_id` = `i`.`product_id`))',
      [dbName, draftId, ...mineOut, dbName, theirs ? theirs.id : 0, ...theirsOut, dbName, batchId]
    );
    return Number(rows[0]?.n ?? 0);
  }

  // A row of an operation as the details show it (D-097 item 3): written,
  // waiting, skipped because Shopify held something else, failed, cancelled by
  // the stop, replaced by a later edit. A discarded row says which by its
  // other columns: the edit that replaced it, the stop's reason, the value
  // Shopify held when it was let go as a conflict, the error of a failure
  // dismissed. A rollback's row left alone before D-127 (OLD_LATER) - replaced.
  function operationItemStatus(row) {
    switch (row.status) {
      case 'applied': return 'applied';
      case 'pending':
      case 'sending': return 'waiting';
      case 'conflict': return 'conflict';
      case 'failed': return 'failed';
      default:
        if (row.replaced_by !== null && row.replaced_by !== undefined) return 'replaced';
        if (row.error === STOPPED) return 'cancelled';
        if (row.error === OLD_LATER) return 'replaced';
        if (row.remote_value_at_conflict !== null && row.remote_value_at_conflict !== undefined) return 'conflict';
        return row.error ? 'failed' : 'cancelled';
    }
  }

  // The rows of one of those statuses, as a condition of a query of `changes
  // as c` - the same rule as operationItemStatus.
  function whereItemStatus(query, status) {
    const discarded = (inner) => query.where((q) => { q.where('c.status', 'discarded'); inner(q); });
    // Not the reason of a stop or of a rollback's row left alone before D-127.
    const noReason = (q) => q.where((e) => e.whereNull('c.error').orWhereNotIn('c.error', [STOPPED, OLD_LATER]));
    switch (status) {
      case 'applied': return query.where('c.status', 'applied');
      case 'waiting': return query.whereIn('c.status', ACTIVE_CHANGE_STATUSES);
      case 'replaced': return discarded((q) => q.where((r) => r.whereNotNull('c.replaced_by').orWhere('c.error', OLD_LATER)));
      case 'conflict':
        return query.where((q) => q.where('c.status', 'conflict').orWhere((d) => noReason(d
          .where('c.status', 'discarded').whereNull('c.replaced_by').whereNotNull('c.remote_value_at_conflict'))));
      case 'failed':
        return query.where((q) => q.where('c.status', 'failed').orWhere((d) => noReason(d
          .where('c.status', 'discarded').whereNull('c.replaced_by').whereNull('c.remote_value_at_conflict')
          .whereNotNull('c.error'))));
      case 'cancelled':
        return discarded((q) => q.whereNull('c.replaced_by').where((e) => e
          .where('c.error', STOPPED)
          .orWhere((f) => f.whereNull('c.error').whereNull('c.remote_value_at_conflict'))));
      default: return query;
    }
  }

  function operationRow(row) {
    if (!row) return null;
    const id = (value) => (value === null || value === undefined ? null : Number(value));
    return {
      ...row,
      id: Number(row.id),
      rollback_of: id(row.rollback_of),
      queue_released_for: id(row.queue_released_for),
      description: readJson(row.description),
    };
  }

  // The discrepancies of operations (D-071 item 5), counted by value - a value
  // another program changed twice after our write is one value: a Map of
  // batch id -> {values, before, after}. `from` is t or a transaction's tx.
  async function discrepancyCounts(from, batchIds) {
    const counts = new Map();
    if (batchIds.length === 0) return counts;
    const rows = await from('discrepancies')
      .whereIn('batch_id', batchIds)
      .groupBy('batch_id', 'source')
      .select('batch_id', 'source')
      .countDistinct({n: 'change_id'});
    for (const row of rows) {
      const id = Number(row.batch_id);
      const count = counts.get(id) ?? {values: 0, before: 0, after: 0};
      count[DISCREPANCY_COUNT_OF[row.source] ?? 'after'] = Number(row.n);
      // A value is found once, by one of them: one found before the write was
      // not written, one found after was.
      count.values = count.before + count.after;
      counts.set(id, count);
    }
    return counts;
  }

  // A discrepancy of an operation, and what it does in the same transaction:
  // the operation's event - made, or its count updated and opened again, a new
  // notice (mintwort-platform-foundations, §5) - and, when `hold`, the shop's
  // queue held by the operation until someone continues it (D-071 item 5). A
  // copy already there - the same key - does nothing. Whether it was new.
  async function recordDiscrepancy(trx, row, {hold = false} = {}) {
    const inserted = await trx.raw(
      'INSERT IGNORE INTO ??.`discrepancies` (`batch_id`, `change_id`, `product_id`, `variant_id`, `field`, `our_value`,'
      + ' `their_value`, `source`, `shopify_updated_at`, `written_at`, `dedupe_key`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [dbName, row.batchId, row.changeId, row.productId, row.variantId, row.field, writeJson(out(row.field, row.ourValue ?? null)),
        writeJson(out(row.field, row.theirValue ?? null)), row.source, row.shopifyUpdatedAt ?? null, row.writtenAt ?? null, row.dedupeKey]
    );
    if (Number(inserted[0]?.affectedRows ?? 0) === 0) return false;
    const operation = await tx(trx, 'batches').where({id: row.batchId}).first('tool_id');
    const count = (await discrepancyCounts((name) => tx(trx, name), [row.batchId])).get(row.batchId);
    await raiseEvent(trx, {
      source: operation?.tool_id ?? 'platform',
      type: DISCREPANCY_EVENT,
      severity: 'warning',
      key: discrepancyEventKey(row.batchId),
      reactions: ['dismiss'],
      data: {batchId: row.batchId, ...count},
    });
    if (hold) await holdQueue(trx, row.batchId);
    return true;
  }

  // An event for the shop's staff (mintwort-platform-foundations, §5).
  // `reactions` - which of apply, delegate, snooze and dismiss it offers.
  // `reopen` (stage 8, step 1; R-152):
  //   always    - made, or - the same key - its data replaced and the event
  //               opened again, a new notice, whatever became of it before;
  //   when_more - `data.count` decides: 0 - an open or snoozed event closes by
  //               itself (`resolved`), a person's close stays theirs, nothing is
  //               made; more than when a person last reacted (reacted_count,
  //               0 for none) - opened again, a new notice; otherwise only its
  //               data follows, and a closed event stays closed.
  // `trx` or null. What became of it: raised, kept, resolved or none.
  async function raiseEvent(trx, {source, type, severity, key, reactions, data, reopen = 'always'}) {
    if (!EVENT_SEVERITIES.includes(severity)) throw new TypeError(`An event's severity is one of ${EVENT_SEVERITIES.join(', ')}, not ${severity}`);
    if (!EVENT_REOPEN.includes(reopen)) throw new TypeError(`An event is raised again ${EVENT_REOPEN.join(' or ')}, not ${reopen}`);
    if (reopen === 'always') {
      await (trx ?? knex()).raw(
        'INSERT INTO ??.`events` (`source`, `type`, `severity`, `dedupe_key`, `status`, `reactions`, `data`) VALUES (?, ?, ?, ?, ?, ?, ?)'
        + ' ON DUPLICATE KEY UPDATE `source` = VALUES(`source`), `type` = VALUES(`type`), `severity` = VALUES(`severity`),'
        + ' `reactions` = VALUES(`reactions`), `data` = VALUES(`data`), `status` = VALUES(`status`), `updated_at` = NOW(3),'
        + ' `snoozed_until` = NULL, `resolved_at` = NULL, `resolved_by` = NULL, `reacted_count` = NULL',
        [dbName, source, type, severity, key, 'open', writeJson(reactions), writeJson(data)]
      );
      return 'raised';
    }
    const count = Number(data?.count);
    if (!Number.isInteger(count) || count < 0) throw new TypeError('An event raised "when more" counts: data.count, a whole number from 0');
    const now = knex().raw('NOW(3)');
    const run = async (inner) => {
      const fields = {source, type, severity, reactions: writeJson(reactions), data: writeJson(data)};
      const read = () => tx(inner, 'events').where({dedupe_key: key}).forUpdate().first('id', 'status', 'reacted_count');
      let was = await read();
      if (!was) {
        if (count === 0) return 'none';
        // A key not there yet is not locked under READ COMMITTED: two raising
        // it at once would both insert (R-155 a). The second's insert waits for
        // the first, finds the key and is ignored; then it goes on with the
        // row the first made, under its lock.
        const [inserted] = await inner.raw(
          'INSERT IGNORE INTO ??.`events` (`source`, `type`, `severity`, `dedupe_key`, `status`, `reactions`, `data`) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [dbName, source, type, severity, key, 'open', fields.reactions, fields.data]
        );
        if (Number(inserted?.affectedRows ?? 0) === 1) return 'raised';
        was = await read();
      }
      const update = (change) => tx(inner, 'events').where({id: was.id}).update(change);
      const open = was.status === 'open' || was.status === 'snoozed';
      if (count === 0) {
        await update(open ? {...fields, status: 'resolved', resolved_at: now, resolved_by: 'system', snoozed_until: null} : fields);
        return open ? 'resolved' : 'kept';
      }
      if (was.status !== 'open' && count > Number(was.reacted_count ?? 0)) {
        await update({...fields, status: 'open', updated_at: now, snoozed_until: null, resolved_at: null, resolved_by: null, reacted_count: null});
        return 'raised';
      }
      await update(fields);
      return 'kept';
    };
    return trx ? run(trx) : knex().transaction(run, {isolationLevel: EDIT_ISOLATION});
  }

  // The operation holds the shop's queue: none starts until it is released
  // (D-071 item 5). Held again after a release when a late discrepancy comes.
  const holdQueue = (trx, batchId) => (trx ? tx(trx, 'batches') : t('batches'))
    .where({id: batchId})
    .whereIn('kind', OPERATION_KINDS)
    .update({queue_held_at: knex().raw('NOW(3)'), queue_released_at: null, queue_released_by: null, queue_released_for: null});

  // Operations holding the queue unreleased, oldest first.
  const holdingQueue = (from) => from('batches')
    .whereIn('kind', OPERATION_KINDS)
    .whereNotNull('queue_held_at')
    .whereNull('queue_released_at')
    .orderBy('queue_held_at')
    .orderBy('id');

  // One statement of the cleanup of the journal in its own short transaction,
  // READ COMMITTED (retention): how many rows it took.
  const portion = (sql, bindings) => knex()
    .transaction((trx) => trx.raw(sql, bindings), {isolationLevel: EDIT_ISOLATION})
    .then(([result]) => Number(result?.affectedRows ?? 0));

  // The products the table's search finds (D-055): every word of the search is
  // somewhere in the title, in any order - or the whole search is the start of
  // the SKU of one of the product's variants. An empty search finds them all.
  // The page of the table and the selection of a mass operation (stage 5,
  // step 2) find the same products because they both start here.
  // The filters of the table and of a selection (stage 9, step 4; R-206,
  // R-213), on the variants: a product matches when one of its variants does.
  const variantFiltered = (query, filters) => {
    if (filters.price_min !== undefined) query.where('price', '>=', filters.price_min);
    if (filters.price_max !== undefined) query.where('price', '<=', filters.price_max);
    if (filters.compare_at === 'set') query.whereNotNull('compare_at_price');
    if (filters.compare_at === 'empty') query.whereNull('compare_at_price');
    if (filters.sku_empty) query.where((empty) => empty.whereNull('sku').orWhere('sku', ''));
    return query;
  };
  const hasVariantFilters = (filters) => ['price_min', 'price_max', 'compare_at', 'sku_empty'].some((key) => filters?.[key] !== undefined && filters[key] !== false);

  // The filters on the product itself: the status from a list; the vendor and
  // the type equal, regardless of case (an empty type is ''); a tag present or
  // not as a whole word of "a, b" regardless of case - tags NULL are none
  // (I-028, R-213 a).
  const productFiltered = (query, filters) => {
    if (Array.isArray(filters.status) && filters.status.length > 0) query.whereIn('status', filters.status);
    // The columns' collation (utf8mb4_unicode_ci) ignores case already; a
    // plain equality keeps their indexes (R-231).
    if (filters.vendor !== undefined) query.where('vendor', filters.vendor);
    if (filters.product_type === '') query.where((none) => none.whereNull('product_type').orWhere('product_type', ''));
    else if (filters.product_type !== undefined) query.where('product_type', filters.product_type);
    if (filters.tag) {
      const like = `%, ${likeEscape(filters.tag.value.toLowerCase())}, %`;
      const has = `CONCAT(', ', LOWER(COALESCE(\`tags\`, '')), ', ') LIKE ? ESCAPE '${LIKE_ESCAPE}'`;
      if (filters.tag.has === false) query.whereRaw(`NOT (${has})`, [like]);
      else query.whereRaw(has, [like]);
    }
    if (hasVariantFilters(filters)) query.whereIn('id', variantFiltered(t('variants').select('product_id'), filters));
    return query;
  };

  const searchedProducts = (search, filters = {}) => {
    const words = search.split(/\s+/).filter(Boolean);
    const query = productFiltered(t('products'), filters ?? {});
    if (words.length === 0) return query;
    return query.where((match) => {
      match
        .where((titles) => {
          for (const word of words) {
            titles.whereRaw(`\`title\` LIKE ? ESCAPE '${LIKE_ESCAPE}'`, [`%${likeEscape(word)}%`]);
          }
        })
        .orWhereIn(
          'id',
          t('variants')
            .select('product_id')
            .whereRaw(`\`sku\` LIKE ? ESCAPE '${LIKE_ESCAPE}'`, [`${likeEscape(search)}%`])
        );
    });
  };

  async function upsert(trx, table, columns, rows) {
    if (rows.length === 0) return 0;
    for (const part of chunk(rows)) {
      await tx(trx, table).insert(part).onConflict('id').merge(columns);
    }
    return rows.length;
  }

  // Which of these products may be written, given the tombstones (D-049).
  //
  // A tombstoned product is not written - with one exception. An authoritative
  // read (a bulk export, a GraphQL fetch of the product) passes the moment its
  // snapshot began as `snapshotAt`. Deletion in Shopify is irreversible (S-33),
  // so a product present in a read that began AFTER we recorded its deletion
  // means the tombstone itself was wrong: the product is written and the
  // tombstone removed. A read that began BEFORE the tombstone holds data older
  // than the deletion, and is ignored for that product - which is also what
  // stops a bulk export, snapshotted before a delete and processed after it,
  // from bringing the product back.
  //
  // A webhook passes no snapshotAt, so for it a tombstone always wins: that is
  // the rule "any create or update for a deleted id is ignored".
  //
  // `lock`: read the tombstones with a locking read (LOCK IN SHARE MODE), which
  // waits for a delete that has written its tombstone and not yet committed.
  // Only worth anything after the products are written - see writeGroups.
  async function tombstoneVerdicts(trx, ids, snapshotAt, {lock = false} = {}) {
    const blocked = new Set();
    const cleared = [];
    if (ids.length === 0) return {blocked, cleared};

    for (const part of chunk(ids)) {
      const query = tx(trx, 'product_tombstones')
        .whereIn('product_id', part)
        .select('product_id', 'deleted_at');
      const rows = await (lock ? query.forShare() : query);

      for (const row of rows) {
        const id = Number(row.product_id);
        if (snapshotAt && asDbDateTime(row.deleted_at) < snapshotAt) cleared.push(id);
        else blocked.add(id);
      }
    }

    if (cleared.length > 0) {
      await tx(trx, 'product_tombstones').whereIn('product_id', cleared).del();
    }

    return {blocked, cleared};
  }

  // The database's clock (D-050): synced_at and a tombstone's deleted_at are
  // compared with times other processes take, so all of them come from here.
  const clockNow = () => readServerClock(config, 'default');

  // `now` is a Date or epoch ms on the database's clock.
  function tombstoneCutoff(now) {
    return dbDateTime(new Date(new Date(now).getTime() - TOMBSTONE_RETENTION_DAYS * 24 * 60 * 60 * 1000));
  }

  // The versions the mirror holds for these products: id -> {updatedAt, eventAt}.
  //
  // FOR UPDATE because two workers can write the same product at once - the
  // webhook worker applying a delivery and the sync worker applying a re-fetch
  // or an export - and a comparison is only worth anything if nobody changes the
  // row between it and the write.
  //
  // remote_event_at is read as text: the driver would turn DATETIME(6) into a
  // JavaScript Date and drop the microseconds that are the whole point of it.
  async function existingVersions(trx, ids) {
    const versions = new Map();
    if (ids.length === 0) return versions;

    for (const part of chunk(ids)) {
      const rows = await tx(trx, 'products')
        .whereIn('id', part)
        .forUpdate()
        .select(
          'id',
          'updated_at_remote',
          trx.raw('CAST(`remote_event_at` AS CHAR) AS `remote_event_at`')
        );

      for (const row of rows) {
        versions.set(Number(row.id), {
          updatedAt: row.updated_at_remote,
          eventAt: row.remote_event_at ?? null,
        });
      }
    }

    return versions;
  }

  // Products this transaction did not find in the mirror (Q-037). There is no
  // row to lock for them - READ COMMITTED takes no gap locks - so another
  // writer can insert the same product meanwhile. Its row then meets ours on
  // the primary key, and the version rule inside the upsert decides which one
  // stays (NEWER_THAN_STORED, in PRODUCT_COLUMNS_VERSION_LAST order).
  async function upsertNewer(trx, rows) {
    if (rows.length === 0) return;
    const merge = Object.fromEntries(
      PRODUCT_COLUMNS_VERSION_LAST.map((column) => [
        column,
        trx.raw(`IF(${NEWER_THAN_STORED}, ?, ??)`, [incoming(trx, column), column]),
      ])
    );
    for (const part of chunk(rows)) {
      await tx(trx, 'products').insert(part).onConflict('id').merge(merge);
    }
  }

  // Products and their variants under the tombstone and version rules, in the
  // caller's transaction: one path for a webhook, a mutation's answer, a
  // re-fetch and a page of an export (D-049, compareVersions, Q-037).
  //
  // A product the mirror holds is read FOR UPDATE and compared here; the lock
  // keeps every other writer off it until commit. A product it does not hold
  // goes in through upsertNewer and is read back under the lock the upsert
  // took. A row that is not ours means another writer got there first with a
  // newer version: the product counts as older, and its variants are not
  // written.
  //
  // Products in ascending id order, so two writers of overlapping pages take
  // their locks in the same order and never wait for each other in a circle.
  //
  // `touchOlder`: an authoritative bulk write moves synced_at of the products
  // it skips as older - they are in the export, so they are in Shopify, and
  // the end of the run must not take them for gone.
  async function writeGroups(trx, groups, {snapshotAt, eventAt, syncedAt, complete, touchOlder}) {
    const authoritative = snapshotAt !== null;
    const ordered = [...groups].sort((a, b) => a.product.id - b.product.id);
    const {blocked, cleared} = await tombstoneVerdicts(trx, ordered.map((g) => g.product.id), snapshotAt);
    const alive = ordered.filter((g) => !blocked.has(g.product.id));
    const existing = await existingVersions(trx, alive.map((g) => g.product.id));

    const older = new Set();
    const known = [];
    const fresh = [];
    for (const group of alive) {
      const held = existing.get(group.product.id) ?? null;
      const incoming = {updatedAt: group.product.updated_at_remote, eventAt: authoritative ? null : eventAt};
      if (held === null) fresh.push(group);
      else if (compareVersions(incoming, held) === 'older') older.add(group.product.id);
      else known.push(group);
    }

    const productRow = (group) => ({
      ...group.product,
      remote_event_at: nextEventAt(
        {incomingUpdatedAt: group.product.updated_at_remote, eventAt, authoritative},
        existing.get(group.product.id) ?? null
      ),
      synced_at: syncedAt,
    });

    await upsert(trx, 'products', Object.fromEntries(PRODUCT_COLUMNS.map((column) => [column, incoming(trx, column)])), known.map(productRow));

    const freshRows = fresh.map(productRow);
    await upsertNewer(trx, freshRows);
    if (freshRows.length > 0) {
      const landed = await existingVersions(trx, freshRows.map((row) => row.id));
      for (const row of freshRows) {
        const stored = landed.get(row.id);
        const ours = Boolean(stored)
          && asDbDateTime(stored.updatedAt) === asDbDateTime(row.updated_at_remote)
          && (stored.eventAt ?? null) === (row.remote_event_at ?? null);
        if (!ours) older.add(row.id);
      }
    }

    if (touchOlder && authoritative && older.size > 0) {
      for (const part of chunk([...older])) {
        await tx(trx, 'products').whereIn('id', part).update({synced_at: syncedAt});
      }
    }

    // Q-039. A delete that committed after the plain read of the tombstones
    // above, or is still running, is seen only now. Before the write there was
    // nothing to lock for a product the mirror did not hold, and READ COMMITTED
    // takes no gap locks: such a delete used to be missed, and the product came
    // back next to its tombstone. After the write, a locking read of the
    // tombstones sees a committed delete and waits for an uncommitted one. A
    // wait the other way round - the delete waiting for a row written here -
    // ends in ER_LOCK_DEADLOCK, and mirrorTransaction runs the loser again.
    // A product found deleted is taken back out, with its variants.
    const late = await tombstoneVerdicts(
      trx,
      alive.filter((g) => !older.has(g.product.id)).map((g) => g.product.id),
      snapshotAt,
      {lock: true}
    );
    for (const part of chunk([...late.blocked])) {
      await tx(trx, 'variants').whereIn('product_id', part).del();
      await tx(trx, 'products').whereIn('id', part).del();
    }
    for (const id of late.blocked) blocked.add(id);
    cleared.push(...late.cleared);

    const written = alive.filter((g) => !older.has(g.product.id) && !blocked.has(g.product.id));
    const variantRows = [];
    for (const group of written) {
      for (const variant of group.variants ?? []) {
        variantRows.push({...variant, product_id: variant.product_id ?? group.product.id, synced_at: syncedAt});
      }
    }
    await upsert(trx, 'variants', VARIANT_COLUMNS, variantRows);

    let variantsRemoved = 0;
    if (complete) {
      for (const group of written) {
        const keep = (group.variants ?? []).map((v) => v.id);
        const query = tx(trx, 'variants').where({product_id: group.product.id});
        if (keep.length > 0) query.whereNotIn('id', keep);
        variantsRemoved += await query.del();
      }
    }

    return {written, older, blocked, cleared, variants: variantRows.length, variantsRemoved};
  }

  // A batch's counters and status, from its changes and nothing else (D-048,
  // D-064). While any of them is pending or sending the batch is not
  // finished. Then:
  // - cancelled only when EVERY one of its changes was discarded - a batch
  //   whose one edit was replaced, say. A mass operation of 500 edits with one
  //   replaced by hand is not cancelled for it;
  // - otherwise by the rest: done_with_errors if one failed or conflicted,
  //   done if not.
  // finished_at on the database's clock.
  async function settleBatch(trx, batchId) {
    const table = (name) => (trx ? tx(trx, name) : t(name));
    const rows = await table('changes')
      .where({batch_id: batchId})
      .groupBy('status')
      .select('status')
      .count({n: '*'});
    const n = Object.fromEntries(rows.map((row) => [row.status, Number(row.n)]));
    const total = Object.values(n).reduce((sum, count) => sum + count, 0);
    const counters = {applied: n.applied ?? 0, failed: n.failed ?? 0, conflicts: n.conflict ?? 0};

    // Different products the batch wrote (D-090, item 9; points of stage 7): an
    // applied change with the moment Shopify recorded our write. One that
    // found its value already in Shopify, nothing sent, has none (I-106).
    const [written] = await table('changes')
      .where({batch_id: batchId, status: 'applied'})
      .whereNotNull('remote_applied_at')
      .countDistinct({n: 'product_id'});
    counters.products_applied = Number(written?.n ?? 0);

    if ((n.pending ?? 0) + (n.sending ?? 0) > 0) {
      await table('batches').where({id: batchId}).update(counters);
      return {...counters, finished: false};
    }

    // A stopped operation ends stopped, whatever it wrote before the stop
    // (D-097 item 4: "Stopped: written 37 of 100").
    const batch = await table('batches').where({id: batchId}).first('kind', 'stop_requested_at', 'finished_at');
    let status;
    if ((n.discarded ?? 0) === total || batch?.stop_requested_at) status = 'cancelled';
    else if (counters.failed + counters.conflicts > 0) status = 'done_with_errors';
    else status = 'done';
    await table('batches')
      .where({id: batchId})
      .update({...counters, status, finished_at: knex().raw('COALESCE(`finished_at`, NOW(3))')});

    // An operation that ends with discrepancies holds the shop's queue (D-071
    // item 5) - when it ends, once: settled again later, say when a conflict of
    // it is let go by hand, it does not hold the queue anew. A rollback too:
    // what was found while it wrote, or after (D-104 item 3).
    if (OPERATION_KINDS.includes(batch?.kind) && batch.finished_at === null
      && await table('discrepancies').where({batch_id: batchId}).first('id')) {
      await holdQueue(trx, batchId);
    }
    return {...counters, status, finished: true};
  }

  // The author's confirmed draft into the queue (operations.enqueue, which
  // says what comes back). `perProduct` - the price of a product of a
  // bulk_edit, reserved here with the batch (stage 7, step 3; I-155); 0 for a
  // rollback, which holds no reserve.
  function enqueueOperation({draftId, actor, toolId, rollbackOf, perProduct}) {
    return queueTransaction('operations.enqueue', async (trx) => {
      const draft = await tx(trx, 'operation_drafts')
        .where({id: draftId})
        .forUpdate()
        .first('*', trx.raw('`expires_at` <= NOW(3) AS `expired`'));
      if (!draft || draft.actor !== actor || draft.tool_id !== toolId) return {refused: 'not_found'};
      if (draft.batch_id !== null) return {refused: 'already_confirmed'};
      if (draft.status !== 'ready') return {refused: 'not_ready'};
      if (Number(draft.expired)) return {refused: 'expired'};

      let target = null;
      if (rollbackOf !== null) {
        target = await tx(trx, 'batches').where({id: rollbackOf}).forUpdate()
          .first('id', 'kind', 'status', 'queue_held_at', 'queue_released_at');
        if (!target || target.kind !== OPERATION_KIND) return {refused: 'not_reversible'};
        if (!OPERATION_OVER.includes(target.status)) return {refused: 'not_over'};
      }

      for (const operation of await activeOperations((name) => tx(trx, name))) {
        if (readJson(operation.description)?.field !== draft.field) continue;
        const products = await overlapWith(trx, draft.id, operation.id);
        if (products > 0) return {overlap: {batchId: Number(operation.id), products}};
      }

      const [batchId] = await tx(trx, 'batches').insert({
        kind: target ? ROLLBACK_KIND : OPERATION_KIND,
        tool_id: toolId,
        rollback_of: target ? target.id : null,
        source: 'ui',
        actor,
        description: writeJson({field: draft.field, action: draft.action, params: readJson(draft.params)}),
        status: 'queued',
        // Its rows: a rollback's `same` ones too (D-127). Its products - the
        // ones that return, the number the person confirmed: "9 of 9", not
        // "9 of 10" for a product the mirror held as before already. Such a
        // product's row written after all (Shopify held something else) is
        // counted as written: the rare "10 of 9" (R-178 a).
        total: Number(draft.items_change) + (target ? Number(draft.items_same) : 0),
        products_total: Number(draft.products_changing),
      });
      await tx(trx, 'operation_drafts').where({id: draft.id}).update({batch_id: batchId, expires_at: null});

      // Its points, under the locks of the queue and the draft: shops,
      // shop_points, point_reserves, points_ledger after them (points.js).
      // Time caught up with first (step 4): the reserve is of the Free month
      // the shop is in now. Thrown, not answered: the batch and the draft go
      // back with it.
      if (!target) {
        const needed = perProduct * Number(draft.products_changing);
        await spendingPoints().within.catchUp(trx);
        const held = await spendingPoints().within.reserve(trx, {
          ref: {kind: 'operation', id: Number(batchId)}, points: needed, toolId, batchId: Number(batchId), subject: subjectOfActor(actor),
        });
        if (!held.reserved) throw new NotEnoughPointsError(needed, held.available);
      }

      let released = false;
      if (target?.queue_held_at && !target.queue_released_at) {
        await tx(trx, 'batches').where({id: target.id}).update({
          queue_released_at: knex().raw('NOW(3)'),
          queue_released_by: actor,
          queue_released_for: batchId,
        });
        released = true;
      }
      return {batchId: Number(batchId), released};
    });
  }

  // One inline edit (D-064): the batch, its change, and what it does to the
  // field's active edits, in one transaction. `plan` is the rule
  // (core/changes/journal.js, planEdit): given the active edits it says which
  // one to replace, what to wait behind, and the base value.
  //
  // The product's row is locked first, by every edit of the product: edits of
  // one field queue up on it. It also proves the product is in the mirror.
  //
  // READ COMMITTED, not the default REPEATABLE READ (I-092). Under REPEATABLE
  // READ the locking read of the field's active edits also locked the index
  // gap where they would be, and edits of two different products whose rows
  // fall into one gap - any two, in a journal with few rows - each held it and
  // waited for the other's insert: a deadlock, a 500 to a staff member. And on
  // MariaDB from 11.6.2, with innodb_snapshot_isolation on by default, such a
  // read of a row committed after the transaction's snapshot fails with
  // ER_CHECKREAD instead. READ COMMITTED takes no gap locks and reads what is
  // committed; the product's lock still orders the edits of one product, and
  // the rows read FOR UPDATE are still locked until the end.
  //
  // `resolves` - {id, status}: the conflict this edit overwrites or the failure
  // it retries (journal.js, overwriteConflict and retryFailed). Under the same
  // lock that change must still be in that status, of the same field, and the
  // field's latest change; it closes as discarded, replaced by the new edit,
  // and its batch is settled again.
  async function createEdit(input, plan) {
    const {
      entity, entityId, productId, field, oldValue, newValue,
      actor = null, kind = 'inline_edit', source = 'ui', resolves = null, toolId, cost = null,
    } = input;
    // Every batch names the tool of the registry that made it (D-090, item 9):
    // the usage of tools and, from stage 7, the points are counted by it.
    if (typeof toolId !== 'string' || toolId.length === 0 || toolId.length > 64) {
      throw new TypeError('An edit needs the id of the tool that makes it');
    }
    if (entity === 'product' && Number(entityId) !== Number(productId)) {
      throw new TypeError(`A product edit names two products: ${entityId} and ${productId}`);
    }
    if (resolves !== null && !UNRESOLVED_CHANGE_STATUSES.includes(resolves.status)) {
      throw new TypeError(`Only a conflict or a failure is resolved by a new edit, not ${resolves.status}`);
    }

    // Points (stage 7, step 3; I-155): the edit's price - `cost`, by default
    // the core's of its tool (coreToolCost) - reserved in this transaction.
    // The shop's figures are opened before it, in their own (R-83).
    const price = cost ?? coreToolCost(toolId);
    if (price > 0) await spendingPoints().ensure();

    // Run again after a lock conflict (Q-037): the transaction touches nothing
    // outside the database, and `plan` is a pure rule.
    return retried('changes.createEdit', () => knex().transaction(async (trx) => {
      const product = await tx(trx, 'products').where({id: productId}).forUpdate().first('id');
      if (!product) throw new NotInMirrorError('product', productId);
      if (entity === 'variant') {
        const variant = await tx(trx, 'variants').where({id: entityId, product_id: productId}).first('id');
        if (!variant) throw new NotInMirrorError('variant', entityId);
      }

      let resolved = null;
      if (resolves !== null) {
        resolved = changeRow(await tx(trx, 'changes').where({id: resolves.id}).forUpdate().first());
        const sameField = resolved
          && resolved.entity === entity && resolved.entity_id === Number(entityId) && resolved.field === field;
        if (!sameField || resolved.status !== resolves.status) throw new ChangeStateError('not_resolvable', resolves.id);
        const newer = await tx(trx, 'changes')
          .where({entity, entity_id: entityId, field})
          .where('id', '>', resolves.id)
          .first('id');
        if (newer) throw new ChangeStateError('superseded', resolves.id);
      }

      const active = (await tx(trx, 'changes')
        .where({entity, entity_id: entityId, field})
        .whereIn('status', ACTIVE_CHANGE_STATUSES)
        .orderBy('id')
        .forUpdate()
        .select('*')).map(changeRow);

      const decision = plan(active, {oldValue});

      const [batchId] = await tx(trx, 'batches').insert({kind, tool_id: toolId, source, actor, total: 1});
      const [changeId] = await tx(trx, 'changes').insert({
        batch_id: batchId,
        entity,
        entity_id: entityId,
        product_id: productId,
        field,
        old_value: writeJson(decision.oldValue),
        new_value: writeJson(newValue),
        after_id: decision.afterId,
      });

      let replaced = null;
      if (decision.replaceId !== null) {
        replaced = active.find((change) => change.id === decision.replaceId) ?? null;
        const closed = await tx(trx, 'changes')
          .where({id: decision.replaceId, status: 'pending'})
          .update({status: 'discarded', replaced_by: changeId});
        // Read as pending a moment ago, under the lock: anything else is a bug.
        if (closed !== 1 || !replaced) throw new Error(`Change ${decision.replaceId} was not pending when replaced`);
        await settleBatch(trx, replaced.batch_id);
      }

      if (resolved) {
        const closed = await tx(trx, 'changes')
          .where({id: resolved.id, status: resolves.status})
          .update({status: 'discarded', replaced_by: changeId});
        // Read in that status a moment ago, under the lock.
        if (closed !== 1) throw new Error(`Change ${resolved.id} was not ${resolves.status} when resolved`);
        await settleBatch(trx, resolved.batch_id);
      }

      // Points (stage 7, step 3; I-155). First the reserve of the edit this
      // one replaces or resolves comes back - an edit of a cell with a reserve
      // of its own (R-79); a row of an operation or a rollback has none, its
      // batch pays for what it writes. Then this edit's own: on the last point
      // a second edit of the same cell must pass, the outcome is the same one
      // point. Free - no reserve at all - the way out of a rollback's conflict
      // or failure, and out of such a free edit's own (R-80, R-89): it writes
      // the rollback's value, nothing of the person's (journal.js). Not
      // enough - NotEnoughPointsError, nothing made.
      if (price > 0) {
        const own = spendingPoints();
        // Time caught up with first (step 4), before anything settles or is
        // reserved: the Free month the shop is in now.
        await own.within.catchUp(trx);
        for (const closed of [replaced, resolved].filter(Boolean)) {
          const owner = await tx(trx, 'batches').where({id: closed.batch_id}).first('actor', 'tool_id');
          await own.within.settle(trx, {
            ref: {kind: 'edit', id: closed.id}, spent: 0, toolId: owner?.tool_id ?? null,
            batchId: closed.batch_id, changeId: closed.id, subject: subjectOfActor(owner?.actor), ifOpen: true,
          });
        }
        let free = false;
        if (resolved) {
          const of = await tx(trx, 'batches').where({id: resolved.batch_id}).first('kind');
          free = of?.kind === ROLLBACK_KIND
            || (of?.kind !== OPERATION_KIND && !(await own.within.hadReserve(trx, {kind: 'edit', id: resolved.id})));
        }
        if (!free) {
          const held = await own.within.reserve(trx, {
            ref: {kind: 'edit', id: Number(changeId)}, points: price, toolId,
            batchId: Number(batchId), changeId: Number(changeId), subject: subjectOfActor(actor),
          });
          if (!held.reserved) throw new NotEnoughPointsError(price, held.available);
        }
      }

      return {
        batch: await tx(trx, 'batches').where({id: batchId}).first(),
        change: changeRow(await tx(trx, 'changes').where({id: changeId}).first()),
        replaced: replaced ? replaced.id : null,
        resolved: resolved ? resolved.id : null,
      };
    }, {isolationLevel: EDIT_ISOLATION}));
  }

  return {
    // What time it is for this shop's data: the clock of the server that
    // holds it (D-050). A Date.
    clock: {now: clockNow},

    products: {
      table: () => t('products'),
      // A product as the mirror holds it, its price range handed out (D-109).
      byId: async (id) => {
        const row = await t('products').where({id}).first();
        return row && {...row, price_min: outColumn('price_min', row.price_min), price_max: outColumn('price_max', row.price_max)};
      },
      byIds: (ids) => t('products').whereIn('id', ids),
      exists: async (id) => Boolean(await t('products').where({id}).first('id')),
      count: async () => {
        const row = await t('products').count({n: '*'}).first();
        return Number(row?.n ?? 0);
      },
      // What the mirror believes about this product's size. Used to spot a
      // webhook body that arrived cut short (D-043); null when we have never
      // seen the product, which is not suspicious by itself.
      variantsCount: async (id) => {
        const row = await t('products').where({id}).first('variants_count');
        return row ? Number(row.variants_count) : null;
      },

      // One page of the product table: {total, rows}.
      //
      // The spec comes validated from the route (http/routes/api-products.js):
      // orderBy is a column from its whitelist, order is asc or desc, page and
      // perPage are integers in range, search is trimmed. Nothing in it reaches
      // the SQL except as a binding or as one of those whitelisted names.
      //
      // Search (D-055): every word of the search is somewhere in the title, in
      // any order - or the whole search is the start of the SKU of one of the
      // product's variants. The shape measured in S-44 as C4, and so are the
      // three round trips: the count, the page, the variants of the page.
      //
      // A single-variant product carries its variant's SKU and price; for a
      // product with several variants they are null, and the row has the price
      // range and the count instead (PLAN, stage 2, task 3).
      list: async ({page, perPage, search = '', filters = {}, orderBy, order}) => {
        const filtered = () => searchedProducts(search, filters);

        const counted = await filtered().count({n: '*'}).first();
        const total = Number(counted?.n ?? 0);

        // The id breaks ties, in the same direction, so a page boundary never
        // falls between two products with the same title or price.
        const rows = await filtered()
          .orderBy([{column: orderBy, order}, {column: 'id', order}])
          .limit(perPage)
          .offset((page - 1) * perPage)
          .select(LIST_COLUMNS);

        const single = rows.filter((row) => Number(row.variants_count) === 1).map((row) => row.id);
        const variantOf = new Map();
        if (single.length > 0) {
          const variants = await t('variants')
            .whereIn('product_id', single)
            .orderBy('position')
            .select('product_id', 'id', 'sku', 'price');
          for (const variant of variants) {
            if (!variantOf.has(String(variant.product_id))) variantOf.set(String(variant.product_id), variant);
          }
        }

        // With a filter on variants, how many of each product's variants it
        // lets through: the row says "2 of 3 variants" (stage 9, step 4; R-206).
        const matching = new Map();
        if (hasVariantFilters(filters) && rows.length > 0) {
          const counts = await variantFiltered(t('variants').whereIn('product_id', rows.map((row) => row.id)), filters)
            .groupBy('product_id')
            .select('product_id')
            .count({n: '*'});
          for (const count of counts) matching.set(String(count.product_id), Number(count.n));
        }

        // The variant's id too: the price of a single-variant product is
        // edited as its variant's (stage 3).
        return {
          total,
          rows: rows.map((row) => {
            const variant = variantOf.get(String(row.id)) ?? null;
            return {
              ...row,
              ...(hasVariantFilters(filters) ? {variants_matching: matching.get(String(row.id)) ?? 0} : {}),
              price_min: outColumn('price_min', row.price_min),
              price_max: outColumn('price_max', row.price_max),
              variant_id: variant?.id ?? null,
              sku: variant?.sku ?? null,
              price: outColumn('price', variant?.price ?? null),
            };
          }),
        };
      },

      // What the table's search finds, for the selection of a mass operation
      // (stage 5, step 2): how many, and the ids after `afterId` in ascending
      // order, `limit` at a time - the selection walks them a portion at a
      // time and never holds the catalogue (D-095).
      searchCount: async (search, filters = {}) => {
        const counted = await searchedProducts(search, filters).count({n: '*'}).first();
        return Number(counted?.n ?? 0);
      },
      // The variants a preview of a variant's field would read (D-128,
      // R-256): of the products the search finds, or of these ids, narrowed
      // by the filters on variants as the preview narrows them.
      // `cap` - the count stops past it: the route needs "more than N?", not
      // the number (447 527 variants took 2.9 s to count, S-97).
      searchVariantCount: async (search, filters = {}, {cap = null} = {}) => {
        const rows = variantFiltered(t('variants').whereIn('product_id', searchedProducts(search, filters).select('id')), filters);
        if (cap === null) return Number((await rows.count({n: '*'}).first())?.n ?? 0);
        const [counted] = await knex().count({n: '*'}).from(rows.select(knex().raw('1')).limit(cap + 1).as('capped'));
        return Number(counted?.n ?? 0);
      },
      idsVariantCount: async (productIds, filters = {}, {cap = null} = {}) => {
        let total = 0;
        for (const part of chunk(productIds)) {
          const counted = await variantFiltered(t('variants').whereIn('product_id', part), filters).count({n: '*'}).first();
          total += Number(counted?.n ?? 0);
          if (cap !== null && total > cap) return total;
        }
        return total;
      },
      searchIdsAfter: async (search, afterId, limit, filters = {}) => {
        const query = searchedProducts(search, filters);
        if (afterId !== null) query.andWhere('id', '>', afterId);
        return (await query.orderBy('id').limit(limit).pluck('id')).map(String);
      },
      // The variants of these products that the filters on variants let
      // through (stage 9, step 4; R-206): a mass operation on a variant's
      // field writes only them. Null when no such filter is set - all.
      variantIdsMatching: async (productIds, filters = {}) => {
        if (!hasVariantFilters(filters)) return null;
        if (productIds.length === 0) return new Set();
        const ids = await variantFiltered(t('variants').whereIn('product_id', productIds), filters).pluck('id');
        return new Set(ids.map(String));
      },
      // The suggestions of the filter bar (stage 9, step 4; R-213 d): the
      // shop's vendors, types and tags, `limit` of each, in alphabetical
      // order. Tags are stored as "a, b", so a stored list is split into its
      // tags and a tag counted once whatever its case. Suggestions, not a
      // census of the catalogue (R-231): the tags of the first `scan`
      // products that have any, each list cut at TAG_TEXT_READ characters -
      // a bounded read whatever the catalogue, no DISTINCT over a column
      // without an index; a tag the cut splits is left out.
      filterValues: async ({limit = 200, scan = 5000} = {}) => {
        const distinct = async (column) => (await t('products')
          .whereNotNull(column)
          .whereNot(column, '')
          .distinct(column)
          .orderBy(column)
          .limit(limit)
          .pluck(column)).map(String);
        const [vendors, productTypes, tagLists] = await Promise.all([
          distinct('vendor'),
          distinct('product_type'),
          t('products').whereNotNull('tags').whereNot('tags', '').orderBy('id').limit(scan)
            .select(knex().raw('LEFT(`tags`, ?) AS `tags`', [TAG_TEXT_READ])).then((rows) => rows.map((row) => String(row.tags))),
        ]);
        const tags = new Map();
        for (const list of tagLists) {
          const pieces = list.split(',');
          if (list.length >= TAG_TEXT_READ) pieces.pop();
          for (const tag of pieces) {
            const word = tag.trim();
            if (word && !tags.has(word.toLowerCase())) tags.set(word.toLowerCase(), word);
          }
        }
        const sorted = [...tags.values()].sort(TAG_ORDER.compare);
        return {vendors, product_types: productTypes, tags: sorted.slice(0, limit)};
      },
    },

    variants: {
      table: () => t('variants'),
      // The product a variant belongs to, or null when the mirror does not
      // hold the variant.
      productIdOf: async (id) => {
        const row = await t('variants').where({id}).first('product_id');
        return row ? Number(row.product_id) : null;
      },
      // A product's variants for its sidebar, prices handed out (D-109).
      byProduct: async (productId) => (await t('variants').where({product_id: productId}).orderBy('position'))
        .map((row) => ({...row, price: outColumn('price', row.price), compare_at_price: outColumn('compare_at_price', row.compare_at_price)})),
      count: async () => {
        const row = await t('variants').count({n: '*'}).first();
        return Number(row?.n ?? 0);
      },
      countForProduct: async (productId) => {
        const row = await t('variants').where({product_id: productId}).count({n: '*'}).first();
        return Number(row?.n ?? 0);
      },
    },

    // ─── The mirror ───────────────────────────────────────────────────────────
    //
    // The only writer of `products` and `variants`. Everything above reads.
    //
    // Two rules run through all of it, and they are the reason these are not
    // loose helpers:
    //
    //   1. A variant is deleted only when the caller can prove it has the
    //      COMPLETE list of that product's variants. A webhook body cannot
    //      prove that (D-043, S-34), so it writes with complete: false and
    //      deletes nothing. A GraphQL read of one product can prove it, and a
    //      finished bulk export can prove it for the whole catalogue (D-044).
    //   2. A deleted product stays deleted. Every deletion leaves a tombstone,
    //      and every write consults them (D-049, see tombstoneVerdicts above).
    //   3. An older version never overwrites a newer one, whichever path it
    //      came by (compareVersions, ARCHITECTURE section 7, Q-021).
    //
    // And one rule about time that all three obey (D-050): Shopify's
    // timestamps (updated_at, remote_event_at) are compared only with each
    // other, and ours (synced_at, snapshotAt, a tombstone's deleted_at) only
    // with each other. Never one clock against the other.
    mirror: {
      // Writes one product and the variants that came with it.
      //
      // `complete` says whether `variants` is the whole set. When it is, the
      // variants that are no longer there are removed; when it is not, they are
      // left alone and the row count is not touched.
      //
      // `snapshotAt` is set only by an authoritative read and is the moment,
      // on our clock, that read began; see tombstoneVerdicts. `eventAt` is set
      // only by a webhook and is its X-Shopify-Triggered-At, on Shopify's
      // clock; see compareVersions.
      //
      // Returns {skipped: 'tombstoned'} when the product was deleted and the
      // write was refused, and {skipped: 'older'} when the mirror already holds
      // a newer version.
      async writeProduct({
        product,
        variants = [],
        complete = false,
        syncedAt: givenSyncedAt = null,
        snapshotAt = null,
        eventAt = null,
      }) {
        // A caller's own time is for tests; production takes the database's.
        const syncedAt = givenSyncedAt ?? dbDateTime(await clockNow());

        return mirrorTransaction('mirror.writeProduct', async (trx) => {
          const result = await writeGroups(trx, [{product, variants}], {
            snapshotAt,
            eventAt,
            syncedAt,
            complete,
            touchOlder: false,
          });
          if (result.blocked.has(product.id)) return {skipped: 'tombstoned', variants: 0, variantsRemoved: 0};
          if (result.older.has(product.id)) return {skipped: 'older', variants: 0, variantsRemoved: 0};
          return {
            variants: result.variants,
            variantsRemoved: result.variantsRemoved,
            tombstoneCleared: result.cleared.length > 0,
          };
        });
      },

      // The bulk path: many products at once, each with its own variants.
      // Same rules, one transaction for the batch.
      //
      // One thing the bulk path has to do that the single path does not: a
      // product skipped because the mirror already holds a NEWER version is
      // still present in Shopify - it is in the export - so its synced_at is
      // moved forward all the same. Otherwise the end of the run would find it
      // untouched, call it missing from Shopify, and delete a live product.
      async writeProducts(groups, {complete = false, syncedAt: givenSyncedAt = null, snapshotAt = null} = {}) {
        if (groups.length === 0) {
          return {
            products: 0,
            variants: 0,
            variantsRemoved: 0,
            skippedTombstoned: 0,
            skippedOlder: 0,
            tombstonesCleared: 0,
            tombstoned: [],
          };
        }

        // A caller's own time is for tests; production takes the database's.
        const syncedAt = givenSyncedAt ?? dbDateTime(await clockNow());

        return mirrorTransaction('mirror.writeProducts', async (trx) => {
          const result = await writeGroups(trx, groups, {
            snapshotAt,
            eventAt: null,
            syncedAt,
            complete,
            touchOlder: true,
          });
          return {
            products: result.written.length,
            variants: result.variants,
            variantsRemoved: result.variantsRemoved,
            skippedTombstoned: result.blocked.size,
            skippedOlder: result.older.size,
            tombstonesCleared: result.cleared.length,
            // Which ones: a reconciliation's page leaves them out of the rule
            // of discrepancies, as a re-fetch does its deleted product.
            tombstoned: [...result.blocked],
          };
        });
      },

      // A mass operation's write, from the light answer of its mutation (stage
      // 5, step 4; D-094 item 2): the fields it wrote, the product's updatedAt
      // as the answer gave it, and - when a price moved - the product's range.
      // `product` and each variant's `columns` are {column: value} in the
      // mirror's form; a column is a field's key and must be a mirror column,
      // never a name from a request.
      //
      // The answer holds no more of the product than that, so the rule is
      // narrower than writeProduct's:
      //   - only a product the mirror holds, read FOR UPDATE: one it does not
      //     hold - or no longer, a deletion removes the rows with the
      //     tombstone - is left to its webhook and re-fetch, {skipped: 'absent'};
      //   - by the version rule (compareVersions), as an authoritative read with
      //     no event time: a newer version held wins, {skipped: 'older'}.
      // A variant's updated_at_remote and the `raw` columns stay as they are:
      // the product's webhook brings them, the same second as this answer, and
      // a tie applies (compareVersions). Nothing in src/ reads `raw`.
      async writeFields({productId, updatedAt, product = {}, variants = []}) {
        for (const column of Object.keys(product)) {
          if (!PRODUCT_COLUMNS.includes(column) || column === 'updated_at_remote') {
            throw new TypeError(`products.${column} is not a column a field writes`);
          }
        }
        for (const variant of variants) {
          for (const column of Object.keys(variant.columns ?? {})) {
            if (!VARIANT_COLUMNS.includes(column) || column === 'updated_at_remote' || column === 'product_id') {
              throw new TypeError(`variants.${column} is not a column a field writes`);
            }
          }
        }

        return mirrorTransaction('mirror.writeFields', async (trx) => {
          const held = (await existingVersions(trx, [productId])).get(productId) ?? null;
          if (!held) return {skipped: 'absent', variants: 0};
          if (compareVersions({updatedAt, eventAt: null}, held) === 'older') return {skipped: 'older', variants: 0};

          let written = 0;
          let priced = false;
          for (const {id, columns = {}} of variants) {
            if (Object.keys(columns).length === 0) continue;
            written += await tx(trx, 'variants')
              .where({id, product_id: productId})
              .update({...columns, synced_at: knex().raw('NOW(3)')});
            if (Object.hasOwn(columns, 'price')) priced = true;
          }
          const range = priced
            ? {
              price_min: trx.raw('(SELECT MIN(`price`) FROM ??.`variants` WHERE `product_id` = ?)', [dbName, productId]),
              price_max: trx.raw('(SELECT MAX(`price`) FROM ??.`variants` WHERE `product_id` = ?)', [dbName, productId]),
            }
            : {};
          await tx(trx, 'products')
            .where({id: productId})
            .update({
              ...product,
              ...range,
              remote_event_at: nextEventAt({incomingUpdatedAt: updatedAt, eventAt: null, authoritative: true}, held),
              updated_at_remote: updatedAt,
              synced_at: knex().raw('NOW(3)'),
            });
          return {variants: written};
        });
      },

      // Removes products and their variants together, and leaves a tombstone
      // for each. The whole thing is one transaction: a product without
      // variants and variants without a product are both worse than neither
      // (DATA_MODEL: no foreign keys in tenant databases, so this is enforced
      // here or not at all), and a deletion without its tombstone is a
      // deletion that the next late webhook undoes.
      //
      // A tombstone is written even for an id the mirror never held: a product
      // created and deleted between two syncs still gets its late
      // products/update, and that update must not create it.
      //
      // Old tombstones are pruned here, on the way past. It is one indexed
      // DELETE, and it keeps the table from needing a scheduler of its own.
      //
      // deleted_at is the database's clock, read once for both the tombstones
      // and the pruning cutoff (D-050). The two parameters are for tests.
      async deleteProducts(ids, {deletedAt: givenDeletedAt = null, now: givenNow = null} = {}) {
        if (ids.length === 0) return {products: 0, variants: 0, tombstones: 0};

        const now = givenNow ?? (await clockNow());
        const deletedAt = givenDeletedAt ?? dbDateTime(new Date(now));

        return mirrorTransaction('mirror.deleteProducts', async (trx) => {
          let products = 0;
          let variants = 0;

          for (const part of chunk(ids)) {
            variants += await tx(trx, 'variants').whereIn('product_id', part).del();
            products += await tx(trx, 'products').whereIn('id', part).del();
            await tx(trx, 'product_tombstones')
              .insert(part.map((id) => ({product_id: id, deleted_at: deletedAt})))
              .onConflict('product_id')
              .merge(['deleted_at']);
          }

          await tx(trx, 'product_tombstones').where('deleted_at', '<', tombstoneCutoff(now)).del();

          return {products, variants, tombstones: ids.length};
        });
      },

      isTombstoned: async (id) =>
        Boolean(await t('product_tombstones').where({product_id: id}).first()),

      pruneTombstones: async (now = null) =>
        t('product_tombstones').where('deleted_at', '<', tombstoneCutoff(now ?? (await clockNow()))).del(),

      // Products the last full sync did not touch - that is, products that are
      // no longer in Shopify.
      //
      // Reading the ids first rather than deleting by timestamp directly: the
      // caller logs what it is about to remove, and a delete driven by a
      // timestamp comparison is exactly the kind of statement nobody can
      // reconstruct afterwards.
      async staleProductIds(syncedBefore, {limit = 5000} = {}) {
        const rows = await t('products')
          .where('synced_at', '<', syncedBefore)
          .limit(limit)
          .select('id');
        return rows.map((row) => Number(row.id));
      },

      // What the mirror holds now in one field of one row: {value}, or null
      // when the mirror does not hold the row. The column is one the mirror
      // writes, never a name from a request. A retried edit expects this
      // value in Shopify (I-088).
      async fieldValue(entity, entityId, column) {
        const [table, columns] = entity === 'product' ? ['products', PRODUCT_COLUMNS] : ['variants', VARIANT_COLUMNS];
        if (!['product', 'variant'].includes(entity) || !columns.includes(column)) {
          throw new TypeError(`${entity}.${column} is not a mirror column`);
        }
        const row = await t(table).where({id: entityId}).first(column);
        return row ? {value: outColumn(column, row[column])} : null;
      },

      // One field of these products as the table shows it, for a preview of an
      // operation or of a rollback: [{productId, variantId, value}] in the
      // table's order - a product field's one a product, by id; a variant
      // field's one a variant, by product and position. The field is one of
      // the registry, its key a column the mirror writes.
      async fieldValues(field, productIds) {
        const product = field.entity === 'product';
        if (!['product', 'variant'].includes(field.entity) || !(product ? PRODUCT_COLUMNS : VARIANT_COLUMNS).includes(field.key)) {
          throw new TypeError(`${field.entity}.${field.key} is not a mirror column`);
        }
        if (productIds.length === 0) return [];
        const rows = product
          ? await t('products').whereIn('id', productIds).orderBy('id').select('id', field.key)
          : await t('variants').whereIn('product_id', productIds)
            .orderBy([{column: 'product_id'}, {column: 'position'}, {column: 'id'}])
            .select('id', 'product_id', field.key);
        return rows.map((row) => ({
          productId: Number(product ? row.id : row.product_id),
          variantId: product ? null : Number(row.id),
          value: outColumn(field.key, row[field.key] ?? null),
        }));
      },

      async counts() {
        const [products, variants] = await Promise.all([
          t('products').count({n: '*'}).first(),
          t('variants').count({n: '*'}).first(),
        ]);
        return {
          products: Number(products?.n ?? 0),
          variants: Number(variants?.n ?? 0),
        };
      },
    },

    batches: {
      table: () => t('batches'),
      byId: (id) => t('batches').where({id}).first(),

      // The worker takes a batch (D-048): running, and started_at on the
      // database's clock the first time. The web process wrote created_at on
      // the same clock, and the two are compared (D-064). A finished or
      // cancelled batch is not taken back. The row, or null.
      async start(id) {
        const taken = await t('batches')
          .where({id})
          .whereIn('status', ['pending', 'running'])
          .update({status: 'running', started_at: knex().raw('COALESCE(`started_at`, NOW(3))')});
        return taken === 1 ? t('batches').where({id}).first() : null;
      },

      settle: (id) => settleBatch(null, id),

      // Batches not finished though made longer ago than `olderThanMs` - what
      // the write sweep puts back in the queue when no job holds them (D-066,
      // item 3). The age on the database's clock, the one created_at was
      // written with (D-050).
      // Mass operations are not among them: they go a portion at a time, and
      // the sweep asks for them by operations.runningWithRows (stage 5, step 4).
      forgotten: ({olderThanMs, limit}) =>
        t('batches')
          .whereIn('status', ['pending', 'running'])
          .whereNotIn('kind', OPERATION_KINDS)
          .where('created_at', '<', knex().raw('NOW(3) - INTERVAL ? MICROSECOND', [Math.round(olderThanMs * 1000)]))
          .orderBy('id')
          .limit(limit)
          .select('id', 'status'),

      // Batches not finished, oldest first - what the job holding the shop's
      // write lock goes on with after its own (I-100). The order is the order
      // the edits were made in (D-064). Not mass operations: the turn takes
      // one portion of the running one after these (stage 5, step 4).
      open: ({limit}) =>
        t('batches')
          .whereIn('status', ['pending', 'running'])
          .whereNotIn('kind', OPERATION_KINDS)
          .orderBy('id')
          .limit(limit)
          .select('id', 'status'),
    },

    changes: {
      table: () => t('changes'),
      byId: async (id) => changeRow(await t('changes').where({id}).first()),
      byIds: async (ids) =>
        ids.length === 0 ? [] : (await t('changes').whereIn('id', ids).orderBy('id')).map(changeRow),
      byBatch: async (batchId) =>
        (await t('changes').where({batch_id: batchId}).orderBy('id')).map(changeRow),

      // The active edits of one field, oldest first: at most one sending and
      // one waiting behind it (D-064).
      activeForField: async (entity, entityId, field) =>
        (await t('changes')
          .where({entity, entity_id: entityId, field})
          .whereIn('status', ACTIVE_CHANGE_STATUSES)
          .orderBy('id')).map(changeRow),

      // What the table draws over the mirror, for many rows at once: each
      // field's latest change, when it is still open - pending or sending, whose
      // value is shown over the mirror's, or a conflict or failure nobody has
      // resolved, whose icon is shown. A field whose latest change was applied
      // or discarded shows the mirror alone, and so an older conflict, left
      // behind by a newer edit, is not shown again.
      latestForEntities: async (entity, entityIds) => {
        if (entityIds.length === 0) return [];
        const latest = t('changes')
          .where({entity})
          .whereIn('entity_id', entityIds)
          .groupBy('entity_id', 'field')
          .max({id: 'id'});
        const rows = await t('changes')
          .whereIn('id', latest)
          .whereIn('status', OPEN_CHANGE_STATUSES)
          .orderBy('id');
        return rows.map(changeRow);
      },

      createEdit,

      // Each transition only from the statuses it may follow, so a change the
      // web closed in the meantime - replaced by a newer edit - is not sent
      // after all, and an applied one stays applied. True when the row moved.
      markSending: async (id) =>
        (await t('changes').where({id, status: 'pending'}).update({status: 'sending'})) === 1,
      // The same for the pending rows of a portion of a mass operation (stage
      // 5, step 4), a statement for many: the ids that went to `sending`. One
      // closed meanwhile - replaced by an edit of the cell, discarded by a stop
      // - stays as it is and is not among them. Nothing else moves a row of a
      // portion out of `sending`: the portion's job holds the shop's write lock.
      markSendingMany: async (ids) => {
        const moved = new Set();
        for (const part of chunk(ids)) {
          await t('changes').whereIn('id', part).where({status: 'pending'}).update({status: 'sending'});
          for (const row of await t('changes').whereIn('id', part).where({status: 'sending'}).select('id')) {
            moved.add(Number(row.id));
          }
        }
        return moved;
      },
      // A rollback's row about to write over another value (D-127; R-178 b):
      // its old value becomes what Shopify held at the read, so the history
      // says what was written over, and an edit waiting behind a row that then
      // fails expects that value (expectedValue). Only while it is `sending`.
      overwriting: async (id, field, value) =>
        (await t('changes').where({id, status: 'sending'}).update({old_value: writeJson(out(field, value))})) === 1,
      // `writtenAt` - when Shopify recorded our write: the product's updatedAt
      // as the mutation answered, or the edited node's own as the read that
      // settled a lost answer saw it (Q-045) - a variant's for a variant field.
      // In DATETIME(3) text form - the connector's mapper converts it.
      // Shopify's clock, compared only with Shopify's times (D-050). Left out
      // for a value Shopify already held with nothing sent: that change is
      // applied but not written by us, and costs nothing (I-106).
      markApplied: async (id, writtenAt = null) => {
        if (writtenAt !== null && !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?$/.test(writtenAt)) {
          throw new TypeError(`markApplied: "${writtenAt}" is not a DATETIME text`);
        }
        return (await t('changes')
          .where({id, status: 'sending'})
          .update({
            status: 'applied',
            error: null,
            applied_at: knex().raw('NOW(3)'),
            remote_applied_at: writtenAt,
          })) === 1;
      },
      markFailed: async (id, error) =>
        (await t('changes')
          .where({id})
          .whereIn('status', ACTIVE_CHANGE_STATUSES)
          .update({status: 'failed', error: String(error)})) === 1,
      markConflict: async (id, remoteValue) =>
        (await t('changes')
          .where({id})
          .whereIn('status', ACTIVE_CHANGE_STATUSES)
          .update({status: 'conflict', remote_value_at_conflict: writeJson(remoteValue ?? null)})) === 1,
      // A conflict or a failure let go: "take Shopify's value" closes a
      // conflict, "dismiss" a failure (ARCHITECTURE, section 8; I-085, I-088).
      // `from` is the status the change must be in - the one the action is
      // meant for. Its batch is settled again in the same transaction: by the
      // rule, a batch whose every edit is discarded is cancelled (D-065).
      discard: (id, from) => {
        if (!UNRESOLVED_CHANGE_STATUSES.includes(from)) {
          throw new TypeError(`Only a conflict or a failure is discarded by hand, not ${from}`);
        }
        return knex().transaction(async (trx) => {
          const row = await tx(trx, 'changes').where({id}).forUpdate().first('batch_id', 'status');
          if (!row || row.status !== from) return false;
          await tx(trx, 'changes').where({id}).update({status: 'discarded'});
          await settleBatch(trx, row.batch_id);
          return true;
        });
      },
    },

    syncState: {
      get: async (key) => {
        const row = await t('sync_state').where({state_key: key}).first();
        return readJson(row?.state_value);
      },
      set: async (key, value) => {
        await t('sync_state')
          .insert({state_key: key, state_value: writeJson(value)})
          .onConflict('state_key')
          .merge(['state_value']);
      },
    },

    options: {
      get: async (key, fallback = null) => {
        const row = await t('options').where({option_key: key}).first();
        const parsed = readJson(row?.option_value);
        return parsed === null ? fallback : parsed;
      },
      set: async (key, value) => {
        await t('options')
          .insert({option_key: key, option_value: writeJson(value)})
          .onConflict('option_key')
          .merge(['option_value']);
      },
    },

    prefs: {
      get: async (userId, key, fallback = null) => {
        const row = await t('user_prefs').where({user_id: userId, pref_key: key}).first();
        const parsed = readJson(row?.pref_value);
        return parsed === null ? fallback : parsed;
      },
      set: async (userId, key, value) => {
        await t('user_prefs')
          .insert({user_id: userId, pref_key: key, pref_value: writeJson(value)})
          .onConflict(['user_id', 'pref_key'])
          .merge(['pref_value']);
      },
    },

    // The people of the shop (stage 6, step 2; D-112, D-115; tenant/012):
    // each staff member who opened the app, as the online token exchange told
    // (core/access/people.js). The address only when Shopify said it is
    // verified; the names and the locale for show only (D-115 item 1). Times on
    // the database's clock.
    people: {
      // What the exchange said about the person: the first one inserts, a later
      // one replaces everything but when they first came.
      // `probes` (D-121; tenant/015) - what the probes with the person's own
      // token answered: {products, prices}, each true, false or undefined -
      // not answered, the column kept as it was. When one answered, the time.
      saveExchange: async (userId, person) => {
        const probes = person.probes ?? {};
        const probed = {};
        if (typeof probes.products === 'boolean') probed.shopify_edits_products = probes.products ? 1 : 0;
        if (typeof probes.prices === 'boolean') probed.shopify_edits_prices = probes.prices ? 1 : 0;
        // Stage 9, step 2 (tenant/020): the SKU and the barcode.
        if (typeof probes.inventory === 'boolean') probed.shopify_edits_inventory = probes.inventory ? 1 : 0;
        if (Object.keys(probed).length > 0) probed.shopify_probed_at = knex().raw('NOW(3)');
        await t('people')
          .insert({
            user_id: String(userId),
            email: person.email ?? null,
            first_name: person.firstName ?? null,
            last_name: person.lastName ?? null,
            locale: person.locale ?? null,
            account_owner: person.accountOwner ? 1 : 0,
            collaborator: person.collaborator ? 1 : 0,
            shopify_scope: person.scope ?? '',
            ...probed,
            exchanged_at: knex().raw('NOW(3)'),
            last_seen_at: knex().raw('NOW(3)'),
          })
          .onConflict('user_id')
          .merge(['email', 'first_name', 'last_name', 'locale', 'account_owner', 'collaborator', 'shopify_scope', ...Object.keys(probed), 'exchanged_at', 'last_seen_at']);
      },
      byId: async (userId) => {
        const row = await t('people').where({user_id: String(userId)}).first();
        if (!row) return null;
        return {...row, account_owner: Boolean(Number(row.account_owner)), collaborator: Boolean(Number(row.collaborator))};
      },
      // The people of these ids, by id - what the bar and the details show of
      // who started an operation (D-116 item 1): the names, the address kept
      // only when verified, the id. Not the scope, not the times.
      // `name_shared` - another person of the shop goes by the same name, so
      // the address or the id is shown beside it (the message of 07.10, 11:35).
      byIds: async (userIds) => {
        const ids = [...new Set(userIds.filter((id) => id !== null && id !== undefined && id !== '').map(String))];
        if (ids.length === 0) return new Map();
        const [rows, names] = await Promise.all([
          t('people').whereIn('user_id', ids).select('user_id', 'first_name', 'last_name', 'email'),
          t('people').select('first_name', 'last_name'),
        ]);
        const shared = sharedNames(names);
        return new Map(rows.map((row) => [row.user_id, {...row, name_shared: shared.has(nameKey(row))}]));
      },
      // Everyone who opened the app, the last here first - the page of Access
      // (stage 6, step 4). A shop's staff is a few people, so all at once.
      all: async () => {
        const rows = await t('people').orderBy('last_seen_at', 'desc').orderBy('user_id');
        const shared = sharedNames(rows);
        return rows.map((row) => ({
          ...row,
          account_owner: Boolean(Number(row.account_owner)),
          collaborator: Boolean(Number(row.collaborator)),
          name_shared: shared.has(nameKey(row)),
        }));
      },
    },

    // The tools of the lab the shop has switched on (stage 7, step 2;
    // tenant/016; foundations §1.5 item 2): off unless a row says on. The one
    // check reads them with the shop's plan (core/tools/registry.js).
    lab: {
      enabled: async () => new Set((await t('lab_tools').where({enabled: 1}).select('tool_id')).map((row) => row.tool_id)),

      // Switch a tool of the lab on or off, and say who and when in
      // lab_tool_changes - one transaction. `tool` - the tool from the shop's
      // registry: only a tool of the lab is switched (R-60 g). `by` - the id of
      // the person; null - the system.
      set: async (tool, enabled, by = null) => {
        if (tool?.stage !== 'lab') throw new Error(`Tool "${tool?.id ?? '?'}" is not a tool of the lab`);
        const value = enabled ? 1 : 0;
        const who = by === null || by === undefined ? null : String(by);
        return retried('lab.set', () => knex().transaction(async (trx) => {
          await trx.raw(
            'INSERT INTO ??.?? (`tool_id`, `enabled`, `changed_by`, `changed_at`) VALUES (?, ?, ?, NOW(3))' +
            ' ON DUPLICATE KEY UPDATE `enabled` = VALUES(`enabled`), `changed_by` = VALUES(`changed_by`), `changed_at` = VALUES(`changed_at`)',
            [dbName, 'lab_tools', tool.id, value, who]
          );
          await trx.raw(
            'INSERT INTO ??.?? (`tool_id`, `enabled`, `changed_by`, `changed_at`) VALUES (?, ?, ?, NOW(3))',
            [dbName, 'lab_tool_changes', tool.id, value, who]
          );
          return value === 1;
        }, {isolationLevel: EDIT_ISOLATION}));
      },

      // Who switched a tool of the lab, and when - the oldest first.
      history: async (toolId) => t('lab_tool_changes').where({tool_id: toolId}).orderBy('id').select('tool_id', 'enabled', 'changed_by', 'changed_at'),
    },

    // The rights a subject was given (stage 6; tenant/012): the main checkbox
    // "allow everything" and a level by tool - no row is none. What they mean
    // is core/access/rights.js's.
    access: {
      of: async (kind, id) => {
        const [subject, rows] = await Promise.all([
          t('access_subjects').where({subject_kind: kind, subject_id: String(id)}).first('allow_all'),
          t('access_rights').where({subject_kind: kind, subject_id: String(id)}).select('tool_id', 'level'),
        ]);
        return {
          allowAll: Boolean(Number(subject?.allow_all ?? 0)),
          tools: new Map(rows.map((row) => [row.tool_id, row.level])),
        };
      },

      // Every subject of a kind at once: Map id -> {allowAll, tools}.
      all: async (kind) => {
        const [subjects, rows] = await Promise.all([
          t('access_subjects').where({subject_kind: kind}).select('subject_id', 'allow_all'),
          t('access_rights').where({subject_kind: kind}).select('subject_id', 'tool_id', 'level'),
        ]);
        const held = new Map();
        const of = (id) => {
          if (!held.has(id)) held.set(id, {allowAll: false, tools: new Map()});
          return held.get(id);
        };
        for (const row of subjects) of(row.subject_id).allowAll = Boolean(Number(row.allow_all));
        for (const row of rows) of(row.subject_id).tools.set(row.tool_id, row.level);
        return held;
      },

      // When and by whom the owner's settings came into force (Q-057), or
      // null - the rights still come from Shopify. The option's own time, on
      // the database's clock.
      configured: async () => {
        const row = await t('options').where({option_key: ACCESS_CONFIGURED}).first('option_value', 'updated_at');
        const value = readJson(row?.option_value);
        return value === null ? null : {by: value.by ?? null, at: row.updated_at};
      },

      // The settings of people, in one transaction (stage 6, step 4):
      // `entries` [{kind, id, allowAll, tools: {toolId: 'none' | 'read' |
      // 'read+write'}}] - what each is to have. What changed goes to
      // access_changes, a row each: the main checkbox ('allow_all', '0'/'1')
      // or a tool (its level, 'none' for no row). `configure` - the first
      // save, which puts the owner's settings in force (Q-057): the option and
      // a row 'configured'. The number of changes.
      save: ({changedBy, entries, configure = false}) => retried('access.save', () => knex().transaction(async (trx) => {
        let changes = 0;
        const journal = (row) => {
          changes += 1;
          return tx(trx, 'access_changes').insert({changed_by: String(changedBy), ...row});
        };
        for (const entry of entries) {
          const key = {subject_kind: entry.kind, subject_id: String(entry.id)};
          const subject = await tx(trx, 'access_subjects').where(key).forUpdate().first('allow_all');
          const before = new Map((await tx(trx, 'access_rights').where(key).forUpdate().select('tool_id', 'level')).map((row) => [row.tool_id, row.level]));
          const allowBefore = Boolean(Number(subject?.allow_all ?? 0));
          if (!subject || allowBefore !== entry.allowAll) {
            await tx(trx, 'access_subjects')
              .insert({...key, allow_all: entry.allowAll ? 1 : 0, updated_by: String(changedBy)})
              .onConflict(['subject_kind', 'subject_id'])
              .merge(['allow_all', 'updated_by']);
          }
          if (allowBefore !== entry.allowAll) {
            await journal({...key, what: 'allow_all', tool_id: null, level_before: allowBefore ? '1' : '0', level_after: entry.allowAll ? '1' : '0'});
          }
          for (const [toolId, level] of Object.entries(entry.tools)) {
            const was = before.get(toolId) ?? 'none';
            if (was === level) continue;
            if (level === 'none') {
              await tx(trx, 'access_rights').where({...key, tool_id: toolId}).del();
            } else {
              await tx(trx, 'access_rights')
                .insert({...key, tool_id: toolId, level, granted_by: String(changedBy)})
                .onConflict(['subject_kind', 'subject_id', 'tool_id'])
                .merge(['level', 'granted_by', 'granted_at']);
            }
            await journal({...key, what: 'tool', tool_id: toolId, level_before: was, level_after: level});
          }
        }
        if (configure) {
          await tx(trx, 'options')
            .insert({option_key: ACCESS_CONFIGURED, option_value: writeJson({by: String(changedBy)})})
            .onConflict('option_key')
            .merge(['option_value']);
          await journal({subject_kind: 'person', subject_id: String(changedBy), what: 'configured', tool_id: null, level_before: null, level_after: null});
        }
        return changes;
      })),

      // The journal of changes, newest first: {total, rows}. Kept for good -
      // the cleanup of the journal by its term leaves it alone (D-114).
      changes: async ({page = 1, perPage = 50} = {}) => {
        const counted = await t('access_changes').count({n: '*'}).first();
        const rows = await t('access_changes').orderBy('id', 'desc').limit(perPage).offset((page - 1) * perPage);
        return {total: Number(counted?.n ?? 0), rows};
      },
    },

    // Drafts of mass operations (stage 5, step 2; Q-048, D-095; tenant/006):
    // the frozen selection between the preview and the confirmation. One
    // active draft per author and tool - a new preview replaces the old one.
    drafts: {
      // A new, building draft for this author and tool, in place of theirs.
      // Its hour runs on the database's clock (D-050). The id.
      start: async ({toolId, actor, field, action, params, selection}) => {
        const insert = () => t('operation_drafts').insert({
          tool_id: toolId,
          actor,
          field,
          action,
          params: writeJson(params),
          selection: writeJson(selection),
          expires_at: knex().raw('NOW(3) + INTERVAL ? SECOND', [DRAFT_LIFE_SECONDS]),
        });
        for (let attempt = 1; ; attempt += 1) {
          // The author's open draft only: a confirmed one holds the selection
          // of an operation in the queue (tenant/007).
          const previous = await t('operation_drafts').where({actor, tool_id: toolId}).whereNull('batch_id').first('id');
          if (previous) await replaceDraft(previous.id);
          try {
            const [id] = await insert();
            return Number(id);
          } catch (error) {
            // Another preview of the same author won the race for the one
            // draft: this one replaces it in turn. Once is enough - a third
            // at the same moment is a loop in the page, not a person.
            if (error?.errno !== 1062 || attempt === 2) throw error;
          }
        }
      },
      // Items of a portion, numbered from `firstSeq` - the order of the preview.
      addItems: async (draftId, firstSeq, items) => {
        const rows = items.map((item, index) => ({
          draft_id: draftId,
          seq: firstSeq + index,
          product_id: item.productId,
          variant_id: item.variantId,
          outcome: item.outcome,
          old_value: item.oldValue === null || item.oldValue === undefined ? null : writeJson(item.oldValue),
          new_value: item.newValue === null || item.newValue === undefined ? null : writeJson(item.newValue),
          reason: item.reason ?? null,
          extension: item.extension ?? null,
          // A rollback's item: the row of the operation it returns (tenant/009).
          source_change_id: item.sourceChangeId ?? null,
        }));
        for (const part of chunk(rows)) await t('operation_draft_items').insert(part);
      },
      // The totals, and the draft is ready. False when it is gone: a newer
      // preview of the same author replaced it meanwhile.
      finish: async (draftId, totals) =>
        (await t('operation_drafts').where({id: draftId, status: 'building'}).update({
          status: 'ready',
          products: totals.products,
          products_changing: totals.productsChanging,
          items: totals.items,
          items_change: totals.change,
          items_same: totals.same,
          items_invalid: totals.invalid,
          reasons: writeJson(totals.reasons ?? {}),
          // Stage 9, step 2b (tenant/021): what the preview noted, by kind.
          notes: writeJson(totals.notes ?? {}),
        })) === 1,
      // The heading, with `expired` decided on the database's clock; null
      // when there is no such draft.
      // products_gone: products of the draft's items gone from the shop - the
      // mirror has no row of them - so a preview can say "10,000 products
      // (24,831 values)" (D-114). A value gone with its product still there,
      // a variant deleted, does not count its product. Asked only when the
      // draft has items that cannot be changed.
      byId: async (id) => {
        const row = await t('operation_drafts')
          .where({id})
          // idle_seconds: since a background build last moved - or, before
          // its first portion, since the draft began - on the database's clock
          // (D-050; D-128, R-258).
          .first('*', knex().raw('`expires_at` <= NOW(3) AS `expired`'),
            knex().raw('TIMESTAMPDIFF(SECOND, COALESCE(`progress_at`, `created_at`), NOW(3)) AS `idle_seconds`'));
        if (!row) return null;
        let productsGone = 0;
        if (Number(row.items_invalid) > 0) {
          const [counted] = await t('operation_draft_items as i')
            .leftJoin('products as p', 'p.id', 'i.product_id')
            .where('i.draft_id', id)
            .andWhere('i.reason', 'gone')
            .whereNull('p.id')
            .countDistinct({n: 'i.product_id'});
          productsGone = Number(counted?.n ?? 0);
        }
        return {
          ...row,
          params: readJson(row.params),
          selection: readJson(row.selection),
          reasons: readJson(row.reasons) ?? {},
          notes: readJson(row.notes) ?? {},
          expired: Boolean(Number(row.expired)),
          idle_seconds: Number(row.idle_seconds ?? 0),
          products_gone: productsGone,
        };
      },
      // A background build (D-128): how far it has got - products done, and
      // M, the job's own count - at the database's clock. False when the draft
      // is no longer building: a newer preview replaced it, or it failed.
      progress: async (draftId, {done, total = undefined}) =>
        (await t('operation_drafts').where({id: draftId, status: 'building'}).update({
          progress_products: done,
          ...(total === undefined ? {} : {progress_total: total}),
          progress_at: knex().raw('NOW(3)'),
        })) === 1,
      // A build that gave up: the draft says why (a code), and is never
      // confirmed (not_ready). False when it was no longer building.
      fail: async (draftId, failure) =>
        (await t('operation_drafts').where({id: draftId, status: 'building'}).update({status: 'failed', failure})) === 1,
      // A build starting again - BullMQ hands a stalled job to another worker
      // (R-258): its items so far go, and it numbers them from 0 once more.
      clearItems: async (draftId) => {
        await t('operation_draft_items').where({draft_id: draftId}).delete();
      },
      // One page of items, of one outcome or all, with the titles the mirror
      // has now: {total, rows}.
      items: async (draftId, {outcome = null, page = 1, perPage = 50} = {}) => {
        const filtered = () => {
          const query = t('operation_draft_items as i').where('i.draft_id', draftId);
          return outcome ? query.andWhere('i.outcome', outcome) : query;
        };
        const counted = await filtered().count({n: '*'}).first();
        const rows = await filtered()
          .leftJoin('products as p', 'p.id', 'i.product_id')
          .leftJoin('variants as v', 'v.id', 'i.variant_id')
          .orderBy('i.seq')
          .limit(perPage)
          .offset((page - 1) * perPage)
          .select('i.seq', 'i.product_id', 'i.variant_id', 'i.outcome', 'i.old_value', 'i.new_value', 'i.reason', 'i.extension',
            'p.title as product_title', 'v.title as variant_title');
        // The draft's field says what its values are.
        const draft = await t('operation_drafts').where({id: draftId}).first('field');
        const field = draft?.field ?? null;
        return {
          total: Number(counted?.n ?? 0),
          rows: rows.map((row) => ({...row, old_value: out(field, readJson(row.old_value)), new_value: out(field, readJson(row.new_value))})),
        };
      },
      remove: (id) => removeDraft(id),
      // Drafts past their hour, and items whose draft a newer preview
      // replaced mid-way: {drafts, items}. The shop's hourly reconciliation
      // calls it (workers/sync.js).
      removeExpired: async () => {
        const expired = await t('operation_drafts').whereRaw('`expires_at` <= NOW(3)').pluck('id');
        let items = 0;
        for (const id of expired) items += await removeDraft(id);
        const orphans = await t('operation_draft_items as i')
          .whereNotExists(function draftGone() {
            this.select(1).from(`${dbName}.operation_drafts as d`).whereRaw('`d`.`id` = `i`.`draft_id`');
          })
          .distinct('i.draft_id')
          .pluck('i.draft_id');
        for (const id of orphans) items += await removeDraftItems(id);
        return {drafts: expired.length, items};
      },
    },

    // A spend as the settlement of its points sees it (stage 7, step 3;
    // settle.js; R-77, R-95) - read here, by the module that addresses the
    // shop's database, before the settlement's own transaction: a spend that
    // is over has its rows final. `written` - the different products it wrote:
    // applied, with the moment Shopify recorded our write (I-106: a value
    // found already in Shopify, nothing sent, costs nothing) - the rule of
    // products_applied (settleBatch). null - no such batch or change.
    // The movements of the shop's points, newest first, a page at a time - the
    // history the owner sees (stage 7, step 5; foundations §3.5). Written by
    // core/db/points.js only, in the transaction of the figures (I-144).
    ledger: {
      page: async ({page = 1, perPage = 50} = {}) => {
        const counted = await t('points_ledger').count({n: '*'}).first();
        const rows = await t('points_ledger').orderBy('id', 'desc').limit(perPage).offset((page - 1) * perPage);
        return {total: Number(counted?.n ?? 0), rows};
      },
    },

    spending: {
      operation: async (batchId) => {
        const batch = await t('batches').where({id: batchId}).first('id', 'kind', 'status', 'products_total', 'actor', 'tool_id');
        if (!batch) return null;
        const [written] = await t('changes')
          .where({batch_id: batchId, status: 'applied'})
          .whereNotNull('remote_applied_at')
          .countDistinct({n: 'product_id'});
        return {
          kind: batch.kind,
          over: OPERATION_OVER.includes(batch.status),
          products: Number(batch.products_total ?? 0),
          written: Number(written?.n ?? 0),
          actor: batch.actor ?? null,
          toolId: batch.tool_id ?? null,
          batchId: Number(batch.id),
        };
      },
      edit: async (changeId) => {
        // The schema of withSchema names the joined table too.
        const change = await t('changes as c')
          .join('batches as b', 'b.id', 'c.batch_id')
          .where('c.id', changeId)
          .first('c.id', 'c.status', 'c.remote_applied_at', 'c.batch_id', 'b.actor', 'b.tool_id');
        if (!change) return null;
        return {
          over: !ACTIVE_CHANGE_STATUSES.includes(change.status),
          products: 1,
          written: change.status === 'applied' && change.remote_applied_at !== null ? 1 : 0,
          actor: change.actor ?? null,
          toolId: change.tool_id ?? null,
          batchId: Number(change.batch_id),
        };
      },
    },

    // Mass operations (stage 5, step 3; D-071 items 3 and 7, D-097, D-098;
    // tenant/007): batches of kind bulk_edit. One runs in the shop at a time,
    // for all its staff; the rest wait in the order of their ids. The queue's
    // decisions are taken one at a time (queueTransaction); the rows are made
    // at the start, a portion of products at a time (startPortion).
    operations: {
      // The author's confirmed draft into the queue: {batchId}. Refused -
      // {refused: reason} - unless the draft is theirs, ready, not expired and
      // not confirmed yet. Not queued - {overlap: {batchId, products}} - when
      // its products meet those of an operation queued or running on the same
      // field: the new one's "was" is from before that one (D-098 item 4).
      //
      // `rollbackOf` - the draft is the rollback of that operation (stage 5,
      // step 6): a batch of ROLLBACK_KIND. Refused unless the operation is a
      // bulk_edit over - {refused: 'not_reversible' | 'not_over'}. Its rows are
      // the values it returns and the ones it leaves alone and says so. An
      // operation holding the queue with its discrepancies has it released
      // here, by the rollback's author and for the rollback (D-101 item 5):
      // {batchId, released}.
      //
      // Points (stage 7, step 3; I-155): a bulk_edit is reserved its price -
      // `cost` a product, the tool's of the registry (by default the core's,
      // coreToolCost), times the products it changes - in this same
      // transaction, a reserve of 0 at a price of 0: the batch and its reserve
      // are made together or not at all. Not enough - {refused:
      // 'not_enough_points', needed, available}, nothing made. A rollback costs
      // nothing and holds no reserve (§3.3). The shop's figures are opened
      // before, in their own transaction (R-83).
      enqueue: async ({draftId, actor, toolId, rollbackOf = null, cost = null}) => {
        const perProduct = rollbackOf === null ? (cost ?? coreToolCost(toolId)) : 0;
        if (rollbackOf === null) await spendingPoints().ensure();
        try {
          return await enqueueOperation({draftId, actor, toolId, rollbackOf, perProduct});
        } catch (error) {
          if (!(error instanceof NotEnoughPointsError)) throw error;
          return {refused: 'not_enough_points', needed: error.needed, available: error.available};
        }
      },

      // What to start, or to go on starting: the running operation while its
      // selection is not all rows yet - a start cut off, its draft still there -
      // else the oldest queued one, now running. {batchId, draftId}; null when
      // nothing is to be started - the running one has its rows, nothing
      // waits, or an operation with discrepancies holds the queue (D-071 item 5).
      claimNext: () => queueTransaction('operations.claim', async (trx) => {
        const [first] = await activeOperations((name) => tx(trx, name));
        if (!first) return null;
        const draftOf = async () => (await tx(trx, 'operation_drafts').where({batch_id: first.id}).first('id'))?.id ?? null;
        if (first.status === 'running') {
          const draftId = await draftOf();
          return draftId === null ? null : {batchId: Number(first.id), draftId: Number(draftId)};
        }
        if (await holdingQueue((name) => tx(trx, name)).first('id')) return null;
        await tx(trx, 'batches')
          .where({id: first.id, status: 'queued'})
          .update({status: 'running', started_at: knex().raw('COALESCE(`started_at`, NOW(3))')});
        const draftId = await draftOf();
        return {batchId: Number(first.id), draftId: draftId === null ? null : Number(draftId)};
      }),

      // The rows of the next products of the selection - up to
      // OPERATION_START_PORTION of them after `afterProductId` - in one
      // transaction, by the rule of the journal, `plan` (D-064, planEdit), as
      // an edit of a cell makes its row: the products locked first, in
      // ascending order, so two operations never wait for each other (D-071
      // item 7); the field's active edits read under lock; a waiting one
      // replaced, one being sent waited behind. The row's old value is what the
      // preview showed, or the base of the edit it replaces. A product or
      // variant gone from the mirror since the preview gets a failed row
      // (GONE). A portion made already - a start cut off after its commit - is
      // not made again. {rows, lastProductId}; lastProductId null when the
      // selection is done.
      //
      // A rollback's rows the same way (D-127; R-164): from its `change` and
      // `same` items - every value the operation wrote - the value before the
      // operation as the new one, by the same rule of the journal: a waiting
      // edit of the cell is replaced, one being sent is waited behind; an edit
      // of the cell made after the row replaces it in turn (D-064).
      startPortion: async ({batchId, draftId, afterProductId, plan}) => {
        const batch = await t('batches').where({id: batchId}).first('kind');
        const outcomes = batch?.kind === ROLLBACK_KIND ? ROLLBACK_ROW_OUTCOMES : ['change'];
        const productIds = (await t('operation_draft_items')
          .where({draft_id: draftId})
          .whereIn('outcome', outcomes)
          .where('product_id', '>', afterProductId)
          .distinct('product_id')
          .orderBy('product_id')
          .limit(OPERATION_START_PORTION)).map((row) => Number(row.product_id));
        if (productIds.length === 0) return {rows: 0, lastProductId: null};
        const {field} = await t('operation_drafts').where({id: draftId}).first('field');
        const items = await t('operation_draft_items')
          .where({draft_id: draftId})
          .whereIn('outcome', outcomes)
          .whereIn('product_id', productIds)
          .orderBy('seq')
          .select('product_id', 'variant_id', 'old_value', 'new_value');

        const rows = await retried('operations.startPortion', () => knex().transaction(async (trx) => {
          if (await tx(trx, 'changes').where({batch_id: batchId}).whereIn('product_id', productIds).first('id')) return 0;

          const present = new Set((await tx(trx, 'products')
            .whereIn('id', productIds)
            .orderBy('id')
            .forUpdate()
            .select('id')).map((row) => Number(row.id)));
          const variantIds = items.filter((item) => item.variant_id !== null).map((item) => Number(item.variant_id));
          const variantOf = new Map();
          for (const part of chunk(variantIds)) {
            for (const row of await tx(trx, 'variants').whereIn('id', part).select('id', 'product_id')) {
              variantOf.set(Number(row.id), Number(row.product_id));
            }
          }

          // The field's active edits of these products and variants, under lock.
          const activeOf = new Map();
          for (const entity of ['product', 'variant']) {
            const ids = items
              .filter((item) => (entity === 'variant') === (item.variant_id !== null))
              .map((item) => Number(item.variant_id ?? item.product_id));
            for (const part of chunk(ids)) {
              const found = await tx(trx, 'changes')
                .where({entity, field})
                .whereIn('entity_id', part)
                .whereIn('status', ACTIVE_CHANGE_STATUSES)
                .orderBy('id')
                .forUpdate()
                .select('*');
              for (const change of found.map(changeRow)) {
                const key = `${change.entity}:${change.entity_id}`;
                activeOf.set(key, [...(activeOf.get(key) ?? []), change]);
              }
            }
          }

          const plain = [];
          const settle = new Set();
          let made = 0;
          for (const item of items) {
            const entity = item.variant_id === null ? 'product' : 'variant';
            const entityId = Number(item.variant_id ?? item.product_id);
            const productId = Number(item.product_id);
            const oldValue = out(field, readJson(item.old_value));
            const newValue = out(field, readJson(item.new_value));
            const row = {batch_id: batchId, entity, entity_id: entityId, product_id: productId, field, new_value: writeJson(newValue)};
            if (!present.has(productId) || (entity === 'variant' && variantOf.get(entityId) !== productId)) {
              plain.push({...row, old_value: writeJson(oldValue), status: 'failed', error: GONE});
              continue;
            }
            const key = `${entity}:${entityId}`;
            const decision = plan(activeOf.get(key) ?? [], {oldValue});
            const planned = {...row, old_value: writeJson(decision.oldValue), after_id: decision.afterId};
            if (decision.replaceId === null) {
              plain.push(planned);
              continue;
            }
            // The rows before it first: the rows keep the order of the selection.
            for (const part of chunk(plain)) await tx(trx, 'changes').insert(part);
            made += plain.length;
            plain.length = 0;
            const [changeId] = await tx(trx, 'changes').insert(planned);
            const closed = await tx(trx, 'changes')
              .where({id: decision.replaceId, status: 'pending'})
              .update({status: 'discarded', replaced_by: changeId});
            // Read as pending a moment ago, under the lock: anything else is a bug.
            if (closed !== 1) throw new Error(`Change ${decision.replaceId} was not pending when replaced`);
            settle.add(activeOf.get(key).find((change) => change.id === decision.replaceId).batch_id);
            made += 1;
          }
          for (const part of chunk(plain)) await tx(trx, 'changes').insert(part);
          made += plain.length;
          for (const replacedBatch of settle) await settleBatch(trx, replacedBatch);
          return made;
        }, {isolationLevel: EDIT_ISOLATION}));
        return {rows, lastProductId: productIds.at(-1)};
      },

      // Where a start goes on from: the last product it made rows for.
      lastStartedProduct: async (batchId) => {
        const row = await t('changes').where({batch_id: batchId}).max({id: 'product_id'}).first();
        return row?.id === null || row?.id === undefined ? 0 : Number(row.id);
      },

      // The start done: the selection is rows, the draft goes, the counters
      // settle. The settled state (settleBatch).
      finishStart: async (batchId) => {
        const draft = await t('operation_drafts').where({batch_id: batchId}).first('id');
        if (draft) await removeDraft(draft.id);
        return settleBatch(null, batchId);
      },

      // A stop asked by `actor` (D-097 item 4). A queued operation leaves the
      // queue at once, cancelled; a running one is marked, and its rows not
      // sent yet are discarded after (discardPending). {status} - what it was
      // before; null when it is not an operation or is over already.
      // `reason` - why the worker stopped it with no person asking: the code of
      // the check of access that refused its author (stage 6, step 3;
      // tenant/013). The first stop's marks stay.
      requestStop: (batchId, actor, {reason = null} = {}) => queueTransaction('operations.stop', async (trx) => {
        const operation = await tx(trx, 'batches').where({id: batchId}).whereIn('kind', OPERATION_KINDS).forUpdate().first('id', 'status', 'stop_requested_at');
        if (!operation || !['queued', 'running'].includes(operation.status)) return null;
        const first = operation.stop_requested_at === null;
        const marks = {
          stop_requested_at: knex().raw('COALESCE(`stop_requested_at`, NOW(3))'),
          stopped_by: knex().raw('COALESCE(`stopped_by`, ?)', [actor]),
          ...(first && reason !== null ? {stop_reason: reason} : {}),
        };
        if (operation.status === 'queued') {
          await tx(trx, 'batches')
            .where({id: batchId})
            .update({...marks, status: 'cancelled', finished_at: knex().raw('COALESCE(`finished_at`, NOW(3))')});
        } else {
          await tx(trx, 'batches').where({id: batchId}).update(marks);
        }
        return {status: operation.status};
      }),

      // The rows of a stopped operation not sent yet: discarded, STOPPED. A
      // row being sent finishes as usual (D-048). The number discarded.
      discardPending: async (batchId) => {
        let discarded = 0;
        for (;;) {
          const n = await t('changes')
            .where({batch_id: batchId, status: 'pending'})
            .limit(STOP_DISCARD_CHUNK)
            .update({status: 'discarded', error: STOPPED});
          discarded += n;
          if (n < STOP_DISCARD_CHUNK) return discarded;
        }
      },

      removeDraftOf: async (batchId) => {
        const draft = await t('operation_drafts').where({batch_id: batchId}).first('id');
        if (draft) await removeDraft(draft.id);
        return Boolean(draft);
      },

      // The rows of an operation that did not get to Shopify, failed with
      // `error`, STOP_DISCARD_CHUNK at a time: a shop that is no longer active
      // (a reinstall must not send them), or a refusal of the check of access -
      // then `sending` rows are left to be settled by reading (D-048). The
      // number failed.
      failOpen: async (batchId, error, {sending = true} = {}) => {
        let failed = 0;
        for (;;) {
          const n = await t('changes')
            .where({batch_id: batchId})
            .whereIn('status', sending ? ACTIVE_CHANGE_STATUSES : ['pending'])
            .limit(STOP_DISCARD_CHUNK)
            .update({status: 'failed', error: String(error)});
          failed += n;
          if (n < STOP_DISCARD_CHUNK) return failed;
        }
      },

      settle: (batchId) => settleBatch(null, batchId),

      // A row of an operation that found another value in Shopify before it
      // was written (D-071 item 5, "before write"): the row to conflict and its
      // discrepancy in one transaction - ours is the value the row expected
      // there, the one the preview showed - with the operation's event. The
      // operation is running, so the queue is held when it ends (settleBatch).
      // False when the row was not active any more. READ COMMITTED and run
      // again after a lock conflict: the event's row is shared with the
      // webhooks' discrepancies of the same operation.
      conflict: (change, remoteValue) => retried('operations.conflict', () => knex().transaction(async (trx) => {
        const moved = await tx(trx, 'changes')
          .where({id: change.id})
          .whereIn('status', ACTIVE_CHANGE_STATUSES)
          .update({status: 'conflict', remote_value_at_conflict: writeJson(remoteValue ?? null)});
        if (moved !== 1) return false;
        await recordDiscrepancy(trx, {
          batchId: change.batch_id,
          changeId: change.id,
          productId: change.product_id,
          variantId: change.entity === 'variant' ? change.entity_id : null,
          field: change.field,
          ourValue: change.old_value,
          theirValue: remoteValue,
          source: 'before_write',
          dedupeKey: `before:${change.id}`,
        });
        return true;
      }, {isolationLevel: EDIT_ISOLATION})),

      // The operations holding the queue (D-071 item 5), oldest first; empty
      // when the queue is free.
      held: async () => (await holdingQueue(t).select('*')).map(operationRow),

      // "Continue the queue" on an operation's row, by `actor`: that
      // operation's hold released, and no other (D-110) - as its rollback
      // releases it. Who and when kept, and why: by this button, no rollback
      // (queue_released_for). The queue goes on once no hold is left
      // (claimNext). 1, or 0 when the operation does not hold the queue.
      releaseHold: (id, actor) => queueTransaction('operations.release', async (trx) => holdingQueue((name) => tx(trx, name))
        .where({id})
        .update({queue_released_at: knex().raw('NOW(3)'), queue_released_by: actor, queue_released_for: null})),

      // The running operation, or null. One at a time in a shop (D-071 item 3).
      running: async () => operationRow(await t('batches')
        .whereIn('kind', OPERATION_KINDS)
        .where({status: 'running'})
        .orderBy('id')
        .first()),

      // The id of the running operation while it has rows to send, or null:
      // what the write sweep keeps a job for (stage 5, step 4).
      runningWithRows: async () => {
        const [rows] = await knex().raw(
          'SELECT `b`.`id` FROM ??.`batches` AS `b` WHERE `b`.`kind` IN (?, ?) AND `b`.`status` = ?'
          + ' AND EXISTS (SELECT 1 FROM ??.`changes` AS `c` WHERE `c`.`batch_id` = `b`.`id` AND `c`.`status` IN (?, ?))'
          + ' ORDER BY `b`.`id` LIMIT 1',
          [dbName, ...OPERATION_KINDS, 'running', dbName, ...ACTIVE_CHANGE_STATUSES]
        );
        return rows[0] ? Number(rows[0].id) : null;
      },

      // The next portion of an operation to write (stage 5, step 4): its open
      // rows - pending, and sending ones an earlier attempt left without a
      // clear answer - of the first `products` products after
      // `afterProductId`, by the product. {productIds, rows}, the rows in the
      // order they were made.
      portion: async (batchId, {afterProductId = 0, products}) => {
        const productIds = (await t('changes')
          .where({batch_id: batchId})
          .whereIn('status', ACTIVE_CHANGE_STATUSES)
          .where('product_id', '>', afterProductId)
          .distinct('product_id')
          .orderBy('product_id')
          .limit(products)).map((row) => Number(row.product_id));
        if (productIds.length === 0) return {productIds, rows: []};
        const rows = [];
        for (const part of chunk(productIds)) {
          rows.push(...(await t('changes')
            .where({batch_id: batchId})
            .whereIn('product_id', part)
            .whereIn('status', ACTIVE_CHANGE_STATUSES)
            .orderBy('id')).map(changeRow));
        }
        rows.sort((a, b) => a.id - b.id);
        return {productIds, rows};
      },

      byId: async (id) => operationRow(await t('batches').where({id}).whereIn('kind', OPERATION_KINDS).first()),

      // What the operation wrote itself, for its rollback's preview (stage 5,
      // step 6): its applied rows stamped with Shopify's moment of our write -
      // not a value Shopify already held with nothing sent (I-106) - of the
      // first `products` products after `afterProductId`. A stopped
      // operation's are the rows written before the stop. {productIds, rows},
      // the rows in the journal's order.
      writtenRows: async (batchId, {afterProductId = 0, products}) => {
        const written = () => t('changes').where({batch_id: batchId, status: 'applied'}).whereNotNull('remote_applied_at');
        const productIds = (await written()
          .where('product_id', '>', afterProductId)
          .distinct('product_id')
          .orderBy('product_id')
          .limit(products)).map((row) => Number(row.product_id));
        if (productIds.length === 0) return {productIds, rows: []};
        const rows = [];
        for (const part of chunk(productIds)) rows.push(...(await written().whereIn('product_id', part).orderBy('id')).map(changeRow));
        rows.sort((a, b) => a.id - b.id);
        return {productIds, rows};
      },
      // The size of a rollback's preview (D-128, R-257): the rows the
      // operation wrote and the products they belong to.
      writtenCount: async (batchId) => {
        const [row] = await t('changes').where({batch_id: batchId, status: 'applied'}).whereNotNull('remote_applied_at')
          .select(knex().raw('COUNT(*) AS `rows`'), knex().raw('COUNT(DISTINCT `product_id`) AS `products`'));
        return {rows: Number(row?.rows ?? 0), products: Number(row?.products ?? 0)};
      },

      // The latest rollback of each of these operations: Map id -> {id,
      // status} - what the history says of one rolled back.
      rollbacksOf: async (batchIds) => {
        const found = new Map();
        if (batchIds.length === 0) return found;
        const rows = await t('batches')
          .where({kind: ROLLBACK_KIND})
          .whereIn('rollback_of', batchIds)
          .orderBy('id')
          .select('id', 'rollback_of', 'status');
        for (const row of rows) found.set(Number(row.rollback_of), {id: Number(row.id), status: row.status});
        return found;
      },

      // Queued and running, the running one first (activeOperations).
      active: async () => (await activeOperations(t)).map(operationRow),

      // The operation over - finished, or stopped - that ended last, after
      // `closedUntil` (DATETIME text) and within `withinHours`, both by the
      // database's clock: the one a person's bar still shows until they close
      // it (D-097 item 7). By when it ended, not by its number (29.09, N3): one
      // taken out of the queue ends before the running one ahead of it, whose
      // number is lower, and the bar showed the queued one's "written 0 of 1"
      // in place of the other's result.
      latestOver: async ({closedUntil = null, withinHours = 24} = {}) => {
        const query = t('batches')
          .whereIn('kind', OPERATION_KINDS)
          .whereIn('status', OPERATION_OVER)
          .where('finished_at', '>=', knex().raw('NOW(3) - INTERVAL ? HOUR', [withinHours]));
        if (closedUntil !== null) query.where('finished_at', '>', closedUntil);
        return operationRow(await query.orderBy('finished_at', 'desc').orderBy('id', 'desc').first());
      },

      // The history, newest first: {total, rows}.
      history: async ({page = 1, perPage = 20} = {}) => {
        const counted = await t('batches').whereIn('kind', OPERATION_KINDS).count({n: '*'}).first();
        const rows = await t('batches')
          .whereIn('kind', OPERATION_KINDS)
          .orderBy('id', 'desc')
          .limit(perPage)
          .offset((page - 1) * perPage);
        return {total: Number(counted?.n ?? 0), rows: rows.map(operationRow)};
      },

      // Its rows by what they came to (operationItemStatus), the products with
      // a row still open, and the products written in the last minute - the
      // pace the time left is counted from - with the seconds that minute
      // really had: the operation's age while it is younger than a minute
      // (29.09, N1: at 26 s old, 260 products over 60 s made "~21 min left"
      // of ~10).
      counts: async (batchId) => {
        const grouped = await t('changes')
          .where({batch_id: batchId})
          .select(
            'status',
            knex().raw('`replaced_by` IS NOT NULL AS `replaced`'),
            knex().raw('`error` <=> ? AS `stopped`', [STOPPED]),
            knex().raw('`error` <=> ? AS `old_later`', [OLD_LATER]),
            knex().raw('`remote_value_at_conflict` IS NOT NULL AS `conflicted`'),
            knex().raw('`error` IS NOT NULL AS `errored`'),
          )
          .count({n: '*'})
          .groupBy('status', 'replaced', 'stopped', 'old_later', 'conflicted', 'errored');
        const values = {total: 0, waiting: 0, applied: 0, conflict: 0, failed: 0, cancelled: 0, replaced: 0};
        for (const group of grouped) {
          let error = null;
          if (Number(group.stopped)) error = STOPPED;
          else if (Number(group.old_later)) error = OLD_LATER;
          else if (Number(group.errored)) error = 'error';
          const status = operationItemStatus({
            status: group.status,
            replaced_by: Number(group.replaced) ? 1 : null,
            error,
            remote_value_at_conflict: Number(group.conflicted) ? 1 : null,
          });
          values[status] += Number(group.n);
          values.total += Number(group.n);
        }
        const open = await t('changes')
          .where({batch_id: batchId})
          .whereIn('status', ACTIVE_CHANGE_STATUSES)
          .countDistinct({n: 'product_id'})
          .first();
        const recent = await t('changes')
          .where({batch_id: batchId, status: 'applied'})
          .where('applied_at', '>=', knex().raw('NOW(3) - INTERVAL 60 SECOND'))
          .countDistinct({n: 'product_id'})
          .first();
        const [[age]] = await knex().raw(
          'SELECT TIMESTAMPDIFF(MICROSECOND, `started_at`, NOW(3)) / 1e6 AS `seconds` FROM ??.`batches` WHERE `id` = ?',
          [dbName, batchId]
        );
        const seconds = age?.seconds === null || age?.seconds === undefined ? 60 : Number(age.seconds);
        return {
          values,
          openProducts: Number(open?.n ?? 0),
          productsLastMinute: Number(recent?.n ?? 0),
          paceSeconds: Math.min(60, Math.max(1, seconds)),
        };
      },

      // One page of its rows, of one status or all, with the titles the mirror
      // has now: {total, rows}.
      items: async (batchId, {status = null, page = 1, perPage = 50} = {}) => {
        const filtered = () => whereItemStatus(t('changes as c').where('c.batch_id', batchId), status);
        const counted = await filtered().count({n: '*'}).first();
        const rows = await filtered()
          .leftJoin('products as p', 'p.id', 'c.product_id')
          .leftJoin('variants as v', function variantOfRow() {
            this.on('v.id', '=', 'c.entity_id').andOn('c.entity', '=', knex().raw('?', ['variant']));
          })
          .orderBy('c.id')
          .limit(perPage)
          .offset((page - 1) * perPage)
          .select('c.id', 'c.product_id', 'c.entity', 'c.entity_id', 'c.field', 'c.status', 'c.old_value', 'c.new_value', 'c.error',
            'c.replaced_by', 'c.remote_value_at_conflict', 'p.title as product_title', 'v.title as variant_title');
        return {
          total: Number(counted?.n ?? 0),
          rows: rows.map((row) => ({
            ...row,
            old_value: out(row.field, readJson(row.old_value)),
            new_value: out(row.field, readJson(row.new_value)),
            remote_value_at_conflict: out(row.field, readJson(row.remote_value_at_conflict)),
            item_status: operationItemStatus(row),
          })),
        };
      },
    },

    // The cleanup of the journal after its term (D-073, D-106 item 1, D-107);
    // core/changes/retention.js decides the order and the pace. Every cutoff
    // is the database's clock (D-050). A deletion is one short statement - a
    // portion - in its own transaction in READ COMMITTED: no gap is locked,
    // and a webhook or a write that meets one of its rows waits for that
    // portion only.
    retention: {
      // Batches over before the cutoff, after `afterId`, oldest first: not
      // purged yet, or purged with rows left - a cleanup cut off after the
      // mark. Not an operation that holds the queue: its report is still to
      // be read. [{id, kind, purged}]
      due: async ({keptDays, afterId = 0, limit}) => {
        const cutoff = () => knex().raw('NOW(3) - INTERVAL ? DAY', [keptDays]);
        const rows = await t('batches as b')
          .whereIn('b.status', OPERATION_OVER)
          // Made before the cutoff, as everything over before it was: the
          // index on (status, created_at) finds them.
          .where('b.created_at', '<', cutoff())
          .where('b.finished_at', '<', cutoff())
          .where('b.id', '>', afterId)
          .where((q) => q.whereNull('b.queue_held_at').orWhereNotNull('b.queue_released_at'))
          .where((q) => q.whereNull('b.purged_at').orWhereExists(
            knex().withSchema(dbName).from('changes as c').whereRaw('`c`.`batch_id` = `b`.`id`').select(knex().raw('1'))
          ))
          .orderBy('b.id')
          .limit(limit)
          .select('b.id', 'b.kind', 'b.purged_at');
        return rows.map((row) => ({id: Number(row.id), kind: row.kind, purged: row.purged_at !== null}));
      },

      // Whether the batch holds the last edit of a field in conflict or
      // failed that nobody resolved: the table shows it over the mirror
      // (I-087), and it must not go in silence (D-071 item 1). A newer edit of
      // the same field, whatever its status, resolved or replaced it.
      unresolved: async (batchId) => {
        const [rows] = await knex().raw(
          'SELECT 1 FROM ??.`changes` AS `c` WHERE `c`.`batch_id` = ? AND `c`.`status` IN (\'conflict\', \'failed\')'
          + ' AND NOT EXISTS (SELECT 1 FROM ??.`changes` AS `n` WHERE `n`.`entity` = `c`.`entity`'
          + ' AND `n`.`entity_id` = `c`.`entity_id` AND `n`.`field` = `c`.`field` AND `n`.`id` > `c`.`id`) LIMIT 1',
          [dbName, batchId, dbName]
        );
        return rows.length > 0;
      },

      // A mass operation or a rollback about to lose its rows: marked first,
      // so the history, the details and the API of the rollback say it cannot
      // be rolled back from the first portion on (D-107). Whether it was
      // marked now.
      markPurged: async (batchId) => Number(await t('batches')
        .where({id: batchId})
        .whereNull('purged_at')
        .update({purged_at: knex().raw('NOW(3)')})) > 0,

      // One portion of a batch's rows of the journal. How many went.
      deleteRows: (batchId, {limit}) => portion(
        'DELETE FROM ??.`changes` WHERE `batch_id` = ? LIMIT ?',
        [dbName, batchId, limit]
      ),

      // An edit of a cell whose rows are gone: its batch goes too.
      deleteBatch: async (batchId) => portion(
        'DELETE FROM ??.`batches` WHERE `id` = ? AND NOT EXISTS (SELECT 1 FROM ??.`changes` WHERE `batch_id` = ?)',
        [dbName, batchId, dbName, batchId]
      ).then((n) => n > 0),

      // One portion of the discrepancies found before the cutoff - not those
      // of an operation that holds the queue. How many went.
      deleteDiscrepancies: ({keptDays, limit}) => portion(
        'DELETE FROM ??.`discrepancies` WHERE `detected_at` < NOW(3) - INTERVAL ? DAY'
        + ' AND `batch_id` NOT IN (SELECT `id` FROM ??.`batches` WHERE `queue_held_at` IS NOT NULL AND `queue_released_at` IS NULL)'
        + ' LIMIT ?',
        [dbName, keptDays, dbName, limit]
      ),

      // One portion of the events last raised before the cutoff, open ones
      // too: an event points to a report that left with the journal (D-107).
      // Not the event of an operation that holds the queue. {removed, open}.
      deleteEvents: ({keptDays, limit}) => knex().transaction(async (trx) => {
        const [rows] = await trx.raw(
          'SELECT `id`, `status` FROM ??.`events` WHERE `updated_at` < NOW(3) - INTERVAL ? DAY'
          + ' AND `dedupe_key` NOT IN (SELECT CONCAT(\'operation:\', `id`, \':discrepancies\') FROM ??.`batches`'
          + ' WHERE `queue_held_at` IS NOT NULL AND `queue_released_at` IS NULL)'
          + ' ORDER BY `id` LIMIT ? FOR UPDATE',
          [dbName, keptDays, dbName, limit]
        );
        if (rows.length === 0) return {removed: 0, open: 0};
        await tx(trx, 'events').whereIn('id', rows.map((row) => row.id)).del();
        return {removed: rows.length, open: rows.filter((row) => row.status === 'open' || row.status === 'snoozed').length};
      }, {isolationLevel: EDIT_ISOLATION}),
    },

    // Values another program changed around a mass operation (D-071 items 5-6;
    // tenant/008). "Before write" come from the write path (operations.conflict);
    // "after write" from the products/update webhook, by the rule in
    // core/operations/discrepancies.js, which reads what it needs here.
    discrepancies: {
      // The operations a webhook may still find a discrepancy of: running, or
      // over within DISCREPANCY_LOOK_MINUTES by the database's clock - only a
      // cut of which ones to look at. The window itself is Shopify's clock,
      // checked against the webhook (lastWrittenAt). [{id, running}]
      watched: async () => (await t('batches')
        .whereIn('kind', OPERATION_KINDS)
        .where((q) => q
          .where('status', 'running')
          .orWhere('finished_at', '>=', knex().raw('NOW(3) - INTERVAL ? MINUTE', [DISCREPANCY_LOOK_MINUTES])))
        .orderBy('id')
        .select('id', 'status')).map((row) => ({id: Number(row.id), running: row.status === 'running'})),

      // What these operations wrote of `productIds` by our own write: their
      // applied rows that carry the moment Shopify recorded it, in the
      // journal's order. One query a chunk of products, by the index on
      // (batch_id, product_id): a webhook asks of one product, a page of the
      // reconciliation or a batch of the full sync of theirs at once (D-104
      // item 4).
      writtenOf: async (batchIds, productIds) => {
        const rows = [];
        if (batchIds.length === 0 || productIds.length === 0) return rows;
        for (const part of chunk(productIds)) {
          const found = await t('changes')
            .whereIn('batch_id', batchIds)
            .whereIn('product_id', part)
            .where({status: 'applied'})
            .whereNotNull('remote_applied_at')
            .orderBy('id');
          rows.push(...found.map(changeRow));
        }
        return rows;
      },

      // The journal's last word on each of `keys` ([{entity, entityId,
      // field}]): Map "entity:id:field" -> {value, writtenAt, open}.
      // - value: of its latest applied row by the journal's order, from any
      //   batch, whether we wrote it or found it there (I-106): a staff member
      //   who took another program's value made it ours (D-071 item 5);
      // - writtenAt: the latest moment Shopify recorded a write of ours (a Date,
      //   Shopify's clock);
      // - open: a row of it still to be sent - a webhook then may be our own
      //   write on its way.
      // Asked by (entity, field), the ids of each in one list: a range of the
      // index on (entity, entity_id, ...). A list of (entity, entity_id, field)
      // tuples of two or more MariaDB answers by reading the whole journal
      // (I-119).
      lastOf: async (keys) => {
        const last = new Map();
        for (const part of chunk(keys)) {
          const groups = new Map();
          for (const key of part) {
            const name = `${key.entity}:${key.field}`;
            if (!groups.has(name)) groups.set(name, {entity: key.entity, field: key.field, ids: []});
            groups.get(name).ids.push(key.entityId);
          }
          const rows = await t('changes')
            .where((q) => {
              for (const group of groups.values()) {
                q.orWhere((w) => w.where({entity: group.entity, field: group.field}).whereIn('entity_id', group.ids));
              }
            })
            .whereIn('status', ['applied', ...ACTIVE_CHANGE_STATUSES])
            .orderBy('id')
            .select('entity', 'entity_id', 'field', 'status', 'new_value', 'remote_applied_at');
          for (const row of rows) {
            const key = `${row.entity}:${Number(row.entity_id)}:${row.field}`;
            const entry = last.get(key) ?? {value: undefined, writtenAt: null, open: false};
            if (row.status === 'applied') {
              entry.value = out(row.field, readJson(row.new_value));
              const at = row.remote_applied_at;
              if (at && (!entry.writtenAt || at.getTime() > entry.writtenAt.getTime())) entry.writtenAt = at;
            } else {
              entry.open = true;
            }
            last.set(key, entry);
          }
        }
        return last;
      },

      // The last moment an operation wrote, on Shopify's clock (a Date): with
      // the margin, the end of its window (D-071 item 5). Null if it wrote
      // nothing.
      lastWrittenAt: async (batchId) => (await t('changes')
        .where({batch_id: batchId, status: 'applied'})
        .max({at: 'remote_applied_at'})
        .first())?.at ?? null,

      // The value another program put there last time, as recorded after the
      // write for the operation's row; undefined when none was. A value that
      // stays comes back in every later webhook of the product, whatever else
      // changed: it is one discrepancy, not one a webhook.
      lastTheirs: async (batchId, changeId) => {
        const row = await t('discrepancies')
          .where({batch_id: batchId, change_id: changeId, source: 'after_write'})
          .orderBy('id', 'desc')
          .first('their_value', 'field');
        return row ? out(row.field, readJson(row.their_value)) : undefined;
      },

      // A discrepancy found after the write by a webhook of a product the
      // operation wrote. `hold` for an operation over: the queue stops, after
      // the one running now if one is (claimNext), never in its middle.
      // `shopifyUpdatedAt`, `writtenAt` - DATETIME text on Shopify's clock.
      // Whether it was new: the webhook delivered again adds nothing.
      recordAfterWrite: ({batchId, change, ourValue, theirValue, writtenAt, shopifyUpdatedAt, hold = false}) =>
        retried('discrepancies.after', () => knex().transaction((trx) => recordDiscrepancy(trx, {
          batchId,
          changeId: change.id,
          productId: change.product_id,
          variantId: change.entity === 'variant' ? change.entity_id : null,
          field: change.field,
          ourValue,
          theirValue,
          source: 'after_write',
          shopifyUpdatedAt,
          writtenAt,
          dedupeKey: `after:${change.id}:${shopifyUpdatedAt}`,
        }, {hold}), {isolationLevel: EDIT_ISOLATION})),

      // Map of batch id -> {values, before, after}.
      countsOf: (batchIds) => discrepancyCounts(t, batchIds),

      // One page of an operation's discrepancies, as found, with the titles and
      // the SKU the mirror has now: {total, rows}.
      ofOperation: async (batchId, {page = 1, perPage = 50} = {}) => {
        const counted = await t('discrepancies').where({batch_id: batchId}).count({n: '*'}).first();
        const rows = await t('discrepancies as d')
          .where('d.batch_id', batchId)
          .leftJoin('products as p', 'p.id', 'd.product_id')
          .leftJoin('variants as v', 'v.id', 'd.variant_id')
          .orderBy('d.id')
          .limit(perPage)
          .offset((page - 1) * perPage)
          .select('d.id', 'd.product_id', 'd.variant_id', 'd.field', 'd.our_value', 'd.their_value', 'd.source',
            'd.detected_at', 'd.shopify_updated_at', 'd.written_at', 'p.title as product_title', 'v.title as variant_title',
            'v.sku as variant_sku');
        return {
          total: Number(counted?.n ?? 0),
          rows: rows.map((row) => ({
            ...row,
            id: Number(row.id),
            product_id: Number(row.product_id),
            variant_id: row.variant_id === null ? null : Number(row.variant_id),
            our_value: out(row.field, readJson(row.our_value)),
            their_value: out(row.field, readJson(row.their_value)),
          })),
        };
      },

      // After-write discrepancies over the last `days` by the database's clock
      // - what the warning before an operation tells (D-071 item 6): how many
      // values, of how many operations, and the minutes between our write and
      // theirs, Shopify's clock on both sides (D-050) - the median and the
      // longest. Null when there were none.
      recent: async ({days = 30} = {}) => {
        const since = knex().raw('NOW(3) - INTERVAL ? DAY', [days]);
        const counted = await t('discrepancies')
          .where({source: 'after_write'})
          .where('detected_at', '>=', since)
          .countDistinct({values: 'change_id', operations: 'batch_id'})
          .first();
        const values = Number(counted?.values ?? 0);
        if (values === 0) return null;
        const seconds = (await t('discrepancies')
          .where({source: 'after_write'})
          .where('detected_at', '>=', since)
          .whereNotNull('written_at')
          .whereNotNull('shopify_updated_at')
          .select(knex().raw('TIMESTAMPDIFF(SECOND, `written_at`, `shopify_updated_at`) AS `s`'))
          .orderBy('s')
          .limit(10_000)).map((row) => Number(row.s));
        const minutes = (s) => Math.max(1, Math.round(s / 60));
        return {
          values,
          operations: Number(counted?.operations ?? 0),
          minutes: seconds.length === 0 ? null : {median: minutes(seconds[Math.floor((seconds.length - 1) / 2)]), longest: minutes(seconds.at(-1))},
        };
      },
    },

    // What tools and the platform tell the shop's staff - the inbox of stage 8
    // (mintwort-platform-foundations, §5; tenant/008). Made by their producers:
    // the first is an operation's discrepancies (recordDiscrepancy).
    // The catalogue's checks (stage 8, step 3) over the mirror, never Shopify:
    // the products not archived - unlisted ones count. Each check: how many,
    // and the first `sample` by id - {id, title}. Descriptions: only the
    // products whose description is known (has_description), and how many
    // those are of all.
    checks: {
      catalog: async ({sample = CATALOG_CHECK_SAMPLE} = {}) => {
        const live = () => t('products').whereNot('status', 'ARCHIVED');
        const found = async (narrow) => {
          const {n} = await narrow(live()).count({n: '*'}).first();
          const count = Number(n);
          const rows = count > 0 ? await narrow(live()).orderBy('id').limit(sample).select('id', 'title') : [];
          return {count, products: rows.map((row) => ({id: String(row.id), title: row.title}))};
        };
        const noImage = await found((q) => q.where((w) => w.whereNull('image_url').orWhere('image_url', '')));
        const zeroPrice = await found((q) => q.whereExists(
          t('variants').select(knex().raw('1')).whereRaw('`variants`.`product_id` = `products`.`id`').where('price', 0)
        ));
        const noDescription = await found((q) => q.where('has_description', 0));
        const {total, checked} = await live().first(knex().raw('COUNT(*) AS `total`'), knex().raw('COUNT(`has_description`) AS `checked`'));
        return {noImage, zeroPrice, noDescription: {...noDescription, checked: Number(checked), total: Number(total)}};
      },
    },

    events: {
      // Any producer's way in (raiseEvent): {source, type, severity, key,
      // reactions, data, reopen}.
      raise: (event) => raiseEvent(null, event),
      // The open and snoozed events of `types` whose key is not in `keep`,
      // closed by themselves (resolved, system): what their producer no
      // longer speaks of - the lab's notice of a day moved, of a tool whose
      // stage changed or whose extension went (stage 8, step 4; R-158). A
      // person's close stays theirs. How many.
      resolveStale: async ({types, keep}) => {
        const stale = t('events').whereIn('type', types).whereIn('status', ['open', 'snoozed']);
        if (keep.length > 0) stale.whereNotIn('dedupe_key', keep);
        return stale.update({status: 'resolved', resolved_at: knex().raw('NOW(3)'), resolved_by: 'system', snoozed_until: null});
      },
      byKey: async (key) => eventRow(await t('events').where({dedupe_key: key}).first()),
      byId: async (id) => eventRow(await t('events').where({id}).first()),
      // The inbox (stage 8, step 1): one of EVENT_VIEWS, newest notice first,
      // a page at a time. `sources` - the sources the person may see (R-153:
      // in the query, so the pages and the count are theirs); null - all.
      // {total, rows}.
      list: async ({view, sources = null, page = 1, perPage = 50}) => {
        const query = () => eventView(t('events'), view, sources);
        const counted = await query().count({n: '*'}).first();
        const rows = await query().orderBy('updated_at', 'desc').orderBy('id', 'desc').limit(perPage).offset((page - 1) * perPage);
        return {total: Number(counted?.n ?? 0), rows: rows.map(eventRow)};
      },
      // How many are open - snoozed ones whose time is up too.
      count: async ({sources = null} = {}) => {
        const counted = await eventView(t('events'), 'open', sources).count({n: '*'}).first();
        return Number(counted?.n ?? 0);
      },
      // A person's reaction, under the event's lock: only one it offers, only
      // to an open or snoozed one. Dismiss closes it; snooze hides it for
      // `days` by the database's clock. The count it showed is kept as the
      // mark "when more" is counted from (R-152 a). {event} or {error}.
      react: (id, {reaction, by, days = null}) => knex().transaction(async (trx) => {
        const row = await tx(trx, 'events').where({id}).forUpdate().first();
        if (!row) return {error: 'not_found'};
        if (!readJson(row.reactions).includes(reaction)) return {error: 'reaction_not_offered'};
        if (row.status !== 'open' && row.status !== 'snoozed') return {error: 'not_open'};
        const count = Number(readJson(row.data)?.count);
        const reacted = Number.isInteger(count) ? count : null;
        const now = knex().raw('NOW(3)');
        if (reaction === 'dismiss') {
          await tx(trx, 'events').where({id}).update({status: 'dismissed', resolved_at: now, resolved_by: by === null ? null : String(by), snoozed_until: null, reacted_count: reacted});
        } else if (reaction === 'snooze') {
          if (!EVENT_SNOOZE_DAYS.includes(days)) return {error: 'invalid_days'};
          await tx(trx, 'events').where({id}).update({status: 'snoozed', snoozed_until: knex().raw('NOW(3) + INTERVAL ? DAY', [days]), reacted_count: reacted});
        } else {
          // apply and delegate come with the tools that carry them out (§5).
          return {error: 'reaction_not_built'};
        }
        return {event: eventRow(await tx(trx, 'events').where({id}).first())};
      }, {isolationLevel: EDIT_ISOLATION}),
    },

    schemaVersions: () => t('schema_versions').select('component', 'version', 'applied_at'),

    // Escape hatch for the migration runner and diagnostics. Anything that
    // reaches for this instead of a repository above should probably get a
    // repository above.
    raw: t,
  };
}

// Builds the context every handler works with (ARCHITECTURE, section 6).
//
// `shop` must already be a verified row from sbe_core. In the web process it
// comes from the session-token middleware; in the worker, from the job payload
// resolved against sbe_core.
// `testSubject` - the request is the test subject of development, not a
// person (D-117 item 2; session.js decides, core/access/check.js reads it).
export function createTenantContext(config, shop, {userId = null, testSubject = false, log} = {}) {
  if (!shop || !shop.id) {
    throw new ShopNotReadyError('Cannot build a context without a shop row', null);
  }
  if (!shop.db_name) {
    throw new ShopNotReadyError(
      `Shop ${shop.shop_domain} has no database yet; provisioning has not finished`,
      shop.id
    );
  }

  const baseLog = log ?? getLogger(config);
  const shopLog = baseLog.child({shopId: shop.id});

  return Object.freeze({
    shop: Object.freeze({
      id: shop.id,
      domain: shop.shop_domain,
      status: shop.status,
      authState: shop.auth_state,
      plan: shop.plan ?? null,
      // The shop's currency (D-060), null until Shopify has been asked.
      currency: shop.currency ?? null,
      // N of gid://shopify/Shop/N (stage 7, step 4b): the Partner API asks
      // about the shop by it. Null until Shopify has been asked.
      shopifyShopId: shop.shopify_shop_id === null || shop.shopify_shop_id === undefined ? null : String(shop.shopify_shop_id),
    }),
    userId,
    testSubject: Boolean(testSubject),
    dbName: shop.db_name,
    repo: createRepositories(config, shop.db_name, {log: shopLog, currency: shop.currency ?? null, shop}),
    // Plans and points (stage 7): the primitives bound to this same row of
    // shops - the figures in sbe_core and the history in dbName together, never
    // of two shops (I-144).
    points: pointsOf(config, shop),
    log: shopLog,
  });
}

export {createRepositories};
