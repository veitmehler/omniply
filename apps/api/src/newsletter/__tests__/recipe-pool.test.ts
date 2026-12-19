import { beforeEach, describe, expect, it, vi } from 'vitest'

// Recipes come from a prepared set (Veit, 2026-12-18): the next one of the set for the calendar's hemisphere and
// season, never the same one twice in a calendar; the recipe writer only where the set has nothing left.
const queryRaw = vi.fn()
vi.mock('@omniply/shared', () => ({ prisma: { $queryRaw: (...a: unknown[]) => queryRaw(...a) } }))

import { kindOfIdea, pickFromPool, recipeFromPool, recipePoolOn, seasonOf, startOf, type PoolRecipe } from '../recipe-pool'
import { RECIPE_POOL } from '../recipe-pool-data'
import { recipeErrorsInCode } from '../recipe'

const r = (id: string, kind: PoolRecipe['kind'], hemisphere: PoolRecipe['hemisphere'] = 'north', season: PoolRecipe['season'] = 'winter'): PoolRecipe => ({ id, hemisphere, season, kind, title: id, intro: '', ingredients: '', instructions: '', imageUrl: null })
const POOL = [r('w1', 'dish'), r('w2', 'drink'), r('w3', 'snack'), r('w4', 'dish'), r('s1', 'dish', 'south', 'summer'), r('s2', 'drink', 'south', 'summer')]

beforeEach(() => {
  queryRaw.mockReset().mockResolvedValue([])
  delete process.env.NEWSLETTER_RECIPE_POOL
})

describe('the season where the readers live', () => {
  it('is winter in January in the north and summer in the south', () => {
    expect(seasonOf(new Date('2027-01-15T00:00:00Z'), 'north')).toBe('winter')
    expect(seasonOf(new Date('2027-01-15T00:00:00Z'), 'south')).toBe('summer')
    expect(seasonOf(new Date('2027-02-28T00:00:00Z'), 'north')).toBe('winter')
    expect(seasonOf(new Date('2027-03-01T00:00:00Z'), 'north')).toBe('spring')
    expect(seasonOf(new Date('2027-07-04T00:00:00Z'), 'south')).toBe('winter')
    expect(seasonOf(new Date('2026-12-25T00:00:00Z'), 'north')).toBe('winter')
  })
})

describe('what kind of recipe the calendar asked for', () => {
  it('tells a drink, a snack and a dish apart', () => {
    expect(kindOfIdea('Cucumber Mint Water')).toBe('drink')
    expect(kindOfIdea('Homework Hot Chocolate')).toBe('drink')
    expect(kindOfIdea('Trail Mix Energy Bars')).toBe('snack')
    expect(kindOfIdea('Apple Cinnamon Oatmeal')).toBe('snack')
    expect(kindOfIdea('Slow Cooker Beef Stew')).toBe('dish')
    expect(kindOfIdea(null)).toBe('dish')
  })
})

describe('taking the next recipe of the set', () => {
  it('takes one of the right hemisphere, season and kind', () => {
    expect(pickFromPool(POOL, { hemisphere: 'north', season: 'winter', kind: 'drink', used: new Set(), seed: 'c1' })?.id).toBe('w2')
    expect(pickFromPool(POOL, { hemisphere: 'south', season: 'summer', kind: 'drink', used: new Set(), seed: 'c1' })?.id).toBe('s2')
  })
  it('never gives a calendar the same recipe twice', () => {
    const used = new Set<string>()
    const got: string[] = []
    for (let i = 0; i < 4; i++) {
      const p = pickFromPool(POOL, { hemisphere: 'north', season: 'winter', kind: 'dish', used, seed: 'c1' })
      got.push(p!.id)
      used.add(p!.id)
    }
    expect([...got].sort()).toEqual(['w1', 'w2', 'w3', 'w4'])
    // The dishes went first; when none of that kind is left, another kind is better than a repeat.
    expect(got.slice(0, 2).sort()).toEqual(['w1', 'w4'])
    expect(pickFromPool(POOL, { hemisphere: 'north', season: 'winter', kind: 'dish', used, seed: 'c1' })).toBeNull()
  })
  it('has nothing for a season or a hemisphere the set does not cover', () => {
    expect(pickFromPool(POOL, { hemisphere: 'north', season: 'spring', kind: 'dish', used: new Set(), seed: 'c1' })).toBeNull()
    expect(pickFromPool(POOL, { hemisphere: 'south', season: 'winter', kind: 'dish', used: new Set(), seed: 'c1' })).toBeNull()
  })
  it('starts each calendar at its own place', () => {
    const starts = new Set(['calendar-a', 'calendar-b', 'calendar-c', 'calendar-d', 'calendar-e', 'calendar-f'].map((c) => startOf(c, 40)))
    expect(starts.size).toBeGreaterThan(3)
    expect(startOf('x', 0)).toBe(0)
  })
})

describe('the recipe of a topic', () => {
  const topic = { id: 't1', date: new Date('2027-01-15T00:00:00Z'), calendarId: 'cal-north', calendar: { hemisphere: 'north' } }
  it('comes from the set, leaves out what the calendar has used, and gives the two slots of one issue different recipes', async () => {
    const winterNorth = RECIPE_POOL.filter((p) => p.hemisphere === 'north' && p.season === 'winter')
    queryRaw.mockResolvedValue([{ a: winterNorth[0].id, b: null }, { a: winterNorth[1].id, b: winterNorth[2].id }])
    const taken = new Set<string>()
    const first = await recipeFromPool(topic, 'Slow Cooker Beef Stew', taken)
    const second = await recipeFromPool(topic, 'Spiced Apple Cider', taken)
    expect(first?.kind).toBe('dish')
    expect(second?.kind).toBe('drink')
    expect(first!.id).not.toBe(second!.id)
    for (const id of [winterNorth[0].id, winterNorth[1].id, winterNorth[2].id]) expect([first!.id, second!.id]).not.toContain(id)
  })
  it('is left to the recipe writer for a topic without a calendar, without a hemisphere, in a season the set lacks, or when switched off', async () => {
    expect(await recipeFromPool({ ...topic, calendarId: null, calendar: null }, 'Stew', new Set())).toBeNull()
    expect(await recipeFromPool({ ...topic, calendar: { hemisphere: null } }, 'Stew', new Set())).toBeNull()
    expect(await recipeFromPool({ ...topic, date: new Date('2027-04-15T00:00:00Z') }, 'Stew', new Set())).toBeNull()
    // The sets serve issues from January 2027 on: a December 2026 issue keeps the recipe writer.
    expect(await recipeFromPool({ ...topic, date: new Date('2026-12-28T00:00:00Z') }, 'Stew', new Set())).toBeNull()
    expect(await recipeFromPool({ ...topic, date: new Date('2027-01-01T00:00:00Z') }, 'Stew', new Set())).not.toBeNull()
    process.env.NEWSLETTER_RECIPE_POOL = 'off'
    expect(recipePoolOn()).toBe(false)
    expect(await recipeFromPool(topic, 'Stew', new Set())).toBeNull()
  })
})

describe('the prepared set itself', () => {
  it('covers January and February for both hemispheres: at least 42 winter recipes for the north, 40 summer ones for the south', () => {
    expect(RECIPE_POOL.filter((p) => p.hemisphere === 'north' && p.season === 'winter').length).toBeGreaterThanOrEqual(42)
    expect(RECIPE_POOL.filter((p) => p.hemisphere === 'south' && p.season === 'summer').length).toBeGreaterThanOrEqual(40)
  })
  it('has no id and no name twice', () => {
    expect(new Set(RECIPE_POOL.map((p) => p.id)).size).toBe(RECIPE_POOL.length)
    expect(new Set(RECIPE_POOL.map((p) => p.title.toLowerCase())).size).toBe(RECIPE_POOL.length)
  })
  it('keeps the rules of the recipe writer in every recipe: length, servings line, no supplement, no broken sentence', () => {
    for (const p of RECIPE_POOL) expect({ id: p.id, errors: recipeErrorsInCode(p) }).toEqual({ id: p.id, errors: [] })
  })
  it('promises nothing for health in any text', () => {
    const PROMISE = /\b(?:detox|immune|anti-inflammator|heals?|healing|cures?|boosts?|cleans(?:e|ing)|medicine|prevents?)\b/i
    for (const p of RECIPE_POOL) expect({ id: p.id, hit: (`${p.intro} ${p.instructions}`.match(PROMISE) ?? [null])[0] }).toEqual({ id: p.id, hit: null })
  })
})
