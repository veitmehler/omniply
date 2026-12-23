import { describe, it, expect, vi, beforeEach } from 'vitest'

const { upsert, createMany } = vi.hoisted(() => ({ upsert: vi.fn(), createMany: vi.fn() }))
vi.mock('@omniply/shared', () => ({ prisma: { providerCallStat: { upsert }, providerSpend: { createMany } } }))
vi.mock('../../logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { recordCallOutcome, recordProviderSpend, flushCallStats, pendingCallStats, pendingProviderSpend, hourBucket } from '../call-stats'
import { meteredCost, meterGeminiResponse } from '../../../article-pipeline/llm/metered-cost'
import { runInCostScope, runInCostScopeIfNone, withCostPart, noteCostUser, currentCostScope } from '../../cost-scope'
import { Semaphore } from '../../concurrency'

/** The waiting amount for a provider and model (and a purpose, when given). */
const spendOf = (provider: string, model: string, kind?: string, refId?: string, part?: string) =>
  [...pendingProviderSpend().values()].find((p) => p.provider === provider && p.model === model && (kind === undefined || p.kind === kind) && (refId === undefined || p.refId === refId) && (part === undefined || p.part === part))

beforeEach(async () => {
  upsert.mockReset()
  createMany.mockReset()
  upsert.mockResolvedValue({})
  createMany.mockResolvedValue({ count: 0 })
  pendingCallStats().clear()
  pendingProviderSpend().clear()
})

describe('call outcomes', () => {
  it('counts outcomes per provider and keeps the last error', () => {
    recordCallOutcome('gemini', 'success')
    recordCallOutcome('gemini', 'error', { status: 402, message: 'Your prepayment credits are depleted.' })
    recordCallOutcome('gemini', 'circuit-open')
    const p = pendingCallStats().get('gemini')!
    expect([p.ok, p.failed, p.skipped]).toEqual([1, 1, 1])
    expect(p.lastErrorStatus).toBe(402)
    expect(p.lastErrorMessage).toContain('prepayment credits')
  })
  it('ignores the names unit tests use', () => {
    recordCallOutcome('circuit-test', 'error')
    recordCallOutcome('p', 'success')
    expect(pendingCallStats().size).toBe(0)
  })
  it('writes one row per provider per hour and clears what it wrote', async () => {
    recordCallOutcome('anthropic', 'success')
    recordCallOutcome('anthropic', 'success')
    await flushCallStats()
    expect(upsert).toHaveBeenCalledTimes(1)
    const arg = upsert.mock.calls[0][0]
    expect(arg.where.provider_bucket.provider).toBe('anthropic')
    expect(arg.create.ok).toBe(2)
    expect(arg.update.ok).toEqual({ increment: 2 })
    expect(pendingCallStats().size).toBe(0)
  })
  it('keeps the counts when the write fails, so nothing is lost', async () => {
    upsert.mockRejectedValue(new Error('db down'))
    recordCallOutcome('gemini', 'error', { status: 503, message: 'overloaded' })
    await flushCallStats()
    expect(pendingCallStats().get('gemini')?.failed).toBe(1)
  })
  it('buckets by UTC hour', () => {
    expect(hourBucket(new Date('2026-11-23T18:47:31Z')).toISOString()).toBe('2026-11-23T18:00:00.000Z')
  })
})

describe('spend measured at the wire', () => {
  it('adds up cost and tokens per provider and model', () => {
    recordProviderSpend('gemini', 'gemini-3.5-flash', 0.01, { input: 1000, output: 200 })
    recordProviderSpend('gemini', 'gemini-3.5-flash', 0.02, { input: 2000, output: 400 })
    recordProviderSpend('anthropic', 'claude-sonnet-5-5', 0.3)
    const g = spendOf('gemini', 'gemini-3.5-flash')!
    expect(g.cost).toBeCloseTo(0.03)
    expect([g.calls, g.inputTokens, g.outputTokens]).toEqual([2, 3000, 600])
    expect(pendingProviderSpend().size).toBe(2)
  })
  it('flushes spend as rows and keeps it when the write fails', async () => {
    recordProviderSpend('gemini', 'm', 0.5)
    createMany.mockRejectedValueOnce(new Error('db down'))
    await flushCallStats()
    expect(spendOf('gemini', 'm')?.cost).toBeCloseTo(0.5)
    await flushCallStats()
    expect(createMany).toHaveBeenCalledTimes(2)
    expect(createMany.mock.calls[1][0].data[0]).toMatchObject({ provider: 'gemini', model: 'm', cost: 0.5, calls: 1 })
    expect(pendingProviderSpend().size).toBe(0)
  })
  it('rejects nonsense amounts', () => {
    recordProviderSpend('gemini', 'm', Number.NaN)
    recordProviderSpend('gemini', 'm', -1)
    expect(pendingProviderSpend().size).toBe(0)
  })
  it('a priced call is always a counted call', () => {
    const cost = meteredCost('gemini', 'gemini-3.5-flash', 10_000, 2_000, 0.035)
    expect(cost).toBeGreaterThan(0.035)
    expect(spendOf('gemini', 'gemini-3.5-flash')?.cost).toBeCloseTo(cost)
  })
  it('reads token counts off a raw Gemini response, thinking tokens included', () => {
    const cost = meterGeminiResponse('gemini-3.5-flash', { usageMetadata: { promptTokenCount: 500, toolUsePromptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 250 } })
    const p = spendOf('gemini', 'gemini-3.5-flash')!
    expect(cost).toBeGreaterThan(0)
    expect([p.inputTokens, p.outputTokens]).toEqual([600, 300])
    expect(meterGeminiResponse('gemini-3.5-flash', {})).toBe(0)
  })
})

describe('what the spend was for (lib/cost-scope.ts)', () => {
  const tick = (ms = 1) => new Promise((r) => setTimeout(r, ms))

  it('counts a call outside every scope as unattributed, never as nothing', () => {
    recordProviderSpend('gemini', 'm', 0.2)
    const p = spendOf('gemini', 'm')!
    expect([p.kind, p.refId, p.part, p.userId]).toEqual(['unattributed', null, null, null])
  })

  it('counts a call for the piece being worked on, through awaits', async () => {
    await runInCostScope({ kind: 'newsletter', refId: 'nl1', userId: 'u1' }, async () => {
      await tick()
      await withCostPart('letter', async () => {
        await tick()
        recordProviderSpend('anthropic', 'writer', 0.3, { input: 10, output: 20 })
      })
      recordProviderSpend('anthropic', 'writer', 0.1)
    })
    expect(spendOf('anthropic', 'writer', 'newsletter', 'nl1', 'letter')).toMatchObject({ cost: 0.3, calls: 1, userId: 'u1', inputTokens: 10 })
    expect([...pendingProviderSpend().values()].find((p) => p.refId === 'nl1' && p.part === null)).toMatchObject({ cost: 0.1 })
  })

  it('keeps two issues written at the same time apart, also through the shared provider limiter', async () => {
    const limiter = new Semaphore(1) // one slot: the second issue's call waits for the first to release it
    const write = (id: string, cost: number) =>
      runInCostScope({ kind: 'newsletter', refId: id }, async () => {
        await limiter.run(async () => {
          await tick(3)
          recordProviderSpend('anthropic', 'writer', cost)
        })
        await tick()
        recordProviderSpend('gemini', 'check', cost / 10)
      })
    await Promise.all([write('a', 1), write('b', 2), write('c', 4)])
    expect(spendOf('anthropic', 'writer', 'newsletter', 'a')?.cost).toBeCloseTo(1)
    expect(spendOf('anthropic', 'writer', 'newsletter', 'b')?.cost).toBeCloseTo(2)
    expect(spendOf('anthropic', 'writer', 'newsletter', 'c')?.cost).toBeCloseTo(4)
    expect(spendOf('gemini', 'check', 'newsletter', 'b')?.cost).toBeCloseTo(0.2)
    expect(spendOf('anthropic', 'writer', 'unattributed')).toBeUndefined()
  })

  it('counts the shared topic research for the topic, and goes back to the issue afterwards', async () => {
    await runInCostScope({ kind: 'newsletter', refId: 'nl1', userId: 'u1' }, async () => {
      await runInCostScope({ kind: 'newsletter-topic', refId: 't1' }, async () => {
        await withCostPart('teaser pages', async () => recordProviderSpend('oxylabs', 'realtime:google_search', 0.002))
      })
      recordProviderSpend('anthropic', 'writer', 0.3)
    })
    expect(spendOf('oxylabs', 'realtime:google_search', 'newsletter-topic', 't1', 'teaser pages')).toMatchObject({ userId: null })
    expect(spendOf('anthropic', 'writer', 'newsletter', 'nl1')).toBeDefined()
  })

  it('marks a second writing: the prefix goes before every part named inside', async () => {
    await runInCostScope({ kind: 'newsletter', refId: 'nl1', partPrefix: 'regenerated: ', part: 'teasers' }, async () => {
      recordProviderSpend('anthropic', 'writer', 0.05)
      await withCostPart('letter', async () => recordProviderSpend('anthropic', 'writer', 0.3))
    })
    expect(spendOf('anthropic', 'writer', 'newsletter', 'nl1', 'regenerated: teasers')?.cost).toBeCloseTo(0.05)
    expect(spendOf('anthropic', 'writer', 'newsletter', 'nl1', 'regenerated: letter')?.cost).toBeCloseTo(0.3)
  })

  it('lets a job name its piece over the queue default, and a function add a scope only where none is set', async () => {
    await runInCostScope({ kind: 'worker', part: 'newsletter-generate' }, async () => {
      recordProviderSpend('gemini', 'm', 0.01)
      await runInCostScopeIfNone({ kind: 'newsletter', refId: 'nl2' }, async () => recordProviderSpend('gemini', 'm', 0.02))
    })
    await runInCostScope({ kind: 'newsletter', refId: 'nl3', partPrefix: 'regenerated: ' }, async () => {
      await runInCostScopeIfNone({ kind: 'newsletter', refId: 'other' }, async () => recordProviderSpend('gemini', 'm', 0.04))
    })
    expect(spendOf('gemini', 'm', 'worker', undefined, 'newsletter-generate')?.cost).toBeCloseTo(0.01)
    expect(spendOf('gemini', 'm', 'newsletter', 'nl2')?.cost).toBeCloseTo(0.02)
    expect(spendOf('gemini', 'm', 'newsletter', 'nl3')?.cost).toBeCloseTo(0.04)
    expect(spendOf('gemini', 'm', 'newsletter', 'other')).toBeUndefined()
  })

  it('takes the user once the work has looked it up, for the calls that follow', async () => {
    await runInCostScope({ kind: 'article', refId: 'job1' }, async () => {
      noteCostUser('u9')
      await withCostPart('step 9', async () => recordProviderSpend('anthropic', 'writer', 1))
      expect(currentCostScope()?.userId).toBe('u9')
    })
    expect(spendOf('anthropic', 'writer', 'article', 'job1', 'step 9')?.userId).toBe('u9')
  })

  it('writes the purpose with the amount, and every purpose of a minute adds up to what the provider was sent', async () => {
    recordProviderSpend('gemini', 'm', 0.5)
    await runInCostScope({ kind: 'newsletter', refId: 'nl1', userId: 'u1' }, async () => withCostPart('cover image', async () => recordProviderSpend('gemini', 'm', 0.067)))
    await runInCostScope({ kind: 'newsletter-topic', refId: 't1' }, async () => recordProviderSpend('gemini', 'm', 0.1))
    await flushCallStats()
    const rows = createMany.mock.calls[0][0].data as Array<{ provider: string; kind: string; refId: string | null; part: string | null; userId: string | null; cost: number }>
    expect(rows).toHaveLength(3)
    expect(rows.find((r) => r.kind === 'newsletter')).toMatchObject({ refId: 'nl1', part: 'cover image', userId: 'u1', cost: 0.067 })
    expect(rows.find((r) => r.kind === 'unattributed')).toMatchObject({ refId: null, cost: 0.5 })
    expect(rows.reduce((sum, r) => sum + r.cost, 0)).toBeCloseTo(0.667)
  })
})

