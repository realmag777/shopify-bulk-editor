// Origin: sbe-reference/botoscope-engine/lib/global_hooks.js (ADAPT)
//
// The donor keeps the right idea - a registry of callbacks ordered by priority,
// applied in sequence - and four things are fixed here
// (HOOKS_AND_EXTENSIONS, section 1):
//
// 1. The donor's add() ran
//        this.hooks[name] = this.hooks[name].filter(h => h.priority !== priority)
//    before pushing, so registering a second callback at the same priority
//    silently deleted the first. Two extensions using the default priority
//    would erase each other. Here several callbacks may share a priority; they
//    run in priority order, then in registration order.
// 2. Filters and actions are separate. A filter passes a value down a chain and
//    each callback returns the next value; an action is a notification and its
//    return value is ignored.
// 3. Error isolation differs by kind, on purpose. An error in an action is
//    logged with the owner's name and the remaining callbacks still run. An
//    error in a filter aborts the chain and is rethrown, named. For write-path
//    filters such as change.value that means the edit is refused with a clear
//    message, which is the safe outcome - the alternative is silently writing a
//    value that an extension tried to reject.
// 4. remove() drops one callback, not the whole hook.
//
// The shop context is always the second argument. Hooks are registered once per
// process at startup, not per user: the donor's other file (lib/hooks.js) keyed
// hooks by chat_id, which is Telegram-specific and is not carried over.

const FILTER = 'filter';
const ACTION = 'action';

export class HookError extends Error {
  constructor(hookName, owner, cause) {
    super(`Filter "${hookName}" failed in ${owner}: ${cause.message}`);
    this.name = 'HookError';
    this.hookName = hookName;
    this.owner = owner;
    this.cause = cause;
  }
}

export class Hooks {
  #registry = new Map();  // `${kind}:${name}` -> array of entries
  #seq = 0;               // registration counter, breaks priority ties
  #log;

  constructor({log} = {}) {
    this.#log = log;
  }

  #key(kind, name) {
    return `${kind}:${name}`;
  }

  #add(kind, name, fn, priority, owner) {
    if (typeof fn !== 'function') {
      throw new TypeError(`Hook "${name}" needs a function, got ${typeof fn}`);
    }

    const key = this.#key(kind, name);
    const entries = this.#registry.get(key) ?? [];

    entries.push({fn, priority, owner, seq: this.#seq++});

    // Priority first, registration order second. The tie-break is what keeps
    // two default-priority callbacks from depending on Array.sort stability.
    entries.sort((a, b) => (a.priority - b.priority) || (a.seq - b.seq));

    this.#registry.set(key, entries);
  }

  #remove(kind, name, fn) {
    const key = this.#key(kind, name);
    const entries = this.#registry.get(key);
    if (!entries) return false;

    const index = entries.findIndex((e) => e.fn === fn);
    if (index === -1) return false;

    entries.splice(index, 1);
    if (entries.length === 0) this.#registry.delete(key);
    return true;
  }

  addFilter(name, fn, priority = 10, owner = 'core') {
    this.#add(FILTER, name, fn, priority, owner);
  }

  addAction(name, fn, priority = 10, owner = 'core') {
    this.#add(ACTION, name, fn, priority, owner);
  }

  removeFilter(name, fn) {
    return this.#remove(FILTER, name, fn);
  }

  removeAction(name, fn) {
    return this.#remove(ACTION, name, fn);
  }

  // Runs a value through the filter chain. Each callback receives the current
  // value, the shop context and any extra arguments, and returns the next
  // value. A callback that returns undefined is treated as "no change" rather
  // than as "the value is now undefined", because forgetting the return
  // statement is a common mistake and wiping the value would be a bad default.
  async applyFilters(name, value, ctx, ...args) {
    const entries = this.#registry.get(this.#key(FILTER, name));
    if (!entries || entries.length === 0) return value;

    let current = value;
    for (const entry of [...entries]) {
      try {
        const next = await entry.fn(current, ctx, ...args);
        if (next !== undefined) current = next;
      } catch (error) {
        throw new HookError(name, entry.owner, error);
      }
    }
    return current;
  }

  // Fires a notification. Every callback runs even if an earlier one threw:
  // one broken extension must not stop the others from learning that a shop
  // was installed or a sync finished.
  async doAction(name, ctx, ...args) {
    const entries = this.#registry.get(this.#key(ACTION, name));
    if (!entries || entries.length === 0) return;

    for (const entry of [...entries]) {
      try {
        await entry.fn(ctx, ...args);
      } catch (error) {
        this.#log?.error(`Action "${name}" failed in ${entry.owner}`, {
          hook: name,
          owner: entry.owner,
          error,
        });
      }
    }
  }

  // Introspection, used by the diagnostics extension and by tests.
  list(kind, name) {
    const entries = this.#registry.get(this.#key(kind, name)) ?? [];
    return entries.map(({priority, owner}) => ({priority, owner}));
  }

  names() {
    return [...this.#registry.keys()].map((key) => {
      const [kind, ...rest] = key.split(':');
      return {kind, name: rest.join(':'), count: this.#registry.get(key).length};
    });
  }

  clear() {
    this.#registry.clear();
  }
}

export {FILTER, ACTION};
