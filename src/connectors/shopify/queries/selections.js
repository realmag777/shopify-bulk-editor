// GraphQL selections, assembled from fields.map.json.
//
// Written this way so that a field described in the map cannot go missing from
// the query. Adding a column later means one JSON entry and nothing else, and
// the alternative - a hand-written document next to a hand-written map - drifts
// the first time somebody edits one of them (a test asserts they agree).
//
// Structural fields that are not registry fields (ids, handle, the preview
// image, variant ordering) come from the `mirror_extras` block of the same
// file: they are part of every read, but nothing edits them and nothing
// describes them to a user, so they are not fields.

import {loadFieldMap} from '../mapper.js';

function fragmentsFor(map, entityPath) {
  return Object.entries(map.fields)
    .filter(([, entry]) => entry.graphql_path.startsWith(`${entityPath}.`))
    .map(([, entry]) => entry.read_fragment);
}

function extrasFor(map, entity) {
  const extras = map.mirror_extras?.[entity] ?? {};
  return Object.entries(extras)
    .filter(([key]) => key !== '_comment')
    .map(([, fragment]) => fragment);
}

// Deduplicated: `id` and `title` appear as both a structural extra and, for the
// product, a registry field.
function selection(parts, indent) {
  const pad = ' '.repeat(indent);
  return [...new Set(parts)].map((part) => `${pad}${part}`).join('\n');
}

export function productSelection({map = loadFieldMap(), indent = 4} = {}) {
  return selection([...extrasFor(map, 'product'), ...fragmentsFor(map, 'Product')], indent);
}

export function variantSelection({map = loadFieldMap(), indent = 8} = {}) {
  return selection([...extrasFor(map, 'variant'), ...fragmentsFor(map, 'ProductVariant')], indent);
}
