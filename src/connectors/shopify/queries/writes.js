// The documents of the write path (stage 3): the compare-and-set read and the
// two mutations of ARCHITECTURE section 8, as they are in 2026-07 (S-52, S-54).
//
// Assembled from fields.map.json like every read (I-021). The check reads a
// field through its read_fragment. A mutation answers with the product as the
// single-product read sees it - its fields and its first page of variants -
// so the mirror is written from the answer by the path every authoritative
// read takes, tombstones and versions included (I-089).

import {loadFieldMap} from '../mapper.js';
import {productSelection, variantSelection} from './selections.js';

// The node type a field lives on: the first part of its graphql_path.
export function nodeTypeOf(fieldKey, map = loadFieldMap()) {
  const entry = map.fields[fieldKey];
  if (!entry) throw new Error(`Field "${fieldKey}" is not in fields.map.json`);
  return entry.graphql_path.split('.')[0];
}

// Where a field's value is in a node the check returns: the name its
// read_fragment starts with ("price" for "price", "count" never for a nested
// one - no editable field has one).
export function answerKeyOf(fieldKey, map = loadFieldMap()) {
  const fragment = map.fields[fieldKey]?.read_fragment ?? '';
  const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(fragment);
  if (!match) throw new Error(`Field "${fieldKey}" has no readable fragment`);
  return match[0];
}

// What Shopify holds now in each of these fields, on each node asked for, in
// one request (ARCHITECTURE, section 8, step 7). A node that no longer exists
// comes back as null in its place (S-54). One point for a product and a
// variant (S-54; 1 requested / 1 actual on 26.09).
//
// `updatedAt` is read too, and is never compared: the check is by the field's
// value alone, so a change of stock or of another field is not a conflict. It
// stamps an edit whose mutation answer was lost and which this read finds
// written - the moment Shopify recorded it (changes.remote_applied_at, Q-045,
// I-106). A scalar field: the cost does not change.
export function writeCheckQuery(fieldKeys, {map = loadFieldMap()} = {}) {
  const byType = new Map();
  for (const key of new Set(fieldKeys)) {
    const type = nodeTypeOf(key, map);
    byType.set(type, [...(byType.get(type) ?? []), map.fields[key].read_fragment]);
  }
  const fragments = [...byType]
    .map(([type, parts]) => [
      `    ... on ${type} {`,
      '      id',
      '      updatedAt',
      ...[...new Set(parts)].map((part) => `      ${part}`),
      '    }',
    ].join('\n'))
    .join('\n');
  return `query writeCheck($ids: [ID!]!) {\n  nodes(ids: $ids) {\n${fragments}\n  }\n}`;
}

// The product as a mutation answers with it: the single-product read's
// selection, the first page of variants included.
function productAnswer(map) {
  return `    product {
${productSelection({map, indent: 6})}
      variants(first: $variantsFirst) {
        pageInfo {
          hasNextPage
          endCursor
        }
        edges {
          node {
${variantSelection({map, indent: 12})}
          }
        }
      }
    }`;
}

// A product's own fields (S-52): ProductUpdateInput, the input argument
// having been deprecated. userErrors are plain UserError - a field and a
// message, no code.
export function productUpdateMutation({map = loadFieldMap()} = {}) {
  return `mutation writeProduct($product: ProductUpdateInput!, $variantsFirst: Int!) {
  productUpdate(product: $product) {
${productAnswer(map)}
    userErrors {
      field
      message
    }
  }
}`;
}

// The variants of one product (S-52, S-54). allowPartialUpdates is left at
// its default, false: an update with one bad variant writes none of them, so
// no edit of the batch half-happens.
export function productVariantsBulkUpdateMutation({map = loadFieldMap()} = {}) {
  return `mutation writeVariants($productId: ID!, $variants: [ProductVariantsBulkInput!]!, $variantsFirst: Int!) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants) {
${productAnswer(map)}
    userErrors {
      field
      message
      code
    }
  }
}`;
}

// ─── The light answer of a mass operation (stage 5, step 4; D-094 item 2) ──────
//
// A mutation of a mass operation answers with the product's id and updatedAt
// and the fields the operation writes - each field's read_fragment from
// fields.map.json, so the set follows the registry and is not written for the
// price. The mirror is written from our new values and this updatedAt; the
// rest of the product comes with its webhook. S-70: 10 points asked and taken
// where the full answer asks 49 and takes 15.

// The read_fragments of the fields of `type` among `fieldKeys`, once each.
function lightFields(fieldKeys, type, map, indent) {
  const fragments = [...new Set(fieldKeys.filter((key) => nodeTypeOf(key, map) === type).map((key) => map.fields[key].read_fragment))];
  return fragments.map((fragment) => `${' '.repeat(indent)}${fragment}`).join('\n');
}

// A product's own fields, answered in `product`.
export function productUpdateLightMutation(fieldKeys, {map = loadFieldMap()} = {}) {
  const fields = lightFields(fieldKeys, 'Product', map, 6);
  return `mutation writeProductLight($product: ProductUpdateInput!) {
  productUpdate(product: $product) {
    product {
      id
      updatedAt${fields ? `\n${fields}` : ''}
    }
    userErrors {
      field
      message
    }
  }
}`;
}

// A product's variants, answered in `productVariants` - the variants the
// mutation updated - next to the product's id and updatedAt.
export function productVariantsBulkUpdateLightMutation(fieldKeys, {map = loadFieldMap()} = {}) {
  const fields = lightFields(fieldKeys, 'ProductVariant', map, 6);
  return `mutation writeVariantsLight($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants) {
    product {
      id
      updatedAt
    }
    productVariants {
      id${fields ? `\n${fields}` : ''}
    }
    userErrors {
      field
      message
      code
    }
  }
}`;
}
