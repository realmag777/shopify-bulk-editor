// GET /api/products               - one page of the product table
// GET /api/products/:id/variants  - every variant of one product, for the sidebar
//
// Stage 2 (PLAN, tasks 2 and 3). The table reads the mirror only; nothing here
// talks to Shopify.
//
// The list answers {total, page, perPage, currency, rows, columns}:
// - currency - the shop's, once per answer, or null (D-060);
// - rows carry the mirror's own keys - the registry keys of the fields (title,
//   status, vendor, product_type, price, sku) plus id, variants_count,
//   price_min, price_max, image_url and updated_at - so a column's key is also
//   the key of its value in a row;
// - a single-variant product carries its variant's price and SKU, and the
//   variant's id as variant_id - its price is edited as the variant's; a
//   product with several variants has price, sku and variant_id null, and the
//   table shows the range price_min - price_max and the count;
// - `edits` - what the change journal draws over the mirror (stage 3, PLAN
//   task 5): per field, the field's latest change while it is open, as the
//   edit API shows a change (api-changes.js). A pending or sending one carries
//   the value to show over the mirror's; a conflict or a failure, the icon and
//   its two actions. Empty when the journal has nothing open for the row. The
//   variants of the sidebar carry theirs the same way;
// - columns come from the field registry through the products.table.columns
//   filter (HOOKS_AND_EXTENSIONS, section 2). The preview is a column of the
//   table, not a field: the core adds it here (I-077).
//
// What the request may ask for is checked twice: as it arrives, and again after
// the products.list.query filter, so an extension can change the spec but not
// put anything into the SQL that the whitelists below do not allow.

import express from 'express';

import {buildFieldRegistry} from '../../core/fields/registry.js';
import {readJson} from '../../core/db/json.js';
import {t} from '../../core/i18n.js';
import {CORE_TOOLS} from '../../core/tools/registry.js';
import {requireTool, mayUse} from '../middleware/access.js';
import {changeView} from './api-changes.js';
import {parseFilters} from '../../core/operations/selection.js';

// Sort keys the table may ask for and the mirror column each one sorts by. A
// product with several variants sorts by its lowest price (D-054).
export const SORT_COLUMNS = Object.freeze({
  title: 'title',
  updated_at: 'updated_at_remote',
  price: 'price_min',
});

export const PER_PAGE_DEFAULT = 50;
export const PER_PAGE_MAX = 100;
// 100 000 pages of 100 is ten million products: past any catalogue, short of
// an offset that makes the database walk forever.
export const PAGE_MAX = 100000;
// A title is at most 255 characters (DATA_MODEL), so a longer search cannot
// match one; a SKU is at most 255 too.
export const SEARCH_MAX = 255;
// The suggestions of the filter bar, of each kind (STATUS, stage 9, step 4).
export const FILTER_VALUES_MAX = 200;

// The fields that are columns of the product table, in the order PLAN gives
// (stage 2, task 3), after the preview. Updated comes last (D-059).
const FIELD_COLUMNS = ['title', 'status', 'vendor', 'product_type', 'price', 'sku'];

const COLUMN_KEY = /^[a-z][a-z0-9_]{0,63}$/;

// The columns of the product table for this shop: the preview, the registry
// fields above, and whatever extensions add through products.table.columns.
// A column is {key, label, type, sortable}; sortable is decided here, by the
// sort whitelist - a column an extension calls sortable would only produce a
// request this route refuses.
export async function productTableColumns({hooks, ctx, log}) {
  const registry = await buildFieldRegistry({hooks, ctx, log});

  const core = [
    {key: 'preview', label: t('products.columns.preview'), type: 'image'},
    ...FIELD_COLUMNS.map((key) => {
      const field = registry.get(key);
      return {key, label: field?.label ?? key, type: field?.type ?? 'string'};
    }),
    // When Shopify last changed the product - updated_at_remote, Shopify's
    // clock, the one date here that means something to the merchant. Like the
    // preview, a column of the table, not a field of the registry (D-059).
    {key: 'updated_at', label: t('products.columns.updated_at'), type: 'datetime'},
  ];

  const filtered = hooks ? await hooks.applyFilters('products.table.columns', core, ctx) : core;

  const columns = [];
  const seen = new Set();
  for (const column of Array.isArray(filtered) ? filtered : []) {
    if (!column || !COLUMN_KEY.test(column.key ?? '') || typeof column.label !== 'string' || seen.has(column.key)) {
      log?.warn('Table column ignored: no usable key or label, or a key already present', {
        key: column?.key ?? null,
      });
      continue;
    }
    seen.add(column.key);
    columns.push(Object.freeze({
      key: column.key,
      label: column.label,
      type: typeof column.type === 'string' ? column.type : 'string',
      sortable: Object.hasOwn(SORT_COLUMNS, column.key),
    }));
  }
  return Object.freeze(columns);
}

function integerIn(value, min, max) {
  if (typeof value === 'number') value = String(value);
  if (typeof value !== 'string' || !/^\d{1,9}$/.test(value)) return null;
  const number = Number(value);
  return number >= min && number <= max ? number : null;
}

// The list spec from a request, or {error}. Missing values take defaults; a
// value that is present and wrong is refused, not replaced - a bad request is
// a bug in the page, and a quiet default would hide it.
export function listSpecFromQuery(query) {
  const pick = (name, fallback) => (query[name] === undefined || query[name] === '' ? fallback : query[name]);
  return validateListSpec({
    page: pick('page', 1),
    perPage: pick('perPage', PER_PAGE_DEFAULT),
    search: pick('search', ''),
    filters: pick('filters', undefined),
    orderBy: pick('orderBy', 'title'),
    order: pick('order', 'asc'),
  });
}

// The table's filters (stage 9, step 4) as the query carries them: JSON, read
// as the selection of a mass operation reads them (selection.js) - one rule.
function filtersOf(raw) {
  if (raw === undefined) return {filters: {}};
  if (typeof raw === 'object') return parseFilters(raw);
  try {
    return parseFilters(JSON.parse(String(raw)));
  } catch {
    return {error: 'invalid_filters'};
  }
}

// The same checks for a spec that came back from products.list.query.
export function validateListSpec(spec) {
  const page = integerIn(spec?.page, 1, PAGE_MAX);
  if (page === null) return {error: 'invalid_page'};

  const perPage = integerIn(spec.perPage, 1, PER_PAGE_MAX);
  if (perPage === null) return {error: 'invalid_per_page'};

  if (typeof spec.search !== 'string') return {error: 'invalid_search'};
  const search = spec.search.trim();
  if (search.length > SEARCH_MAX) return {error: 'invalid_search'};

  if (typeof spec.orderBy !== 'string' || !Object.hasOwn(SORT_COLUMNS, spec.orderBy)) return {error: 'invalid_sort'};
  if (spec.order !== 'asc' && spec.order !== 'desc') return {error: 'invalid_order'};
  const parsed = filtersOf(spec.filters);
  if (parsed.error) return {error: 'invalid_filters'};

  return {spec: Object.freeze({page, perPage, search, filters: parsed.filters, orderBy: spec.orderBy, order: spec.order})};
}

function rowForTable(row, edits) {
  const single = Number(row.variants_count) === 1;
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    vendor: row.vendor,
    product_type: row.product_type,
    variants_count: Number(row.variants_count),
    // With a filter on variants: how many of them it lets through (R-206).
    ...(row.variants_matching !== undefined ? {variants_matching: Number(row.variants_matching)} : {}),
    // A single-variant product whose variant row is not in the mirror yet
    // still has its price in price_min, which the aggregates keep equal to it.
    // Its price cannot be edited until the variant is there: variant_id null.
    price: single ? (row.price ?? row.price_min) : null,
    sku: single ? row.sku : null,
    variant_id: single ? row.variant_id : null,
    price_min: row.price_min,
    price_max: row.price_max,
    image_url: row.image_url,
    updated_at: row.updated_at_remote,
    edits,
  };
}

// The journal's open changes of these rows, grouped: entity id -> {field: view}.
async function openEdits(ctx, entity, ids) {
  const byEntity = new Map();
  for (const change of await ctx.repo.changes.latestForEntities(entity, ids)) {
    const edits = byEntity.get(change.entity_id) ?? {};
    edits[change.field] = changeView(change);
    byEntity.set(change.entity_id, edits);
  }
  return byEntity;
}

// A page of rows with what the journal draws over them: a product's own
// fields, and the price of a single-variant product, which is its variant's.
// `showEdits` false - the person may view the catalogue but not read the
// edits of its cells (catalog.edit.inline at read): the mirror's values only.
async function rowsWithEdits(ctx, rows, {showEdits = true} = {}) {
  if (!showEdits) return rows.map((row) => rowForTable(row, {}));
  const variantIds = rows
    .filter((row) => Number(row.variants_count) === 1 && row.variant_id !== null)
    .map((row) => Number(row.variant_id));
  const [ofProducts, ofVariants] = await Promise.all([
    openEdits(ctx, 'product', rows.map((row) => Number(row.id))),
    openEdits(ctx, 'variant', variantIds),
  ]);
  return rows.map((row) => {
    const variantEdits = Number(row.variants_count) === 1 && row.variant_id !== null
      ? ofVariants.get(Number(row.variant_id)) ?? {}
      : {};
    return rowForTable(row, {...(ofProducts.get(Number(row.id)) ?? {}), ...variantEdits});
  });
}

// Both routes are the tool catalog.view at read (Q-054; stage 6, step 3). What
// the cells' edits are is catalog.edit.inline at read, over it: a person who
// may only view sees the mirror's values (plan of stage 6, the table of tools).
export function apiProductsRouter({config = null, hooks = null, log}) {
  const router = express.Router();
  const guard = {config, hooks, log};
  const viewing = requireTool(CORE_TOOLS.VIEW, 'read', guard);
  const showsEdits = (req) => mayUse(req, CORE_TOOLS.INLINE_EDIT, 'read', guard);

  router.get('/', viewing, async (req, res, next) => {
    try {
      const asked = listSpecFromQuery(req.query);
      if (asked.error) {
        res.status(400).json({error: asked.error});
        return;
      }

      const {ctx} = req;
      const filtered = hooks ? await hooks.applyFilters('products.list.query', asked.spec, ctx) : asked.spec;
      const checked = validateListSpec(filtered);
      if (checked.error) {
        throw new Error(`products.list.query returned a spec the list refuses: ${checked.error}`);
      }
      const spec = checked.spec;

      const [columns, page] = await Promise.all([
        productTableColumns({hooks, ctx, log}),
        ctx.repo.products.list({...spec, orderBy: SORT_COLUMNS[spec.orderBy]}),
      ]);

      res.json({
        total: page.total,
        page: spec.page,
        perPage: spec.perPage,
        // Once per answer, not per row: the currency of every price (D-060),
        // null until the shop's has been read from Shopify.
        currency: ctx.shop.currency ?? null,
        rows: await rowsWithEdits(ctx, page.rows, {showEdits: await showsEdits(req)}),
        columns,
      });
    } catch (error) {
      next(error);
    }
  });

  // The suggestions of the filter bar (stage 9, step 4): the shop's vendors,
  // types and tags from the mirror, up to 200 of each.
  router.get('/filter-values', viewing, async (req, res, next) => {
    try {
      res.json(await req.ctx.repo.products.filterValues({limit: FILTER_VALUES_MAX}));
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id/variants', viewing, async (req, res, next) => {
    try {
      if (!/^\d{1,20}$/.test(req.params.id)) {
        res.status(400).json({error: 'invalid_id'});
        return;
      }

      const {ctx} = req;
      const product = await ctx.repo.products.byId(req.params.id);
      if (!product) {
        res.status(404).json({error: 'not_found'});
        return;
      }

      const variants = await ctx.repo.variants.byProduct(product.id);
      const edits = (await showsEdits(req))
        ? await openEdits(ctx, 'variant', variants.map((variant) => Number(variant.id)))
        : new Map();
      res.json({
        product: {id: product.id, title: product.title, variants_count: Number(product.variants_count)},
        variants: variants.map((variant) => ({
          id: variant.id,
          title: variant.title,
          sku: variant.sku,
          barcode: variant.barcode,
          price: variant.price,
          compare_at_price: variant.compare_at_price,
          position: variant.position,
          selected_options: readJson(variant.selected_options),
          edits: edits.get(Number(variant.id)) ?? {},
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
