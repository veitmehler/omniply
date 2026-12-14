import { describe, expect, it } from 'vitest'
import { demoSweepWhere } from '../demo-booking-cleanup'

const cutoff = new Date('2026-12-14T07:30:00Z')

describe('demoSweepWhere', () => {
  it('takes every demo booking older than the cutoff while no platform key exists', () => {
    expect(demoSweepWhere(['demo'], cutoff, [])).toEqual({ accountId: { in: ['demo'] }, createdAt: { lt: cutoff } })
  })

  it('leaves bookings made through a platform key alone and still takes the others, also one without a source', () => {
    expect(demoSweepWhere(['demo'], cutoff, ['muse'])).toEqual({
      accountId: { in: ['demo'] },
      createdAt: { lt: cutoff },
      OR: [{ source: null }, { source: { notIn: ['muse'] } }],
    })
  })
})
