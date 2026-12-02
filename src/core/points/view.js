// What the panel shows of a shop's points and plan (stage 7, step 5; D-124
// item 5, foundations §3.6): whether the points are low, whether a plan above
// the shop's exists, the copy of the subscription as the page reads it, and
// the address of the page of plans. Pure: GET /api/points reads, these shape.

import {planOf} from './business.js';
import {APP_HANDLE} from './plan-check.js';

const STORE_DOMAIN = /^([a-z0-9][a-z0-9-]*)\.myshopify\.com$/;

// Low (D-124 item 5): what may be spent is at most low_points_warning_percent
// of the cycle's points. A cycle that brought none - the paid cycle a trial
// joined (Q-066) - is measured against its plan's points: else its last few
// points would never be low. `available` - spendable(points).
export function pointsLow(points, available, business) {
  const base = points.cycle_allotted > 0 ? points.cycle_allotted : planOf(business, points.cycle_handle).points;
  return available * 100 <= business.lowPointsWarningPercent * base;
}

// Whether config/business.json has a plan with more points than `plan` - the
// button says "Upgrade plan" then, else "Change plan" (R-140).
export function planAbove(business, plan) {
  return Object.values(business.plans.handles).some((other) => other.points > plan.points);
}

// The copy of the subscription as the page shows it. `plan` - the plan the
// shop is on (currentPlanOf). A copy never checked - none yet, or the empty
// one an event of the feed made (checked_at 1970, step 4c) - says so:
// checkedAt null, "not checked yet" (the Revizor, 17.10 06:13).
export function planView(copy, plan) {
  const checked = copy !== null && copy !== undefined && new Date(copy.checked_at).getTime() > 0;
  return {
    handle: plan.handle,
    known: plan.known,
    status: copy?.status ?? 'none',
    frozen: Boolean(copy?.frozen),
    checkedAt: checked ? new Date(copy.checked_at) : null,
    checkedVia: checked ? copy.checked_via : null,
    failure: copy?.failure ?? null,
    failedAt: copy?.failed_at ? new Date(copy.failed_at) : null,
  };
}

// The page of plans of managed pricing for this shop (R-141):
// https://admin.shopify.com/store/<store>/charges/<app>/pricing_plans -
// <store>, the shop's domain without .myshopify.com; <app>, the app's handle.
// null when either is not of its shape: no button rather than a wrong page.
export function plansUrlOf(domain, appHandle) {
  const store = STORE_DOMAIN.exec(String(domain ?? ''))?.[1] ?? null;
  if (store === null || typeof appHandle !== 'string' || !APP_HANDLE.test(appHandle)) return null;
  return `https://admin.shopify.com/store/${store}/charges/${appHandle}/pricing_plans`;
}
