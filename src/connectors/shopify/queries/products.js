// Ordinary (non-bulk) product reads: the counts, one product in full, and a
// page of products for reconciliation.
//
// The reconciliation page carries VARIANTS. An earlier version left them out
// on the belief that a connection costs about one point per object it may
// return, which would put 25 products x 100 variants near 2500 points - past
// the 1000-point ceiling of a single query (S-24). Measured on 2026-07 that
// belief is wrong: the requested cost grows far slower than `first`, and a full
// page of 250 products x 250 variants asks for 442 points and is accepted
// (S-37). So the page reads products with their variants in one query, and
// only a product whose variants do not fit (more than 250) is read again in
// full through productWithVariantsQuery - the same query a truncated webhook
// body falls back to (D-043).

import {productSelection, variantSelection} from './selections.js';

// The largest page a Shopify connection will return.
export const MAX_CONNECTION_PAGE = 250;

// `limit: null` is not decoration. The argument defaults to 10000, and without
// this a catalogue above that size reports exactly 10000 - which would make a
// perfectly good full sync look like a count mismatch and refuse to delete
// anything (DECISIONS S-25, D-044).
export const PRODUCTS_COUNT = `
query productsCount {
  productsCount(limit: null) {
    count
    precision
  }
}`.trim();

// How many products match a search - for reconciliation, how many changed
// since the mark. Ten points whatever the answer (S-37), which is what makes it
// the cheap first question before deciding how to read them (D-051).
export const PRODUCTS_COUNT_MATCHING = `
query productsCountMatching($query: String!) {
  productsCount(query: $query, limit: null) {
    count
    precision
  }
}`.trim();

export function productWithVariantsQuery({map} = {}) {
  return `
query productWithVariants($id: ID!, $variantsFirst: Int!, $after: String) {
  product(id: $id) {
${productSelection({map, indent: 4})}
    variants(first: $variantsFirst, after: $after) {
      pageInfo {
        hasNextPage
        endCursor
      }
      edges {
        node {
${variantSelection({map, indent: 10})}
        }
      }
    }
  }
}`.trim();
}

// Oldest change first (sortKey UPDATED_AT, ascending): whatever does not fit
// in the page is newer than everything that did, which is what lets the
// reconciliation mark advance to the last product read and leave the rest for
// the next run (D-051).
export function productsPageQuery({map} = {}) {
  return `
query productsPage($first: Int!, $after: String, $query: String, $variantsFirst: Int!) {
  products(first: $first, after: $after, query: $query, sortKey: UPDATED_AT) {
    pageInfo {
      hasNextPage
      endCursor
    }
    edges {
      node {
${productSelection({map, indent: 8})}
        variants(first: $variantsFirst) {
          pageInfo {
            hasNextPage
            endCursor
          }
          edges {
            node {
${variantSelection({map, indent: 14})}
            }
          }
        }
      }
    }
  }
}`.trim();
}

// The search syntax Shopify expects for "changed since". The timestamp is
// ISO 8601; the comparison is exclusive on the low end, and we deliberately
// overlap by a margin rather than trusting clocks to agree to the second.
export function updatedSinceFilter(isoTimestamp) {
  return `updated_at:>'${isoTimestamp}'`;
}
