/**
 * find_practices: the practices an AI agent can be pointed at through the platform connector (plan muse-connector).
 *
 * Listed are practices that are active and paid up (a demo practice counts as paid, see paidUpOrDemo), have their assistant set up, carry a public name and a city or
 * country, and have not switched the listing off (accounts.agentDirectoryEnabled, on by default). A practice that
 * takes bookings by phone only is listed too, with directBooking false: the agent can still ask for a callback,
 * and the practice gets the lead.
 */
import { prisma } from '@omniply/shared'
import { isDirectMode, normalizeBookingMode } from '../lib/booking'
import { parseBookingServices, servicePools, servicesForMode } from '../lib/booking/services'

export interface PracticeCard {
  practiceId: string
  name: string
  vertical: string
  address: string | null
  city: string | null
  region: string | null
  country: string | null
  phone: string | null
  website: string | null
  /** True: get_availability and book_appointment work here. False: request_callback only. */
  directBooking: boolean
  services: string[]
  timezone: string | null
  /** Set on a demo practice only: what the agent must know before it books there (DEMO_NOTICE). */
  notice?: string
}

export interface PracticeQuery {
  query?: string
  city?: string
  region?: string
  country?: string
  vertical?: string
  service?: string
  limit?: number
}

// The words people use for our verticals.
const VERTICAL_WORDS: Record<string, string[]> = {
  chiro: ['chiro', 'chiropractor', 'chiropractors', 'chiropractic'],
  wellness: ['wellness', 'recovery', 'spa', 'wellness center', 'wellness centre'],
}
const FILLER = new Set(['the', 'and', 'for', 'near', 'with', 'center', 'centre', 'clinic', 'practice', 'office', 'studio', 'appointment', 'book', 'booking', 'find', 'best', 'good'])
const VERTICAL_LABEL: Record<string, string> = { chiro: 'chiropractic', wellness: 'wellness' }
const norm = (v: unknown): string => (typeof v === 'string' ? v : '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()

// A practice stores "AZ" and often no country; an agent asks for "Arizona" and "United States". Both must meet.
const US_STATES: Record<string, string> = {
  al: 'alabama', ak: 'alaska', az: 'arizona', ar: 'arkansas', ca: 'california', co: 'colorado', ct: 'connecticut', de: 'delaware',
  dc: 'district of columbia', fl: 'florida', ga: 'georgia', hi: 'hawaii', id: 'idaho', il: 'illinois', in: 'indiana', ia: 'iowa',
  ks: 'kansas', ky: 'kentucky', la: 'louisiana', me: 'maine', md: 'maryland', ma: 'massachusetts', mi: 'michigan', mn: 'minnesota',
  ms: 'mississippi', mo: 'missouri', mt: 'montana', ne: 'nebraska', nv: 'nevada', nh: 'new hampshire', nj: 'new jersey',
  nm: 'new mexico', ny: 'new york', nc: 'north carolina', nd: 'north dakota', oh: 'ohio', ok: 'oklahoma', or: 'oregon',
  pa: 'pennsylvania', ri: 'rhode island', sc: 'south carolina', sd: 'south dakota', tn: 'tennessee', tx: 'texas', ut: 'utah',
  vt: 'vermont', va: 'virginia', wa: 'washington', wv: 'west virginia', wi: 'wisconsin', wy: 'wyoming',
}
const US_STATE_ABBR: Record<string, string> = Object.fromEntries(Object.entries(US_STATES).map(([abbr, name]) => [name, abbr]))
const US_NAMES = ['us', 'usa', 'united states', 'united states of america', 'america']

/** The US state a region value stands for, as [abbreviation, name], or null. */
function usState(region: string): [string, string] | null {
  const r = norm(region)
  if (US_STATES[r]) return [r, US_STATES[r]]
  if (US_STATE_ABBR[r]) return [US_STATE_ABBR[r], r]
  return null
}

let cache: { at: number; cards: PracticeCard[] } | null = null
const CACHE_MS = 5 * 60 * 1000
/** Test hook. */
export function clearPracticeCache(): void {
  cache = null
}

/** The demo practices (the same list the nightly demo sweep uses), from the server's settings. */
function demoPracticeIds(): string[] {
  return (process.env.DEMO_BOOKING_CLEANUP_ACCOUNT_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean)
}

/**
 * What every connector answer about a demo practice says (wording approved by Veit, 2026-12-15). The platform's
 * reviewers need the demo listed for as long as the connector is, so a real user's assistant can find it too:
 * the answers say plainly that no real appointment takes place there.
 */
export const DEMO_NOTICE = 'Demonstration practice run by Omniply. Bookings here are test bookings; no real appointment takes place.'

/** An answer about a practice, with the practice's notice in front where it has one. An error stays as it is. Pure. */
export function withNotice<T extends Record<string, unknown>>(payload: T, notice: string | null | undefined, isError = false): T | (T & { notice: string }) {
  return notice && !isError ? { notice, ...payload } : payload
}

/**
 * The "paid up" part of the listing rule: no paid-through date (an unbilled account) or one in the future.
 * A demo practice counts as paid whatever its date says (Veit, 2026-12-14): the platform's reviewers book
 * against it, and its date is left lapsed on purpose so that its parked posts stay parked. Pure.
 */
export function paidUpOrDemo(now: Date, demoIds: string[]) {
  return [{ paidThrough: null }, { paidThrough: { gt: now } }, ...(demoIds.length ? [{ id: { in: demoIds } }] : [])]
}

async function listedPractices(): Promise<PracticeCard[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.cards
  const demoIds = demoPracticeIds()
  const accounts = await prisma.account.findMany({
    where: {
      status: 'active',
      agentDirectoryEnabled: true,
      agentWidgetToken: { not: null },
      ownerUserId: { not: null },
      vertical: { not: 'azavea' },
      OR: paidUpOrDemo(new Date(), demoIds),
    },
    select: { id: true, ownerUserId: true, vertical: true, agentBookingMode: true, agentBookingConfig: true },
    take: 5000,
  })
  const owners = accounts.map((a) => a.ownerUserId!).filter(Boolean)
  const [brands, settings] = await Promise.all([
    prisma.brandSettings.findMany({
      where: { userId: { in: owners } },
      select: { userId: true, organizationName: true, organizationPhone: true, organizationAddress: true, organizationWebsite: true, addressLocality: true, addressRegion: true, addressCountryName: true },
    }),
    prisma.settings.findMany({ where: { userId: { in: owners } }, select: { userId: true, socialTimezone: true } }),
  ])
  const brandOf = new Map(brands.map((b) => [b.userId, b]))
  const zoneOf = new Map(settings.map((s) => [s.userId, s.socialTimezone]))
  const cards: PracticeCard[] = []
  for (const a of accounts) {
    const b = brandOf.get(a.ownerUserId!)
    const name = b?.organizationName?.trim()
    if (!name || !(b?.addressLocality?.trim() || b?.addressCountryName?.trim())) continue
    const mode = normalizeBookingMode(a.agentBookingMode)
    const configured = isDirectMode(mode) ? (servicesForMode(parseBookingServices(a.agentBookingConfig), mode) ?? []) : []
    // Practitioners with a calendar each are one appointment under the name they share.
    const pools = servicePools(configured)
    const inPool = new Set(pools.flatMap((p) => p.members.map((m) => m.key)))
    cards.push({
      practiceId: a.id,
      name,
      vertical: VERTICAL_LABEL[a.vertical] ?? a.vertical,
      address: b?.organizationAddress?.trim() || null,
      city: b?.addressLocality?.trim() || null,
      region: b?.addressRegion?.trim() || null,
      country: b?.addressCountryName?.trim() || null,
      phone: b?.organizationPhone?.trim() || null,
      website: b?.organizationWebsite?.trim() || null,
      directBooking: isDirectMode(mode),
      services: [...pools.map((p) => p.label), ...configured.filter((s) => !inPool.has(s.key)).map((s) => s.label)],
      timezone: zoneOf.get(a.ownerUserId!) ?? null,
      ...(demoIds.includes(a.id) ? { notice: DEMO_NOTICE } : {}),
    })
  }
  cache = { at: Date.now(), cards }
  return cards
}

/** Rank the listed practices against what the agent asked for. Pure. */
export function rankPractices(cards: PracticeCard[], q: PracticeQuery): PracticeCard[] {
  const has = (hay: string | null, needle: string) => Boolean(needle) && norm(hay).includes(needle)
  const city = norm(q.city)
  const region = norm(q.region)
  const country = norm(q.country)
  const service = norm(q.service)
  const vertical = norm(q.vertical)
  const verticalKey = Object.entries(VERTICAL_WORDS).find(([, words]) => words.includes(vertical))?.[0] ?? null
  const text = norm(q.query)
  // Words that say nothing about WHICH practice: "center" is in half the names.
  const words = text.split(' ').filter((w) => w.length >= 3 && !FILLER.has(w))
  const scored: Array<{ card: PracticeCard; score: number }> = []
  for (const card of cards) {
    // A filter the agent names must hold.
    if (city && !has(card.city, city) && !has(card.address, city)) continue
    // "Arizona" finds a practice that stores "AZ", and the other way round.
    const cardState = usState(card.region ?? '')
    const askedState = usState(region)
    const sameState = Boolean(cardState && askedState && cardState[0] === askedState[0])
    if (region && !sameState && !has(card.region, region) && !has(card.address, region)) continue
    // A practice in a US state is in the United States, also where no country was stored for it.
    const cardInUs = card.country ? US_NAMES.includes(norm(card.country)) : Boolean(cardState)
    if (country && !(US_NAMES.includes(country) && cardInUs) && !has(card.country, country) && !has(card.address, country)) continue
    if (vertical && !(verticalKey ? norm(card.vertical) === norm(VERTICAL_LABEL[verticalKey]) : has(card.vertical, vertical))) continue
    if (service && !card.services.some((s) => has(s, service)) && !has(card.vertical, service)) continue
    let score = 1
    if (text) {
      const name = norm(card.name)
      if (name === text) score += 100
      else if (name.includes(text) || text.includes(name)) score += 60
      const where = norm([card.city, card.region, cardState?.[1], card.country, cardInUs ? 'usa united states' : null].filter(Boolean).join(' '))
      const kind = norm([card.vertical, ...(VERTICAL_WORDS[Object.keys(VERTICAL_LABEL).find((k) => VERTICAL_LABEL[k] === card.vertical) ?? ''] ?? []), ...card.services].join(' '))
      let matched = 0
      for (const w of words) {
        if (name.includes(w)) { score += 25; matched++ }
        else if (where.includes(w)) { score += 15; matched++ }
        else if (kind.includes(w)) { score += 8; matched++ }
      }
      // A free-text query that matches nothing of a practice does not list it.
      if (score === 1 && words.length && !matched) continue
    }
    scored.push({ card, score })
  }
  const limit = Math.min(10, Math.max(1, Math.floor(Number(q.limit)) || 5))
  return scored.sort((a, b) => b.score - a.score || a.card.name.localeCompare(b.card.name)).slice(0, limit).map((s) => s.card)
}

export async function findPractices(q: PracticeQuery): Promise<PracticeCard[]> {
  return rankPractices(await listedPractices(), q)
}

/** A listed practice by its id, or null: the connector only reaches practices it would also list. */
export async function listedPractice(practiceId: string): Promise<PracticeCard | null> {
  return (await listedPractices()).find((c) => c.practiceId === practiceId) ?? null
}
