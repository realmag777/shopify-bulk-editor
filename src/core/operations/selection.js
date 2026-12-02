// The selection of a mass operation (stage 5, step 2; D-093, D-095): which
// products, as ids of the mirror. The preview freezes it; the operation
// writes exactly these products.
//
// Two kinds:
// - {kind: 'ids', ids}: the rows the person checked in the table;
// - {kind: 'search', search}: everything the table's search finds - the same
//   products the table pages through (tenant.js, searchedProducts); an empty
//   search is the whole catalogue.
//
// No limit on the size (D-095): a selection is walked a portion at a time, in
// ascending ids, and the catalogue is never in memory. The checked rows are
// the person's own list and come whole; a search is read from the mirror
// portion by portion. A refusal is a word for the API's answer.

// The table's own limit on a search (api-products.js, SEARCH_MAX): a title
// and a SKU are at most 255 characters, so a longer search finds nothing.
const SEARCH_MAX = 255;
const ID = /^[1-9]\d{0,19}$/;
const LOOKUP_CHUNK = 1000;

const byId = (a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0);

// The filters of the table (stage 9, step 4): {filters} in one form, or
// {error}. What each means - tenant.js, searchedProducts. Unknown keys are an
// error, not ignored: a filter dropped silently would widen an operation.
export const STATUSES = Object.freeze(['ACTIVE', 'UNLISTED', 'DRAFT', 'ARCHIVED']);
const DECIMAL = /^\d{1,14}(\.\d{1,4})?$/;
export function parseFilters(raw) {
  if (raw === undefined || raw === null) return {filters: {}};
  if (typeof raw !== 'object' || Array.isArray(raw)) return {error: 'invalid_filters'};
  const filters = {};
  const text = (value) => (typeof value === 'string' && value.trim().length <= SEARCH_MAX ? value.trim() : null);
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'status') {
      if (!Array.isArray(value) || value.length === 0 || value.some((s) => !STATUSES.includes(s))) return {error: 'invalid_filters'};
      filters.status = [...new Set(value)];
    } else if (key === 'vendor' || key === 'product_type') {
      const words = text(value);
      if (words === null || (key === 'vendor' && words === '')) return {error: 'invalid_filters'};
      filters[key] = words;
    } else if (key === 'tag') {
      const tag = text(value?.value);
      if (!tag || tag.includes(',') || typeof value.has !== 'boolean') return {error: 'invalid_filters'};
      filters.tag = {value: tag, has: value.has};
    } else if (key === 'price_min' || key === 'price_max') {
      const amount = typeof value === 'string' ? value.trim() : '';
      if (!DECIMAL.test(amount)) return {error: 'invalid_filters'};
      filters[key] = amount;
    } else if (key === 'compare_at') {
      if (value !== 'set' && value !== 'empty') return {error: 'invalid_filters'};
      filters.compare_at = value;
    } else if (key === 'sku_empty') {
      if (value !== true) return {error: 'invalid_filters'};
      filters.sku_empty = true;
    } else {
      return {error: 'invalid_filters'};
    }
  }
  return {filters};
}

// {kind, count, missing, portions(size)} or {error}. `portions` is an async
// generator of id arrays; `missing` - checked rows the mirror no longer holds.
export async function openSelection(ctx, selection) {
  if (selection === null || typeof selection !== 'object') return {error: 'invalid_selection'};
  // Both kinds carry the table's filters (R-213 b): a search is found by them;
  // checked rows are the person's own, and the filters on variants narrow
  // which of their variants an operation writes (preview.js).
  const parsed = parseFilters(selection.filters);
  if (parsed.error) return {error: 'invalid_selection'};
  const {filters} = parsed;

  if (selection.kind === 'ids') {
    if (!Array.isArray(selection.ids)) return {error: 'invalid_selection'};
    const ids = [...new Set(selection.ids.map((id) => (typeof id === 'number' ? String(id) : id)))];
    if (ids.some((id) => typeof id !== 'string' || !ID.test(id))) return {error: 'invalid_selection'};
    if (ids.length === 0) return {error: 'empty_selection'};

    const present = new Set();
    for (let i = 0; i < ids.length; i += LOOKUP_CHUNK) {
      const rows = await ctx.repo.products.table().whereIn('id', ids.slice(i, i + LOOKUP_CHUNK)).select('id');
      for (const row of rows) present.add(String(row.id));
    }
    const productIds = ids.filter((id) => present.has(id)).sort(byId);
    if (productIds.length === 0) return {error: 'empty_selection'};
    return {
      kind: 'ids',
      filters,
      // Kept in the draft of a preview built in the background (D-128,
      // R-256): the job opens the same selection again - whole, D-095.
      ids: productIds,
      count: productIds.length,
      missing: ids.length - productIds.length,
      async *portions(size) {
        for (let i = 0; i < productIds.length; i += size) yield productIds.slice(i, i + size);
      },
    };
  }

  if (selection.kind === 'search') {
    if (typeof selection.search !== 'string') return {error: 'invalid_selection'};
    const search = selection.search.trim();
    if (search.length > SEARCH_MAX) return {error: 'invalid_selection'};
    const count = await ctx.repo.products.searchCount(search, filters);
    if (count === 0) return {error: 'empty_selection'};
    return {
      kind: 'search',
      search,
      filters,
      count,
      missing: 0,
      async *portions(size) {
        let after = null;
        for (;;) {
          const ids = await ctx.repo.products.searchIdsAfter(search, after, size, filters);
          if (ids.length === 0) return;
          yield ids;
          after = ids.at(-1);
        }
      },
    };
  }

  return {error: 'invalid_selection'};
}
