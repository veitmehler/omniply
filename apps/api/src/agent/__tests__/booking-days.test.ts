import { describe, it, expect } from 'vitest'
import { dateInMessage, requestedDayIso, namedDayIsos, focusNamedDays, pickSlots, parseBookingFocus, conversationFocus, type BookingInfo } from '../booking'

/**
 * A practice with one calendar (Meta Muse on the demo clinic, 2026-12-08): later days were shown to the assistant
 * as a sample only, it denied a time that was in the sample in one of five replays, and a free time outside the
 * sample could not be booked at all. The day the visitor names is now shown in full, also when it is named as a
 * date ("December 10") and when it was named in an earlier message.
 */
const TZ = 'America/Phoenix'
// Tuesday, December 8, 2026, 8:20 AM in Mesa.
const NOW = new Date('2026-12-08T15:20:00Z')
const day = (text: string) => dateInMessage(text, TZ, NOW)

describe('a day written as a date', () => {
  it('reads a month name with a day, in either order, in English and Spanish', () => {
    expect(day('Please book Thursday, December 10, 2026 at 9:00 AM Mesa local time')).toBe('2026-12-10')
    expect(day('do you have anything on Dec 11?')).toBe('2026-12-11')
    expect(day('is the 12th of December free')).toBe('2026-12-12')
    expect(day('11 Dec works for me')).toBe('2026-12-11')
    expect(day('tienen algo el 11 de diciembre?')).toBe('2026-12-11')
    expect(day('2026-12-11 in the morning')).toBe('2026-12-11')
  })
  it('takes a date without a year as the next time it comes round', () => {
    expect(day('January 5 please')).toBe('2027-01-05')
    expect(day('December 1')).toBe('2027-12-01')
  })
  it('reads a slash date both ways and keeps the reading inside the booking window', () => {
    expect(day('can I come 12/10?')).toBe('2026-12-10')
    expect(day('can I come 10/12?')).toBe('2026-12-10')
    expect(day('12/10/2026 at 9')).toBe('2026-12-10')
  })
  it('reads "the 10th" as the next such day of the month, within the window', () => {
    expect(day('how about the 10th?')).toBe('2026-12-10')
    expect(day('el día 11 por la tarde')).toBe('2026-12-11')
    expect(day('how about the 25th?')).toBeNull()
  })
  it('does not take other numbers for a date', () => {
    for (const text of ['are you open 24/7?', 'my pain is 9/10', 'this is the 2nd visit', 'my 3rd appointment', 'at 9:00 AM', 'may I come at 5?', 'it costs $150', 'call 480-555-0142']) {
      expect(day(text), text).toBeNull()
    }
  })
  it('never returns a day in the past', () => {
    expect(day('2026-12-01')).toBeNull()
    expect(day('2020-01-05')).toBeNull()
  })
})

describe('the day a message asks about', () => {
  it('prefers the written date to the weekday beside it', () => {
    // Said on a Tuesday: the weekday alone would mean today.
    expect(requestedDayIso('Tuesday, December 15 in the morning', TZ, NOW)).toBe('2026-12-15')
    expect(requestedDayIso('Thursday, December 10 at 9', TZ, NOW)).toBe('2026-12-10')
  })
  it('still reads today, tomorrow and weekdays', () => {
    expect(requestedDayIso('anything today?', TZ, NOW)).toBe('2026-12-08')
    expect(requestedDayIso('tomorrow afternoon', TZ, NOW)).toBe('2026-12-09')
    expect(requestedDayIso('Thursday at 4:30 PM please', TZ, NOW)).toBe('2026-12-10')
    expect(requestedDayIso('el jueves', TZ, NOW)).toBe('2026-12-10')
    expect(requestedDayIso('I have back pain', TZ, NOW)).toBeNull()
  })
  it('gives the service-and-day reading of a practice with several services a written date too', () => {
    const services = [{ key: 'hbot', label: 'Hyperbaric Oxygen', synonyms: ['oxygen chamber'] }]
    expect(parseBookingFocus('hbot on December 10?', services, TZ, NOW)).toEqual({ serviceKeys: ['hbot'], dayIso: '2026-12-10' })
    expect(parseBookingFocus('anything on December 10?', services, TZ, NOW)).toBeNull()
  })
})

describe('the days named in a conversation', () => {
  const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000)
  it('keeps the day named in an earlier message', () => {
    const lines = [
      { text: 'Yes: Jane Doe, 480-555-0142', at: NOW },
      { text: 'Thursday at 4:30 PM please', at: ago(1) },
      { text: 'Book an appointment', at: ago(2) },
    ]
    expect(namedDayIsos(lines, TZ, NOW)).toEqual(['2026-12-10'])
  })
  it('reads "tomorrow" from the time it was written, and drops a day that has passed', () => {
    expect(namedDayIsos([{ text: 'tomorrow please', at: ago(24 * 60) }], TZ, NOW)).toEqual(['2026-12-08'])
    expect(namedDayIsos([{ text: 'tomorrow please', at: ago(3 * 24 * 60) }], TZ, NOW)).toEqual([])
  })
  it('keeps the two latest days, the latest first', () => {
    const lines = [
      { text: 'or Friday?', at: NOW },
      { text: 'Thursday?', at: ago(1) },
      { text: 'Saturday?', at: ago(2) },
    ]
    expect(namedDayIsos(lines, TZ, NOW)).toEqual(['2026-12-11', '2026-12-10'])
  })
})

describe('one calendar: the named day in full', () => {
  // Every half hour from 8:00 to 5:30, December 8 to 15, as the demo calendar has it.
  const raw: string[] = []
  for (let d = 8; d <= 15; d++) for (let h = 8; h < 18; h++) for (const m of ['00', '30']) raw.push(`2026-12-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:${m}:00-07:00`)
  const base: BookingInfo = { mode: 'direct-ghl', bookable: true, slots: pickSlots(raw, NOW, TZ), services: null }
  const of = (info: BookingInfo, d: string) => info.slots.filter((s) => s.startIso.startsWith(d))

  it('starts from a sample of Thursday that lacks the half hours and the late afternoon', () => {
    expect(of(base, '2026-12-10')).toHaveLength(8)
    expect(of(base, '2026-12-10').every((s) => s.sampled)).toBe(true)
    expect(of(base, '2026-12-10').some((s) => s.timeLabel === '4:30 PM')).toBe(false)
  })
  it('shows every free time of the named day, not marked as a sample, and leaves the other days alone', () => {
    const out = focusNamedDays(base, raw, ['2026-12-10'], NOW, TZ)
    expect(of(out, '2026-12-10')).toHaveLength(20)
    expect(of(out, '2026-12-10').some((s) => s.sampled)).toBe(false)
    expect(of(out, '2026-12-10').map((s) => s.timeLabel)).toContain('4:30 PM')
    expect(of(out, '2026-12-09')).toEqual(of(base, '2026-12-09'))
    expect(out.namedDays).toEqual([{ dayIso: '2026-12-10', label: 'Thursday, December 10', state: 'full' }])
    expect(out.slots.map((s) => Date.parse(s.startIso))).toEqual([...out.slots.map((s) => Date.parse(s.startIso))].sort((a, b) => a - b))
    // The base that sits in the cache is not changed.
    expect(of(base, '2026-12-10')).toHaveLength(8)
  })
  it('lists a day the sample left out altogether', () => {
    expect(of(base, '2026-12-12')).toHaveLength(0)
    expect(of(focusNamedDays(base, raw, ['2026-12-12'], NOW, TZ), '2026-12-12')).toHaveLength(20)
  })
  it('says so when no free time is left on the named day', () => {
    const out = focusNamedDays(base, raw.filter((iso) => !iso.startsWith('2026-12-10')), ['2026-12-10'], NOW, TZ)
    expect(of(out, '2026-12-10')).toHaveLength(0)
    expect(out.namedDays?.[0].state).toBe('none')
  })
  it('does not show a day at or past the edge of what is fetched, and reports it as beyond', () => {
    for (const d of ['2026-12-15', '2026-12-20']) {
      const out = focusNamedDays(base, raw, [d], NOW, TZ)
      expect(of(out, d)).toHaveLength(0)
      expect(out.namedDays?.[0].state).toBe('beyond')
    }
  })
  it('leaves a practice with several services to its own day view', () => {
    const multi: BookingInfo = { ...base, services: [{ key: 'hbot', label: 'HBOT', slots: base.slots }] }
    expect(focusNamedDays(multi, raw, ['2026-12-10'], NOW, TZ)).toBe(multi)
  })
})

/**
 * A practice with several services (the wellness pilot's setup, 2026-12-08): the full day was shown only for the
 * one message that named service and day. "Do you have hyperbaric oxygen on Friday?" was answered with Friday's
 * times, and "12:45 works, Jane Doe, 829-…" then lost Friday from the list: the assistant refused the time it had
 * just offered, in 4 of 4 replays.
 */
describe('several services: the service and the day a conversation is about', () => {
  const services = [
    { key: 'hbot', label: 'Hyperbaric Oxygen Therapy', synonyms: ['hyperbaric', 'oxygen chamber'] },
    { key: 'massage', label: 'Sports Massage', synonyms: ['massage', 'masaje'] },
    { key: 'pemf', label: 'PEMF', synonyms: ['pemf'] },
  ]
  const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000)
  const focus = (...texts: string[]) => conversationFocus(texts.map((text, i) => ({ text, at: ago(i) })), services, TZ, NOW)

  it('keeps service and day for the message that names neither', () => {
    expect(focus('12:45 PM works for me. My name is Jane Doe, my phone is 829-555-0142. Please book it.', 'Hi, do you have hyperbaric oxygen on Friday?')).toEqual([
      { serviceKeys: ['hbot'], dayIso: '2026-12-11' },
    ])
  })
  it('puts a service from one message and a day from another together', () => {
    expect(focus('What about Friday?', 'Hi, do you offer hyperbaric oxygen?')).toEqual([{ serviceKeys: ['hbot'], dayIso: '2026-12-11' }])
    expect(focus('and for a massage?', 'anything on December 11?')).toEqual([{ serviceKeys: ['massage'], dayIso: '2026-12-11' }])
  })
  it('shows nothing extra when no service was ever named, or no day', () => {
    expect(focus('do you have anything on friday?')).toEqual([])
    expect(focus('tell me about the oxygen chamber', 'hello')).toEqual([])
  })
  it('keeps the earlier service when a later message mentions another one', () => {
    expect(focus('12:45, right after my massage', 'do you have hyperbaric oxygen on Friday?')).toEqual([{ serviceKeys: ['massage', 'hbot'], dayIso: '2026-12-11' }])
  })
  it('gives one service its two latest days, and two services only the latest day', () => {
    expect(focus('or on Saturday?', 'do you have hyperbaric oxygen on Friday?')).toEqual([
      { serviceKeys: ['hbot'], dayIso: '2026-12-12' },
      { serviceKeys: ['hbot'], dayIso: '2026-12-11' },
    ])
    expect(focus('or on Saturday?', 'hyperbaric oxygen and a massage on Friday?')).toEqual([{ serviceKeys: ['hbot', 'massage'], dayIso: '2026-12-12' }])
  })
  it('never names more than two services', () => {
    expect(focus('pemf too', 'and a massage', 'hyperbaric oxygen on Friday?')[0].serviceKeys).toEqual(['pemf', 'massage'])
  })
  it('still reads a single message as before', () => {
    expect(parseBookingFocus('oxygen chamber tomorrow pls', services, TZ, NOW)).toEqual({ serviceKeys: ['hbot'], dayIso: '2026-12-09' })
    expect(parseBookingFocus('do you have anything on friday?', services, TZ, NOW)).toBeNull()
  })
})
