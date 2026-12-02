# tests/fixtures

Real payloads, captured from the dev shop, not written by hand.

| file | source | contents |
|---|---|---|
| `products-bulk.jsonl` | a real bulk export of `bulk-editor-rwtej8o7.myshopify.com`, 2026-09-22 | 17 products and 26 variants of the Shopify demo catalogue (snowboards and a gift card), 43 rows |
| `webhook-products-create.json` | live delivery, 2026-09-22 20:06 | body of `products/create` for the test product "HELLO WORLD 2026" |
| `webhook-products-update.json` | live delivery, 2026-09-22 20:06 | body of `products/update` for the same product |
| `webhook-products-delete.json` | live delivery, 2026-09-22 20:09 | body of `products/delete` — **twenty bytes, only `id`** |
| `webhook-products-create-150-variants.json` | experiment S-34, 2026-09-22 20:31 | `products/create` of a product with 150 variants (Size × Color): `variants` has **100**, `variant_gids` has 150 |
| `webhook-products-update-150-variants-last-price.json` | experiment S-34, 2026-09-22 20:32 | `products/update` after a price edit of variant No. 150: the variant itself is **not** in `variants`, its `updated_at` shifted only in `variant_gids` |
| `product-read-description.json` | live read of `productWithVariantsQuery` (the product query, with `description(truncateAt: 1)`), 2026-10-17 09:19 | two responses: "Gift Card" with a description — `"description":"..."`, "The Inventory Not Tracked Snowboard" without a description — `""` (stage 8, step 3; S-92) |

The webhook bodies were taken from `job.data.body` of completed jobs of the `webhook` queue
(`webhook_log` does not store bodies — only headers and the outcome). The analysis of
what these deliveries showed is in DECISIONS, S-32.

There is no customer data, no orders and no secrets in these files — only the
catalogue of the test shop. Before putting a new sample here, check the same
thing: no `shpat_`, no addresses, no email, no signed links.

The numbers that Shopify reported for `products-bulk.jsonl` at the time of the export —
`objectCount: 43`, `rootObjectCount: 17`, `productsCount: 17 (EXACT)` — are recorded
in `tests/bulk-export.test.js` and in DECISIONS, S-30. The parsing test is checked
against exactly these, not against itself.
