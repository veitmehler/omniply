/**
 * What a paid call is FOR: the piece of content (or the job, or the request) it belongs to.
 *
 * Spend is measured in one place, where a call leaves for its provider (lib/net/call-stats.ts →
 * recordProviderSpend). That place knows the provider and the model but not the purpose, and until 2026-12-23 the
 * purpose was left to call sites to write down (LLMUsage); about twenty paid paths never did, so the cost of one
 * newsletter issue was a guess. The scope set here travels with the work through every await (AsyncLocalStorage),
 * so the measuring point can read it and no call site has to remember anything. A call made outside every scope is
 * still counted, as "unattributed": uncertain spend counts as cost.
 *
 * Kinds in use:
 *   newsletter        one client's issue                     refId = Newsletter.id
 *   newsletter-topic  research shared by every issue written from one calendar topic (video, recipe, teaser
 *                     pages)                                 refId = NewsletterTopic.id
 *   article           one article job, all its stages        refId = ArticleJob.id
 *   social            one social automation run              refId = SocialAutomationRun.id
 *   onboarding        one account's onboarding               refId = Account.id
 *   worker            any other background job               part  = the queue's name
 *   api               any other web request                  part  = the route
 */
import { AsyncLocalStorage } from 'node:async_hooks'

export interface CostScope {
  kind: string
  refId?: string | null
  userId?: string | null
  /** The section or stage inside the piece: "letter", "teasers", "step 9", "cover". */
  part?: string | null
  /** Put before every part named inside this scope: "regenerated: " keeps a second writing apart from the first. */
  partPrefix?: string | null
}

const store = new AsyncLocalStorage<CostScope>()

/** Run `fn` with every paid call inside it counted for `scope`. An inner scope replaces the outer one. */
export function runInCostScope<T>(scope: CostScope, fn: () => T): T {
  return store.run({ ...scope }, fn)
}

/** Same piece, named section: keeps the current scope and sets its part. Outside any scope it only names the part. */
export function withCostPart<T>(part: string, fn: () => T): T {
  const cur = store.getStore()
  return store.run({ ...(cur ?? { kind: UNATTRIBUTED }), part }, fn)
}

/**
 * Like runInCostScope, but only when no piece is being counted yet. For functions reached both from a job that has
 * already said what it is working on and from a web request that has not.
 */
export function runInCostScopeIfNone<T>(scope: CostScope, fn: () => T): T {
  const cur = store.getStore()
  if (cur && cur.kind !== 'worker' && cur.kind !== 'api' && cur.kind !== UNATTRIBUTED) return fn()
  return store.run({ ...scope }, fn)
}

/** The account's user, once the work has looked it up (a job often starts with only its own id). */
export function noteCostUser(userId: string | null | undefined): void {
  const cur = store.getStore()
  if (cur && userId && !cur.userId) cur.userId = userId
}

export function currentCostScope(): CostScope | undefined {
  return store.getStore()
}

/** The part as it is written down: the scope's prefix, then the part. null when neither is set. */
export function costPartOf(scope: CostScope | undefined): string | null {
  if (!scope) return null
  const part = `${scope.partPrefix ?? ''}${scope.part ?? ''}`.trim()
  return part ? part.slice(0, 120) : null
}

/** The kind written for spend that no scope claimed. */
export const UNATTRIBUTED = 'unattributed'
