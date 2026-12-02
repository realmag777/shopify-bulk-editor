// The bulk export query: the whole catalogue, products and variants, in one
// asynchronous operation (ARCHITECTURE, section 7).
//
// Two things about bulk queries that are not obvious from an ordinary one
// (DECISIONS S-22):
//
//   - Pagination arguments are ignored. `first` is not written here at all,
//     because writing it would suggest it does something.
//   - Nested connections are flattened in the result: every variant becomes its
//     own JSONL line carrying __parentId, and a parent always appears before
//     its children. That guarantee is what lets bulk.js group in one pass
//     without holding the catalogue in memory.

import {productSelection, variantSelection} from './selections.js';

export function productsBulkQuery({map} = {}) {
  return `
{
  products {
    edges {
      node {
${productSelection({map, indent: 8})}
        variants {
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
