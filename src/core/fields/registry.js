// The field registry: the single description of what a field IS.
//
// One source of truth for the table, for validation, for the bulk operations of
// later stages and for the tool descriptions an MCP server will publish
// (HOOKS_AND_EXTENSIONS, section 4). The shape is ours, not Shopify's: where a
// field lives in Shopify is a separate file owned by the connector
// (connectors/shopify/fields.map.json), and the core never reads it.
//
// The `key` of a field is also the column it occupies in the mirror -
// `title`, `price`, `compare_at_price` and so on are columns of `products` and
// `variants` (DATA_MODEL, section 2). That is deliberate: it keeps the registry
// readable next to the schema. A field whose key is not a column would need a
// column mapping here, and there is none to be had yet - the first one to want
// it should add `mirror_column`, not guess.
//
// Idea taken from sbe-reference/woo-bulk-editor/data/fields.php: a declarative
// description with type, editability and an edit view, rather than knowledge
// spread through the table code. The PHP array itself is not carried over.

import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const CORE_FIELDS_FILE = path.join(HERE, 'fields.json');

export const ENTITIES = Object.freeze(['product', 'variant']);

// Types the registry understands at stages 0-4. A field of an unknown type is
// rejected rather than passed through: the table, the validator and the future
// bulk operations all switch on this value, and an unknown one would mean three
// different silent fallbacks.
export const FIELD_TYPES = Object.freeze([
  'string',
  'text',
  'money',
  'integer',
  'enum',
  'tags',
]);

// The probes with a person's own online token (D-121, S-88;
// core/access/edit-probe.js) - what tells, from Shopify, whether a person may
// change a field. Named by what each checked: `products` - productUpdate with a
// title; `prices` - productVariantsBulkUpdate with a price and a compare-at
// price (D-122). A probe writes exactly the fields that name it. An editable
// field names its probe; a field whose probe was not checked in an experiment
// names none (null), and no person but the store owner writes it. A new field
// gets a new probe, checked live, before it is released.
// Stage 9, step 2: `inventory` - the SKU and the barcode, written through the
// variant's inventory item (productVariantsBulkUpdate; tenant/020).
export const FIELD_PROBES = Object.freeze(['products', 'prices', 'inventory']);

// Returns a list of problems, empty when the field is usable.
export function validateField(field) {
  const problems = [];

  if (!field || typeof field !== 'object') return ['not an object'];

  if (typeof field.key !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(field.key)) {
    problems.push('key must be snake_case, start with a letter and fit in 64 characters');
  }
  if (!ENTITIES.includes(field.entity)) {
    problems.push(`entity must be one of ${ENTITIES.join(', ')}`);
  }
  if (!FIELD_TYPES.includes(field.type)) {
    problems.push(`type must be one of ${FIELD_TYPES.join(', ')}`);
  }
  if (typeof field.label !== 'string' || field.label.length === 0) {
    problems.push('label is required');
  }
  // Not cosmetic. This text is what an AI agent reads to decide whether it may
  // touch the field, so a field without one is a field nobody can use safely.
  if (typeof field.description !== 'string' || field.description.length === 0) {
    problems.push('description is required');
  }
  if (field.type === 'enum' && !Array.isArray(field.options)) {
    problems.push('an enum field needs an options array');
  }
  // D-121: who besides the owner may write a field is Shopify's answer to its
  // probe. An editable field says which probe - or null, none checked yet.
  if (field.editable === true && !('probe' in field)) {
    problems.push(`an editable field names its probe: one of ${FIELD_PROBES.join(', ')}, or null`);
  }
  if ('probe' in field && field.probe !== null && !FIELD_PROBES.includes(field.probe)) {
    problems.push(`probe must be one of ${FIELD_PROBES.join(', ')}, or null`);
  }
  // A new field writes in its probe's request at once, but no person besides
  // the owner writes it until an experiment shows the probe tells (D-121 item 2,
  // stage 9; MANUAL-TESTS M9-2): `probe_confirmed: false` until then.
  if ('probe_confirmed' in field && typeof field.probe_confirmed !== 'boolean') {
    problems.push('probe_confirmed is true or false');
  }

  return problems;
}

function normaliseField(field) {
  return Object.freeze({
    ...field,
    editable: field.editable === true,
    sortable: field.sortable === true,
    filterable: field.filterable === true,
    bulk_ops: Object.freeze([...(field.bulk_ops ?? [])]),
    validation: Object.freeze({...(field.validation ?? {})}),
    options: field.options ? Object.freeze([...field.options]) : null,
    probe: field.probe ?? null,
    probe_confirmed: field.probe_confirmed !== false,
    // Set by the extension loader on fields an extension contributed; core
    // fields have null, and that is the difference that decides whether a bad
    // field throws or is dropped.
    ext: field.ext ?? null,
  });
}

let coreFieldsCache = null;

export function loadCoreFields(file = CORE_FIELDS_FILE) {
  if (file === CORE_FIELDS_FILE && coreFieldsCache) return coreFieldsCache;

  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  const fields = parsed.fields ?? [];

  for (const field of fields) {
    const problems = validateField(field);
    if (problems.length > 0) {
      // Our own file. A broken one is a bug to fix before the process runs, not
      // a condition to degrade around.
      throw new Error(`Core field "${field?.key ?? '?'}" is invalid: ${problems.join('; ')}`);
    }
  }

  const result = fields.map(normaliseField);
  if (file === CORE_FIELDS_FILE) coreFieldsCache = result;
  return result;
}

export class FieldRegistry {
  #byKey;
  #ordered;

  constructor(fields) {
    this.#byKey = new Map(fields.map((f) => [f.key, f]));
    this.#ordered = Object.freeze([...fields]);
  }

  get size() {
    return this.#ordered.length;
  }

  has(key) {
    return this.#byKey.has(key);
  }

  get(key) {
    return this.#byKey.get(key) ?? null;
  }

  list() {
    return this.#ordered;
  }

  forEntity(entity) {
    return this.#ordered.filter((f) => f.entity === entity);
  }

  editable() {
    return this.#ordered.filter((f) => f.editable);
  }

  keys(entity = null) {
    return (entity ? this.forEntity(entity) : this.#ordered).map((f) => f.key);
  }

  // The mirror column a field occupies. Equal to the key today; a single place
  // to change if that ever stops being true.
  column(key) {
    return this.get(key)?.key ?? null;
  }
}

// Builds the registry for a shop context.
//
// Not cached per process on purpose: extension fields depend on which
// extensions that shop has enabled, and the loader's gate checks enablement per
// invocation (HOOKS_AND_EXTENSIONS, section 3). A caller that needs the
// registry many times in one request caches it on its own context.
//
// Duplicate and malformed extension fields are dropped with a warning rather
// than thrown: one bad extension must not take the products page down, and the
// same rule already governs everything else an extension does.
export async function buildFieldRegistry({hooks = null, ctx = null, extraFields = [], log = null} = {}) {
  const fields = [...loadCoreFields()];
  const seen = new Set(fields.map((f) => f.key));

  const candidates = [...extraFields];

  if (hooks) {
    const filtered = await hooks.applyFilters('fields.registry', candidates, ctx);
    candidates.length = 0;
    candidates.push(...(Array.isArray(filtered) ? filtered : []));
  }

  for (const candidate of candidates) {
    // A field already present as a core field, or contributed twice. Silently
    // overwriting would let an extension redefine `price` for everyone,
    // including the validator that guards writes to it.
    if (seen.has(candidate?.key)) {
      log?.warn('Field ignored: key already in the registry', {
        field: candidate?.key ?? null,
        ext: candidate?.ext ?? null,
      });
      continue;
    }

    const problems = validateField(candidate);
    if (problems.length > 0) {
      log?.warn('Field ignored: invalid description', {
        field: candidate?.key ?? null,
        ext: candidate?.ext ?? null,
        problems,
      });
      continue;
    }

    seen.add(candidate.key);
    fields.push(normaliseField(candidate));
  }

  return new FieldRegistry(fields);
}

// The probe that decides whether a person writes a core field (D-121): its
// name, or null - none checked, or one not yet confirmed by an experiment
// (`probe_confirmed: false`, stage 9) - and no person but the store owner
// writes the field. A field an extension added has none yet: the first
// extension that writes brings its probe and its experiment.
export function probeOfField(key) {
  const field = loadCoreFields().find((f) => f.key === key);
  return field?.probe_confirmed ? field.probe : null;
}

// Tests only.
export function resetCoreFieldsCache() {
  coreFieldsCache = null;
}
