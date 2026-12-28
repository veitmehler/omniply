import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const db = vi.hoisted(() => ({ $queryRaw: vi.fn(), connectorAllowance: { updateMany: vi.fn(), findUnique: vi.fn() } }))
vi.mock('@omniply/shared', () => ({ prisma: db }))

import { allowanceToday, dailyAllowance, returnToAllowance, takeFromAllowance } from '../allowance'

beforeEach(() => vi.clearAllMocks())
afterEach(() => { delete process.env.CONNECTOR_DAILY_PAID_ACTIONS })

describe('the daily allowance for the actions that cost us money', () => {
  it('is 20 a day unless set otherwise, and a nonsense setting changes nothing', () => {
    expect(dailyAllowance()).toBe(20)
    process.env.CONNECTOR_DAILY_PAID_ACTIONS = '5'
    expect(dailyAllowance()).toBe(5)
    process.env.CONNECTOR_DAILY_PAID_ACTIONS = 'lots'
    expect(dailyAllowance()).toBe(20)
  })

  it('takes one in a single statement that stops at the limit, for the UTC day', async () => {
    db.$queryRaw.mockResolvedValue([{ used: 3 }])
    expect(await takeFromAllowance('acc1', new Date('2027-01-05T23:59:00Z'))).toBe(true)
    const [strings, ...values] = db.$queryRaw.mock.calls[0]
    expect(strings.join('?')).toContain('ON CONFLICT')
    expect(strings.join('?')).toContain('"used" <')
    expect(values).toEqual(['acc1', '2027-01-05', 20])
  })

  it('says no when the day is used up, and when the allowance is set to nothing', async () => {
    db.$queryRaw.mockResolvedValue([])
    expect(await takeFromAllowance('acc1')).toBe(false)
    process.env.CONNECTOR_DAILY_PAID_ACTIONS = '0'
    db.$queryRaw.mockClear()
    expect(await takeFromAllowance('acc1')).toBe(false)
    expect(db.$queryRaw).not.toHaveBeenCalled()
  })

  it('gives one back when the paid work did not happen, never below nothing', async () => {
    await returnToAllowance('acc1', new Date('2027-01-05T10:00:00Z'))
    expect(db.connectorAllowance.updateMany).toHaveBeenCalledWith({ where: { accountId: 'acc1', day: '2027-01-05', used: { gt: 0 } }, data: { used: { decrement: 1 } } })
  })

  it('reports what is used today', async () => {
    db.connectorAllowance.findUnique.mockResolvedValue({ used: 7 })
    expect(await allowanceToday('acc1')).toEqual({ used: 7, limit: 20 })
    db.connectorAllowance.findUnique.mockResolvedValue(null)
    expect(await allowanceToday('acc1')).toEqual({ used: 0, limit: 20 })
  })
})
