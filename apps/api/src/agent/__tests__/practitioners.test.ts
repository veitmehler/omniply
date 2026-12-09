import { describe, it, expect } from 'vitest'
import { nameParts, practitionerIn, conversationPractitioner, type Practitioner } from '../practitioners'
import { focusSingle, pickSlots, type BookingInfo } from '../booking'

/**
 * A practitioner the visitor asks for by name (Veit, 2026-12-08). Meta Muse asked the demo clinic for
 * "Dr. Andrew Simon, not Dr. Ruiz"; the assistant could not tell whose time a slot was and offered a callback.
 * The practitioners are the team members of the practice's shared calendar, under their CRM names.
 */
const SIMON: Practitioner = { userId: 'u-simon', name: 'Andrew Simon DC', firstName: 'Andrew', lastName: 'Simon DC' }
const RUIZ: Practitioner = { userId: 'u-ruiz', name: 'Dr. Elena Ruiz', firstName: 'Elena', lastName: 'Ruiz' }
const TEAM = [SIMON, RUIZ]
const named = (text: string) => practitionerIn(text, TEAM)

describe('the words of a practitioner’s name', () => {
  it('leaves out the title and the letters after the name', () => {
    expect(nameParts(SIMON)).toEqual({ first: 'Andrew', last: 'Simon' })
    expect(nameParts(RUIZ)).toEqual({ first: 'Elena', last: 'Ruiz' })
    expect(nameParts({ name: 'Dr. Mei Li, L.Ac', firstName: '', lastName: '' })).toEqual({ first: 'Mei', last: null })
  })
})

describe('what a message says about a practitioner', () => {
  it('finds the one who is asked for, by title or by a word of asking', () => {
    expect(named('I specifically want Dr. Andrew Simon, not Dr. Ruiz, tomorrow in the morning').named).toBe(SIMON)
    expect(named('Thursday at 9 with Dr. Ruiz please').named).toBe(RUIZ)
    expect(named('Can I see Ruiz on Thursday?').named).toBe(RUIZ)
    expect(named('doctor Elena if possible').named).toBe(RUIZ)
    expect(named('quiero una cita con la doctora Ruiz').named).toBe(RUIZ)
    expect(named('I would prefer Andrew Simon').named).toBe(SIMON)
  })
  it('does not take the visitor’s own name for a request', () => {
    expect(named('My name is John Simon, my mobile is 480-555-0142')).toEqual({ named: null, anyone: false })
    expect(named('Andrew Simon, 480-555-0142, Thursday at 9')).toEqual({ named: null, anyone: false })
    expect(named('I have back pain and want Thursday at 9')).toEqual({ named: null, anyone: false })
  })
  it('does not count a practitioner the visitor rules out', () => {
    expect(named('anyone, just not Dr. Ruiz')).toEqual({ named: null, anyone: false })
  })
  it('hears that anyone will do', () => {
    for (const text of ['Any practitioner is fine.', 'no preference', 'either one works', 'the other doctor is fine then', 'someone else is ok', 'Dr. Simon or Dr. Ruiz, whoever is free at 9']) {
      expect(named(text), text).toEqual({ named: null, anyone: true })
    }
  })
})

describe('the practitioner a conversation is about', () => {
  const at = (minutesAgo: number) => new Date(Date.parse('2026-12-08T15:20:00Z') - minutesAgo * 60_000)
  const talk = (...texts: string[]) => conversationPractitioner(texts.map((text, i) => ({ text, at: at(i) })), TEAM)
  it('keeps the practitioner for the message that names nobody', () => {
    expect(talk('Great. Jane Doe, 480-555-0142, please book it.', 'Do you have Thursday at 9 with Dr. Ruiz?')).toBe(RUIZ)
  })
  it('takes the visitor’s latest word', () => {
    expect(talk('ok, the other doctor is fine then', 'Do you have Thursday at 2 with Dr. Ruiz?')).toBeNull()
    expect(talk('actually with Dr. Simon', 'any practitioner is fine')).toBe(SIMON)
  })
  it('is nobody when nobody was named, or when the practice has one practitioner', () => {
    expect(talk('Thursday at 9 please')).toBeNull()
    expect(conversationPractitioner([{ text: 'with Dr. Simon', at: at(0) }], [SIMON])).toBeNull()
  })
})

describe('one calendar: the list of the practitioner asked for', () => {
  const TZ = 'America/Phoenix'
  const NOW = new Date('2026-12-08T15:20:00Z') // Tuesday 8:20 AM in Mesa
  const half = (d: number, from: number, to: number) => {
    const out: string[] = []
    for (let h = from; h < to; h++) for (const m of ['00', '30']) out.push(`2026-12-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:${m}:00-07:00`)
    return out
  }
  // The practice: every half hour 8:00 to 5:30, December 8 to 15. Dr. Ruiz: Thursday and next Tuesday, 9:00 to 12:30.
  const practice = [8, 9, 10, 11, 14, 15].flatMap((d) => half(d, 8, 18))
  const ruiz = [...half(10, 9, 13), ...half(15, 9, 13)]
  const base: BookingInfo = { mode: 'direct-ghl', bookable: true, slots: pickSlots(practice, NOW, TZ), services: null }
  const team = TEAM.map((p) => ({ userId: p.userId, name: p.name }))
  const view = (message: string, member: { userId: string; name: string; raw: string[] } | null, earlier: Array<{ text: string; at: Date }> = []) =>
    focusSingle(base, practice, { message, earlier, now: NOW, timezone: TZ, team, member })
  const on = (info: BookingInfo, d: string) => info.slots.filter((s) => s.startIso.startsWith(d)).map((s) => s.timeLabel)

  it('shows that practitioner’s own times, and finds the asked time among them', () => {
    const out = view('Do you have Thursday at 9:00 AM with Dr. Ruiz?', { userId: RUIZ.userId, name: RUIZ.name, raw: ruiz })
    expect(on(out, '2026-12-10')).toEqual(['9:00 AM', '9:30 AM', '10:00 AM', '10:30 AM', '11:00 AM', '11:30 AM', '12:00 PM', '12:30 PM'])
    expect(out.slots.every((s) => ruiz.includes(s.startIso))).toBe(true)
    expect(out.practitioner).toEqual({ userId: 'u-ruiz', name: 'Dr. Elena Ruiz', hasTimes: true })
    expect(out.practitioners).toEqual(['Andrew Simon DC', 'Dr. Elena Ruiz'])
    expect(out.asked).toEqual([{ dayLabel: 'Thursday, December 10', timeLabel: '9:00 AM', free: true, startIso: '2026-12-10T09:00:00-07:00', nearest: [], practitioner: 'Dr. Elena Ruiz' }])
  })
  it('says when the practitioner is not free then, gives their nearest times, and knows that somebody else is free', () => {
    const out = view('Thursday at 2:00 PM with Dr. Ruiz?', { userId: RUIZ.userId, name: RUIZ.name, raw: ruiz })
    expect(out.asked).toEqual([{ dayLabel: 'Thursday, December 10', timeLabel: '2:00 PM', free: false, nearest: ['12:30 PM'], practitioner: 'Dr. Elena Ruiz', otherFree: true }])
    expect(on(out, '2026-12-10')).not.toContain('2:00 PM')
  })
  it('knows that somebody else is free on a day the practitioner does not work', () => {
    const out = view('Wednesday at 10:00 AM with Dr. Ruiz?', { userId: RUIZ.userId, name: RUIZ.name, raw: ruiz })
    expect(out.namedDays?.[0]).toMatchObject({ dayIso: '2026-12-09', state: 'none' })
    expect(out.asked).toEqual([{ dayLabel: 'Wednesday, December 9', timeLabel: '10:00 AM', free: false, nearest: [], practitioner: 'Dr. Elena Ruiz', otherFree: true }])
    expect(on(out, '2026-12-09')).toEqual([])
  })
  it('keeps the practice’s list when the practitioner has no free time at all, and says so', () => {
    const out = view('Thursday at 9:00 AM with Dr. Ruiz?', { userId: RUIZ.userId, name: RUIZ.name, raw: [] })
    expect(out.practitioner).toEqual({ userId: 'u-ruiz', name: 'Dr. Elena Ruiz', hasTimes: false })
    expect(on(out, '2026-12-10')).toHaveLength(20)
    expect(out.asked?.[0].practitioner).toBeUndefined()
  })
  it('is the practice’s list when nobody was asked for, with the names a visitor can ask for', () => {
    const out = view('Thursday at 2:00 PM please', null)
    expect(out.practitioner).toBeUndefined()
    expect(out.practitioners).toEqual(['Andrew Simon DC', 'Dr. Elena Ruiz'])
    expect(out.asked?.[0]).toMatchObject({ timeLabel: '2:00 PM', free: true })
  })
  it('notes that the visitor has just said anyone will do', () => {
    const out = focusSingle(base, practice, { message: 'OK, someone else is fine then. Book 2:00 PM on Thursday.', earlier: [], now: NOW, timezone: TZ, team, member: null, anyone: true })
    expect(out.anyPractitioner).toBe(true)
    expect(out.practitioner).toBeUndefined()
    expect(view('Thursday at 2:00 PM please', null).anyPractitioner).toBeUndefined()
  })
  it('changes nothing for a practice without practitioners to ask for', () => {
    const out = focusSingle(base, practice, { message: 'Thursday at 2:00 PM please', earlier: [], now: NOW, timezone: TZ })
    expect(out.practitioners).toBeUndefined()
    expect(out.practitioner).toBeUndefined()
    expect(on(out, '2026-12-10')).toHaveLength(20)
  })
})

describe('a name after a title that is one letter off', () => {
  it('is that practitioner: typed in a hurry, or heard wrongly on the phone', () => {
    expect(named('Do you have Thursday at 9:00 AM with Dr. Ruis?').named?.userId).toBe(RUIZ.userId)
    expect(named('I would like Doctor Simmon on Friday').named?.userId).toBe(SIMON.userId)
    expect(named('con la doctora Ruis, por favor').named?.userId).toBe(RUIZ.userId)
  })
  it('is nobody when the name is further off, ruled out, or stands without a title', () => {
    expect(named('Dr. Cruz referred me to you').named).toBeNull()
    expect(named('anyone, but not Dr. Ruis please').named).toBeNull()
    expect(named('my friend Ruis told me about you').named).toBeNull()
  })
})
