// GET /api/prefs/table-cols/:tableKey
// PUT /api/prefs/table-cols/:tableKey
//
// A staff member's column layout for one table, kept in user_prefs under the
// staff member's id from the ID token (`sub`, ctx.userId). It replaces the
// plugin's botoscope_get/set_table_col_positions; the table asks for it itself
// (public/ui/table/table.js, I-073).
//
// The value is the table's layout for the staff member, {positions, widths,
// perPage} - the key still says table-cols, the name it was born with:
// - positions - the column keys in the order the staff member put them, or
//   null for the table's own order (D-057);
// - widths - column key -> width in percent, 1 to 100. Accepted and kept, so
//   the API is ready when column resizing arrives (IDEAS); nothing sets them
//   at stage 2;
// - perPage - rows per page, one of PER_PAGE_CHOICES, or null for the table's
//   own (D-063);
// - filters - the table's filters (stage 9, step 4), in the one form the list
//   and a mass operation read (selection.js, parseFilters); {} for none.
//
// Whatever a PUT does not carry keeps its stored value. Anything else in the
// body - an unknown table, a key that is not a column of that table, a
// duplicate, a width out of range, rows per page the page does not offer, a
// field of its own - is refused: 400, or 404 for a table that does not exist.
// The columns are the table's real ones, extension columns included, from the
// same place the list takes them.

import express from 'express';

import {productTableColumns} from './api-products.js';
import {parseFilters} from '../../core/operations/selection.js';

// Tables whose layout is kept, and where each gets its columns.
const TABLES = Object.freeze({
  products: productTableColumns,
});

export const WIDTH_MIN = 1;
export const WIDTH_MAX = 100;

// The rows-per-page switch of the products page offers these (D-063); the
// page keeps the same list (public/app/products.js, PER_PAGE_OPTIONS), and a
// test holds the two together. All within the list's own 100 a page.
export const PER_PAGE_CHOICES = Object.freeze([10, 25, 50, 100]);

const FIELDS = new Set(['positions', 'widths', 'perPage', 'filters']);

const EMPTY = Object.freeze({positions: null, widths: Object.freeze({}), perPage: null, filters: Object.freeze({})});

export const prefKey = (tableKey) => `table-cols:${tableKey}`;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// {value} or {error}: the body checked against the table's column keys.
export function checkLayout(body, columnKeys) {
  if (!isPlainObject(body)) return {error: 'invalid_prefs'};
  if (Object.keys(body).some((key) => !FIELDS.has(key))) return {error: 'invalid_prefs'};

  const value = {};

  if (body.positions !== undefined) {
    const {positions} = body;
    if (positions !== null) {
      if (!Array.isArray(positions) || positions.length > columnKeys.size) return {error: 'invalid_prefs'};
      if (positions.some((key) => typeof key !== 'string' || !columnKeys.has(key))) return {error: 'invalid_prefs'};
      if (new Set(positions).size !== positions.length) return {error: 'invalid_prefs'};
    }
    value.positions = positions;
  }

  if (body.widths !== undefined) {
    const {widths} = body;
    if (!isPlainObject(widths)) return {error: 'invalid_prefs'};
    for (const [key, width] of Object.entries(widths)) {
      if (!columnKeys.has(key)) return {error: 'invalid_prefs'};
      if (typeof width !== 'number' || !Number.isFinite(width) || width < WIDTH_MIN || width > WIDTH_MAX) {
        return {error: 'invalid_prefs'};
      }
    }
    value.widths = widths;
  }

  if (body.perPage !== undefined) {
    const {perPage} = body;
    if (perPage !== null && !PER_PAGE_CHOICES.includes(perPage)) return {error: 'invalid_prefs'};
    value.perPage = perPage;
  }

  if (body.filters !== undefined) {
    const parsed = parseFilters(body.filters);
    if (parsed.error) return {error: 'invalid_prefs'};
    value.filters = parsed.filters;
  }

  return {value};
}

// A stored value as the API gives it: always all four parts. Filters that no
// longer read (a filter the list dropped) are none, not an error.
function asLayout(stored) {
  if (!isPlainObject(stored)) return EMPTY;
  const filters = parseFilters(stored.filters ?? null);
  return {
    positions: Array.isArray(stored.positions) ? stored.positions : null,
    widths: isPlainObject(stored.widths) ? stored.widths : {},
    perPage: PER_PAGE_CHOICES.includes(stored.perPage) ? stored.perPage : null,
    filters: filters.error ? {} : filters.filters,
  };
}

export function apiPrefsRouter({hooks = null, log}) {
  const router = express.Router();

  // The table, the staff member and the table's column keys, or an answer.
  async function resolve(req, res) {
    const columnsOf = Object.hasOwn(TABLES, req.params.tableKey) ? TABLES[req.params.tableKey] : null;
    if (!columnsOf) {
      res.status(404).json({error: 'not_found'});
      return null;
    }

    // Every ID token of a staff member has `sub`. Without it there is no one
    // to keep a layout for.
    const {ctx} = req;
    if (!ctx.userId) {
      res.status(400).json({error: 'no_user'});
      return null;
    }

    const columns = await columnsOf({hooks, ctx, log});
    return {ctx, key: prefKey(req.params.tableKey), columnKeys: new Set(columns.map((column) => column.key))};
  }

  router.get('/table-cols/:tableKey', async (req, res, next) => {
    try {
      const found = await resolve(req, res);
      if (!found) return;
      res.json(asLayout(await found.ctx.repo.prefs.get(found.ctx.userId, found.key)));
    } catch (error) {
      next(error);
    }
  });

  router.put('/table-cols/:tableKey', async (req, res, next) => {
    try {
      const found = await resolve(req, res);
      if (!found) return;

      const checked = checkLayout(req.body, found.columnKeys);
      if (checked.error) {
        res.status(400).json({error: checked.error});
        return;
      }

      const stored = asLayout(await found.ctx.repo.prefs.get(found.ctx.userId, found.key));
      const layout = {...stored, ...checked.value};
      await found.ctx.repo.prefs.set(found.ctx.userId, found.key, layout);
      res.json(layout);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
