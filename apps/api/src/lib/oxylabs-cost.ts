/**
 * What a request to Oxylabs is worth, for the cost of a piece of content.
 *
 * Oxylabs is a plan with an allowance (System Health lists it as "quota"), so one request moves no prepaid balance.
 * It is still paid for: a newsletter issue that needs forty searches and page reads uses a share of the plan. Until
 * 2026-12-23 these requests were counted (ok / failed) but never valued, so they were missing from every cost.
 *
 * ESTIMATES, rounded up on purpose (uncertain spend counts as cost). They are the list prices of the pay-as-you-go
 * plans as I know them, not this account's contract: correct them here once and every recorder follows.
 *   - one successful result from the Realtime API (search page, video search, page read): $2.00 per 1,000
 *   - traffic through the residential proxy: $8.00 per GB
 * Oxylabs bills successful results only, so a failed request is not valued.
 */
import { recordProviderSpend } from './net/call-stats'

export const OXYLABS_COST_USD = {
  realtimeResult: 0.002,
  proxyPerGb: 8,
} as const

/** One successful Realtime API result. `source` is Oxylabs' own name for the kind of request (google_search, universal, …). */
export function recordOxylabsResult(source: string): void {
  recordProviderSpend('oxylabs', `realtime:${source || 'unknown'}`, OXYLABS_COST_USD.realtimeResult)
}

/** A page carried by the residential proxy, valued by its size. */
export function recordOxylabsProxyBytes(bytes: number): void {
  if (!Number.isFinite(bytes) || bytes <= 0) return
  recordProviderSpend('oxylabs', 'residential-proxy', (bytes / 1_000_000_000) * OXYLABS_COST_USD.proxyPerGb)
}
