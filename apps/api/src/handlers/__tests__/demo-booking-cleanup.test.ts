import { describe, expect, it } from 'vitest'
import { demoSweepWhere } from '../demo-booking-cleanup'

const cutoff = new Date('2026-12-14T07:30:00Z')
const now = new Date('2026-12-14T08:30:00Z')

describe('demoSweepWhere', () => {
  it('takes every demo booking older than the cutoff while no platform key exists', () => {
    expect(demoSweepWhere(['demo'], cutoff, [], now)).toEqual({ accountId: { in: ['demo'] }, createdAt: { lt: cutoff } })
  })

  it('takes a booking made through a platform key only once its appointment time has passed, and the others as before', () => {
    expect(demoSweepWhere(['demo'], cutoff, ['muse'], now)).toEqual({
      accountId: { in: ['demo'] },
      createdAt: { lt: cutoff },
      OR: [{ source: null }, { source: { notIn: ['muse'] } }, { source: { in: ['muse'] }, startTime: { lt: now } }],
    })
  })
})
