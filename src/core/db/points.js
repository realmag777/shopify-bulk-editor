// Plans and points in the database (stage 7, step 1): the copy of a shop's
// subscription and its figures in sbe_core, the history of the figures in the
// shop's database (D-090 item8: figures without people centrally; people with
// the shop, erased by shop/redact).
//
// The one place where a transaction writes both sbe_core and a shop's
// database (I-144, ARCHITECTURE §5): they are two schemas of the same server,
// reached through the one pool `default`, so InnoDB commits the figures and
// their line of history together or not at all. Every primitive takes the
// shop's row of sbe_core.shops whole - never an id and a database name apart -
// and checks it again inside the transaction, under a shared lock: the same
// db_name, the same generation of that database (revived_count - the name is
// the same for the old database and the new one, provision.js), not redacted,
// on the server `default`.
//
// Locks are always taken in one order: shops, shop_points, point_reserves /
// point_cycles / shop_plan_trials, then the shop's points_ledger (R-31). The
// lock of the shop's row of shop_points (FOR UPDATE) is what makes two spends
// at once - a person's and an agent's - queue, the second seeing what the
// first left (foundations §3.4). Every write of a shop's reserves, cycles and
// trials is made under that lock, here and nowhere else.
//
// READ COMMITTED, and run again after a lock conflict (R-39, I-149), as the
// edit of tenant.js is (I-092, D-072). Under the server's REPEATABLE READ a
// locking read of a reserve's key that is not there yet locks the gap of the
// unique index where it would be, and the first reserves of two different
// shops whose keys fall into one gap each wait for the other's insert: a
// deadlock between shops that share nothing. And with innodb_snapshot_isolation
// (MariaDB 11.6.2 on) such a transaction must not read, under a lock, a row
// changed after its snapshot (ER_CHECKREAD) - it held only while every read
// before the first lock was itself a locking one. READ COMMITTED takes no gap
// locks and keeps no snapshot: each statement reads what is committed, and
// since every writer of a shop's figures waits on its row of shop_points, the
// plain reads made after that lock - the sums of the open reserves, the
// cycles - see what the writer before left. A conflict that still comes
// (1213, 1020) rolls the whole transaction back; nothing here acts outside
// the database, so it is run again from the start (retry.js).
//
// The model of a reserve (I-143): a reserve moves points from `balance` to
// `reserved`; what may be spent is balance + overdraft_allowed. A cut or a new
// cycle sets the balance only, so a running operation lives on within its
// reserve and nothing goes below zero (D-124 item2). A reserve remembers the
// cycle and the Free month it was made in. What it spent counts towards that
// month, and towards its cycle while it is current; what is left of it comes
// back within its own cycle, and otherwise as it would have had it settled
// just before the shop's cycle changed - so the outcome never depends on
// which came first (R-38, R-43): on Free after a plan, up to the month's
// ceiling (I-148); on a trial's piece, against what the piece remembers of
// the cycle it left (I-153); after any other change, nothing - it lapses
// (§3.1), a line of its own. A reserve that outlived two changes of cycle
// is held to the same rules against the cycle it finds and never brings the
// balance above what that cycle gives: on Free the month's ceiling, on a
// trial's piece the larger of the balance it began with and the trial's
// remaining (I-153).
//
// The switches of config/business.json offer only the variants that are
// built (the Director's C-3, I-152): what the Free month has spent is every
// spend since it began, on any plan; a later piece of a trial gets what is
// left of the trial.
//
// Clocks (D-050): the copy's trial_ends_at, cycle_start_at and cycle_end_at,
// and paid_cycle_start, are Shopify's and are compared only with each other;
// everything this module stamps itself is NOW(3), the database's.

import {getPool} from './pool.js';
import {readJson, writeJson} from './json.js';
import {withTransactionRetry} from './retry.js';
import {getLogger} from '../log.js';
import {PLAN_HANDLE, getBusinessConfig, planOf} from '../points/business.js';

const DEFAULT_HOST = 'default';

export const POINTS_ISOLATION = 'read committed';
export const RESERVE_KINDS = Object.freeze(['operation', 'edit']);
export const CYCLE_KINDS = Object.freeze(['free', 'trial', 'paid']);
// `frozen` is not a status of the copy any more (step 4c; R-108): a direct
// answer has none - the feed's freeze is a mark of its own (shop_plans.frozen).
// The column's ENUM keeps the value until it is dropped, code first (D-116).
export const PLAN_STATUSES = Object.freeze(['none', 'trial', 'active']);
export const PLAN_CHECKED_VIA = Object.freeze(['return', 'open', 'daily', 'feed', 'confirm', 'edit', 'uninstall', 'accrual', 'install']);
// How a paid cycle meets the balance (accrueCycle):
//   reset  - a new cycle: the balance becomes its points (set, never added:
//            points do not carry over, §3.1), nothing of it spent yet;
//   top_up - a plan up within the same cycle (D-124 item2): the balance is
//            raised to the new plan's points less what this cycle has spent
//            and still holds, never lowered; the shop's cycle stays the same;
//   join   - the first paid cycle after a trial that is one cycle with it
//            (Q-066, trial.own_cycle = false): the cycle's key moves on, the
//            balance, what it spent and its open reserves go with it;
//            credited 0.
export const ACCRUAL_MODES = Object.freeze(['reset', 'top_up', 'join']);
// Entering Free (Q-068, Q-069): the balance cut to the month's ceiling, or the
// Free points afresh after a paid cycle that ended.
export const FREE_ENTRIES = Object.freeze(['cut', 'fresh']);

// The piece of Free a shop enters on leaving a plan (I-148): the Free month,
// the rule, and the cycle left - so that a reserve of that cycle is known
// for one, and one of an earlier piece of Free in the same month is not taken
// for this piece's own.
export const freePieceKey = (index, rule, left) => `free:${index}:${rule}:${left}`;

// A piece of a plan's trial (I-145, I-153): its trialEndsAt and its number
// among the pieces of that trial - a trial resumed with the same trialEndsAt
// after a cancel is a piece of its own, never the old one again.
export const trialPieceKey = (handle, trialEndsAt, number) => `trial:${handle}:${trialEndsAt.toISOString()}:${number}`;

// Nothing carried over from the cycle left (I-153).
const CARRY_NONE = Object.freeze({
  carry_key: null, carry_balance: null, carry_points: null, carry_reserve_id: null,
  carry_free_index: null, carry_free_allotted: null, carry_free_spent: null,
});

export class PointsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PointsError';
    this.code = code;
  }
}

const NOW = Symbol('NOW(3)');
const pool = (config) => getPool(config, DEFAULT_HOST);
const core = (q, config, name) => q.withSchema(config.db.coreName).table(name);

// How many transactions of this module the server has rolled back for a lock
// and this process has run again - for the log and the tests (R-46): under
// READ COMMITTED two shops never meet, so the count stays 0 there.
let retried = 0;
export const pointsRetries = () => retried;

// One transaction of this module: READ COMMITTED, run again after a lock
// conflict (see the head of the file), said in the log as tenant.js says it.
const inTransaction = (config, work) =>
  withTransactionRetry(() => pool(config).transaction(work, {isolationLevel: POINTS_ISOLATION}), {
    onRetry: ({attempt, error}) => {
      retried += 1;
      getLogger(config).debug('Points transaction run again after a lock conflict', {attempt, errno: error.errno});
    },
  });

function whole(value, name, {min = 0} = {}) {
  if (!Number.isInteger(value) || value < min) throw new PointsError('bad_number', `${name} must be a whole number of at least ${min}, not ${value}`);
  return value;
}

function oneOf(value, name, allowed) {
  if (!allowed.includes(value)) throw new PointsError('bad_value', `${name} must be one of ${allowed.join(', ')}, not ${value}`);
  return value;
}

// A plan's handle, or none: refused with a code here rather than by the
// column with an error (R-37).
function planHandle(value, name, {required = false} = {}) {
  if ((value === null || value === undefined) && !required) return null;
  if (typeof value !== 'string' || !PLAN_HANDLE.test(value)) throw new PointsError('bad_handle', `${name} is not a plan handle`);
  return value;
}

// Who moved the figures, as the history keeps it. The test subject of
// development is a person there (D-117 item2).
function who(subject) {
  if (!subject || subject.kind === 'system') return ['system', null];
  if (subject.kind === 'person' || subject.kind === 'test') return ['person', String(subject.id)];
  if (subject.kind === 'agent') return ['agent', String(subject.id)];
  throw new PointsError('bad_subject', `Unknown subject kind "${subject.kind}"`);
}

// INSERT IGNORE of one row; how many went in - 0 when the key was there.
async function insertIgnore(trx, schema, table, row) {
  const columns = Object.keys(row);
  const placeholders = columns.map((name) => (row[name] === NOW ? 'NOW(3)' : '?'));
  const values = columns.filter((name) => row[name] !== NOW).map((name) => row[name]);
  const [result] = await trx.raw(
    `INSERT IGNORE INTO ??.?? (${columns.map(() => '??').join(', ')}) VALUES (${placeholders.join(', ')})`,
    [schema, table, ...columns, ...values]
  );
  return Number(result?.affectedRows ?? 0);
}

// The shop's row read again inside the transaction, under a shared lock, and
// held against the one the caller gave (R-25, R-31): the figures of one shop -
// or of one generation of its database - and the history of another must
// never meet. `states` - the states the primitive works in: a spend begins
// only in an active shop; it settles in an uninstalled one too. `exclusive` -
// the row locked for update: the opening of a shop's figures, which has no
// row of shop_points yet to queue on (R-46).
async function sameShop(trx, config, shop, {states = ['active'], exclusive = false} = {}) {
  if ((shop?.db_host_key ?? DEFAULT_HOST) !== DEFAULT_HOST) {
    throw new PointsError('other_server', `Points need the shop's database on the server of sbe_core; shop ${shop?.id} is on "${shop?.db_host_key}"`);
  }
  const query = core(trx, config, 'shops').where({id: shop?.id});
  const row = await (exclusive ? query.forUpdate() : query.forShare())
    .first('id', 'db_name', 'db_host_key', 'status', 'revived_count');
  if (!row || !row.db_name || row.db_name !== shop.db_name || row.revived_count !== shop.revived_count || row.status === 'redacted') {
    throw new PointsError('shop_mismatch', `Shop ${shop?.id} is not the shop of database "${shop?.db_name}" in that generation now`);
  }
  if ((row.db_host_key ?? DEFAULT_HOST) !== DEFAULT_HOST) throw new PointsError('other_server', `Shop ${row.id} is on "${row.db_host_key}" now`);
  if (!states.includes(row.status)) throw new PointsError('shop_not_active', `Shop ${row.id} is ${row.status}`);
  return row;
}

async function locked(trx, config, shopId) {
  const row = await core(trx, config, 'shop_points').where({shop_id: shopId}).forUpdate().first();
  if (!row) throw new PointsError('no_points', `Shop ${shopId} has no points yet`);
  return row;
}

// What the open reserves matching `where` hold. `cycles` - a subquery of
// cycle keys the reserves must be of.
// `upTo` - only reserves made no later than this one (I-153: those of the
// picture a trial's piece remembers).
async function held(trx, config, shopId, where = {}, {except = null, cycles = null, upTo = null} = {}) {
  const query = core(trx, config, 'point_reserves').where({shop_id: shopId, ...where}).whereNull('settled_at');
  if (except !== null) query.whereNot({id: except});
  if (cycles !== null) query.whereIn('cycle_key', cycles);
  if (upTo !== null) query.where('id', '<=', upTo);
  const row = await query.sum({sum: 'points'}).first();
  return Number(row?.sum ?? 0);
}

// The keys of a plan's trial over all its pieces - by the handle of its rows
// of point_cycles, not by a pattern of the key (R-41).
const trialKeys = (trx, config, shopId, handle) =>
  core(trx, config, 'point_cycles').where({shop_id: shopId, cycle_kind: 'trial', handle}).select('cycle_key');

// The plan whose trial the shop's cycle continues: a piece of that trial, or
// the paid cycle that joined it (Q-066, join) - and a top-up of that cycle,
// which keeps its key. Otherwise null.
async function continuedTrial(trx, config, was) {
  if (was.cycle_kind === 'trial') return was.cycle_handle;
  if (was.cycle_kind !== 'paid') return null;
  const own = await core(trx, config, 'point_cycles').where({shop_id: was.shop_id, cycle_key: was.cycle_key}).first('joined_with');
  if (!own?.joined_with) return null;
  const piece = await core(trx, config, 'point_cycles').where({shop_id: was.shop_id, cycle_key: own.joined_with}).first('cycle_kind', 'handle');
  return piece?.cycle_kind === 'trial' ? piece.handle : null;
}

// One line of history inside the same `trx`: how the two figures moved, and
// what they became.
async function line(trx, shop, after, {kind, balanceDelta = 0, reservedDelta = 0, toolId = null, batchId = null, changeId = null, subject = null, note = null}) {
  const [subjectKind, subjectId] = who(subject);
  await trx.raw(
    'INSERT INTO ??.`points_ledger` (`kind`, `balance_delta`, `reserved_delta`, `balance_after`, `reserved_after`, `cycle_key`,' +
    ' `tool_id`, `batch_id`, `change_id`, `subject_kind`, `subject_id`, `note`, `created_at`)' +
    ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))',
    [shop.db_name, kind, balanceDelta, reservedDelta, after.balance, after.reserved, after.cycle_key,
      toolId, batchId, changeId, subjectKind, subjectId, note === null ? null : String(note).slice(0, 255)]
  );
}

const reread = (trx, config, shopId) => core(trx, config, 'shop_points').where({shop_id: shopId}).first();

// What a reserve not of the current cycle brings back on Free (R-35, R-38,
// I-148): `free` - a piece of Free as the shop is on it now, or as a trial's
// piece remembers the one it left (I-153): {key, index, allotted, spent,
// balance}. Only a reserve of the same Free month, or of the cycle the shop
// left for this piece by a cut, and only up to the month's ceiling -
// allotted, less what the month has spent with this spend, what its other
// reserves hold, and the balance. The order of events does not change the
// outcome: the cut left balance + held within the ceiling, and a movement by
// hand on Free moves the ceiling with the balance (movePointsByHand), so what
// is moved by hand is neither taken back here nor given back.
function freeBack(free, reserve, charged, othersHeld) {
  const sameMonth = reserve.free_cycle_index === free.index;
  if (!sameMonth && free.key !== freePieceKey(free.index, 'cut', reserve.cycle_key)) return 0;
  const left = reserve.points - charged;
  return Math.max(0, Math.min(left, free.allotted - free.spent - (sameMonth ? charged : 0) - othersHeld - free.balance));
}

// A reserve settled against the shop's figures as they are now - `was`, its
// row of shop_points, locked - having spent `charged` (I-143, I-148, I-153).
// What comes back:
//   - in the reserve's own cycle, all that is left;
//   - on Free, freeBack;
//   - on a trial's piece (and on the cycle it joins, or tops up) for a
//     reserve made before the piece began: first settled against the picture
//     the piece keeps of the cycle it left - all that is left for a reserve of
//     that cycle, freeBack against the Free piece it was, otherwise nothing:
//     ΔB; and if the reserve is of this plan's trial, the trial's remaining
//     grows by what is left: ΔT. Then the piece's max again:
//     max(B* + ΔB, T* + ΔT) − max(B*, T*) - exactly what settling it before the
//     piece would have given;
//   - otherwise nothing: it lapses with its cycle (§3.1).
// What it spent counts towards its cycle while it is current, towards the
// Free month it was made in (and towards the piece of Free that month
// shows), and on a trial towards the plan's trial (I-145). A reserve open
// when Free began afresh has no Free month (NULL): never the same month.
// Closes the reserve. {back, lapsed}.
async function settlement(trx, config, was, reserve, charged) {
  const left = reserve.points - charged;
  const sameCycle = reserve.cycle_key === was.cycle_key;
  const sameMonth = reserve.free_cycle_index === was.free_cycle_index;
  const cycle = await core(trx, config, 'point_cycles').where({shop_id: was.shop_id, cycle_key: reserve.cycle_key}).first('cycle_kind', 'handle');
  // A reserve of an earlier piece of the trial the shop's cycle continues
  // (a later piece of it, or the paid cycle that joined it): its spend is
  // this cycle's, as the trial's are (R-48).
  const continued = !sameCycle && cycle?.cycle_kind === 'trial' && cycle.handle === await continuedTrial(trx, config, was);
  const change = {};
  let back = 0;
  if (sameCycle) {
    back = left;
  } else if (was.cycle_kind === 'free') {
    const othersHeld = await held(trx, config, was.shop_id, {free_cycle_index: was.free_cycle_index}, {except: reserve.id});
    back = freeBack({key: was.cycle_key, index: was.free_cycle_index, allotted: was.cycle_allotted, spent: was.free_cycle_spent, balance: was.balance},
      reserve, charged, othersHeld);
  } else if (was.carry_key !== null) {
    // Made before the piece began: a reserve made since is of the piece, or
    // went with it into the cycle it joined, or of a cycle that set its own
    // picture - never here.
    let gained = 0;
    if (reserve.cycle_key === was.carry_key) {
      gained = left;
    } else if (was.carry_free_index !== null) {
      const othersHeld = await held(trx, config, was.shop_id, {free_cycle_index: was.carry_free_index}, {except: reserve.id, upTo: was.carry_reserve_id});
      gained = freeBack({key: was.carry_key, index: was.carry_free_index, allotted: was.carry_free_allotted, spent: was.carry_free_spent, balance: was.carry_balance},
        reserve, charged, othersHeld);
    }
    // T* is what is left of the trial before the floor at 0 (R-50): the
    // piece's points are max(0, T*), and what a reserve leaves raises them
    // only past what the trial had overspent.
    const grown = continued ? left : 0;
    const before = Math.max(was.carry_balance, Math.max(0, was.carry_points));
    back = Math.max(was.carry_balance + gained, Math.max(0, was.carry_points + grown)) - before;
    Object.assign(change, {carry_balance: was.carry_balance + gained, carry_points: was.carry_points + grown});
    if (was.carry_free_index !== null && reserve.free_cycle_index === was.carry_free_index) change.carry_free_spent = was.carry_free_spent + charged;
  }
  Object.assign(change, {
    reserved: trx.raw('`reserved` - ?', [reserve.points]),
    balance: trx.raw('`balance` + ?', [back]),
    spent_in_cycle: trx.raw('`spent_in_cycle` + ?', [sameCycle || continued || (was.cycle_kind === 'free' && sameMonth) ? charged : 0]),
    free_cycle_spent: trx.raw('`free_cycle_spent` + ?', [sameMonth ? charged : 0]),
  });
  await core(trx, config, 'shop_points').where({shop_id: was.shop_id}).update(change);
  if (charged > 0 && cycle?.cycle_kind === 'trial') {
    await core(trx, config, 'shop_plan_trials').where({shop_id: was.shop_id, handle: cycle.handle}).increment('points_spent', charged);
  }
  await core(trx, config, 'point_reserves').where({id: reserve.id}).update({settled_at: trx.raw('NOW(3)'), spent: charged});
  return {back, lapsed: left - back};
}

// ─── the copy of the subscription ─────────────────────────────────────────────

export async function readShopPlan(config, shopId) {
  return (await core(pool(config), config, 'shop_plans').where({shop_id: shopId}).first()) ?? null;
}

// The moment a check of the subscription is sent (R-56 a): the database's
// NOW(3), taken before the request. Answers are ordered by it, never by when
// they come back: an answer to an earlier request that comes late must not
// overwrite a later one's copy.
export async function requestMoment(config) {
  const [[row]] = await pool(config).raw('SELECT NOW(3) AS `now`');
  if (!(row?.now instanceof Date)) throw new PointsError('bad_date', 'NOW(3) came back as text, not a DATETIME');
  return row.now;
}

// What the Partner API answered becomes the copy (D-125: only its answer
// does) - unless a later request's answer already has (R-56 a, R-112).
// `requestedAt` - requestMoment() of the request this answer is to; it becomes
// checked_at: when the request that gave the copy was sent. No row yet - an
// INSERT IGNORE, so two first answers at once never meet on the key; a row - an
// UPDATE only where its checked_at is earlier. {applied, plan}: applied false -
// the answer is older than the copy and changes nothing, and nothing may
// follow from it (R-104).
export async function saveShopPlan(config, shopId, copy, options) {
  return inTransaction(config, (trx) => savePlanWithin(trx, config, shopId, copy, options));
}

export async function savePlanWithin(trx, config, shopId, copy, {via, requestedAt}) {
  oneOf(via, 'via', PLAN_CHECKED_VIA);
  oneOf(copy.status, 'status', PLAN_STATUSES);
  if (!(requestedAt instanceof Date)) throw new PointsError('bad_date', 'requestedAt must be the moment the request was sent (requestMoment)');
  // Checked here, not left to the column (R-125): the first copy goes in by
  // INSERT IGNORE, which turns every error into a warning - a value too long
  // would be cut short without a word. AppPricingInterval: ANNUAL,
  // EVERY_30_DAYS (S-90); a value Shopify adds later passes as a code.
  const period = copy.billingPeriod ?? null;
  if (period !== null && (typeof period !== 'string' || !/^[A-Z0-9_]{1,32}$/.test(period))) {
    throw new PointsError('bad_billing_period', 'billingPeriod is not a code of AppPricingInterval');
  }
  for (const name of ['trialEndsAt', 'cycleStartAt', 'cycleEndAt']) {
    if (copy[name] !== null && copy[name] !== undefined && !(copy[name] instanceof Date && !Number.isNaN(copy[name].getTime()))) {
      throw new PointsError('bad_date', `${name} must be a date`);
    }
  }
  const row = {
    handle: planHandle(copy.handle, 'handle'),
    status: copy.status,
    billing_period: period,
    trial_ends_at: copy.trialEndsAt ?? null,
    cycle_start_at: copy.cycleStartAt ?? null,
    cycle_end_at: copy.cycleEndAt ?? null,
    pending_handle: planHandle(copy.pendingHandle, 'pendingHandle'),
    cancel_at_end_of_cycle: copy.cancelAtEndOfCycle ? 1 : 0,
    checked_at: requestedAt,
    checked_via: via,
    failed_at: null,
    failure: null,
  };
  const inserted = await insertIgnore(trx, config.db.coreName, 'shop_plans', {shop_id: shopId, ...row});
  const applied = inserted > 0
    || (await core(trx, config, 'shop_plans').where({shop_id: shopId}).where('checked_at', '<', requestedAt).update(row)) > 0;
  return {applied, plan: await core(trx, config, 'shop_plans').where({shop_id: shopId}).first()};
}

// Whether the copy is older than `minutes` by the database's clock - or there
// is none (D-124 item3: opening the app asks again when it is). checked_at and
// NOW(3) are both ours (D-050).
export async function planCopyStale(config, shopId, minutes) {
  whole(minutes, 'minutes', {min: 1});
  const fresh = await core(pool(config), config, 'shop_plans').where({shop_id: shopId})
    .where('checked_at', '>=', pool(config).raw('NOW(3) - INTERVAL ? MINUTE', [minutes])).first('shop_id');
  return !fresh;
}

// A check that failed: the copy stays as it was - the last known plan holds
// (D-090 item2) - and only the failure is noted, as a code: never a body or a
// header, which carry the Partner API's token. In the same order as the
// answers (R-112): a request older than the copy fails nothing - the copy is
// a later request's, and it did not fail. One UPDATE, no other lock.
export async function noteShopPlanFailure(config, shopId, code, {requestedAt}) {
  if (!/^[a-z0-9_]{1,64}$/.test(String(code))) throw new PointsError('bad_failure', 'A failure is noted as a code - lower-case letters, digits and "_"');
  if (!(requestedAt instanceof Date)) throw new PointsError('bad_date', 'requestedAt must be the moment the request was sent (requestMoment)');
  const db = pool(config);
  return core(db, config, 'shop_plans').where({shop_id: shopId}).where('checked_at', '<', requestedAt)
    .update({failed_at: db.raw('NOW(3)'), failure: code});
}

// "Tried this plan" (§3.6) - a fact, never a ban. true the first time.
export async function notePlanTried(config, shopId, handle) {
  planHandle(handle, 'handle', {required: true});
  return (await insertIgnore(pool(config), config.db.coreName, 'shop_plan_trials', {shop_id: shopId, handle, first_seen_at: NOW})) > 0;
}

// The trial's points on a plan over all its pieces (I-145).
export async function readPlanTrial(config, shopId, handle) {
  return (await core(pool(config), config, 'shop_plan_trials').where({shop_id: shopId, handle}).first()) ?? null;
}

// ─── the feed of the Partner API's events (Q-065) ─────────────────────────────

const FEED_ROW = 1;

// Where the reading of the feed stands, for the whole app: the newest
// occurredAt read (Shopify's clock) and the ids of the events at that instant.
export async function readFeedCursor(config) {
  const row = await core(pool(config), config, 'partner_feed').where({id: FEED_ROW}).first();
  if (!row) return {cursorAt: null, seenIds: [], polledAt: null, failedAt: null, failure: null};
  return {cursorAt: row.cursor_at, seenIds: readJson(row.seen_ids) ?? [], polledAt: row.polled_at, failedAt: row.failed_at, failure: row.failure};
}

export async function saveFeedCursor(config, {cursorAt, seenIds}) {
  if (!Array.isArray(seenIds)) throw new PointsError('bad_ids', 'seenIds must be a list');
  const db = pool(config);
  const row = {cursor_at: cursorAt ?? null, seen_ids: writeJson(seenIds), polled_at: db.raw('NOW(3)'), failed_at: null, failure: null};
  await core(db, config, 'partner_feed').insert({id: FEED_ROW, ...row}).onConflict('id').merge(row);
  return readFeedCursor(config);
}

// A read of the feed that failed: the cursor stays, the failure is noted as a
// code - never a body or a header, which carry the Partner API's token.
export async function noteFeedFailure(config, code) {
  if (!/^[a-z0-9_]{1,64}$/.test(String(code))) throw new PointsError('bad_failure', 'A failure is noted as a code - lower-case letters, digits and "_"');
  const db = pool(config);
  const row = {failed_at: db.raw('NOW(3)'), failure: code};
  await core(db, config, 'partner_feed').insert({id: FEED_ROW, ...row}).onConflict('id').merge(row);
}

// ─── the figures ──────────────────────────────────────────────────────────────

export async function readShopPoints(config, shopId) {
  return (await core(pool(config), config, 'shop_points').where({shop_id: shopId}).first()) ?? null;
}

// What may be spent now (I-143; D-124 item7: the overdraft allowed counts, 0 for now).
export const spendable = (row) => row.balance + row.overdraft_allowed;

// The shop's figures, once: the row and its first cycle's credit. A shop that
// has its row already - a reinstall, a second process - keeps it as it is
// (D-090 item6: a reinstall does not hand the points back). `free` - the Free
// month the shop is in: its index and start (I-141).
export async function openShopPoints(config, shop, {cycleKey, cycleKind = 'free', handle = null, allotted, free}) {
  whole(allotted, 'allotted');
  whole(free?.index, 'free.index');
  if (!(free.startedAt instanceof Date)) throw new PointsError('bad_date', 'free.startedAt must be a date');
  oneOf(cycleKind, 'cycleKind', CYCLE_KINDS);
  planHandle(handle, 'handle');
  return inTransaction(config, async (trx) => {
    // The shop's row locked for update: two processes opening the same shop -
    // with the same first cycle or not - queue here, and the second finds the
    // first one's row (R-46). There is no row of shop_points yet to queue on,
    // and READ COMMITTED locks no gap where it would be. An uninstalled shop
    // too (step 4c): an answer about a removed shop is followed, and its
    // figures are opened for it (the Revizor, 05:16).
    await sameShop(trx, config, shop, {exclusive: true, states: ['active', 'uninstalled']});
    const existing = await core(trx, config, 'shop_points').where({shop_id: shop.id}).forUpdate().first();
    if (existing) return {opened: false, points: existing};
    const credited = await insertIgnore(trx, config.db.coreName, 'point_cycles', {
      shop_id: shop.id, cycle_key: cycleKey, cycle_kind: cycleKind, handle, allotted, joined_with: null, started_at: NOW,
    });
    if (!credited) throw new PointsError('cycle_without_points', `Cycle ${cycleKey} of shop ${shop.id} is credited, but the shop has no points`);
    await core(trx, config, 'shop_points').insert({
      shop_id: shop.id, balance: allotted, reserved: 0, overdraft_allowed: 0,
      cycle_kind: cycleKind, cycle_key: cycleKey, cycle_handle: handle, cycle_allotted: allotted, spent_in_cycle: 0,
      free_cycle_index: free.index, free_cycle_started_at: free.startedAt, free_cycle_spent: 0,
    });
    const points = await reread(trx, config, shop.id);
    await line(trx, shop, points, {kind: 'accrual', balanceDelta: allotted});
    return {opened: true, points};
  });
}

// The Free month a shop is in at `now` - the database's NOW(3) unless a test
// names a moment (I-141; R-83): the largest k with first_installed_at +
// INTERVAL k MONTH <= now, each counted from the anchor, never month by month,
// so the 31st of January is followed by the 28th of February and the 31st of
// March. TIMESTAMPDIFF(MONTH, ...) is a month short on such days - 31.01 to
// 28.02 is "0 months" to it - so it only gives the first guess, and the month
// after it is tried too. {index, startedAt}. The one rule for the opening here
// and the months of step 4.
export async function freeMonthAt(q, firstInstalledAt, {now = null} = {}) {
  if (!(firstInstalledAt instanceof Date)) throw new PointsError('bad_date', 'firstInstalledAt must be a date');
  // A parameter reaches the server as text: CAST makes the sum a DATETIME,
  // which the driver reads in UTC as every column (pool.js) - text it would
  // hand back, and `new Date(text)` would read it in the process's own zone.
  const anchor = 'CAST(? AS DATETIME(3))';
  const at = now === null ? 'NOW(3)' : 'CAST(? AS DATETIME(3))';
  const moment = now === null ? [] : [now];
  const [rows] = await q.raw(
    `SELECT GREATEST(0, TIMESTAMPDIFF(MONTH, ${anchor}, ${at})) AS \`guess\``, [firstInstalledAt, ...moment]);
  const guess = Number(rows[0].guess);
  for (const index of [guess + 1, guess]) {
    const [[row]] = await q.raw(
      `SELECT ${anchor} + INTERVAL ? MONTH AS \`started\`, (${anchor} + INTERVAL ? MONTH) <= ${at} AS \`begun\``,
      [firstInstalledAt, index, firstInstalledAt, index, ...moment]);
    if (!Number(row.begun)) continue;
    if (!(row.started instanceof Date)) throw new PointsError('bad_date', 'The start of a Free month came back as text, not a DATETIME');
    return {index, startedAt: row.started};
  }
  return {index: 0, startedAt: firstInstalledAt};
}

// The shop's figures, opened if it has none yet (stage 7, step 3): on the
// Free month it is in by its first installation (I-141), with the points of
// the plan a shop without a subscription is on (`plans.default`). A shop with
// figures keeps them. Its own transaction, never inside a spend's (R-83):
// opening locks the shop's row for update, and a transaction that holds it
// shared would deadlock on itself. The plan the copy of a subscription names
// is step 4's: its cycle is credited over this (reset), in the transaction
// that writes the copy - so a copy never stands beside figures that did not
// follow it (R-109 e).
// Then time is caught up with (step 4, catchUp), in a transaction of its own
// too: the figures a preview shows and a spend starts from are those of the
// month the shop is in now, not of the month of its last spend (R-88).
export async function ensurePoints(config, shop) {
  let opened = false;
  if (!(await readShopPoints(config, shop.id))) {
    const month = await freeMonthAt(pool(config), await installAnchor(pool(config), config, shop.id));
    const business = getBusinessConfig();
    ({opened} = await openShopPoints(config, shop, {
      cycleKey: `free:${month.index}`,
      cycleKind: 'free',
      allotted: business.plans.handles[business.plans.default].points,
      free: month,
    }));
  }
  const {points} = await catchUp(config, shop);
  return {opened, points};
}

// Who spends, as the history keeps it, from the author a batch names
// (`batches.actor`): a person - the test subject of development is one too
// (who()) - or the system when there is no author (§3.5; R-81).
export const subjectOfActor = (actor) => (actor === null || actor === undefined || actor === ''
  ? {kind: 'system'}
  : {kind: 'person', id: String(actor)});

// Refused for want of points (stage 7, step 3): a spend that would take the
// shop below what it may spend - nothing of it was made.
export class NotEnoughPointsError extends Error {
  constructor(needed, available) {
    super(`Not enough points: ${needed} needed, ${available} available`);
    this.name = 'NotEnoughPointsError';
    this.code = 'not_enough_points';
    this.needed = needed;
    this.available = available;
  }
}

// Holds `points` for a spend that has not settled (§3.4): an operation from its
// confirmation, an edit of a cell from the edit. Only in an active shop.
// Refused - {reserved: false} - when the shop cannot spend that much; nothing
// changes then. The same `ref` in the same generation of the shop's database,
// still open and for the same points, is reserved once; closed, or for other
// points, it is refused (reserve_conflict, R-31): a key met again must never
// let an operation run without its reserve.
export async function reservePoints(config, shop, options) {
  return inTransaction(config, (trx) => reserveWithin(trx, config, shop, options));
}

// The same inside a transaction of the shop's database that makes the spend -
// the batch of an operation, the edit of a cell (stage 7, step 3; I-155): the
// spend and its reserve are committed together or not at all. The caller's
// transaction is READ COMMITTED (tenant.js), its locks of the shop's database
// taken before these: shops, shop_points, point_reserves, points_ledger - in
// the order of the head of this file.
export async function reserveWithin(trx, config, shop, {ref, points, toolId = null, batchId = null, changeId = null, subject}) {
  oneOf(ref?.kind, 'ref.kind', RESERVE_KINDS);
  whole(ref.id, 'ref.id', {min: 1});
  whole(points, 'points');
  const fresh = await sameShop(trx, config, shop);
  const was = await locked(trx, config, shop.id);
  const key = {shop_id: shop.id, db_generation: fresh.revived_count, ref_kind: ref.kind, ref_id: ref.id};
  const found = await core(trx, config, 'point_reserves').where(key).forUpdate().first();
  if (found) {
    if (found.settled_at || found.points !== points) {
      throw new PointsError('reserve_conflict', `Reserve ${ref.kind} ${ref.id} of shop ${shop.id} exists ${found.settled_at ? 'settled' : `for ${found.points} points`}`);
    }
    return {reserved: true, again: true, reserve: found, points: was};
  }
  if (spendable(was) < points) return {reserved: false, available: spendable(was), points: was};
  await core(trx, config, 'shop_points').where({shop_id: shop.id}).update({
    balance: trx.raw('`balance` - ?', [points]),
    reserved: trx.raw('`reserved` + ?', [points]),
  });
  await core(trx, config, 'point_reserves').insert({
    ...key, points, cycle_key: was.cycle_key, free_cycle_index: was.free_cycle_index, created_at: trx.raw('NOW(3)'),
  });
  const now = await reread(trx, config, shop.id);
  await line(trx, shop, now, {kind: 'reserve', balanceDelta: -points, reservedDelta: points, toolId, batchId, changeId, subject});
  return {reserved: true, again: false, reserve: await core(trx, config, 'point_reserves').where(key).first(), points: now};
}

// Settles a reserve by what was really written, in an active or uninstalled
// shop. `spent` - points (stage 7, step 3; R-91): the written products at the
// price the reserve was made for - (reserve / products reserved) x written
// (settle.js). Never more than the reserve - the shop pays at most what it
// agreed to; the rest is reported back. What is left comes back or lapses by
// settlement() above; a lapse is a line of its own, the system's - it lapses
// by the change of cycle, not by its author (R-90). Settled once.
export async function settleReserve(config, shop, options) {
  return inTransaction(config, (trx) => settleWithin(trx, config, shop, options));
}

// The same inside a transaction of the shop's database (I-155): the edit that
// replaces an unsent one gives the old one's reserve back before it reserves
// its own (R-79). `ifOpen` - no open reserve under `ref` is not an error then:
// {settled: false} - a row an operation made, or one already settled.
export async function settleWithin(trx, config, shop, {ref, spent, toolId = null, batchId = null, changeId = null, subject, ifOpen = false}) {
  whole(spent, 'spent');
  const fresh = await sameShop(trx, config, shop, {states: ['active', 'uninstalled']});
  const was = await locked(trx, config, shop.id);
  const key = {shop_id: shop.id, db_generation: fresh.revived_count, ref_kind: ref?.kind, ref_id: ref?.id};
  const reserve = await core(trx, config, 'point_reserves').where(key).forUpdate().first();
  if (!reserve) {
    if (ifOpen) return {settled: false, missing: true, points: was};
    throw new PointsError('no_reserve', `No reserve ${ref?.kind} ${ref?.id} in shop ${shop.id}`);
  }
  if (reserve.settled_at) return {settled: false, again: true, reserve, points: was};

  const charged = Math.min(spent, reserve.points);
  const {back, lapsed} = await settlement(trx, config, was, reserve, charged);
  const now = await reread(trx, config, shop.id);
  const first = lapsed > 0 ? {balance: now.balance, reserved: now.reserved + lapsed, cycle_key: now.cycle_key} : now;
  await line(trx, shop, first, {kind: charged > 0 ? 'spend' : 'release', balanceDelta: back, reservedDelta: -(charged + back), toolId, batchId, changeId, subject});
  if (lapsed > 0) {
    await line(trx, shop, now, {kind: 'lapse', reservedDelta: -lapsed, toolId, batchId, changeId, subject: {kind: 'system'}, note: `left of ${reserve.cycle_key}`});
  }
  return {settled: true, again: false, charged, overReserve: spent - charged, lapsed, points: now};
}

// Whether `ref` ever had a reserve in this generation of the shop's database,
// open or settled (R-89): an edit of a cell made without one - the way out of
// a rollback's conflict - is free, and so is the way out of its own conflict.
// A settled reserve goes only with its edit, when the journal lets the edit go
// (forgetSettledReservesOf) - never while the edit can still be resolved.
export async function hadReserveWithin(trx, config, shop, ref) {
  const found = await core(trx, config, 'point_reserves')
    .where({shop_id: shop.id, db_generation: shop.revived_count ?? 0, ref_kind: ref.kind, ref_id: ref.id})
    .first('id');
  return Boolean(found);
}

// The open reserve of `ref` in this generation of the shop's database, or
// null - what the worker asks of a mass operation before a portion (stage 7,
// step 3).
export async function openReserveOf(config, shop, ref) {
  return (await core(pool(config), config, 'point_reserves')
    .where({shop_id: shop.id, db_generation: shop.revived_count ?? 0, ref_kind: ref.kind, ref_id: ref.id})
    .whereNull('settled_at')
    .first('id', 'points')) ?? null;
}

// The open reserves of this generation of the shop's database - what
// settle.js goes through (stage 7, step 3). Oldest first.
export async function openReservesOf(config, shop) {
  return core(pool(config), config, 'point_reserves')
    .where({shop_id: shop.id, db_generation: shop.revived_count ?? 0})
    .whereNull('settled_at')
    .orderBy('id')
    .select('id', 'ref_kind', 'ref_id', 'points', 'cycle_key', 'created_at');
}

// A paid cycle's points (or a Free month's, with `free`), once per
// (shop, cycle_key) - the primary key of point_cycles decides, so two
// processes that both see the cycle begin, or one that restarts, credit it
// once. `free` - when the Free month rolls on Free: its index and start
// (I-141), its spent counters back to 0 - only for a shop that is on Free, as
// read under the lock (R-107 a): a paid shop is never put on Free's points by
// a month that turned. `paid` - the Shopify cycle the points belong to: its
// startTime (Shopify's clock, only to tell one cycle from the next) and the
// month within it (I-142). The anchor is never given (R-109 f): it is the
// database's NOW(3) when the startTime is new, and the anchor the shop has
// when it is the same - the next month of a year. A new cycle (reset) ends
// what the trial's piece remembered of the cycle it left (I-153); a top-up and
// a join are the same cycle and keep it. A top-up is refused on a trial's
// piece (R-56 d): the piece's reserves would be counted twice there - its own
// cycle's and its trial's.
export async function accrueCycle(config, shop, options) {
  return inTransaction(config, (trx) => accrueWithin(trx, config, shop, options));
}

// The same inside a transaction that holds the shop's locks in their order
// (step 4: an answer and what follows from it, the catching up of time).
// `afterTrial` (step 4b; R-56 b) - the key of the trial's piece this first paid
// cycle ends, own cycle or joined: what later tells that the piece has become a
// paid cycle (startTrialWithin). A join ends the piece it joins.
export async function accrueWithin(trx, config, shop, {cycleKey, cycleKind, handle = null, allotted, mode = 'reset', joinedWith = null, afterTrial = null, free = null, paid = null, subject = {kind: 'system'}}) {
  oneOf(cycleKind, 'cycleKind', CYCLE_KINDS);
  oneOf(mode, 'mode', ACCRUAL_MODES);
  whole(allotted, 'allotted');
  planHandle(handle, 'handle');
  if (mode === 'join' && (allotted !== 0 || !joinedWith)) throw new PointsError('bad_join', 'A joined cycle is credited 0 and names the cycle it joins');
  const ended = afterTrial ?? (mode === 'join' ? joinedWith : null);
  if (free) {
    whole(free.index, 'free.index');
    if (!(free.startedAt instanceof Date)) throw new PointsError('bad_date', 'free.startedAt must be a date');
  }
  if (paid) {
    if (!(paid.cycleStart instanceof Date)) throw new PointsError('bad_date', 'paid.cycleStart must be a date');
    whole(paid.monthIndex, 'paid.monthIndex');
    if ('anchorAt' in paid) throw new PointsError('bad_anchor', 'The anchor of a paid cycle is the database\'s NOW(3) (I-142): it is not given');
  }
  await sameShop(trx, config, shop, {states: ['active', 'uninstalled']});
  const was = await locked(trx, config, shop.id);
  if (free && was.cycle_kind !== 'free') throw new PointsError('not_on_free', `Shop ${shop.id} is on ${was.cycle_kind}: a Free month turns there without points`);
  if (mode === 'top_up' && was.cycle_kind === 'trial') throw new PointsError('top_up_on_trial', `Shop ${shop.id} is on a trial's piece: a plan up there is a piece of that plan's trial`);
  const credited = await insertIgnore(trx, config.db.coreName, 'point_cycles', {
    shop_id: shop.id, cycle_key: cycleKey, cycle_kind: cycleKind, handle, allotted, joined_with: joinedWith, after_trial: ended, started_at: NOW,
  });
  if (!credited) return {accrued: false, points: was};

  // A top-up is the same cycle of Shopify: its own key is only the credit's
  // (point_cycles); the shop's cycle stays, so the reserves made before the
  // plan went up stay this cycle's and what is left of them comes back.
  const change = mode === 'top_up' ? {cycle_handle: handle} : {cycle_kind: cycleKind, cycle_key: cycleKey, cycle_handle: handle};
  if (mode === 'reset') Object.assign(change, {balance: allotted, cycle_allotted: allotted, spent_in_cycle: 0, ...CARRY_NONE});
  if (mode === 'top_up') {
    // What this cycle still holds: its own reserves and those of the trial
    // it joined (their spend is this cycle's, R-48). The picture of a trial's
    // piece ends here (R-49): a reserve made before the piece lapses after a
    // top-up - never more than settling it first would have given.
    let holding = await held(trx, config, shop.id, {cycle_key: was.cycle_key});
    const trialHandle = await continuedTrial(trx, config, was);
    if (trialHandle !== null) holding += await held(trx, config, shop.id, {}, {cycles: trialKeys(trx, config, shop.id, trialHandle)});
    Object.assign(change, {balance: Math.max(was.balance, allotted - was.spent_in_cycle - holding), cycle_allotted: allotted, ...CARRY_NONE});
  }
  if (mode === 'join') {
    await core(trx, config, 'point_reserves').where({shop_id: shop.id, cycle_key: was.cycle_key}).whereNull('settled_at').update({cycle_key: cycleKey});
  }
  if (free) Object.assign(change, {free_cycle_index: free.index, free_cycle_started_at: free.startedAt, free_cycle_spent: 0});
  if (paid) {
    // Shopify's startTime against Shopify's startTime (D-050).
    const same = was.paid_cycle_start !== null && new Date(was.paid_cycle_start).getTime() === paid.cycleStart.getTime();
    Object.assign(change, {
      paid_cycle_start: paid.cycleStart,
      paid_anchor_at: same && was.paid_anchor_at !== null ? was.paid_anchor_at : trx.raw('NOW(3)'),
      paid_month_index: paid.monthIndex,
    });
  }
  await core(trx, config, 'shop_points').where({shop_id: shop.id}).update(change);
  const now = await reread(trx, config, shop.id);
  const note = mode === 'join' ? `joined with ${joinedWith}` : (mode === 'top_up' ? `top-up to ${handle}` : null);
  await line(trx, shop, now, {kind: 'accrual', balanceDelta: now.balance - was.balance, subject, note});
  return {accrued: true, points: now};
}

// The Free month turns while the shop is on a paid plan or a trial (R-36): its
// index, start and spent counters move on, and the month is recorded without
// a credit (free:<k>, allotted 0) - so leaving for Free later in that month
// cuts, and does not credit the month afresh. On Free the month turns with its
// credit (accrueCycle with `free`), never here.
export async function rollFreeMonth(config, shop, options) {
  return inTransaction(config, (trx) => rollFreeMonthWithin(trx, config, shop, options));
}

export async function rollFreeMonthWithin(trx, config, shop, {index, startedAt, subject = {kind: 'system'}}) {
  whole(index, 'index');
  if (!(startedAt instanceof Date)) throw new PointsError('bad_date', 'startedAt must be a date');
  await sameShop(trx, config, shop, {states: ['active', 'uninstalled']});
  const was = await locked(trx, config, shop.id);
  if (was.cycle_kind === 'free') throw new PointsError('on_free', `Shop ${shop.id} is on Free: its month turns with its points`);
  if (index <= was.free_cycle_index) return {rolled: false, points: was};
  await insertIgnore(trx, config.db.coreName, 'point_cycles', {
    shop_id: shop.id, cycle_key: `free:${index}`, cycle_kind: 'free', handle: null, allotted: 0, joined_with: null, started_at: NOW,
  });
  await core(trx, config, 'shop_points').where({shop_id: shop.id}).update({
    free_cycle_index: index, free_cycle_started_at: startedAt, free_cycle_spent: 0,
  });
  const now = await reread(trx, config, shop.id);
  await line(trx, shop, now, {kind: 'accrual', subject, note: `Free month ${index} turned on ${was.cycle_kind}`});
  return {rolled: true, points: now};
}

// Time caught up with, under the lock of the shop's figures (stage 7, step 4;
// R-107 a): the Free month the shop is in now, by its first installation
// (freeMonthAt, I-141). On Free the month comes with its points (accrueWithin
// with `free`); on a paid plan or a trial it turns without them
// (rollFreeMonthWithin). Which of the two is decided by the row read under the
// lock, never by one read before it: a paid cycle credited in between must not
// be put on Free's points. Called first in every transaction that moves the
// figures by time or by an answer, and in the transactions of a spend before
// the reserve - it takes no exclusive lock of `shops`, so it may run inside
// them (R-83). `now` - a moment of the database's clock instead of NOW(3): a
// test's; a moment before the row's month changes nothing.
//
// A leaving for Free set by an answer (step 4c; shop_points.leave_at,
// leave_rule) whose moment has come is carried out here first, in the order of
// time (R-116): the months up to its moment on the cycle being left (without
// points), Free by its rule at that month, then the months after it on Free
// with theirs - the outcome of a leaving carried out on time, whenever it is
// caught up with. A row already in a later month than the leaving's - turned
// on the paid plan before the answer came (R-122) - is cut to the month it is
// in (enterFreeWithin, afterItsMonth). {caught, points}.
export async function catchUp(config, shop, options) {
  return inTransaction(config, (trx) => catchUpWithin(trx, config, shop, options));
}

export async function catchUpWithin(trx, config, shop, {now = null, subject = {kind: 'system'}} = {}) {
  if (now !== null && !(now instanceof Date)) throw new PointsError('bad_date', 'now must be a date');
  await sameShop(trx, config, shop, {states: ['active', 'uninstalled']});
  const anchor = await installAnchor(trx, config, shop.id);
  const business = getBusinessConfig();
  const freePoints = business.plans.handles[business.plans.default].points;
  let was = await locked(trx, config, shop.id);
  let caught = false;
  if (was.leave_at !== null && await reached(trx, was.leave_at, now)) {
    const leaving = await freeMonthAt(trx, anchor, {now: new Date(was.leave_at)});
    if (leaving.index > was.free_cycle_index && was.cycle_kind !== 'free') {
      await rollFreeMonthWithin(trx, config, shop, {index: leaving.index, startedAt: leaving.startedAt, subject});
      was = await locked(trx, config, shop.id);
    }
    if (was.cycle_kind !== 'free') {
      await enterFreeWithin(trx, config, shop, {
        freePoints, rule: was.leave_rule, afterItsMonth: leaving.index < was.free_cycle_index, since: new Date(was.leave_at), subject,
        note: `left for Free (${was.leave_rule}) at ${new Date(was.leave_at).toISOString()} from ${was.cycle_key}`,
      });
    }
    await core(trx, config, 'shop_points').where({shop_id: shop.id}).update({leave_at: null, leave_rule: null});
    was = await locked(trx, config, shop.id);
    caught = true;
  }
  const month = await freeMonthAt(trx, anchor, {now});
  if (month.index <= was.free_cycle_index) return {caught, points: was};
  if (was.cycle_kind === 'free') {
    const {accrued, points} = await accrueWithin(trx, config, shop, {
      cycleKey: `free:${month.index}`, cycleKind: 'free', allotted: freePoints, free: month, subject,
    });
    return {caught: caught || accrued, points};
  }
  const {points} = await rollFreeMonthWithin(trx, config, shop, {index: month.index, startedAt: month.startedAt, subject});
  return {caught: true, points};
}

// Whether `at` has come - by `now`, or by the database's NOW(3). Both ours.
async function reached(trx, at, now) {
  const [[row]] = await trx.raw('SELECT CAST(? AS DATETIME(3)) <= COALESCE(CAST(? AS DATETIME(3)), NOW(3)) AS `reached`', [new Date(at), now]);
  return Number(row.reached) === 1;
}

// The moment the Free months count from (I-141): the shop's first
// installation, or its installation when the first was not recorded.
async function installAnchor(q, config, shopId) {
  const row = await core(q, config, 'shops').where({id: shopId}).first('first_installed_at', 'installed_at');
  const anchor = row?.first_installed_at ?? row?.installed_at ?? null;
  if (!anchor) throw new PointsError('no_install_date', `Shop ${shopId} has no date of installation to count its Free months from`);
  return new Date(anchor);
}

// The shop goes over to Free - the trial cancelled, the app removed on a paid
// plan, or the paid plan ended on its own (Q-068, Q-069). Called on that
// change only: a shop already on Free is left as it is - a second call
// changes nothing, whatever was moved by hand since (R-41). The shop's cycle
// becomes a piece of the Free month it is in, keyed by the cycle it left
// (freePieceKey, I-148), so what is spent from now on is Free's. `rule`:
//   cut   - the balance narrowed to max(0, Free's points − what the month
//           spent − what the month holds), never raised; a reserve of the
//           cycle left comes back later only up to the month's ceiling
//           (settlement), so the outcome is the same whichever comes first
//           (R-30 a, R-35, R-38);
//   fresh - after a paid cycle that ended (Q-069 option 1): Free's points from
//           now on, the month's count from 0. The reserves open now count
//           towards no Free month any more, and what is left of them lapses
//           with the cycle they were made in - as if they had settled before
//           (R-38 a).
// `afterItsMonth` (step 4c; R-122) - the leaving's moment was in an earlier
// Free month than the row is in now: had it been carried out then, the months
// since would have come on Free with their points. The balance is then the
// month's the row is in - Free's points less what this month spent and holds
// - by either rule (R-135 a: `fresh` too, or what the month spent from the
// paid plan's rest before the answer came would be forgiven), and not
// narrowed further by what the plan left: max(0, Free − spent − held).
// `since` (R-143) - the moment of the leaving, when carried out by
// catchUpWithin. Free afresh is Free's from that moment: carried out late -
// an answer that came after the cycle's end - what the shop spent and holds
// by reserves made since then is the month's, as if it had been carried out
// in time: max(0, Free − spent since − held since). A reserve made before it
// lapses with the cycle, as before. Carried out in time there is no such
// reserve - every spend catches up with time first. Both moments are ours
// (D-050). A settled reserve is forgotten only by the retention's term
// (forgetSettled), far longer than an answer is late (I-161).
export async function enterFree(config, shop, options) {
  return inTransaction(config, (trx) => enterFreeWithin(trx, config, shop, options));
}

export async function enterFreeWithin(trx, config, shop, {freePoints, rule = 'cut', afterItsMonth = false, since = null, note = null, subject = {kind: 'system'}}) {
  whole(freePoints, 'freePoints');
  oneOf(rule, 'rule', FREE_ENTRIES);
  await sameShop(trx, config, shop, {states: ['active', 'uninstalled']});
  const was = await locked(trx, config, shop.id);
  if (was.cycle_kind === 'free') return {entered: false, points: was};
  if (rule === 'fresh' && was.cycle_kind !== 'paid') throw new PointsError('bad_fresh', 'Free afresh follows a paid cycle that ended');
  const index = was.free_cycle_index;
  const pieceKey = freePieceKey(index, rule, was.cycle_key);
  // The month, recorded once: a shop that began on a paid plan or a trial
  // has no free:<k> yet - entering Free does not credit it.
  await insertIgnore(trx, config.db.coreName, 'point_cycles', {
    shop_id: shop.id, cycle_key: `free:${index}`, cycle_kind: 'free', handle: null, allotted: 0, joined_with: null, started_at: NOW,
  });
  await insertIgnore(trx, config.db.coreName, 'point_cycles', {
    shop_id: shop.id, cycle_key: pieceKey, cycle_kind: 'free', handle: null, allotted: rule === 'fresh' ? freePoints : 0, joined_with: null, started_at: NOW,
  });
  const change = {cycle_kind: 'free', cycle_key: pieceKey, cycle_handle: null, cycle_allotted: freePoints, ...CARRY_NONE};
  if (rule === 'fresh' && !afterItsMonth) {
    const lapsing = core(trx, config, 'point_reserves').where({shop_id: shop.id, free_cycle_index: index}).whereNull('settled_at');
    if (since !== null) lapsing.where('created_at', '<', since);
    await lapsing.update({free_cycle_index: null});
    let spentSince = 0;
    let heldSince = 0;
    if (since !== null) {
      const row = await core(trx, config, 'point_reserves')
        .where({shop_id: shop.id, free_cycle_index: index}).whereNotNull('settled_at').where('created_at', '>=', since)
        .sum({sum: 'spent'}).first();
      spentSince = Number(row?.sum ?? 0);
      // The open ones left of the month are those made since.
      heldSince = await held(trx, config, shop.id, {free_cycle_index: index});
    }
    Object.assign(change, {balance: Math.max(0, freePoints - spentSince - heldSince), spent_in_cycle: spentSince, free_cycle_spent: spentSince});
  } else {
    const holding = await held(trx, config, shop.id, {free_cycle_index: index});
    const spent = was.free_cycle_spent;
    const month = Math.max(0, freePoints - spent - holding);
    Object.assign(change, {balance: afterItsMonth ? month : Math.min(was.balance, month), spent_in_cycle: spent});
  }
  await core(trx, config, 'shop_points').where({shop_id: shop.id}).update(change);
  const now = await reread(trx, config, shop.id);
  // Free afresh is a cycle's points even when they are fewer than the paid
  // plan left (they lapse with its cycle, §3.1); a cut is a cut - unless it
  // raised the balance to a later month's points (afterItsMonth).
  const kind = (rule === 'fresh' && !afterItsMonth) || now.balance > was.balance ? 'accrual' : 'cut';
  await line(trx, shop, now, {kind, balanceDelta: now.balance - was.balance, subject, note: note ?? `entered Free (${rule}) from ${was.cycle_key}`});
  return {entered: true, points: now};
}

// A piece of a plan's trial begins (I-145, R-34): the first piece, after a
// reinstall, or extended. The trial is credited in full once per plan; a
// later piece gets what is left of it (Q-070, the one variant built - C-3):
// credited − spent − what the trial's open reserves hold, worked out here
// under the locks, so the whole trial never gives more than an unbroken one.
// A later piece is the same trial: it has spent what the trial spent
// (spent_in_cycle, R-48), and a copy of a trial that has already become a
// paid cycle is not a piece at all (R-51).
// The balance becomes max(balance, the piece's points): a later piece does not
// take Free's points away. The piece remembers the cycle it left (I-153): its
// key, the balance B*, the piece's points T*, the shop's last reserve, and -
// when it was Free - that piece's month, ceiling and spent. A reserve made
// before the piece, the trial's own among them, stays of its cycle and
// settles against that picture (settlement). Asking again for the piece the
// shop is on - the same plan, the same trialEndsAt - changes nothing; the same
// trialEndsAt after a cancel is a new piece (trialPieceKey).
export async function startTrial(config, shop, options) {
  return inTransaction(config, (trx) => startTrialWithin(trx, config, shop, options));
}

export async function startTrialWithin(trx, config, shop, {handle, trialEndsAt, points, subject = {kind: 'system'}}) {
  planHandle(handle, 'handle', {required: true});
  if (!(trialEndsAt instanceof Date)) throw new PointsError('bad_date', 'trialEndsAt must be a date');
  whole(points, 'points');
  const piecePrefix = `trial:${handle}:${trialEndsAt.toISOString()}:`;
  // In an uninstalled shop too (step 4b): an answer about a removed shop is
  // followed as any other - its figures wait for its return.
  await sameShop(trx, config, shop, {states: ['active', 'uninstalled']});
  const was = await locked(trx, config, shop.id);
  if (was.cycle_kind === 'trial' && was.cycle_key.startsWith(piecePrefix)) return {started: false, amount: 0, points: was};
  // A copy of a trial that has already become a paid cycle - read late, or
  // out of order - is not a new piece (R-51). Told by the paid cycle that
  // ended a piece of this very trial - this handle, this trialEndsAt - joined
  // or with a cycle of its own (after_trial, R-56 b): never by Shopify's start
  // of the paid cycle against trialEndsAt, which assumed the first paid cycle
  // starts no earlier than the trial ends - the docs do not say so.
  const ended = await core(trx, config, 'point_cycles').where({shop_id: shop.id}).whereNotNull('after_trial').pluck('after_trial');
  if (ended.some((key) => key.startsWith(piecePrefix))) return {started: false, stale: true, amount: 0, points: was};
  await insertIgnore(trx, config.db.coreName, 'shop_plan_trials', {shop_id: shop.id, handle, first_seen_at: NOW});
  const trial = await core(trx, config, 'shop_plan_trials').where({shop_id: shop.id, handle}).forUpdate().first();
  const pieces = await trialKeys(trx, config, shop.id, handle);
  const cycleKey = trialPieceKey(handle, trialEndsAt, pieces.length);
  const first = trial.points_credited === 0;
  const holding = await held(trx, config, shop.id, {}, {cycles: trialKeys(trx, config, shop.id, handle)});
  // What is left of the trial before the floor at 0 - less than 0 when
  // the trial spent points moved to it by hand (R-50).
  const remaining = first ? points : trial.points_credited - trial.points_spent - holding;
  const amount = Math.max(0, remaining);
  if (first) await core(trx, config, 'shop_plan_trials').where({shop_id: shop.id, handle}).update({points_credited: points});
  await core(trx, config, 'point_cycles').insert({
    shop_id: shop.id, cycle_key: cycleKey, cycle_kind: 'trial', handle, allotted: amount, joined_with: null, started_at: trx.raw('NOW(3)'),
  });
  const last = await core(trx, config, 'point_reserves').where({shop_id: shop.id}).max({id: 'id'}).first();
  const leftFree = was.cycle_kind === 'free';
  const balance = Math.max(was.balance, amount);
  await core(trx, config, 'shop_points').where({shop_id: shop.id}).update({
    balance, cycle_kind: 'trial', cycle_key: cycleKey, cycle_handle: handle,
    // What the trial has spent over all its pieces (R-48): a later piece -
    // and the paid cycle that joins it - is the same trial.
    cycle_allotted: first ? points : trial.points_credited, spent_in_cycle: trial.points_spent,
    carry_key: was.cycle_key, carry_balance: was.balance, carry_points: remaining, carry_reserve_id: last?.id ?? 0,
    carry_free_index: leftFree ? was.free_cycle_index : null,
    carry_free_allotted: leftFree ? was.cycle_allotted : null,
    carry_free_spent: leftFree ? was.free_cycle_spent : null,
  });
  const now = await reread(trx, config, shop.id);
  await line(trx, shop, now, {kind: 'accrual', balanceDelta: balance - was.balance, subject, note: first ? `trial of ${handle}` : `trial of ${handle} resumed`});
  return {started: true, first, amount, points: now};
}

// ─── an answer of the Partner API and what follows from it (step 4b) ──────────

// The key of a paid cycle's points (I-142): Shopify's startTime and the month
// within it - only m0 for a cycle of 30 days, the months of a year counted
// from its anchor.
export const paidCycleKey = (cycleStart, monthIndex) => `paid:${cycleStart.toISOString()}:m${monthIndex}`;

// A subscription that is the shop's plan (R-120): a trial or an active one, of
// a plan other than the default. No subscription, or one to the default plan
// (Free given by a subscription), is not - it is leaving for Free (step 4c),
// and never lifts a leaving already set.
export function liveAnswer(copy, business = getBusinessConfig()) {
  return (copy.status === 'trial' || copy.status === 'active') && typeof copy.handle === 'string' && copy.handle !== business.plans.default;
}

// The month of a paid cycle the shop is in (I-142): 0 but in a year; in a year
// - counted from the anchor of that year, by the rule of the Free months
// (freeMonthAt). A new startTime begins at 0: its anchor is set by the credit.
async function paidMonth(trx, config, was, copy) {
  if (copy.billingPeriod !== 'ANNUAL') return 0;
  const same = was.paid_cycle_start !== null && new Date(was.paid_cycle_start).getTime() === copy.cycleStartAt.getTime();
  if (!same || was.paid_anchor_at === null) return 0;
  return (await freeMonthAt(trx, new Date(was.paid_anchor_at))).index;
}

// Back in the paid cycle the shop left for Free (R-105): a direct answer shows
// the same Shopify cycle - the same startTime - while the figures are on Free.
// Its key is credited already, so a credit would change nothing. D-124 item2
// for the same cycle: the plan's points less what the cycle has spent - and,
// as any cycle's figures, set, not added to (§3.1, R-128 b): what Free gave the
// shop while it was on Free does not come with it into the paid cycle. What it
// spent and still holds - the reserves of the cycle itself, of the trial it
// joined (R-48, R-127), and of Free since the cycle's month of points began
// (our clock: paid_anchor_at, and its month in a year - R-128 a): the pieces
// of Free left from it and the Free months after them (R-114, R-121). Without
// those the cycle would give more than its points: left with nothing spent,
// 500 by the cut, 500 spent, back - 5 000 again, 5 500 in one cycle; it is
// 4 500. What support moved by hand since the month began (points_ledger,
// `manual`, in the shop's database; R-132) stays moved: a debit after a refund
// is not undone by the return, a credit is not lost. The open reserves of Free
// come into the cycle, as a join carries a trial's: what is left of them
// returns within it. Recorded as <cycle_key>:back:<n>, n - the shop's returns
// to it; a return that lowers the balance is a `cut` in the history.
async function backToCycleWithin(trx, config, shop, {cycleKey, handle, allotted, subject}) {
  const was = await locked(trx, config, shop.id);
  const own = await core(trx, config, 'point_cycles').where({shop_id: shop.id, cycle_key: cycleKey}).first('joined_with');
  const piece = own?.joined_with
    ? await core(trx, config, 'point_cycles').where({shop_id: shop.id, cycle_key: own.joined_with}).first('cycle_kind', 'handle')
    : null;
  const monthBegan = trx.raw('CAST(? AS DATETIME(3)) + INTERVAL ? MONTH', [was.paid_anchor_at, was.paid_month_index ?? 0]);
  const sinceAnchor = (query) => query.where('cycle_key', 'like', 'free:%').where('created_at', '>=', monthBegan);
  const rows = await core(trx, config, 'point_reserves').where({shop_id: shop.id}).where((query) => {
    query.where({cycle_key: cycleKey});
    if (piece?.cycle_kind === 'trial') query.orWhereIn('cycle_key', trialKeys(trx, config, shop.id, piece.handle));
    if (was.paid_anchor_at !== null) query.orWhere(sinceAnchor);
  }).select('points', 'spent', 'settled_at');
  const spent = rows.filter((row) => row.settled_at !== null).reduce((sum, row) => sum + Number(row.spent ?? 0), 0);
  const holding = rows.filter((row) => row.settled_at === null).reduce((sum, row) => sum + Number(row.points), 0);
  let byHand = 0;
  if (was.paid_anchor_at !== null) {
    const [[moved]] = await trx.raw(
      'SELECT COALESCE(SUM(`balance_delta`), 0) AS `moved` FROM ??.`points_ledger` WHERE `kind` = ? AND `created_at` >= CAST(? AS DATETIME(3)) + INTERVAL ? MONTH',
      [shop.db_name, 'manual', was.paid_anchor_at, was.paid_month_index ?? 0]);
    byHand = Number(moved.moved);
  }
  const balance = Math.max(0, allotted - spent - holding + byHand);
  const backs = (await core(trx, config, 'point_cycles').where({shop_id: shop.id}).pluck('cycle_key')).filter((key) => key.startsWith(`${cycleKey}:back:`)).length;
  await core(trx, config, 'point_cycles').insert({
    shop_id: shop.id, cycle_key: `${cycleKey}:back:${backs + 1}`, cycle_kind: 'paid', handle, allotted: balance, joined_with: null, started_at: trx.raw('NOW(3)'),
  });
  if (was.paid_anchor_at !== null) {
    await sinceAnchor(core(trx, config, 'point_reserves').where({shop_id: shop.id}).whereNull('settled_at')).update({cycle_key: cycleKey});
  }
  await core(trx, config, 'shop_points').where({shop_id: shop.id}).update({
    balance, cycle_kind: 'paid', cycle_key: cycleKey, cycle_handle: handle, cycle_allotted: allotted, spent_in_cycle: spent, ...CARRY_NONE,
  });
  const now = await reread(trx, config, shop.id);
  await line(trx, shop, now, {kind: now.balance < was.balance ? 'cut' : 'accrual', balanceDelta: now.balance - was.balance, subject, note: `back to ${cycleKey}`});
  return {back: true, points: now};
}

// What a live answer means for the figures, decided by the copy just written
// and by the shop's row under its lock (R-104):
//   a trial (no currentBillingCycle, S-90)     - a piece of it (startTrialWithin);
//   a cycle whose key is not credited          - its points: reset; the first
//                                                after a trial joins it while
//                                                trial.own_cycle is false (Q-066);
//                                                either way it ends the piece
//                                                (after_trial, R-56 b); `paid`
//                                                always (R-56 c);
//   the same cycle, the shop on Free           - back in it (backToCycleWithin);
//   the same cycle, the shop on it, a plan up  - a top-up; down - nothing till
//                                                the next cycle (pendingUpdate);
//   otherwise                                  - nothing.
// A handle the file does not know - the default plan's points, and a warning.
// A live answer lifts a leaving set before (R-115 b, R-120): the subscription
// is the shop's again. While the subscription is frozen (the feed's mark,
// Q-073 option 1, the working assumption) a new cycle and a top-up are not
// credited: Shopify has stopped charging for them; what is left may be spent.
// An answer that is not live - no subscription, or the default plan - after a
// live one sets a leaving for Free (setLeavingWithin). Returns what was done.
async function followAnswerWithin(trx, config, shop, copy, {before, frozen, subject}) {
  const business = getBusinessConfig();
  if (!liveAnswer(copy, business)) return setLeavingWithin(trx, config, shop, {before, business});
  await core(trx, config, 'shop_points').where({shop_id: shop.id}).whereNotNull('leave_at').update({leave_at: null, leave_rule: null});
  const plan = planOf(business, copy.handle);
  if (!plan.known) getLogger(config).warn('Plan not in config/business.json: its points are the default plan\'s', {shopId: shop.id, handle: copy.handle});
  const was = await locked(trx, config, shop.id);
  if (copy.cycleStartAt === null || copy.cycleStartAt === undefined) {
    if (!copy.trialEndsAt) return 'none';
    const piece = await startTrialWithin(trx, config, shop, {handle: copy.handle, trialEndsAt: copy.trialEndsAt, points: business.trial.points ?? plan.points, subject});
    return piece.started ? 'trial' : (piece.stale ? 'stale_trial' : 'same');
  }
  const monthIndex = await paidMonth(trx, config, was, copy);
  const cycleKey = paidCycleKey(copy.cycleStartAt, monthIndex);
  const paid = {cycleStart: copy.cycleStartAt, monthIndex};
  const credited = await core(trx, config, 'point_cycles').where({shop_id: shop.id, cycle_key: cycleKey}).first('cycle_key');
  if (!credited) {
    if (frozen) return 'frozen';
    const ending = was.cycle_kind === 'trial' ? was.cycle_key : null;
    if (ending !== null && !business.trial.ownCycle) {
      await accrueWithin(trx, config, shop, {cycleKey, cycleKind: 'paid', handle: copy.handle, allotted: 0, mode: 'join', joinedWith: ending, paid, subject});
      return 'join';
    }
    await accrueWithin(trx, config, shop, {cycleKey, cycleKind: 'paid', handle: copy.handle, allotted: plan.points, afterTrial: ending, paid, subject});
    return 'reset';
  }
  if (was.cycle_kind === 'free') {
    // Shopify's startTime against Shopify's startTime (D-050).
    const same = was.paid_cycle_start !== null && new Date(was.paid_cycle_start).getTime() === copy.cycleStartAt.getTime();
    if (!same) return 'none';
    await backToCycleWithin(trx, config, shop, {cycleKey, handle: copy.handle, allotted: plan.points, subject});
    return 'back';
  }
  if (was.cycle_key !== cycleKey) return 'none';
  if (copy.handle !== was.cycle_handle && plan.points > was.cycle_allotted) {
    if (frozen) return 'frozen';
    const up = await accrueWithin(trx, config, shop, {cycleKey: `${cycleKey}:up:${copy.handle}`, cycleKind: 'paid', handle: copy.handle, allotted: plan.points, mode: 'top_up', subject});
    return up.accrued ? 'top_up' : 'same';
  }
  return 'same';
}

// A leaving for Free, set by an answer that is not live after a live one (step
// 4c; Q-068, Q-069, R-18 a, R-106, R-115 a, R-116, R-123) and carried out by
// catchUpWithin when its moment comes. Only the change: the copy before this
// answer - read under its lock before it was written - was a trial or an
// active plan of its own; a second "none" changes nothing. Its moment and rule:
//   the shop on a trial's piece        - when it left, `cut` (C-3);
//   a paid cycle that ended on its own - cancelAtEndOfCycle, or Free pending
//                                        from the cycle's end, or the shop left
//                                        after the cycle's end by a copy that
//                                        was late - at the cycle's end,
//                                        leave_to_free.on_paid_cycle_end
//                                        (`cut` or `fresh`, Q-069);
//   a paid cycle left before its end   - leave_to_free.on_paid_end_early:
//                                        `cut` when it left, or
//                                        keep_until_cycle_end - `cut` at the end
//                                        of what was paid for (Q-068 option 3).
// Our clock only (D-050): when it left - shops.uninstalled_at, when the app was
// removed after the copy that was live (both ours), otherwise NOW(3); the end
// of the cycle - its anchor (paid_anchor_at, NOW(3) of the first answer that
// showed it) plus its length by Shopify (cycle_end_at − cycle_start_at, both
// Shopify's), for a year too (R-123); kept until - that end, or in a year the
// end of its month of points (Q-068, a)).
async function setLeavingWithin(trx, config, shop, {before, business}) {
  if (!before || !liveAnswer(before, business)) return 'none';
  const was = await locked(trx, config, shop.id);
  if (was.cycle_kind === 'free') return 'none';
  const left = await leftMoment(trx, config, shop.id, before.checked_at);
  let leaveAt = left;
  let rule = 'cut';
  if (was.cycle_kind === 'paid') {
    const cycleEnd = paidCycleEnd(was, before);
    const ended = Boolean(before.cancel_at_end_of_cycle) || before.pending_handle === business.plans.default
      || (cycleEnd !== null && left.getTime() >= cycleEnd.getTime());
    if (ended) {
      leaveAt = cycleEnd ?? left;
      rule = business.leaveToFree.onPaidCycleEnd;
    } else if (business.leaveToFree.onPaidEndEarly === 'keep_until_cycle_end') {
      leaveAt = (before.billing_period === 'ANNUAL' && was.paid_anchor_at !== null)
        ? await monthsAfter(trx, was.paid_anchor_at, (was.paid_month_index ?? 0) + 1)
        : (cycleEnd ?? left);
    }
  }
  await core(trx, config, 'shop_points').where({shop_id: shop.id}).update({leave_at: leaveAt, leave_rule: rule});
  return 'leaving';
}

// When the shop left: the app removed after the copy that was live, or now.
async function leftMoment(trx, config, shopId, lastLive) {
  const [[row]] = await trx.raw(
    'SELECT CASE WHEN `uninstalled_at` IS NOT NULL AND `uninstalled_at` > CAST(? AS DATETIME(3)) THEN `uninstalled_at` ELSE NOW(3) END AS `left` FROM ??.`shops` WHERE `id` = ?',
    [new Date(lastLive), config.db.coreName, shopId]);
  if (!(row?.left instanceof Date)) throw new PointsError('bad_date', 'The moment of leaving came back as text, not a DATETIME');
  return row.left;
}

// `at` + `months` calendar months, by the database (I-141's rule).
async function monthsAfter(trx, at, months) {
  const [[row]] = await trx.raw('SELECT CAST(? AS DATETIME(3)) + INTERVAL ? MONTH AS `at`', [new Date(at), months]);
  return row.at;
}

// The end of the paid cycle the shop is in, by our clock (R-123): its anchor
// plus its length by Shopify; null without either.
function paidCycleEnd(points, copy) {
  if (points.paid_anchor_at === null || !copy?.cycle_start_at || !copy?.cycle_end_at) return null;
  return new Date(new Date(points.paid_anchor_at).getTime() + (new Date(copy.cycle_end_at).getTime() - new Date(copy.cycle_start_at).getTime()));
}

// What comes next to the shop's points (stage 7, step 5; R-138): {kind, at,
// points}, or null - for the panel's "renew on", never for a decision.
// `points` - the shop's figures caught up with; `copy` - its copy of the
// subscription. The first that holds decides:
//   ends                   - a leaving for Free is set: the plan's points
//                            until `at` (leave_at), then Free's - "up to",
//                            by the cut or afresh;
//   free_month             - on Free: the next Free month from the anchor
//                            (I-141) - frozen or not, a Free month does not
//                            ask the subscription (catchUpWithin);
//   frozen                 - a paid cycle or a trial whose subscription is
//                            frozen: no new cycle is credited (Q-073), no date;
//   trial_end              - a trial whose own paid cycle follows (trial.
//                            own_cycle): `at` is Shopify's trialEndsAt, shown
//                            and never compared (D-050);
//   after_first_paid_cycle - a trial the first paid cycle joins (Q-066): that
//                            cycle brings nothing, and the next is not known;
//   ends / paid_cycle      - a paid subscription that ends with its cycle
//                            (cancelAtEndOfCycle, or the default plan pending),
//                            or another plan pending: at the cycle's end, and
//                            only when nothing comes before it - a year's
//                            months come as before;
//   paid_cycle / paid_month - the next cycle of 30 days, or the next month of
//                            a year; `at` null when the copy has no dates.
// `now` - for a test; else the database's NOW(3).
export async function readRenewal(config, shop, {points, copy, now = null}) {
  const business = getBusinessConfig();
  const freePoints = business.plans.handles[business.plans.default].points;
  const q = pool(config);
  if (points.leave_at !== null) return {kind: 'ends', at: new Date(points.leave_at), points: freePoints};
  if (points.cycle_kind === 'free') {
    const anchor = await installAnchor(q, config, shop.id);
    const month = await freeMonthAt(q, anchor, {now});
    return {kind: 'free_month', at: await monthsAfter(q, anchor, month.index + 1), points: freePoints};
  }
  if (copy?.frozen) return {kind: 'frozen', at: null, points: null};
  const planPoints = planOf(business, copy?.handle ?? points.cycle_handle).points;
  if (points.cycle_kind === 'trial') {
    if (!business.trial.ownCycle) return {kind: 'after_first_paid_cycle', at: null, points: null};
    return {kind: 'trial_end', at: copy?.trial_ends_at ? new Date(copy.trial_ends_at) : null, points: planPoints};
  }
  if (points.cycle_kind !== 'paid') return null;
  const annual = copy?.billing_period === 'ANNUAL';
  const end = paidCycleEnd(points, copy);
  // Without our anchor or the copy's dates there is no date - never 1970. The
  // end needs the anchor too, so with an end there is a next.
  const next = annual && points.paid_anchor_at !== null ? await monthsAfter(q, points.paid_anchor_at, (points.paid_month_index ?? 0) + 1) : end;
  if (end !== null && next.getTime() >= end.getTime()) {
    if (copy.cancel_at_end_of_cycle || copy.pending_handle === business.plans.default) return {kind: 'ends', at: end, points: freePoints};
    if (copy.pending_handle) return {kind: 'paid_cycle', at: end, points: planOf(business, copy.pending_handle).points};
    return {kind: 'paid_cycle', at: end, points: planPoints};
  }
  return {kind: annual ? 'paid_month' : 'paid_cycle', at: next, points: planPoints};
}

// An answer of the Partner API and what follows from it - one transaction
// (step 4b; R-104). The copy is written only when its request is later than
// the copy's (savePlanWithin); then time is caught up with and the answer
// followed, by the copy just written and the shop's row under its lock - never
// by an answer in hand. An answer that is not applied changes nothing: the
// later one it lost to has done, or will do, what follows. The shop's figures
// are opened before (ensurePoints, a transaction of its own - R-83).
// {applied, followed, plan, points}.
export async function applyAnswer(config, shop, copy, options) {
  return inTransaction(config, (trx) => applyAnswerWithin(trx, config, shop, copy, options));
}

export async function applyAnswerWithin(trx, config, shop, copy, {requestedAt, via, subject = {kind: 'system'}}) {
  await sameShop(trx, config, shop, {states: ['active', 'uninstalled']});
  await locked(trx, config, shop.id);
  // The copy before this answer, under its lock - a leaving is told by it
  // (R-106 b, R-115 a).
  const before = (await core(trx, config, 'shop_plans').where({shop_id: shop.id}).forUpdate().first()) ?? null;
  const saved = await savePlanWithin(trx, config, shop.id, copy, {via, requestedAt});
  if (!saved.applied) return {applied: false, followed: null, plan: saved.plan, points: await reread(trx, config, shop.id)};
  await catchUpWithin(trx, config, shop, {subject});
  let followed = await followAnswerWithin(trx, config, shop, copy, {before, frozen: Boolean(saved.plan.frozen), subject});
  // A leaving whose moment has passed already - the shop left before the
  // answer came - is carried out at once (step 4c).
  if (followed === 'leaving') {
    await catchUpWithin(trx, config, shop, {subject});
    if ((await reread(trx, config, shop.id)).leave_at === null) followed = 'left';
  }
  return {applied: true, followed, plan: saved.plan, points: await reread(trx, config, shop.id)};
}

// The feed's freeze of a subscription (step 4c; R-108, Q-073): only
// SUBSCRIPTION_FROZEN and _UNFROZEN set or lift it - a direct answer has no
// status of it and never touches it. In the order of the events: one whose
// occurredAt (Shopify's clock) is not later than the last applied one's -
// compared only with it (D-050) - changes nothing. A shop with no copy yet gets
// one that says nothing of a plan (status none, asked at the epoch): the next
// answer is written over it. Returns whether it was applied.
export async function applyFreezeEvent(config, shopId, {frozen, occurredAt}) {
  if (typeof frozen !== 'boolean') throw new PointsError('bad_value', 'frozen must be true or false');
  if (!(occurredAt instanceof Date) || Number.isNaN(occurredAt.getTime())) throw new PointsError('bad_date', 'occurredAt must be a date');
  return inTransaction(config, async (trx) => {
    await insertIgnore(trx, config.db.coreName, 'shop_plans', {
      shop_id: shopId, handle: null, status: 'none', checked_at: new Date(0), checked_via: 'feed', cancel_at_end_of_cycle: 0, frozen: 0, frozen_event_at: null,
    });
    const changed = await core(trx, config, 'shop_plans').where({shop_id: shopId})
      .where((query) => query.whereNull('frozen_event_at').orWhere('frozen_event_at', '<', occurredAt))
      .update({frozen: frozen ? 1 : 0, frozen_event_at: occurredAt});
    return changed > 0;
  });
}

// A credit or a debit by us (§3.5: a compensation by support), with its
// reason. A debit never takes the free balance below 0: what is reserved is a
// running spend's and stays. On Free the month's ceiling moves with it (I-150):
// what is moved by hand is the shop's on top of Free's points, and a reserve
// of the plan left behind neither takes it back nor gives it back
// (settlement).
export async function movePointsByHand(config, shop, {delta, note, subject}) {
  if (!Number.isInteger(delta) || delta === 0) throw new PointsError('bad_number', `delta must be a whole number other than 0, not ${delta}`);
  if (!note || !String(note).trim()) throw new PointsError('no_note', 'A manual movement needs its reason');
  return inTransaction(config, async (trx) => {
    await sameShop(trx, config, shop, {states: ['active', 'uninstalled']});
    const was = await locked(trx, config, shop.id);
    if (was.balance + delta < 0) return {moved: false, available: was.balance, points: was};
    const change = {balance: trx.raw('`balance` + ?', [delta])};
    if (was.cycle_kind === 'free') change.cycle_allotted = trx.raw('`cycle_allotted` + ?', [delta]);
    await core(trx, config, 'shop_points').where({shop_id: shop.id}).update(change);
    const now = await reread(trx, config, shop.id);
    await line(trx, shop, now, {kind: 'manual', balanceDelta: delta, note: String(note).trim(), subject});
    return {moved: true, points: now};
  });
}

// What is still held after the shop's spends were settled before shop/redact
// (step 3): let go, each as a settlement with nothing spent - back by the same
// rules, lapsed otherwise (settlement). No line of history: the shop's
// database is gone by then. Takes the shop's id: the row is redacted,
// sameShop would refuse it.
export async function releaseReservesOfShop(config, shopId) {
  return inTransaction(config, async (trx) => {
    await core(trx, config, 'shops').where({id: shopId}).forShare().first('id');
    const row = await core(trx, config, 'shop_points').where({shop_id: shopId}).forUpdate().first();
    if (!row) return 0;
    const open = await core(trx, config, 'point_reserves').where({shop_id: shopId}).whereNull('settled_at').orderBy('id').forUpdate();
    // Each against the figures the one before left.
    for (const reserve of open) await settlement(trx, config, await reread(trx, config, shopId), reserve, 0);
    return open.length;
  });
}

// The open reserves whose shop's database is gone (stage 7, step 3; R-78): of
// an earlier generation - the database a shop/redact erased - or of a shop
// redacted, or with no database at all. Nothing is left to read what they
// wrote: let go, as releaseReservesOfShop lets them go. The sweep's, for a
// redact that did not get as far as settling (shop/redact settles first). The
// number let go.
export async function releaseStaleReserves(config, shopId) {
  return inTransaction(config, async (trx) => {
    const shop = await core(trx, config, 'shops').where({id: shopId}).forShare().first('id', 'status', 'db_name', 'revived_count');
    const row = await core(trx, config, 'shop_points').where({shop_id: shopId}).forUpdate().first();
    if (!shop || !row) return 0;
    const query = core(trx, config, 'point_reserves').where({shop_id: shopId}).whereNull('settled_at');
    if (shop.status !== 'redacted' && shop.db_name) query.where('db_generation', '<', shop.revived_count);
    const stale = await query.orderBy('id').forUpdate();
    for (const reserve of stale) await settlement(trx, config, await reread(trx, config, shopId), reserve, 0);
    return stale.length;
  });
}

// The shops whose figures hold an open reserve - whole rows of sbe_core.shops,
// with their generation and status, as the primitives check them (R-78, R-31
// b). By shop_points, a row a shop, not by the reserves: those are never
// fewer, and a search of them without the shop's id would go through the whole
// of their index every minute.
export async function shopsWithOpenReserves(config) {
  // The schema of withSchema names the joined table too.
  return core(pool(config), config, 'shops')
    .join('shop_points as p', 'p.shop_id', 'shops.id')
    .where('p.reserved', '>', 0)
    .select('shops.*');
}

// The settled reserves of edits of cells the journal has let go (R-96): a row
// an edit, kept forever, would be some 12 MB a year a busy shop. They go with
// their edits - the cleanup of the journal (retention.js) names them - and not
// by an age of their own: an edit in conflict nobody resolved stays in the
// journal past its term, and whether its way out is free asks whether it had
// a reserve (R-89, hadReserveWithin). A key never comes again: its id grows,
// and a new database is a new generation. The number gone.
export async function forgetSettledReservesOf(config, shop, {kind, ids}) {
  oneOf(kind, 'kind', RESERVE_KINDS);
  if (ids.length === 0) return 0;
  return core(pool(config), config, 'point_reserves')
    .where({shop_id: shop.id, db_generation: shop.revived_count ?? 0, ref_kind: kind})
    .whereIn('ref_id', ids)
    .whereNotNull('settled_at')
    .del();
}

// The invariant the tests hold: what shop_points says is reserved is the sum
// of the open reserves.
export async function openReservesSum(config, shopId) {
  const row = await core(pool(config), config, 'point_reserves').where({shop_id: shopId}).whereNull('settled_at').sum({sum: 'points'}).first();
  return Number(row?.sum ?? 0);
}

// The primitives bound to one row of sbe_core.shops - the same row the shop's
// context takes its database from (createTenantContext, I-144): `ctx.points`.
export function pointsOf(config, shopRow) {
  const shop = Object.freeze({
    id: shopRow.id,
    db_name: shopRow.db_name,
    db_host_key: shopRow.db_host_key ?? DEFAULT_HOST,
    revived_count: shopRow.revived_count ?? 0,
  });
  return Object.freeze({
    read: () => readShopPoints(config, shop.id),
    plan: () => readShopPlan(config, shop.id),
    // What comes next to the points, for the panel (step 5; R-138).
    renewal: (options) => readRenewal(config, shop, options),
    // An answer of the Partner API and what follows from it (step 4b), and a
    // check that failed - in the order of their requests (R-56 a).
    applyAnswer: (copy, options) => applyAnswer(config, shop, copy, options),
    noteFailure: (code, options) => noteShopPlanFailure(config, shop.id, code, options),
    planStale: (minutes) => planCopyStale(config, shop.id, minutes),
    planTrial: (handle) => readPlanTrial(config, shop.id, handle),
    open: (options) => openShopPoints(config, shop, options),
    ensure: () => ensurePoints(config, shop),
    catchUp: () => catchUp(config, shop),
    reserve: (options) => reservePoints(config, shop, options),
    settle: (options) => settleReserve(config, shop, options),
    openReserves: () => openReservesOf(config, shop),
    openReserve: (ref) => openReserveOf(config, shop, ref),
    forgetSettled: (options) => forgetSettledReservesOf(config, shop, options),
    // Inside a transaction of the shop's database that makes or replaces a
    // spend (tenant.js; I-155).
    within: Object.freeze({
      catchUp: (trx) => catchUpWithin(trx, config, shop),
      reserve: (trx, options) => reserveWithin(trx, config, shop, options),
      settle: (trx, options) => settleWithin(trx, config, shop, options),
      hadReserve: (trx, ref) => hadReserveWithin(trx, config, shop, ref),
    }),
    accrue: (options) => accrueCycle(config, shop, options),
    rollFreeMonth: (options) => rollFreeMonth(config, shop, options),
    enterFree: (options) => enterFree(config, shop, options),
    startTrial: (options) => startTrial(config, shop, options),
    byHand: (options) => movePointsByHand(config, shop, options),
  });
}
