import { describe, it, expect, vi } from 'vitest'

vi.mock('@omniply/shared', () => ({ prisma: {} }))

import { linesOf, splitWritings, shareOf, byProvider, NO_PART, type SpendRow } from '../cost-sheet'
import { oxylabsResultCost, OXYLABS_COST_USD } from '../oxylabs-cost'

const row = (part: string | null, provider: string, cost: number, calls = 1): SpendRow => ({ provider, model: 'm', part, cost, calls })

describe('an issue\'s cost sheet', () => {
  const rows = [
    row('letter', 'anthropic', 0.21, 2),
    row('letter', 'gemini', 0.012, 3),
    row('teasers', 'anthropic', 0.03),
    row('cover image', 'gemini', 0.067),
    row(null, 'gemini', 0.001),
    row('regenerated: letter', 'anthropic', 0.2),
    row('fix: second article', 'anthropic', 0.02),
  ]

  it('adds the calls of a section into one line, dearest first, with the providers apart', () => {
    const lines = linesOf(rows)
    expect(lines[0]).toEqual({ part: 'letter', cost: 0.222, calls: 5, providers: { anthropic: 0.21, gemini: 0.012 } })
    expect(lines.map((l) => l.part)).toEqual(['letter', 'regenerated: letter', 'cover image', 'teasers', 'fix: second article', NO_PART])
  })

  it('keeps the first writing apart from regenerations and fixes, and loses nothing between them', () => {
    const { first, later } = splitWritings(rows)
    expect(later.map((r) => r.part)).toEqual(['regenerated: letter', 'fix: second article'])
    expect(first).toHaveLength(5)
    const total = (rs: SpendRow[]) => rs.reduce((a, r) => a + r.cost, 0)
    expect(total(first) + total(later)).toBeCloseTo(total(rows))
  })

  it('shares the topic research between the issues written from the topic', () => {
    expect(shareOf(0.12, 4)).toBeCloseTo(0.03)
    expect(shareOf(0.12, 1)).toBeCloseTo(0.12)
    // No finished issue yet (the one asking is still being written, or failed): it carries all of it, never none.
    expect(shareOf(0.12, 0)).toBeCloseTo(0.12)
  })

  it('totals per provider equal the total of the lines', () => {
    const per = byProvider(rows)
    expect(per.anthropic).toBeCloseTo(0.46)
    expect(per.gemini).toBeCloseTo(0.08)
    expect(Object.values(per).reduce((a, b) => a + b, 0)).toBeCloseTo(linesOf(rows).reduce((a, l) => a + l.cost, 0))
  })
})

describe('what a search or a page read is worth', () => {
  it('follows the plan: about a tenth of a cent, more for a search page and for a rendered page', () => {
    expect(oxylabsResultCost('google_search')).toBe(OXYLABS_COST_USD.googleSearch)
    expect(oxylabsResultCost('youtube_search')).toBe(0.001)
    expect(oxylabsResultCost('universal')).toBe(0.001)
    expect(oxylabsResultCost('universal', true)).toBe(0.0015)
    // Sixty requests for one topic's research stay well under a dime at these prices.
    expect(40 * oxylabsResultCost('google_search') + 20 * oxylabsResultCost('universal', true)).toBeLessThan(0.1)
  })
})

