/**
 * What one piece of content cost to make, read from the measured spend (ProviderSpend).
 *
 * Every paid call is measured where it leaves for its provider and carries what it was for (lib/cost-scope.ts), so
 * a cost sheet is nothing but a sum over those rows. Nothing here estimates: a piece written before 2026-12-23 has
 * no rows and is reported as "not measured", never as zero.
 *
 * A newsletter issue's cost has three parts that are shown apart, because they answer different questions:
 *   - its first writing, section by section;
 *   - what regenerations and fixes added afterwards;
 *   - the research of its calendar topic (video, recipe, teaser pages), which every issue written from that topic
 *     shares. The sheet shows the research in full and the issue's share: the total divided by the issues written
 *     from the topic so far. One client alone carries all of it; with forty clients on a calendar it is a fortieth.
 * Social posts made from the issue are a fourth line, kept out of the issue's total: they are their own product.
 */
import { prisma } from '@omniply/shared'

export interface SpendRow {
  provider: string
  model: string
  part: string | null
  cost: number
  calls: number
}

export interface SheetLine {
  part: string
  cost: number
  calls: number
  /** Dollars per provider inside this line. */
  providers: Record<string, number>
}

export const NO_PART = 'no section named'
const LATER = /^(regenerated: |fix: )/

const round = (n: number): number => Number(n.toFixed(6))
const sum = (rows: Array<{ cost: number }>): number => round(rows.reduce((acc, r) => acc + r.cost, 0))

/** One line per section, dearest first. Pure. */
export function linesOf(rows: SpendRow[]): SheetLine[] {
  const by = new Map<string, SheetLine>()
  for (const r of rows) {
    const part = r.part?.trim() || NO_PART
    let line = by.get(part)
    if (!line) {
      line = { part, cost: 0, calls: 0, providers: {} }
      by.set(part, line)
    }
    line.cost += r.cost
    line.calls += r.calls
    line.providers[r.provider] = (line.providers[r.provider] ?? 0) + r.cost
  }
  return [...by.values()]
    .map((l) => ({ ...l, cost: round(l.cost), providers: Object.fromEntries(Object.entries(l.providers).map(([k, v]) => [k, round(v)])) }))
    .sort((a, b) => b.cost - a.cost)
}

/** The first writing apart from what regenerations and fixes added. Pure. */
export function splitWritings(rows: SpendRow[]): { first: SpendRow[]; later: SpendRow[] } {
  return { first: rows.filter((r) => !LATER.test(r.part ?? '')), later: rows.filter((r) => LATER.test(r.part ?? '')) }
}

/** An issue's share of its topic's research. With no issue counted yet the one asking carries all of it. Pure. */
export function shareOf(total: number, issuesFromTopic: number): number {
  return round(total / Math.max(1, issuesFromTopic))
}

export function byProvider(rows: SpendRow[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const r of rows) out[r.provider] = round((out[r.provider] ?? 0) + r.cost)
  return out
}

const ROW = { provider: true, model: true, part: true, cost: true, calls: true } as const
/** Issues that exist as issues: a failed or unwritten row has had no use of the topic's research. */
const WRITTEN = ['ready_for_review', 'approved', 'scheduled', 'sent']

export interface NewsletterCostSheet {
  newsletter: { id: string; topic: string; date: string; status: string; client: string; createdAt: string }
  /** false = written before spend carried its purpose (2026-12-23): there is nothing to add up. */
  measured: boolean
  firstWriting: { lines: SheetLine[]; total: number }
  laterWritings: { lines: SheetLine[]; total: number }
  sharedResearch: { topicId: string; lines: SheetLine[]; total: number; issuesFromTopic: number; share: number }
  socialPosts: { runs: number; total: number }
  /** First writing + later writings + the share of the topic's research. */
  total: number
  /** The same with the topic's research in full: what this issue costs when no other client shares the topic. */
  totalCarryingAllResearch: number
  byProvider: Record<string, number>
  /** The figure the writer itself kept on the issue until now (its own model calls only), for comparison. */
  earlierFigure: number
}

export async function newsletterCostSheet(newsletterId: string): Promise<NewsletterCostSheet | null> {
  const nl = await prisma.newsletter.findUnique({
    where: { id: newsletterId },
    select: { id: true, status: true, cost: true, createdAt: true, topicId: true, topic: { select: { topic: true, date: true } }, user: { select: { name: true, email: true } } },
  })
  if (!nl) return null
  const [own, topicRows, issuesFromTopic, runs] = await Promise.all([
    prisma.providerSpend.findMany({ where: { kind: 'newsletter', refId: nl.id }, select: ROW }),
    prisma.providerSpend.findMany({ where: { kind: 'newsletter-topic', refId: nl.topicId }, select: ROW }),
    prisma.newsletter.count({ where: { topicId: nl.topicId, status: { in: WRITTEN } } }),
    prisma.socialAutomationRun.findMany({ where: { newsletterId: nl.id }, select: { id: true } }),
  ])
  const social = runs.length ? await prisma.providerSpend.findMany({ where: { kind: 'social', refId: { in: runs.map((r) => r.id) } }, select: ROW }) : []
  const { first, later } = splitWritings(own)
  const researchTotal = sum(topicRows)
  const share = shareOf(researchTotal, issuesFromTopic)
  const ownTotal = sum(own)
  return {
    newsletter: { id: nl.id, topic: nl.topic.topic, date: nl.topic.date.toISOString(), status: nl.status, client: nl.user.name || nl.user.email, createdAt: nl.createdAt.toISOString() },
    measured: own.length + topicRows.length > 0,
    firstWriting: { lines: linesOf(first), total: sum(first) },
    laterWritings: { lines: linesOf(later), total: sum(later) },
    sharedResearch: { topicId: nl.topicId, lines: linesOf(topicRows), total: researchTotal, issuesFromTopic, share },
    socialPosts: { runs: runs.length, total: sum(social) },
    total: round(ownTotal + share),
    totalCarryingAllResearch: round(ownTotal + researchTotal),
    byProvider: byProvider([...own, ...topicRows]),
    earlierFigure: nl.cost,
  }
}

export interface ArticleCostSheet {
  article: { id: string; topic: string; status: string; client: string; createdAt: string }
  measured: boolean
  lines: SheetLine[]
  total: number
  socialPosts: { runs: number; total: number }
  byProvider: Record<string, number>
  earlierFigure: number
}

export async function articleCostSheet(jobId: string): Promise<ArticleCostSheet | null> {
  const job = await prisma.articleJob.findUnique({
    where: { id: jobId },
    select: { id: true, status: true, totalCost: true, createdAt: true, topic: { select: { topic: true } }, user: { select: { name: true, email: true } } },
  })
  if (!job) return null
  const [own, runs] = await Promise.all([
    prisma.providerSpend.findMany({ where: { kind: 'article', refId: job.id }, select: ROW }),
    prisma.socialAutomationRun.findMany({ where: { jobId: job.id }, select: { id: true } }),
  ])
  const social = runs.length ? await prisma.providerSpend.findMany({ where: { kind: 'social', refId: { in: runs.map((r) => r.id) } }, select: ROW }) : []
  return {
    article: { id: job.id, topic: job.topic.topic, status: job.status, client: job.user.name || job.user.email, createdAt: job.createdAt.toISOString() },
    measured: own.length > 0,
    lines: linesOf(own),
    total: sum(own),
    socialPosts: { runs: runs.length, total: sum(social) },
    byProvider: byProvider(own),
    earlierFigure: job.totalCost,
  }
}

export interface CostOverview {
  since: string
  days: number
  /** Everything the providers were sent in the window, measured at the wire. */
  total: number
  /** The part of it measured before spend carried its purpose (rows without a kind). */
  beforePurpose: number
  byKind: Array<{ kind: string; cost: number; calls: number }>
  byProvider: Array<{ provider: string; cost: number; calls: number }>
  /** Spend no piece claimed: background jobs, web requests, and calls outside every scope. By queue or route. */
  notForAPiece: Array<{ kind: string; part: string; cost: number; calls: number }>
  newsletters: Array<{ id: string; topic: string; date: string; client: string; status: string; own: number; researchShare: number; total: number }>
  articles: Array<{ id: string; topic: string; client: string; status: string; total: number }>
  averages: { newsletter: number | null; article: number | null }
}

/**
 * Purposes that belong to no piece of this server: background jobs, web requests, calls outside every scope, and
 * what the other server spent (lib/system-health/spend-link.ts), whose own purpose there is kept as the part.
 */
export const NOT_FOR_A_PIECE = ['worker', 'api', 'unattributed', 'staging']

export async function costOverview(days: number): Promise<CostOverview> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
  const at = { gte: since }
  const [kinds, providers, loose, nlSpend, artSpend] = await Promise.all([
    prisma.providerSpend.groupBy({ by: ['kind'], where: { at }, _sum: { cost: true, calls: true } }),
    prisma.providerSpend.groupBy({ by: ['provider'], where: { at }, _sum: { cost: true, calls: true } }),
    prisma.providerSpend.groupBy({ by: ['kind', 'part'], where: { at, kind: { in: NOT_FOR_A_PIECE } }, _sum: { cost: true, calls: true } }),
    prisma.providerSpend.groupBy({ by: ['refId'], where: { at, kind: 'newsletter', refId: { not: null } }, _sum: { cost: true } }),
    prisma.providerSpend.groupBy({ by: ['refId'], where: { at, kind: 'article', refId: { not: null } }, _sum: { cost: true } }),
  ])
  const nlIds = nlSpend.map((r) => r.refId as string)
  const artIds = artSpend.map((r) => r.refId as string)
  const [nls, arts] = await Promise.all([
    nlIds.length ? prisma.newsletter.findMany({ where: { id: { in: nlIds } }, select: { id: true, status: true, topicId: true, topic: { select: { topic: true, date: true } }, user: { select: { name: true, email: true } } } }) : [],
    artIds.length ? prisma.articleJob.findMany({ where: { id: { in: artIds } }, select: { id: true, status: true, topic: { select: { topic: true } }, user: { select: { name: true, email: true } } } }) : [],
  ])
  const topicIds = [...new Set(nls.map((n) => n.topicId))]
  const [topicSpend, topicIssues] = await Promise.all([
    topicIds.length ? prisma.providerSpend.groupBy({ by: ['refId'], where: { kind: 'newsletter-topic', refId: { in: topicIds } }, _sum: { cost: true } }) : [],
    topicIds.length ? prisma.newsletter.groupBy({ by: ['topicId'], where: { topicId: { in: topicIds }, status: { in: WRITTEN } }, _count: true }) : [],
  ])
  const researchOf = new Map(topicSpend.map((t) => [t.refId as string, t._sum.cost ?? 0]))
  const issuesOf = new Map(topicIssues.map((t) => [t.topicId, t._count]))
  const ownOf = new Map(nlSpend.map((r) => [r.refId as string, r._sum.cost ?? 0]))
  const artOf = new Map(artSpend.map((r) => [r.refId as string, r._sum.cost ?? 0]))

  const newsletters = nls
    .map((n) => {
      const own = round(ownOf.get(n.id) ?? 0)
      const researchShare = shareOf(researchOf.get(n.topicId) ?? 0, issuesOf.get(n.topicId) ?? 0)
      return { id: n.id, topic: n.topic.topic, date: n.topic.date.toISOString(), client: n.user.name || n.user.email, status: n.status, own, researchShare, total: round(own + researchShare) }
    })
    .sort((a, b) => b.date.localeCompare(a.date))
  const articles = arts
    .map((a) => ({ id: a.id, topic: a.topic.topic, client: a.user.name || a.user.email, status: a.status, total: round(artOf.get(a.id) ?? 0) }))
    .sort((a, b) => b.total - a.total)
  // An average only over pieces that were finished: a failed run's spend is real, but it is not the cost of an issue.
  const doneNl = newsletters.filter((n) => WRITTEN.includes(n.status))
  const doneArt = articles.filter((a) => !['failed', 'pending', 'in_progress'].includes(a.status))
  const avg = (xs: number[]): number | null => (xs.length ? round(xs.reduce((a, b) => a + b, 0) / xs.length) : null)

  return {
    since: since.toISOString(),
    days,
    total: round(kinds.reduce((acc, k) => acc + (k._sum.cost ?? 0), 0)),
    beforePurpose: round(kinds.filter((k) => k.kind === null).reduce((acc, k) => acc + (k._sum.cost ?? 0), 0)),
    byKind: kinds
      .filter((k) => k.kind !== null)
      .map((k) => ({ kind: k.kind as string, cost: round(k._sum.cost ?? 0), calls: k._sum.calls ?? 0 }))
      .sort((a, b) => b.cost - a.cost),
    byProvider: providers.map((p) => ({ provider: p.provider, cost: round(p._sum.cost ?? 0), calls: p._sum.calls ?? 0 })).sort((a, b) => b.cost - a.cost),
    notForAPiece: loose
      .map((l) => ({ kind: l.kind as string, part: l.part ?? NO_PART, cost: round(l._sum.cost ?? 0), calls: l._sum.calls ?? 0 }))
      .sort((a, b) => b.cost - a.cost)
      .slice(0, 40),
    newsletters,
    articles,
    averages: { newsletter: avg(doneNl.map((n) => n.total)), article: avg(doneArt.map((a) => a.total)) },
  }
}
