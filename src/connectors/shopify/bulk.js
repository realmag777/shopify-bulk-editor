// Bulk export: start it, wait for it, read it.
//
// The catalogue can be hundreds of megabytes, so nothing here ever holds the
// whole file. The download is consumed as a stream, split into lines, and
// grouped into one product with its variants at a time - which is possible in a
// single pass because Shopify guarantees a parent appears before its children
// (DECISIONS S-22). The only thing in memory at once is one product's variants.
//
// What this module does NOT do is decide anything about the mirror. It reports
// what the file contained and what the operation said; whether that is enough
// to delete products is D-044, and it is enforced by the sync worker.

import {
  BULK_OPERATION_RUN_QUERY,
  BULK_OPERATION_STATUS,
  BULK_OPERATION_CANCEL,
  BULK_STATUS,
  BULK_TERMINAL_STATUSES,
} from './queries/bulk-ops.js';
import {productsBulkQuery} from './queries/products-bulk.js';
import {parseGid} from './mapper.js';

export class BulkOperationError extends Error {
  constructor(message, {code = null, operation = null} = {}) {
    super(message);
    this.name = 'BulkOperationError';
    this.code = code;
    this.operation = operation;
  }
}

// How often to ask, and how long to keep asking. The finish webhook is the
// normal signal; this poll is the insurance for when it does not arrive
// (ARCHITECTURE, section 7), so it is deliberately unhurried.
export const POLL_INTERVAL_MS = 5_000;
export const POLL_TIMEOUT_MS = 60 * 60 * 1000;

function userErrorMessage(userErrors) {
  if (!Array.isArray(userErrors) || userErrors.length === 0) return null;
  return userErrors.map((e) => `${(e.field ?? []).join('.')}: ${e.message}`).join('; ');
}

// Starts the catalogue export. Returns the operation as Shopify created it.
export async function startProductsBulkQuery({client, shop, query = productsBulkQuery()}) {
  const data = await client.request(shop, BULK_OPERATION_RUN_QUERY, {
    variables: {query},
    label: 'bulkOperationRunQuery',
  });

  const result = data.bulkOperationRunQuery;
  const problem = userErrorMessage(result?.userErrors);

  if (problem) {
    // The usual one is another operation of the same type already running for
    // this shop. It is a refusal, not a failure to retry blindly.
    throw new BulkOperationError(`Shopify refused the bulk query: ${problem}`, {
      code: 'USER_ERROR',
    });
  }

  if (!result?.bulkOperation?.id) {
    throw new BulkOperationError('Shopify returned no bulk operation');
  }

  return result.bulkOperation;
}

export async function getBulkOperation({client, shop, id}) {
  const data = await client.request(shop, BULK_OPERATION_STATUS, {
    variables: {id},
    label: 'bulkOperationStatus',
  });

  if (!data.bulkOperation) {
    throw new BulkOperationError(`Bulk operation ${id} not found`, {code: 'NOT_FOUND'});
  }

  return data.bulkOperation;
}

export async function cancelBulkOperation({client, shop, id}) {
  const data = await client.request(shop, BULK_OPERATION_CANCEL, {
    variables: {id},
    label: 'bulkOperationCancel',
  });
  return data.bulkOperationCancel?.bulkOperation ?? null;
}

// Polls until the operation reaches a terminal status. Returns the operation
// whatever that status is: FAILED and CANCELED are answers, not exceptions, and
// what to do about them belongs to the caller.
export async function waitForBulkOperation({
  client,
  shop,
  id,
  log,
  sleep,
  now = () => Date.now(),
  pollMs = POLL_INTERVAL_MS,
  timeoutMs = POLL_TIMEOUT_MS,
}) {
  const startedAt = now();
  let lastObjectCount = null;

  for (;;) {
    const operation = await getBulkOperation({client, shop, id});

    if (BULK_TERMINAL_STATUSES.includes(operation.status)) return operation;

    if (operation.objectCount !== lastObjectCount) {
      lastObjectCount = operation.objectCount;
      log?.debug('Bulk operation running', {id, objectCount: operation.objectCount});
    }

    if (now() - startedAt > timeoutMs) {
      throw new BulkOperationError(`Bulk operation ${id} did not finish in time`, {
        code: 'POLL_TIMEOUT',
        operation,
      });
    }

    await sleep(pollMs);
  }
}

// ─── Reading the file ─────────────────────────────────────────────────────────

// Splits a byte or string stream into parsed JSON objects, one per line.
//
// Lines are not buffered as a whole file and not collected into an array: this
// is a generator so that a 400 MB export costs one line of memory at a time.
export async function* parseJsonl(chunks) {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let lineNumber = 0;

  const emit = function* (rawLine) {
    const line = rawLine.trim();
    if (line === '') return;
    lineNumber += 1;
    try {
      yield JSON.parse(line);
    } catch (error) {
      // The line itself is not quoted into the error. It is the merchant's
      // catalogue data, it can be long, and the line number is what anybody
      // investigating actually needs.
      throw new BulkOperationError(
        `Bulk result line ${lineNumber} is not valid JSON: ${error.message}`,
        {code: 'BAD_JSONL'}
      );
    }
  };

  for await (const chunk of chunks) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, {stream: true});

    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      yield* emit(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
    }
  }

  buffer += decoder.decode();
  yield* emit(buffer);
}

// Groups the flat stream back into products with their variants.
//
// One pass, no index of the whole catalogue: a line with __parentId belongs to
// the product currently open, because Shopify orders children after their
// parent. A child whose parent is not the open one is counted as an orphan and
// skipped - it would mean the ordering guarantee did not hold, and silently
// attaching it to the wrong product is the one outcome worse than dropping it.
export async function* groupProducts(nodes) {
  let current = null;
  let currentVariants = [];
  let orphans = 0;

  for await (const node of nodes) {
    const parsed = parseGid(node?.id);

    if (parsed?.type === 'Product' && !node.__parentId) {
      if (current) yield {product: current, variants: currentVariants, orphans: 0};
      current = node;
      currentVariants = [];
      continue;
    }

    if (parsed?.type === 'ProductVariant') {
      if (current && node.__parentId === current.id) {
        currentVariants.push(node);
      } else {
        orphans += 1;
      }
      continue;
    }

    // Some other node type: a media object, or a field added to the query
    // later. Not an error, just not ours to group.
  }

  if (current) yield {product: current, variants: currentVariants, orphans};
  else if (orphans > 0) yield {product: null, variants: [], orphans};
}

// Downloads the result file and hands each product to `onProduct`.
//
// Returns the tally the sync worker needs to decide whether the run was
// complete (D-044): how many products and variants were read, and how many
// lines could not be attached to a product.
export async function consumeBulkResult({
  url,
  onProduct,
  fetchImpl = globalThis.fetch,
  log = null,
}) {
  const response = await fetchImpl(url);

  if (!response.ok) {
    throw new BulkOperationError(`Bulk result download failed with ${response.status}`, {
      code: 'DOWNLOAD_FAILED',
    });
  }

  if (!response.body) {
    throw new BulkOperationError('Bulk result download returned no body', {
      code: 'DOWNLOAD_EMPTY',
    });
  }

  let products = 0;
  let variants = 0;
  let orphans = 0;

  for await (const group of groupProducts(parseJsonl(response.body))) {
    orphans += group.orphans;
    if (!group.product) continue;

    products += 1;
    variants += group.variants.length;
    await onProduct(group);
  }

  if (orphans > 0) {
    // Not fatal here, but it means the file did not line up. The count will not
    // match either, and D-044 will refuse to delete on the strength of it.
    log?.warn('Bulk result had lines with no product to attach to', {orphans});
  }

  return {products, variants, orphans};
}

export {BULK_STATUS, BULK_TERMINAL_STATUSES, productsBulkQuery};
