'use client'

/**
 * Admin › Costs › Cost per piece (2026-12-23).
 *
 * What one newsletter issue and one article cost to make, measured where each paid call leaves for its provider
 * (apps/api/src/lib/cost-scope.ts, cost-sheet.ts). The older Costs page adds up what call sites wrote down
 * themselves and misses about twenty paid paths; this one is a sum over the measured spend, so everything on it
 * adds up to what the providers were sent. All numbers come from GET /api/admin/costs/pieces and the two sheets.
 */
import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { Loader2, X } from 'lucide-react'
import { KpiCard } from '@/components/admin/KpiCard'
import { cn } from '@/lib/utils'

interface SheetLine {
  part: string
  cost: number
  calls: number
  providers: Record<string, number>
}
interface Overview {
  since: string
  days: number
  total: number
  beforePurpose: number
  byKind: Array<{ kind: string; cost: number; calls: number }>
  byProvider: Array<{ provider: string; cost: number; calls: number }>
  notForAPiece: Array<{ kind: string; part: string; cost: number; calls: number }>
  newsletters: Array<{ id: string; topic: string; date: string; client: string; status: string; own: number; researchShare: number; total: number }>
  articles: Array<{ id: string; topic: string; client: string; status: string; total: number }>
  averages: { newsletter: number | null; article: number | null }
}
interface NewsletterSheet {
  newsletter: { id: string; topic: string; date: string; status: string; client: string }
  measured: boolean
  firstWriting: { lines: SheetLine[]; total: number }
  laterWritings: { lines: SheetLine[]; total: number }
  sharedResearch: { lines: SheetLine[]; total: number; issuesFromTopic: number; share: number }
  socialPosts: { runs: number; total: number }
  total: number
  totalCarryingAllResearch: number
  byProvider: Record<string, number>
  earlierFigure: number
}
interface ArticleSheet {
  article: { id: string; topic: string; status: string; client: string }
  measured: boolean
  lines: SheetLine[]
  total: number
  socialPosts: { runs: number; total: number }
  byProvider: Record<string, number>
  earlierFigure: number
}

const usd = (n: number | null | undefined): string => (n === null || n === undefined ? 'n/a' : `$${n.toFixed(n !== 0 && Math.abs(n) < 0.1 ? 4 : 2)}`)
const day = (iso: string): string => iso.slice(0, 10)

const KIND_LABEL: Record<string, string> = {
  newsletter: 'Newsletter issues',
  'newsletter-topic': 'Newsletter topic research (shared)',
  article: 'Articles',
  social: 'Social posts',
  onboarding: 'Onboarding',
  worker: 'Other background jobs',
  api: 'Other web requests',
  unattributed: 'Unattributed',
  staging: 'Staging server (tests)',
}

/** Purposes that belong to no piece of this server (the API's NOT_FOR_A_PIECE). */
const NOT_FOR_A_PIECE = ['worker', 'api', 'unattributed', 'staging']

function Lines({ lines, empty }: { lines: SheetLine[]; empty: string }) {
  if (lines.length === 0) return <p className="px-4 py-3 text-sm text-muted-foreground">{empty}</p>
  return (
    <div className="divide-y divide-border">
      {lines.map((l) => (
        <div key={l.part} className="flex items-center justify-between gap-4 px-4 py-2 text-sm">
          <div className="min-w-0">
            <span className="text-foreground">{l.part}</span>
            <span className="ml-2 text-xs text-muted-foreground">
              {l.calls} {l.calls === 1 ? 'call' : 'calls'} ·{' '}
              {Object.entries(l.providers)
                .map(([p, c]) => `${p} ${usd(c)}`)
                .join(', ')}
            </span>
          </div>
          <span className="shrink-0 font-mono text-foreground">{usd(l.cost)}</span>
        </div>
      ))}
    </div>
  )
}

function Block({ title, total, children }: { title: string; total?: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-border bg-card">
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
        {total !== undefined && <span className="font-mono text-sm font-semibold text-foreground">{total}</span>}
      </div>
      {children}
    </div>
  )
}

export default function CostPerPiecePage() {
  const [days, setDays] = useState(30)
  const [data, setData] = useState<Overview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [open, setOpen] = useState<{ kind: 'newsletter' | 'article'; id: string } | null>(null)
  const [sheet, setSheet] = useState<NewsletterSheet | ArticleSheet | null>(null)
  const [sheetError, setSheetError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(`/api/admin/costs/pieces?days=${days}`)
      if (!res.ok) throw new Error(`The cost overview could not be loaded (${res.status}).`)
      setData((await res.json()) as Overview)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The cost overview could not be loaded.')
    } finally {
      setLoading(false)
    }
  }, [days])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setSheet(null)
    setSheetError(null)
    fetch(`/api/admin/costs/${open.kind}/${encodeURIComponent(open.id)}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`This cost sheet could not be loaded (${res.status}).`)
        return res.json()
      })
      .then((json) => {
        if (!cancelled) setSheet(json as NewsletterSheet | ArticleSheet)
      })
      .catch((err) => {
        if (!cancelled) setSheetError(err instanceof Error ? err.message : 'This cost sheet could not be loaded.')
      })
    return () => {
      cancelled = true
    }
  }, [open])

  const forPieces = data ? data.byKind.filter((k) => !NOT_FOR_A_PIECE.includes(k.kind)).reduce((a, k) => a + k.cost, 0) : 0
  const notForPieces = data ? data.byKind.filter((k) => NOT_FOR_A_PIECE.includes(k.kind)).reduce((a, k) => a + k.cost, 0) : 0

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-foreground">Cost per piece</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Measured where each paid call leaves for its provider. Pieces written before December 23, 2026 carry no purpose and are not listed.{' '}
            <Link href="/admin/costs" className="underline">
              Earlier cost page
            </Link>
          </p>
        </div>
        <div className="flex items-center gap-2 text-sm">
          {[7, 30, 90].map((d) => (
            <button
              key={d}
              type="button"
              onClick={() => setDays(d)}
              className={cn('rounded px-2.5 py-1 text-xs font-medium transition-colors', days === d ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:text-foreground')}
            >
              {d}d
            </button>
          ))}
        </div>
      </div>

      {loading && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading
        </p>
      )}
      {error && <p className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-300">{error}</p>}

      {data && (
        <>
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            <KpiCard title="One newsletter issue" value={usd(data.averages.newsletter)} sub="Average of finished issues, with their share of topic research" />
            <KpiCard title="One article" value={usd(data.averages.article)} sub="Average of finished articles, all stages" />
            <KpiCard title="Spent on pieces" value={usd(forPieces)} sub={`Last ${data.days} days`} />
            <KpiCard title="Not for a piece" value={usd(notForPieces)} sub="Background jobs, web requests, unattributed, staging server" accent={notForPieces > forPieces && notForPieces > 1 ? 'yellow' : 'default'} />
          </div>

          <div className="grid gap-6 lg:grid-cols-2">
            <Block title="What the money went to" total={usd(data.total)}>
              <div className="divide-y divide-border">
                {data.byKind.length === 0 && <p className="px-4 py-6 text-center text-sm text-muted-foreground">Nothing measured in this window yet.</p>}
                {data.byKind.map((k) => (
                  <div key={k.kind} className="flex items-center justify-between px-4 py-2.5 text-sm">
                    <span className="text-foreground">
                      {KIND_LABEL[k.kind] ?? k.kind} <span className="text-xs text-muted-foreground">{k.calls} calls</span>
                    </span>
                    <span className="font-mono text-foreground">{usd(k.cost)}</span>
                  </div>
                ))}
                {data.beforePurpose > 0 && (
                  <div className="flex items-center justify-between px-4 py-2.5 text-sm">
                    <span className="text-muted-foreground">Measured before spend carried its purpose</span>
                    <span className="font-mono text-muted-foreground">{usd(data.beforePurpose)}</span>
                  </div>
                )}
              </div>
            </Block>
            <Block title="By provider" total={usd(data.total)}>
              <div className="divide-y divide-border">
                {data.byProvider.map((p) => (
                  <div key={p.provider} className="flex items-center justify-between px-4 py-2.5 text-sm">
                    <span className="text-foreground">
                      {p.provider} <span className="text-xs text-muted-foreground">{p.calls} calls</span>
                    </span>
                    <span className="font-mono text-foreground">{usd(p.cost)}</span>
                  </div>
                ))}
              </div>
            </Block>
          </div>

          <Block title="Newsletter issues">
            {data.newsletters.length === 0 ? (
              <p className="px-4 py-6 text-center text-sm text-muted-foreground">No issue has been written in this window since the measuring began.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border text-left text-xs uppercase tracking-wide text-muted-foreground">
                      <th className="px-4 py-2 font-medium">Issue date</th>
                      <th className="px-4 py-2 font-medium">Topic</th>
                      <th className="px-4 py-2 font-medium">Client</th>
                      <th className="px-4 py-2 font-medium">Status</th>
                      <th className="px-4 py-2 text-right font-medium">Own</th>
                      <th className="px-4 py-2 text-right font-medium">Research share</th>
                      <th className="px-4 py-2 text-right font-medium">Total</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {data.newsletters.map((n) => (
                      <tr key={n.id} className="cursor-pointer hover:bg-muted/40" onClick={() => setOpen({ kind: 'newsletter', id: n.id })}>
                        <td className="whitespace-nowrap px-4 py-2 text-muted-foreground">{day(n.date)}</td>
                        <td className="px-4 py-2 text-foreground">{n.topic}</td>
                        <td className="px-4 py-2 text-muted-foreground">{n.client}</td>
                        <td className="px-4 py-2 text-muted-foreground">{n.status}</td>
                        <td className="px-4 py-2 text-right font-mono">{usd(n.own)}</td>
                        <td className="px-4 py-2 text-right font-mono">{usd(n.researchShare)}</td>
                        <td className="px-4 py-2 text-right font-mono font-semibold">{usd(n.total)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Block>

          <Block title="Articles">
            {data.articles.length === 0 ? (
              <p className="px-4 py-6 text-center text-sm text-muted-foreground">No article has been written in this window since the measuring began.</p>
            ) : (
              <div className="divide-y divide-border">
                {data.articles.map((a) => (
                  <button key={a.id} type="button" onClick={() => setOpen({ kind: 'article', id: a.id })} className="flex w-full items-center justify-between gap-4 px-4 py-2.5 text-left text-sm hover:bg-muted/40">
                    <span className="min-w-0">
                      <span className="text-foreground">{a.topic}</span>
                      <span className="ml-2 text-xs text-muted-foreground">
                        {a.client} · {a.status}
                      </span>
                    </span>
                    <span className="shrink-0 font-mono font-semibold text-foreground">{usd(a.total)}</span>
                  </button>
                ))}
              </div>
            )}
          </Block>

          <Block title="Not for a piece: by job or route" total={usd(notForPieces)}>
            <div className="divide-y divide-border">
              {data.notForAPiece.length === 0 && <p className="px-4 py-6 text-center text-sm text-muted-foreground">Every paid call in this window belonged to a piece.</p>}
              {data.notForAPiece.map((l) => (
                <div key={`${l.kind}|${l.part}`} className="flex items-center justify-between px-4 py-2 text-sm">
                  <span className="text-foreground">
                    {/* A staging row's part is what the spend was for over there. */}
                    {l.kind === 'staging' ? KIND_LABEL[l.part] ?? (l.part === 'no section named' ? 'Purpose not recorded' : l.part) : l.part}{' '}
                    <span className="text-xs text-muted-foreground">{KIND_LABEL[l.kind] ?? l.kind} · {l.calls} calls</span>
                  </span>
                  <span className="font-mono text-foreground">{usd(l.cost)}</span>
                </div>
              ))}
            </div>
          </Block>
        </>
      )}

      {open && (
        <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/60 p-4 sm:p-8" onClick={() => setOpen(null)}>
          <div className="w-full max-w-3xl space-y-4 rounded-xl border border-border bg-background p-5" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start justify-between gap-4">
              <div>
                <p className="text-xs uppercase tracking-wide text-muted-foreground">{open.kind === 'newsletter' ? 'Newsletter issue' : 'Article'} cost sheet</p>
                <h2 className="mt-1 text-lg font-semibold text-foreground">{sheet ? ('newsletter' in sheet ? sheet.newsletter.topic : sheet.article.topic) : 'Loading'}</h2>
                {sheet && (
                  <p className="text-sm text-muted-foreground">
                    {'newsletter' in sheet ? `${sheet.newsletter.client} · issue of ${day(sheet.newsletter.date)} · ${sheet.newsletter.status}` : `${sheet.article.client} · ${sheet.article.status}`}
                  </p>
                )}
              </div>
              <button type="button" onClick={() => setOpen(null)} className="rounded p-1 text-muted-foreground hover:text-foreground" aria-label="Close">
                <X className="h-5 w-5" />
              </button>
            </div>
            {sheetError && <p className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-300">{sheetError}</p>}
            {!sheet && !sheetError && (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" /> Loading
              </p>
            )}
            {sheet && !sheet.measured && <p className="rounded-lg border border-border bg-muted/40 px-4 py-3 text-sm text-muted-foreground">This piece was written before spend carried its purpose, so there is nothing to add up. The figure kept on the piece at the time: {usd(sheet.earlierFigure)}.</p>}
            {sheet && sheet.measured && 'newsletter' in sheet && (
              <>
                <div className="grid grid-cols-2 gap-4">
                  <KpiCard title="This issue" value={usd(sheet.total)} sub={`Writing ${usd(sheet.firstWriting.total + sheet.laterWritings.total)} + research share ${usd(sheet.sharedResearch.share)}`} />
                  <KpiCard title="If no other client shared the topic" value={usd(sheet.totalCarryingAllResearch)} sub={`Topic research in full: ${usd(sheet.sharedResearch.total)}`} />
                </div>
                <Block title="First writing" total={usd(sheet.firstWriting.total)}>
                  <Lines lines={sheet.firstWriting.lines} empty="No paid call was counted for the first writing." />
                </Block>
                <Block title="Regenerations and fixes" total={usd(sheet.laterWritings.total)}>
                  <Lines lines={sheet.laterWritings.lines} empty="Nothing was regenerated or fixed." />
                </Block>
                <Block title={`Topic research, shared by ${sheet.sharedResearch.issuesFromTopic || 1} ${sheet.sharedResearch.issuesFromTopic > 1 ? 'issues' : 'issue'}`} total={`${usd(sheet.sharedResearch.total)} · share ${usd(sheet.sharedResearch.share)}`}>
                  <Lines lines={sheet.sharedResearch.lines} empty="No paid research was counted for this topic (a prepared recipe and a catalog teaser cost nothing)." />
                </Block>
                <Block title="Social posts made from this issue (not in the total)" total={usd(sheet.socialPosts.total)}>
                  <p className="px-4 py-3 text-sm text-muted-foreground">{sheet.socialPosts.runs === 0 ? 'None yet.' : `${sheet.socialPosts.runs} ${sheet.socialPosts.runs === 1 ? 'run' : 'runs'}.`}</p>
                </Block>
                <p className="text-xs text-muted-foreground">
                  By provider:{' '}
                  {Object.entries(sheet.byProvider)
                    .map(([p, c]) => `${p} ${usd(c)}`)
                    .join(' · ') || 'none'}
                  . The figure the writer kept on the issue until now (its own model calls only): {usd(sheet.earlierFigure)}.
                </p>
              </>
            )}
            {sheet && sheet.measured && 'article' in sheet && (
              <>
                <div className="grid grid-cols-2 gap-4">
                  <KpiCard title="This article" value={usd(sheet.total)} sub="All stages" />
                  <KpiCard title="Social posts made from it" value={usd(sheet.socialPosts.total)} sub={`${sheet.socialPosts.runs} ${sheet.socialPosts.runs === 1 ? 'run' : 'runs'}, not in the total`} />
                </div>
                <Block title="By stage" total={usd(sheet.total)}>
                  <Lines lines={sheet.lines} empty="No paid call was counted." />
                </Block>
                <p className="text-xs text-muted-foreground">
                  By provider:{' '}
                  {Object.entries(sheet.byProvider)
                    .map(([p, c]) => `${p} ${usd(c)}`)
                    .join(' · ') || 'none'}
                  . The figure kept on the article until now: {usd(sheet.earlierFigure)}.
                </p>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
