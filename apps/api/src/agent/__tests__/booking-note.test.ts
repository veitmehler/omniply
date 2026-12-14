import { describe, expect, it } from 'vitest'
import { bookingNoteOrigin, bookingTimeLabel } from '../booking-note'

describe('bookingNoteOrigin', () => {
  it('names a live call only for a phone booking', () => {
    expect(bookingNoteOrigin('voice', false)).toEqual({ heading: '📅 Appointment booked by the AI assistant on a live call', who: 'Caller' })
    for (const source of ['widget', 'web', 'ghl-dm', 'whatsapp', 'mcp', 'muse', null]) {
      expect(bookingNoteOrigin(source, source === 'mcp' || source === 'muse').heading).not.toMatch(/live call/)
    }
  })

  it('names the website chat and a message conversation', () => {
    expect(bookingNoteOrigin('widget', false)).toEqual({ heading: '📅 Appointment booked by the AI assistant in the website chat', who: 'Visitor' })
    expect(bookingNoteOrigin('ghl-dm', false)).toEqual({ heading: '📅 Appointment booked by the AI assistant in a message conversation', who: 'Contact' })
    expect(bookingNoteOrigin('whatsapp', false).who).toBe('Contact')
  })

  it("names the practice's own booking link and a platform", () => {
    expect(bookingNoteOrigin('mcp', true)).toEqual({ heading: "📅 Appointment booked by the person's own AI assistant, through your booking link for AI assistants", who: 'Booked by' })
    expect(bookingNoteOrigin('muse', true).heading).toBe("📅 Appointment booked by the person's own AI assistant, through the Omniply connector for AI platforms (muse)")
  })

  it('claims no channel when it does not know one', () => {
    expect(bookingNoteOrigin(null, false)).toEqual({ heading: '📅 Appointment booked by the AI assistant', who: 'Booked by' })
  })
})

describe('bookingTimeLabel', () => {
  it('joins the calendar name and the time with a plain hyphen, never a long dash', () => {
    const label = bookingTimeLabel('Dr. Andrew Simon', 'Thursday, December 17 at 5:30 PM')
    expect(label).toBe('Dr. Andrew Simon - Thursday, December 17 at 5:30 PM')
    expect(label).not.toMatch(/[\u2013\u2014]/)
  })

  it('is the time alone where the practice has one calendar', () => {
    expect(bookingTimeLabel(null, 'Tuesday, December 15 at 9:00 AM')).toBe('Tuesday, December 15 at 9:00 AM')
    expect(bookingTimeLabel(undefined, 'Tuesday, December 15 at 9:00 AM')).toBe('Tuesday, December 15 at 9:00 AM')
  })
})
