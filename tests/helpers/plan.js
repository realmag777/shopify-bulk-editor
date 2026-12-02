// A shop's registry for the tests of the one check (stage 7, step 2): the
// registry of the core and of the given hooks, with the shop's plan and lab
// set here rather than read from a database - what the tests of stages 5 and
// 6 meant by "the shop's registry". By default a plan with every tool and no
// tool of the lab switched on.

import {buildToolRegistry, ToolRegistry, makeAvailability} from '../../src/core/tools/registry.js';

export async function shopRegistry({hooks = null, handle = 'free', tools = '*', lab = [], plans = {}} = {}) {
  const registry = await buildToolRegistry({hooks});
  return new ToolRegistry(registry.list(), {availability: async () => makeAvailability({handle, tools, lab, plans})});
}

// The part of a shop's context the registry reads its plan and lab from: no
// copy of a subscription (the default plan), `lab` switched on. For tests that
// build a context by hand; `fields` - the rest of it.
export function shopContext(fields = {}, {copy = null, lab = []} = {}) {
  return {
    ...fields,
    points: {plan: async () => copy, ...(fields.points ?? {})},
    repo: {...(fields.repo ?? {}), lab: {enabled: async () => new Set(lab)}},
  };
}
