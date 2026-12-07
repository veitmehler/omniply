import { describe, it, expect } from 'vitest'
import { bookingLine } from '../context'

/**
 * What the practice details say about booking (Meta Muse on the demo clinic, 2026-12-07): a practice that books
 * directly through the assistant and has no separate booking page was described as "no online booking", and the
 * assistant filed a callback for a time it could have booked.
 */
describe('the booking line of the practice details', () => {
  it('does not call a practice that books directly "no online booking"', () => {
    for (const mode of ['direct-ghl', 'direct-cliniko', 'direct-nookal']) {
      const line = bookingLine(false, mode)
      expect(line).not.toMatch(/no online booking/i)
      expect(line).toMatch(/directly through you/)
      // The list of times is not given on every channel: the line still names the fallback.
      expect(line).toMatch(/When no such list is given, visitors book by phone or callback/)
    }
  })

  it('keeps the old wording where the assistant cannot book', () => {
    for (const mode of ['off', 'patterns', 'advisory-gcal', null, undefined, 'something-new']) {
      expect(bookingLine(false, mode)).toBe('BOOKING: no online booking — visitors book by phone or callback.')
    }
  })

  it('keeps pointing at the booking page when the practice has one', () => {
    for (const mode of ['off', 'direct-ghl', 'advisory-gcal']) {
      expect(bookingLine(true, mode)).toBe('BOOKING: online booking is available (use the send_booking_link action).')
    }
  })
})
