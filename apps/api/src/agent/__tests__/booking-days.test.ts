import { describe, it, expect } from 'vitest'
import { dateInMessage, requestedDayIso, namedDayIsos, focusNamedDays, pickSlots, parseBookingFocus, conversationFocus, timesInMessage, askedTimes, withAsked, lastBookableDayIso, withinHorizon, WINDOW_DAYS, type BookingInfo } from '../booking'
import { dateSpans } from '../../lib/booking/cliniko'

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
    expect(day('how about the 20th?')).toBe('2026-12-20')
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
  it('shows the last bookable day and reports a later one as beyond', () => {
    expect(focusNamedDays(base, raw, ['2026-12-15'], NOW, TZ).namedDays?.[0].state).toBe('full')
    for (const d of ['2026-12-23', '2026-12-30']) {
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

/**
 * The time the visitor asks for is looked up by code (2026-12-08). Even with the whole day in front of it the
 * assistant said in 1 of 8 replays that a listed time was not listed. Whether a time is free is not a matter of
 * reading a list.
 */
describe('the times of day a message names', () => {
  const t = (text: string) => timesInMessage(text).map((x) => x.readings)
  it('reads a clock time with AM or PM, and the 24-hour form, as one time', () => {
    expect(t('Please book Thursday, December 10, 2026 at 9:00 AM Mesa local time')).toEqual([[540]])
    expect(t('12:45 PM works for me. My name is Jane Doe, my phone is 829-555-0142.')).toEqual([[765]])
    expect(t('16:30 would be best')).toEqual([[990]])
    expect(t('9am or 10:30 am?')).toEqual([[540], [630]])
    expect(t('5 p.m. please')).toEqual([[1020]])
    expect(t('around noon')).toEqual([[720]])
  })
  it('leaves a bare hour open between morning and evening', () => {
    expect(t('Thursday at 4:30 please')).toEqual([[270, 990]])
    expect(t('can I come at 9?')).toEqual([[540, 1260]])
    expect(t('12:45 works')).toEqual([[765]])
  })
  it('lets the words beside it decide', () => {
    expect(t('at 9 in the morning')).toEqual([[540]])
    expect(t('a las 3 de la tarde')).toEqual([[900]])
    expect(t('4:30 this afternoon')).toEqual([[990]])
  })
  it('reads times written out, as a phone call is transcribed', () => {
    expect(t("two o'clock works")).toEqual([[120, 840]])
    expect(t('ten thirty')).toEqual([[630, 1350]])
    expect(t('nine a.m. on Thursday')).toEqual([[540]])
  })
  it('does not take phone numbers, dates, prices or lengths for times', () => {
    for (const text of ['call 480-555-0142', 'on December 10', 'the 12/10 one', 'it costs $150', 'about 45 minutes', 'at 2 people', 'my pain is 9/10', '2026-12-10', 'I am a new patient', 'one more thing']) {
      expect(t(text), text).toEqual([])
    }
  })
})

describe('the asked time, looked up in the calendar', () => {
  // Every half hour from 8:00 to 5:30 on Thursday, December 10 (Mesa).
  const raw: string[] = []
  for (let h = 8; h < 18; h++) for (const m of ['00', '30']) raw.push(`2026-12-10T${String(h).padStart(2, '0')}:${m}:00-07:00`)
  const ask = (text: string, list = raw) => askedTimes(text, list, '2026-12-10', NOW, TZ).map(({ minutes: _m, dayLabel: _d, ...rest }) => rest)

  it('finds a free time and gives its raw value', () => {
    expect(ask('Thursday at 9:00 AM please')).toEqual([{ timeLabel: '9:00 AM', free: true, startIso: '2026-12-10T09:00:00-07:00', nearest: [] }])
  })
  it('lets the calendar decide what a bare hour means', () => {
    expect(ask('at 4:30?')).toEqual([{ timeLabel: '4:30 PM', free: true, startIso: '2026-12-10T16:30:00-07:00', nearest: [] }])
    expect(ask('can I come at 9?')[0]).toMatchObject({ timeLabel: '9:00 AM', free: true })
  })
  it('says when a time is not available, with the nearest free times', () => {
    expect(ask('9:00 AM', raw.filter((iso) => !iso.includes('T09:00')))).toEqual([{ timeLabel: '9:00 AM', free: false, nearest: ['8:30 AM', '9:30 AM'] }])
    expect(ask('7:00 PM')).toEqual([{ timeLabel: '7:00 PM', free: false, nearest: ['5:30 PM'] }])
  })
  it('says nothing when a bare hour fits neither morning nor evening, or when the day has no free time', () => {
    expect(ask('at 6?')).toEqual([])
    expect(ask('9:00 AM', [])).toEqual([])
    expect(ask('I have back pain')).toEqual([])
  })
  it('reads the time on the practice clock when the calendar answers in UTC', () => {
    expect(ask('9:00 AM', ['2026-12-10T16:00:00.000Z'])).toEqual([{ timeLabel: '9:00 AM', free: true, startIso: '2026-12-10T16:00:00.000Z', nearest: [] }])
  })
  it('puts a free time into the list when a thinned day had left it out', () => {
    // Every quarter hour from 8:00 to 5:45: forty free times, more than a day shows.
    const dense: string[] = []
    for (let h = 8; h < 18; h++) for (const m of ['00', '15', '30', '45']) dense.push(`2026-12-10T${String(h).padStart(2, '0')}:${m}:00-07:00`)
    const base: BookingInfo = { mode: 'direct-ghl', bookable: true, slots: pickSlots(dense, NOW, TZ), services: null }
    const focused = focusNamedDays(base, dense, ['2026-12-10'], NOW, TZ)
    expect(focused.namedDays?.[0].state).toBe('selection')
    const shown = new Set(focused.slots.map((sl) => sl.startIso))
    const left = dense.find((iso) => !shown.has(iso))!
    const h = Number(left.slice(11, 13))
    const asked = askedTimes(`${((h + 11) % 12) + 1}:${left.slice(14, 16)} ${h >= 12 ? 'PM' : 'AM'} please`, dense, '2026-12-10', NOW, TZ)
    expect(asked[0]).toMatchObject({ free: true, startIso: left })
    const slots = withAsked(focused.slots, asked, NOW, TZ)
    expect(slots.map((sl) => sl.startIso)).toContain(left)
    expect(slots).toHaveLength(focused.slots.length + 1)
    expect(slots.map((sl) => Date.parse(sl.startIso))).toEqual([...slots.map((sl) => Date.parse(sl.startIso))].sort((a, b) => a - b))
    // Asked again, it is not added twice.
    expect(withAsked(slots, asked, NOW, TZ)).toHaveLength(slots.length)
  })
  it('a day that fits is still reported as in full', () => {
    const base: BookingInfo = { mode: 'direct-ghl', bookable: true, slots: pickSlots(raw, NOW, TZ), services: null }
    expect(focusNamedDays(base, raw, ['2026-12-10'], NOW, TZ).namedDays?.[0].state).toBe('full')
  })
})

/**
 * The assistant sees today and the 14 days after it, each whole (Veit, 2026-12-08). It was 7 × 24 hours, which cut
 * the same weekday of the following week in half: "next Tuesday", asked on a Monday, was reported as too far ahead.
 */
describe('how far ahead the assistant books', () => {
  it('is today plus 14 whole days', () => {
    expect(WINDOW_DAYS).toBe(14)
    expect(lastBookableDayIso(NOW, TZ)).toBe('2026-12-22')
  })
  it('keeps the whole last day and drops what the wider fetch brought beyond it', () => {
    const fetched = ['2026-12-22T08:00:00-07:00', '2026-12-22T17:30:00-07:00', '2026-12-23T08:00:00-07:00']
    expect(withinHorizon(fetched, NOW, TZ)).toEqual(fetched.slice(0, 2))
  })
  it('reads "next Tuesday" on a Tuesday as the Tuesday after, and a weekday "next week" as the week after', () => {
    expect(requestedDayIso('can I come next Tuesday at 10?', TZ, NOW)).toBe('2026-12-15')
    expect(requestedDayIso('Tuesday at 2 pm', TZ, NOW)).toBe('2026-12-08')
    expect(requestedDayIso('Friday next week, in the morning', TZ, NOW)).toBe('2026-12-18')
    expect(requestedDayIso('Monday next week', TZ, NOW)).toBe('2026-12-14')
    expect(requestedDayIso('next Thursday', TZ, NOW)).toBe('2026-12-10')
    expect(requestedDayIso('el viernes de la semana que viene', TZ, NOW)).toBe('2026-12-18')
    expect(requestedDayIso('el martes que viene', TZ, NOW)).toBe('2026-12-15')
  })
  it('asks a Cliniko calendar in spans of at most a week', () => {
    const start = Date.parse('2026-12-08T15:20:00Z')
    expect(dateSpans(start, start + 15 * 86_400_000)).toEqual([
      ['2026-12-08', '2026-12-14'],
      ['2026-12-15', '2026-12-21'],
      ['2026-12-22', '2026-12-23'],
    ])
    expect(dateSpans(start, start + 3 * 86_400_000)).toEqual([['2026-12-08', '2026-12-11']])
  })
})

describe('Spanish "mañana": the morning is not tomorrow', () => {
  const NOW = new Date('2026-12-10T14:00:00Z') // Thursday, December 10, 7:00 AM in Phoenix
  const day = (text: string) => requestedDayIso(text, 'America/Phoenix', NOW)
  it('reads the weekday when "mañana" means the morning', () => {
    expect(day('¿Tienen el martes a las 9 de la mañana con la doctora Ruiz?')).toBe('2026-12-15')
    expect(day('el viernes por la mañana')).toBe('2026-12-11')
    expect(day('el lunes en la mañana, por favor')).toBe('2026-12-14')
  })
  it('still reads tomorrow, also beside the morning', () => {
    expect(day('mañana a las 9')).toBe('2026-12-11')
    expect(day('mañana por la mañana')).toBe('2026-12-11')
  })
  it('reads today for "esta mañana", the day after tomorrow for "pasado mañana", and no day for a morning alone', () => {
    expect(day('¿tienen algo esta mañana?')).toBe('2026-12-10')
    expect(day('pasado mañana a las 10')).toBe('2026-12-12')
    expect(day('prefiero por la mañana')).toBeNull()
  })
})

import { serviceNeededFor } from '../booking'
describe('several services, a day named and no service', () => {
  const NOW = new Date('2026-12-10T14:00:00Z') // Thursday, December 10
  const line = (text: string) => [{ text, at: NOW }]
  it('asks for the service when a day is named and no service is in focus', () => {
    expect(serviceNeededFor(line('Do you have Tuesday at 10:00 AM?'), 2, 0, 'America/Phoenix', NOW)).toEqual({ dayLabel: 'Tuesday, December 15' })
  })
  it('says nothing when a service is in focus, one thing is on offer, no day is named, or the day is too far ahead', () => {
    expect(serviceNeededFor(line('Do you have Tuesday at 10:00 AM?'), 2, 1, 'America/Phoenix', NOW)).toBeNull()
    expect(serviceNeededFor(line('Do you have Tuesday at 10:00 AM?'), 1, 0, 'America/Phoenix', NOW)).toBeNull()
    expect(serviceNeededFor(line('Book an appointment'), 2, 0, 'America/Phoenix', NOW)).toBeNull()
    expect(serviceNeededFor(line('Do you have January 20 at 10:00 AM?'), 2, 0, 'America/Phoenix', NOW)).toBeNull()
  })
})
