import { beforeEach, describe, expect, it, vi } from 'vitest'

// The check runs every 15 minutes. It used to create the cycle's run blindly and let the unique key refuse the
// duplicate, which made the database log an error on every tick (Veit, 2026-12-19: "make the small fix").
const settings = vi.fn()
const accounts = vi.fn()
const findRun = vi.fn()
const createRun = vi.fn()
const send = vi.fn()
const warn = vi.fn()
vi.mock('@omniply/shared', () => ({
  prisma: {
    settings: { findMany: (...a: unknown[]) => settings(...a) },
    account: { findMany: (...a: unknown[]) => accounts(...a) },
    clientStorySpiderRun: { findUnique: (...a: unknown[]) => findRun(...a), create: (...a: unknown[]) => createRun(...a) },
  },
}))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: (...a: unknown[]) => warn(...a), error: vi.fn() } }))
vi.mock('../../queues/index', () => ({ getBoss: async () => ({ send: (...a: unknown[]) => send(...a) }), QUEUES: { CLIENT_STORY_SPIDER: 'client-story-spider' } }))
vi.mock('../../article-pipeline/billing-window', () => ({ billingWindows: () => ({ from: new Date('2026-12-09T00:00:00Z') }) }))

import { clientStoryAutoGenerateCheckHandler } from '../client-story-auto-generate-check'

beforeEach(() => {
  for (const f of [settings, accounts, findRun, createRun, send, warn]) f.mockReset()
  settings.mockResolvedValue([{ userId: 'u1' }])
  accounts.mockResolvedValue([{ id: 'acc1', subscriptionStartedAt: new Date('2026-10-09T00:00:00Z') }])
  createRun.mockResolvedValue({ id: 'run1' })
})

describe('the check for a new cycle of client stories', () => {
  it('does not try to create a run the cycle already has', async () => {
    findRun.mockResolvedValue({ id: 'run0' })
    await clientStoryAutoGenerateCheckHandler()
    expect(findRun).toHaveBeenCalledWith({ where: { accountId_cycleStart: { accountId: 'acc1', cycleStart: new Date('2026-12-09T00:00:00Z') } }, select: { id: true } })
    expect(createRun).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })
  it('starts the run of a new cycle once', async () => {
    findRun.mockResolvedValue(null)
    await clientStoryAutoGenerateCheckHandler()
    expect(createRun).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith('client-story-spider', { spiderRunId: 'run1' }, { singletonKey: 'client-story-spider-run1', expireInSeconds: 3600 })
  })
  it('stays quiet when another tick created the run in between, and warns on any other failure', async () => {
    findRun.mockResolvedValue(null)
    createRun.mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }))
    await clientStoryAutoGenerateCheckHandler()
    expect(send).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    createRun.mockRejectedValueOnce(new Error('database away'))
    await clientStoryAutoGenerateCheckHandler()
    expect(warn).toHaveBeenCalledTimes(1)
  })
  it('does nothing where no account has the setting on', async () => {
    settings.mockResolvedValue([])
    await clientStoryAutoGenerateCheckHandler()
    expect(accounts).not.toHaveBeenCalled()
  })
})
