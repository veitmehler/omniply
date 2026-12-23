/**
 * What a request to Oxylabs is worth, for the cost of a piece of content.
 *
 * Oxylabs is a monthly plan paid in advance: Veit, 2026-12-23: "I pay a flat fee of $50/mth for I think 50,000
 * credits", so about a tenth of a cent per credit. One request moves no prepaid balance of ours, but it uses up the
 * plan: a newsletter topic that needs sixty searches and page reads uses a share of the $50. Until 2026-12-23 these
 * requests were counted (ok / failed) but never valued, so they were missing from every cost.
 *
 * The values are Oxylabs' own list prices per 1,000 results for the smallest plans (their pricing page, read
 * 2026-12-23), which agree with his figure: Google search with JavaScript $1.35, other targets $1.00, a page read
 * with JavaScript rendering $1.50. Where the page gives a range the higher price is taken (uncertain spend counts as
 * cost). The price per GB of the residential proxy is NOT on their page: $8 is my estimate, rounded up.
 * Oxylabs bills successful results only, so a failed request is not valued. Correct a price here once and every
 * recorder follows.
 */
import { recordProviderSpend } from './net/call-stats'

export const OXYLABS_COST_USD = {
  googleSearch: 0.00135,
  otherResult: 0.001,
  renderedPage: 0.0015,
  proxyPerGb: 8,
} as const

/** The value of one successful Realtime API result. Pure. */
export function oxylabsResultCost(source: string, rendered = false): number {
  if (rendered) return OXYLABS_COST_USD.renderedPage
  return source === 'google_search' ? OXYLABS_COST_USD.googleSearch : OXYLABS_COST_USD.otherResult
}

/**
 * One successful Realtime API result. `source` is Oxylabs' own name for the kind of request (google_search,
 * youtube_search, universal); `rendered` = the page was asked for with JavaScript rendering.
 */
export function recordOxylabsResult(source: string, rendered = false): void {
  recordProviderSpend('oxylabs', `realtime:${source || 'unknown'}${rendered ? '+render' : ''}`, oxylabsResultCost(source, rendered))
}

/** A page carried by the residential proxy, valued by its size. */
export function recordOxylabsProxyBytes(bytes: number): void {
  if (!Number.isFinite(bytes) || bytes <= 0) return
  recordProviderSpend('oxylabs', 'residential-proxy', (bytes / 1_000_000_000) * OXYLABS_COST_USD.proxyPerGb)
}
