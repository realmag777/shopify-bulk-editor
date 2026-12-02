// How big a portion of a mass operation is (stage 5, step 4; D-094).
//
// A shop's turn of writing is the edits of cells first, then one portion of
// the running operation (workers/write.js). The portion is as many products as
// fit into one turn, DRAIN_QUOTA_MS, at the pace the operation can go - the
// smaller of two ceilings (plan of stage 5, item 4):
//   - the budget's: the bucket's restore rate over the points a product takes;
//   - the latency's: the requests in flight over one round trip.
// Standard: min(100 / 10, 16 / 0.6) × 5 s = 50 products. Plus: min(1000 / 10,
// 26.7) × 5 s ≈ 133. The window between the compare-and-set read of a product
// and its write is no longer than the portion.

// A portion's products at most: the compare-and-set read of up to 250 nodes
// costs one point (S-70), and a longer portion is a longer window.
export const PORTION_MAX_PRODUCTS = 250;

// Before this process has seen an answer of the operation (S-70): 10 points a
// product with the light answer, and 16 in flight gave 26.5 products a second,
// a round trip of ~0.6 s each.
export const DEFAULT_POINTS_PER_PRODUCT = 10;
export const DEFAULT_ROUND_TRIP_MS = 600;
// Standard's, when the shop's bucket is not known yet (S-24).
export const DEFAULT_RESTORE_RATE = 100;

const positive = (value, fallback) => (Number.isFinite(value) && value > 0 ? value : fallback);

// Products a second the operation can go at.
export function operationPace({restoreRate, pointsPerProduct, roundTripMs, maxInFlight}) {
  const budget = positive(restoreRate, DEFAULT_RESTORE_RATE) / positive(pointsPerProduct, DEFAULT_POINTS_PER_PRODUCT);
  const latency = positive(maxInFlight, 1) / (positive(roundTripMs, DEFAULT_ROUND_TRIP_MS) / 1000);
  return Math.min(budget, latency);
}

// Products in the next portion: at least one, at most PORTION_MAX_PRODUCTS.
export function portionSize({quotaMs, ...pace}) {
  const products = Math.ceil(operationPace(pace) * (positive(quotaMs, 1) / 1000));
  return Math.max(1, Math.min(PORTION_MAX_PRODUCTS, products));
}

// A figure kept across portions: the new measure counts for `weight` of it.
export function smoothed(previous, measured, weight = 0.3) {
  if (!Number.isFinite(measured) || measured <= 0) return previous;
  if (!Number.isFinite(previous) || previous <= 0) return measured;
  return previous + (measured - previous) * weight;
}
