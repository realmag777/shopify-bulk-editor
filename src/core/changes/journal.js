// The change journal (stage 3; PLAN, stage 3, task 1; D-048, D-064).
//
// A batch is one operation - at stage 3 one inline edit - and each of its
// changes is a row with the value the staff member saw, the value they want,
// and a status (DATA_MODEL). The statements, each under the right lock, are in
// core/db/tenant.js; this module holds the rules they follow.
//
// planEdit - what a new edit of a field does to the edits already active on
// it. A field has at most two at once: one sending, one waiting behind it. A
// newer edit closes the waiting one as `discarded`, replaced by the newer, and
// takes its place - behind the same one sending, on the same base value - so an
// in-between value never reaches Shopify (D-064). Every edit is a row of its
// own, with its own author, whoever made the one it replaces.
//
// expectedValue - what the field should hold in Shopify when an edit goes out:
// what compare-and-set checks (ARCHITECTURE, section 8). It is settled then and
// not before, from how the edit ahead ended: applied - its new value; failed,
// conflicted or discarded - whatever that one expected, back to the value the
// chain started from; still pending or sending - wait (D-064). Settling it at
// creation would give a waiting edit a false conflict on its own first edit.
//
// Every edit made here is a use of the tool catalog.edit.inline, and its batch
// says so (tool registry, D-090 item 9).

import {CORE_TOOLS} from '../tools/registry.js';

const ACTIVE = new Set(['pending', 'sending']);

// The journal found in a state its rule does not allow: two edits of a field
// sending, or two waiting, or a chain that loops or breaks. Not something to
// work around - something to stop on.
export class JournalInvariantError extends Error {
  constructor(message) {
    super(message);
    this.name = 'JournalInvariantError';
  }
}

// `active` - the field's edits in pending or sending, as read under the lock.
// Returns which one to replace, what the new edit waits behind, and its base.
export function planEdit(active, {oldValue}) {
  const sending = active.filter((change) => change.status === 'sending');
  const waiting = active.filter((change) => change.status === 'pending');
  if (sending.length > 1 || waiting.length > 1 || active.some((change) => !ACTIVE.has(change.status))) {
    throw new JournalInvariantError(`A field has ${sending.length} edits sending and ${waiting.length} waiting`);
  }

  const [replaced] = waiting;
  if (replaced) {
    // Its place in the line and its base: what Shopify is expected to hold is
    // still what it was before the replaced edit, which never went out.
    return {replaceId: replaced.id, afterId: replaced.after_id ?? null, oldValue: replaced.old_value};
  }

  const [ahead] = sending;
  if (ahead) return {replaceId: null, afterId: ahead.id, oldValue};

  return {replaceId: null, afterId: null, oldValue};
}

// One inline edit, made by the staff member of `ctx` (ctx.userId, from the
// session token's sub). The batch, the change and the replacement happen in
// one transaction (tenant.js, changes.createEdit). Throws NotInMirrorError for
// an edit of something the mirror does not hold. The value comes checked: the
// edit API holds it to the field's rules and runs change.value first.
export async function createInlineEdit(ctx, {entity, entityId, productId, field, oldValue, newValue}) {
  if (entity !== 'product' && entity !== 'variant') throw new TypeError(`Unknown entity ${entity}`);
  if (typeof field !== 'string' || field === '') throw new TypeError('An edit needs a field');
  if (oldValue === undefined || newValue === undefined) throw new TypeError('An edit needs both values');

  return ctx.repo.changes.createEdit(
    {
      entity,
      entityId,
      productId,
      field,
      oldValue,
      newValue,
      actor: ctx.userId ?? null,
      kind: 'inline_edit',
      toolId: CORE_TOOLS.INLINE_EDIT,
      source: 'ui',
    },
    planEdit
  );
}

// "Overwrite" after a conflict (ARCHITECTURE, section 8): a new edit of the
// field with the value the staff member wanted - `newValue`, the conflicted
// edit's own, once more through the checks - expecting what Shopify held at
// the conflict, the value the staff member was shown. The conflicted edit
// closes in the same transaction: discarded, replaced by the new one. Only the
// field's latest change can be overwritten; one behind a newer edit throws
// ChangeStateError('superseded'), so an old intent never undoes a newer one.
export async function overwriteConflict(ctx, conflict, newValue) {
  if (newValue === undefined) throw new TypeError('An overwrite needs a value');
  return ctx.repo.changes.createEdit(
    {
      entity: conflict.entity,
      entityId: conflict.entity_id,
      productId: conflict.product_id,
      field: conflict.field,
      oldValue: conflict.remote_value_at_conflict,
      newValue,
      actor: ctx.userId ?? null,
      kind: 'inline_edit',
      toolId: CORE_TOOLS.INLINE_EDIT,
      source: 'ui',
      resolves: {id: conflict.id, status: 'conflict'},
    },
    planEdit
  );
}

// "Retry" after a failure (I-088): a new edit of the field with the value the
// failed one wanted - `newValue`, once more through the checks - expecting what
// the mirror holds now, `oldValue`: the failure wrote nothing, and whatever
// reached Shopify since has reached the mirror too. The failed edit closes the
// same way a conflict does when overwritten: discarded, replaced by the new
// one, in the same transaction, and only while it is its field's latest change.
export async function retryFailed(ctx, failed, {oldValue, newValue}) {
  if (oldValue === undefined || newValue === undefined) throw new TypeError('A retry needs both values');
  return ctx.repo.changes.createEdit(
    {
      entity: failed.entity,
      entityId: failed.entity_id,
      productId: failed.product_id,
      field: failed.field,
      oldValue,
      newValue,
      actor: ctx.userId ?? null,
      kind: 'inline_edit',
      toolId: CORE_TOOLS.INLINE_EDIT,
      source: 'ui',
      resolves: {id: failed.id, status: 'failed'},
    },
    planEdit
  );
}

// {ready: true, value} - send, expecting `value` in Shopify;
// {ready: false, waitingFor} - the edit ahead has not ended yet.
export async function expectedValue(repo, change) {
  const seen = new Set();
  let current = change;

  while (current.after_id !== null && current.after_id !== undefined) {
    if (seen.has(current.id)) throw new JournalInvariantError(`The chain of change ${change.id} loops`);
    seen.add(current.id);

    const ahead = await repo.changes.byId(current.after_id);
    if (!ahead) {
      throw new JournalInvariantError(`Change ${current.id} waits behind ${current.after_id}, which does not exist`);
    }
    if (ahead.status === 'applied') return {ready: true, value: ahead.new_value};
    if (ACTIVE.has(ahead.status)) return {ready: false, waitingFor: ahead.id};

    // Failed, conflicted or discarded: nothing of it reached Shopify, so the
    // field still holds what that one expected.
    current = ahead;
  }

  return {ready: true, value: current.old_value};
}
