/**
 * The spend link between the two servers (Veit, 2026-12-27: "let's link those two servers together that we have the
 * correct spend over time as we scale up").
 *
 * Staging and production pay from the same provider accounts (the keys are the same on both, compared by
 * fingerprint on 2026-12-27), but each server measures only its own calls, into its own database. So production's
 * balances and cost views missed everything staging spent: about $68 in the 30 days before this was built.
 *
 * How it goes:
 *  - The server that is READ (staging) answers one read-only address with what it measured, row for row as its
 *    meter wrote it: when, provider, model, purpose, cost, calls, tokens. Nothing else leaves it.
 *  - The server that READS (production) asks every ten minutes, inside its health check, for everything newer than
 *    what it already holds, and files each row in its own spend table under the purpose "staging".
 *  - Each row gets an id made from what it is (time, provider, model, purpose), so reading the same row twice
 *    changes nothing, and a missed reading is made up by the next one. Nothing is ever removed.
 *
 * Settings (server environment; the link is off where they are missing):
 *  - SPEND_LINK_TOKEN: the same long secret on both servers.
 *  - SPEND_LINK_SOURCE_URL: only on the server that reads; the other server's address. A server that reads
 *    does not answer the address itself.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { prisma } from '@omniply/shared'
import { logger } from '../logger'

/** The purpose under which the other server's spend is filed here. Its own purpose there becomes the part. */
export const LINKED_KIND = 'staging'
export const EXPORT_PATH = '/api/internal/spend-export'
/** Rows per answer. One flush of the meter writes a few dozen rows at most, so a page always moves on. */
export const EXPORT_PAGE = 2000
const MAX_PAGES = 25
/** Read again this far behind the newest row held: a row written while the last answer was being put together. */
const OVERLAP_MS = 10 * 60 * 1000
const FETCH_TIMEOUT_MS = 12_000
const MIN_TOKEN = 32

export interface LinkedRow {
  at: string
  provider: string
  model: string
  /** What the spend was for on the server that measured it; null = measured before spend carried a purpose. */
  kind: string | null
  cost: number
  calls: number
  inputTokens: number
  outputTokens: number
}

export interface ExportAnswer {
  rows: LinkedRow[]
  /** There are more rows after the last one given. */
  more: boolean
}

export function spendLinkToken(): string | null {
  const t = (process.env.SPEND_LINK_TOKEN ?? '').trim()
  return t.length >= MIN_TOKEN ? t : null
}

/** The other server's address, where this server is the one that reads. */
export function spendLinkSource(): string | null {
  const u = (process.env.SPEND_LINK_SOURCE_URL ?? '').trim().replace(/\/+$/, '')
  return /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(u) ? u : null
}

/** This server answers the address: it holds the secret and does not itself read another server. */
export function spendExportOn(): boolean {
  return spendLinkToken() !== null && spendLinkSource() === null
}

/** The Authorization header carries the secret. Compared in constant time. Pure but for the environment. */
export function tokenMatches(header: string | undefined): boolean {
  const token = spendLinkToken()
  if (!token || !header) return false
  const given = Buffer.from(header)
  const expected = Buffer.from(`Bearer ${token}`)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/** Rows this server measured itself: everything but what it read from another server. */
const OWN_ROWS = { OR: [{ kind: null }, { kind: { not: LINKED_KIND } }] }

/** What this server measured after a moment, oldest first, as its meter wrote it (one line per flush and purpose). */
export async function exportSpend(since: Date, page: number = EXPORT_PAGE): Promise<ExportAnswer> {
  const groups = await prisma.providerSpend.groupBy({
    by: ['at', 'provider', 'model', 'kind'],
    where: { at: { gte: since }, ...OWN_ROWS },
    _sum: { cost: true, calls: true, inputTokens: true, outputTokens: true },
    orderBy: [{ at: 'asc' }, { provider: 'asc' }, { model: 'asc' }],
    take: page + 1,
  })
  const rows = groups.slice(0, page).map((g) => ({
    at: g.at.toISOString(),
    provider: g.provider,
    model: g.model,
    kind: g.kind,
    cost: g._sum.cost ?? 0,
    calls: g._sum.calls ?? 0,
    inputTokens: g._sum.inputTokens ?? 0,
    outputTokens: g._sum.outputTokens ?? 0,
  }))
  return { rows, more: groups.length > page }
}

const short = (s: unknown, max: number): string | null => (typeof s === 'string' && s.length > 0 && s.length <= max ? s : null)
const amount = (n: unknown): number | null => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null)
const count = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.round(n) : 0)

/**
 * What the other server answered, as rows that may be filed. A row that is not what it should be is left out and
 * counted, never repaired: an amount of money is not guessed. Null = the answer as a whole is unreadable. Pure.
 */
export function readExport(data: unknown): { rows: LinkedRow[]; more: boolean; refused: number } | null {
  const d = data as { rows?: unknown; more?: unknown } | null
  if (!d || !Array.isArray(d.rows)) return null
  const rows: LinkedRow[] = []
  let refused = 0
  for (const raw of d.rows as Array<Record<string, unknown>>) {
    const at = typeof raw?.at === 'string' ? new Date(raw.at) : null
    const provider = short(raw?.provider, 60)
    const model = short(raw?.model, 160)
    const cost = amount(raw?.cost)
    const kind = raw?.kind === null || raw?.kind === undefined ? null : short(raw.kind, 60)
    // One row is one minute of one model on a test server: a four-figure amount is a fault, not a bill.
    if (!at || Number.isNaN(at.getTime()) || !provider || !model || cost === null || cost > 1000 || (raw?.kind != null && kind === null) || kind === LINKED_KIND) {
      refused++
      continue
    }
    rows.push({ at: at.toISOString(), provider, model, kind, cost, calls: count(raw.calls), inputTokens: count(raw.inputTokens), outputTokens: count(raw.outputTokens) })
  }
  return { rows, more: d.more === true, refused }
}

/** The id a row of the other server gets here: the same row always gets the same id, so it is filed once. Pure. */
export function linkedRowId(r: Pick<LinkedRow, 'at' | 'provider' | 'model' | 'kind'>): string {
  return `link_${createHash('sha256').update([r.at, r.provider, r.model, r.kind ?? ''].join('|')).digest('hex').slice(0, 32)}`
}

/** Files the rows. A row already held is set to what the other server says now, never added to. */
export async function fileLinkedRows(rows: LinkedRow[]): Promise<void> {
  for (const r of rows) {
    const amounts = { cost: r.cost, calls: r.calls, inputTokens: r.inputTokens, outputTokens: r.outputTokens }
    await prisma.providerSpend.upsert({
      where: { id: linkedRowId(r) },
      create: { id: linkedRowId(r), provider: r.provider, model: r.model, at: new Date(r.at), kind: LINKED_KIND, part: r.kind, ...amounts },
      update: amounts,
    })
  }
}

export interface SyncResult {
  linked: boolean
  rows: number
  refused: number
  error: string | null
}

type Fetcher = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>

/**
 * One reading of the other server. Never throws: the health check that calls it must run whatever happens here.
 * What happened is kept on the platform settings (when it last worked, or why it did not), for the health page.
 */
export async function syncSpendLink(now: Date = new Date(), fetcher: Fetcher = fetch as unknown as Fetcher): Promise<SyncResult> {
  const source = spendLinkSource()
  const token = spendLinkToken()
  if (!source || !token) return { linked: false, rows: 0, refused: 0, error: null }
  let rows = 0
  let refused = 0
  let error: string | null = null
  try {
    const newest = await prisma.providerSpend.findFirst({ where: { kind: LINKED_KIND }, orderBy: { at: 'desc' }, select: { at: true } })
    let since = newest ? new Date(newest.at.getTime() - OVERLAP_MS) : new Date(0)
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await fetcher(`${source}${EXPORT_PATH}?since=${encodeURIComponent(since.toISOString())}`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (!res.ok) throw new Error(`the other server answered ${res.status}`)
      const read = readExport(await res.json())
      if (!read) throw new Error('the other server gave an answer that cannot be read')
      await fileLinkedRows(read.rows)
      rows += read.rows.length
      refused += read.refused
      const last = read.rows.at(-1)
      // The next page starts at the last moment given: rows of that moment are filed again, which changes nothing.
      if (!read.more || !last || new Date(last.at).getTime() <= since.getTime()) break
      since = new Date(last.at)
    }
  } catch (err) {
    error = String((err as Error)?.message ?? err).slice(0, 300)
    logger.warn({ err: error }, '[spend-link] the other server could not be read')
  }
  if (refused) logger.warn({ refused }, '[spend-link] rows left out: not what a spend row should be')
  const note = error ?? (refused ? `${refused} rows left out as unreadable` : null)
  await prisma.platformSettings
    .upsert({
      where: { id: 'singleton' },
      create: { id: 'singleton', ...(error ? {} : { spendLinkAt: now }), spendLinkError: note },
      update: { ...(error ? {} : { spendLinkAt: now }), spendLinkError: note },
    })
    .catch(() => {})
  return { linked: true, rows, refused, error }
}

export interface SpendLinkView {
  /** This server reads another server's spend. */
  linked: boolean
  lastReadAt: string | null
  /** Why the last reading failed, or what it left out; null = it went well. */
  note: string | null
  /** The newest row held from the other server. */
  newestAt: string | null
  last7d: number
  last30d: number
  byProvider30d: Array<{ provider: string; cost: number }>
}

const DAY = 24 * 60 * 60 * 1000
const round = (n: number): number => Math.round(n * 10000) / 10000

/** What the health page says about the link. */
export async function spendLinkView(now: Date = new Date()): Promise<SpendLinkView> {
  const [settings, newest, week, month] = await Promise.all([
    prisma.platformSettings.findUnique({ where: { id: 'singleton' }, select: { spendLinkAt: true, spendLinkError: true } }),
    prisma.providerSpend.findFirst({ where: { kind: LINKED_KIND }, orderBy: { at: 'desc' }, select: { at: true } }),
    prisma.providerSpend.aggregate({ where: { kind: LINKED_KIND, at: { gt: new Date(now.getTime() - 7 * DAY) } }, _sum: { cost: true } }),
    prisma.providerSpend.groupBy({ by: ['provider'], where: { kind: LINKED_KIND, at: { gt: new Date(now.getTime() - 30 * DAY) } }, _sum: { cost: true } }),
  ])
  const byProvider30d = month.map((m) => ({ provider: m.provider, cost: round(m._sum.cost ?? 0) })).sort((a, b) => b.cost - a.cost)
  return {
    linked: spendLinkSource() !== null && spendLinkToken() !== null,
    lastReadAt: settings?.spendLinkAt ? settings.spendLinkAt.toISOString() : null,
    note: settings?.spendLinkError ?? null,
    newestAt: newest ? newest.at.toISOString() : null,
    last7d: round(week._sum.cost ?? 0),
    last30d: round(byProvider30d.reduce((a, p) => a + p.cost, 0)),
    byProvider30d,
  }
}
