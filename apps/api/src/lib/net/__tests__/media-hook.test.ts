import { describe, expect, it, vi } from 'vitest'

// A picture made through the shared image helpers is counted by whichever process made it: the hook is set where
// the measuring code loads, not only where the worker and the API boot (2026-12-23: a stand-alone run left a test
// issue short by its cover and its two article pictures).
const { setListener } = vi.hoisted(() => ({ setListener: vi.fn() }))
vi.mock('@omniply/shared', () => ({ prisma: { providerCallStat: { upsert: vi.fn() }, providerSpend: { createMany: vi.fn() } }, setMediaUsageListener: setListener }))
vi.mock('../../logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { pendingProviderSpend } from '../call-stats'
import { runInCostScope, withCostPart } from '../../cost-scope'
import { MEDIA_COST_USD } from '../../media-prices'

describe('the picture-cost hook', () => {
  it('is registered when the measuring code loads', () => {
    expect(setListener).toHaveBeenCalledTimes(1)
    expect(typeof setListener.mock.calls[0][0]).toBe('function')
  })
  it('counts a reported picture at its price, for the piece that made it', async () => {
    const report = setListener.mock.calls[0][0] as (e: { provider: 'gemini' | 'fal-ai'; model: string }) => void
    pendingProviderSpend().clear()
    await runInCostScope({ kind: 'newsletter', refId: 'nl1' }, async () => {
      await withCostPart('cover image', async () => report({ provider: 'gemini', model: 'gemini-3.1-flash-image' }))
      await withCostPart('letter', async () => report({ provider: 'fal-ai', model: 'fal-ai/flux/dev' }))
    })
    const rows = [...pendingProviderSpend().values()]
    expect(rows.find((r) => r.part === 'cover image')).toMatchObject({ provider: 'gemini', kind: 'newsletter', refId: 'nl1', cost: MEDIA_COST_USD['gemini-image'], calls: 1 })
    expect(rows.find((r) => r.part === 'letter')).toMatchObject({ provider: 'fal-ai', cost: MEDIA_COST_USD['fal-flux-dev'] })
  })
})
