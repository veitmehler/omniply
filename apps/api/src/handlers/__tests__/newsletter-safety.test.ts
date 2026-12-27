import { describe, it, expect, vi, beforeEach } from 'vitest'

const { findMany, updateMany, update, send } = vi.hoisted(() => ({ findMany: vi.fn(), updateMany: vi.fn(), update: vi.fn(), send: vi.fn() }))

vi.mock('@omniply/shared', () => ({ prisma: { newsletter: { findMany, updateMany, update } } }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../../queues/index', () => ({ getBoss: async () => ({ send }), QUEUES: { NEWSLETTER_GENERATE: 'newsletter-generate' } }))

import { markSentNewsletters, newsletterSafetyHandler } from '../newsletter-safety'

beforeEach(() => {
  findMany.mockReset()
  updateMany.mockReset()
  update.mockReset()
  send.mockReset()
  updateMany.mockResolvedValue({ count: 1 })
})

describe('an issue whose send time has passed', () => {
  const now = new Date('2027-01-09T14:00:00.000Z')

  it('reads "sent", with the time it was scheduled for as the time it went out', async () => {
    const sendTime = new Date('2027-01-09T13:00:00.000Z')
    findMany.mockResolvedValue([{ id: 'n1', scheduledFor: sendTime }])
    expect(await markSentNewsletters(now)).toBe(1)
    // Only issues that are scheduled, have a send time, and whose send time is not in the future.
    expect(findMany.mock.calls[0][0].where).toEqual({ status: 'scheduled', scheduledFor: { not: null, lte: now } })
    expect(updateMany).toHaveBeenCalledWith({ where: { id: 'n1', status: 'scheduled' }, data: { status: 'sent', sentAt: sendTime } })
  })

  it('leaves alone an issue that somebody changed in the meantime', async () => {
    findMany.mockResolvedValue([{ id: 'n1', scheduledFor: new Date('2027-01-09T13:00:00.000Z') }])
    updateMany.mockResolvedValue({ count: 0 })
    expect(await markSentNewsletters(now)).toBe(0)
  })

  it('does nothing when no issue is due', async () => {
    findMany.mockResolvedValue([])
    expect(await markSentNewsletters(now)).toBe(0)
    expect(updateMany).not.toHaveBeenCalled()
  })

  it('never keeps the housekeeping job from its other work when the relabeling fails', async () => {
    findMany.mockRejectedValueOnce(new Error('database away')).mockResolvedValueOnce([{ id: 'stuck', userId: 'u1', topicId: 't1' }]).mockResolvedValueOnce([])
    await newsletterSafetyHandler()
    expect(update).toHaveBeenCalledWith({ where: { id: 'stuck' }, data: { status: 'pending' } })
    expect(send).toHaveBeenCalledTimes(1)
  })
})
