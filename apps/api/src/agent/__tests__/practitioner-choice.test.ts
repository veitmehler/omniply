import { describe, it, expect } from 'vitest'
import { applyPractitionerChoice, memberNamedIn, resolveMember, type PractitionerChoice } from '../practitioner-choice'
import type { AgentAction } from '../tools'

type Book = Extract<AgentAction, { type: 'book_appointment' }>

const NOW = new Date('2026-12-09T16:00:00Z')
const T9 = '2026-12-10T09:00:00-07:00'
const T10 = '2026-12-10T10:00:00-07:00'
const F9 = '2026-12-11T09:00:00-07:00'
const ms = (...isos: string[]) => isos.map((x) => Date.parse(x))

// Two practitioners with a calendar each. Dr. Simon: Thursday 9 and 10, Friday 9. Dr. Ruiz: Thursday 9 only.
const pools: PractitionerChoice = {
  members: [
    { key: 'dr_simon', name: 'Dr. Andrew Simon', aliases: ['dr simon', 'andrew simon'], pool: 'chiropractic-visit' },
    { key: 'dr_ruiz', name: 'Dr. Elena Ruiz', aliases: ['dr ruiz', 'elena ruiz'], pool: 'chiropractic-visit' },
  ],
  free: { dr_simon: ms(T9, T10, F9), dr_ruiz: ms(T9) },
  timezone: 'America/Phoenix',
}
// One shared calendar with two team members.
const shared: PractitionerChoice = {
  members: [
    { key: 'user-simon', name: 'Andrew Simon', aliases: [], pool: null },
    { key: 'user-ruiz', name: 'Elena Ruiz', aliases: [], pool: null },
  ],
  free: { 'user-simon': ms(T9, T10), 'user-ruiz': ms(T9) },
  timezone: 'America/Phoenix',
}
const book = (over: Partial<Book> = {}): Book => ({ type: 'book_appointment', name: 'Jane Doe', phone: '480-555-0142', slotStart: T9, service: 'chiropractic-visit', ...over })

describe('resolveMember', () => {
  it('finds a practitioner by the full name, the last name, the first name and a misspelling', () => {
    for (const name of ['Dr. Elena Ruiz', 'Ruiz', 'dr ruiz', 'Elena', 'Dr. Ruis', 'Elana Ruiz', 'dr_ruiz']) expect(resolveMember(name, pools.members)?.key, name).toBe('dr_ruiz')
    expect(resolveMember('Dr. Simon', pools.members)?.key).toBe('dr_simon')
  })
  it('finds nobody for a name the practice does not have', () => {
    expect(resolveMember('Dr. Patel', pools.members)).toBeNull()
    expect(resolveMember('', pools.members)).toBeNull()
  })
})

describe('memberNamedIn', () => {
  it('reads "with Dr. X" when the reply names one practitioner', () => {
    expect(memberNamedIn("You're booked with Dr. Elena Ruiz on Thursday at 9:00 AM.", pools.members)?.key).toBe('dr_ruiz')
    expect(memberNamedIn('Queda reservado con la Dra. Ruiz el jueves.', pools.members)?.key).toBe('dr_ruiz')
  })
  it('says nothing when two are named or none follows "with"', () => {
    expect(memberNamedIn('You would be with Dr. Simon or Dr. Ruiz, whoever is free.', pools.members)).toBeNull()
    expect(memberNamedIn('Dr. Ruiz is not free then. You are booked for 9:00 AM.', pools.members)).toBeNull()
    expect(memberNamedIn("You're booked for Thursday at 9:00 AM.", pools.members)).toBeNull()
  })
})

describe('applyPractitionerChoice, practitioners with a calendar each', () => {
  it('moves the booking to the calendar of the practitioner the assistant states', () => {
    const r = applyPractitionerChoice(book({ practitioner: 'Dr. Elena Ruiz' }), 'Booked.', pools, NOW)
    expect(r.action).toMatchObject({ service: 'dr_ruiz', practitioner: 'Dr. Elena Ruiz' })
  })
  it('takes a reply that says "with Dr. Ruiz" at its word when the field is missing', () => {
    const r = applyPractitionerChoice(book(), "You're booked with Dr. Elena Ruiz on Thursday at 9:00 AM.", pools, NOW)
    expect(r.action).toMatchObject({ service: 'dr_ruiz' })
  })
  it('does not make a booking with a practitioner who is not free then', () => {
    expect(applyPractitionerChoice(book({ slotStart: T10, practitioner: 'Elena' }), 'Booked.', pools, NOW).action).toBeNull()
    expect(applyPractitionerChoice(book({ slotStart: T10 }), "You're booked with Dr. Elena Ruiz at 10:00 AM.", pools, NOW).action).toBeNull()
  })
  it('does not make a booking that names somebody the practice does not have', () => {
    expect(applyPractitionerChoice(book({ practitioner: 'Dr. Patel' }), 'Booked.', pools, NOW).action).toBeNull()
  })
  it('leaves a booking without a preference to the practice rule', () => {
    for (const p of [undefined, '', 'any', 'no preference']) {
      const r = applyPractitionerChoice(book({ practitioner: p }), "You're booked for Thursday at 9:00 AM.", pools, NOW)
      expect(r.action).toMatchObject({ service: 'chiropractic-visit', practitioner: null })
    }
  })
  it('leaves it to the rule when the reply names the practitioner the rule picks anyway', () => {
    // Thursday: Dr. Simon has two free times, Dr. Ruiz one, so the rule gives 9:00 to Dr. Simon.
    const r = applyPractitionerChoice(book(), "You're booked with Dr. Andrew Simon on Thursday at 9:00 AM.", pools, NOW)
    expect(r.action).toMatchObject({ service: 'chiropractic-visit', practitioner: null })
  })
  it('switches from one practitioner to the other when the assistant states the other', () => {
    const r = applyPractitionerChoice(book({ service: 'dr_simon', practitioner: 'Dr. Ruiz' }), 'Booked.', pools, NOW)
    expect(r.action).toMatchObject({ service: 'dr_ruiz' })
  })
  it('keeps a booking that is already on the stated practitioner calendar', () => {
    const r = applyPractitionerChoice(book({ service: 'dr_ruiz', practitioner: 'Dr. Elena Ruiz' }), 'Booked.', pools, NOW)
    expect(r.action).toMatchObject({ service: 'dr_ruiz', practitioner: 'Dr. Elena Ruiz' })
  })
  it('leaves another service alone when its reply merely mentions a practitioner', () => {
    const r = applyPractitionerChoice(book({ service: 'massage' }), 'Your massage is booked. You can also book with Dr. Ruiz.', pools, NOW)
    expect(r.action).toMatchObject({ service: 'massage' })
  })
})

describe('applyPractitionerChoice, one shared calendar', () => {
  it('assigns the team member the assistant states', () => {
    const r = applyPractitionerChoice(book({ service: null, practitioner: 'Elena' }), 'Booked.', shared, NOW)
    expect(r.action).toMatchObject({ service: null, assignee: { userId: 'user-ruiz', name: 'Elena Ruiz' } })
  })
  it('does not make the booking when that team member is not free', () => {
    expect(applyPractitionerChoice(book({ service: null, slotStart: T10, practitioner: 'Ruiz' }), 'Booked.', shared, NOW).action).toBeNull()
  })
  it('leaves a booking without a preference unassigned', () => {
    const r = applyPractitionerChoice(book({ service: null }), "You're booked for Thursday at 9:00 AM.", shared, NOW)
    expect(r.action?.assignee).toBeUndefined()
  })
})

describe('applyPractitionerChoice without practitioners', () => {
  it('passes the booking through', () => {
    expect(applyPractitionerChoice(book({ service: null, practitioner: 'Dr. Ruiz' }), 'Booked with Dr. Ruiz.', undefined, NOW).action).toMatchObject({ service: null, practitioner: null })
  })
})

import { practitionerInForce, wantedFrom } from '../practitioner-choice'
import { pooledView, type BookingInfo } from '../booking'
import type { BookingService } from '../../lib/booking/services'

describe('wantedFrom: what the assistant says the visitor wants', () => {
  it('names the practitioner to show, however the assistant writes the name', () => {
    expect(wantedFrom('Dr. Elena Ruiz', pools, null)).toBe('dr_ruiz')
    expect(wantedFrom('Elena', pools, 'dr_simon')).toBe('dr_ruiz')
    expect(wantedFrom('Ruiz', shared, null)).toBe('user-ruiz')
  })
  it('asks for nothing when that practitioner is shown already, the name is unknown, or nothing is said', () => {
    expect(wantedFrom('Dr. Elena Ruiz', pools, 'dr_ruiz')).toBeUndefined()
    expect(wantedFrom('Dr. Patel', pools, null)).toBeUndefined()
    expect(wantedFrom(null, pools, null)).toBeUndefined()
    expect(wantedFrom('Dr. Ruiz', undefined, null)).toBeUndefined()
  })
  it('"anyone" returns to the practice list only when a practitioner is in force', () => {
    expect(wantedFrom('anyone', pools, 'dr_ruiz')).toBe('anyone')
    expect(wantedFrom('anyone', pools, null)).toBeUndefined()
  })
})

describe('pooledView with the practitioner the assistant understood', () => {
  const cfg: BookingService[] = [
    { key: 'dr_simon', label: 'Dr. Andrew Simon', calendarId: 'c1', synonyms: [], appointmentType: 'Chiropractic visit' },
    { key: 'dr_ruiz', label: 'Dr. Elena Ruiz', calendarId: 'c2', synonyms: [], appointmentType: 'Chiropractic visit' },
  ]
  const raw = new Map([
    ['dr_simon', [T9, T10, F9]],
    ['dr_ruiz', [T9]],
  ])
  const base: BookingInfo = { mode: 'direct-ghl', bookable: true, slots: [], services: [{ key: 'dr_simon', label: 'Dr. Andrew Simon', slots: [] }, { key: 'dr_ruiz', label: 'Dr. Elena Ruiz', slots: [] }] }
  const line = (text: string) => ({ text, at: NOW })
  const inForce = (v: ReturnType<typeof pooledView>) => practitionerInForce(v.info)

  it('shows that practitioner although the name matching caught nobody', () => {
    const v = pooledView(base, raw, cfg, [line('Can I book with Elena on Thursday at 9?')], NOW, 'America/Phoenix', { key: 'dr_ruiz', unlessLatestSays: false })
    expect(inForce(v)).toBe('dr_ruiz')
    expect(pooledView(base, raw, cfg, [line('Can I book with Elena on Thursday at 9?')], NOW, 'America/Phoenix')).toMatchObject({ forced: ['chiropractic-visit'] })
  })
  it('keeps a practitioner from an earlier turn while the newest message names nobody', () => {
    const v = pooledView(base, raw, cfg, [line('Great. Jane Doe, 480-555-0142. Please book it.'), line('with her please')], NOW, 'America/Phoenix', { key: 'dr_ruiz', unlessLatestSays: true })
    expect(inForce(v)).toBe('dr_ruiz')
  })
  it('lets the newest message go first when it names a practitioner or says anybody will do', () => {
    const named = pooledView(base, raw, cfg, [line('Actually with Dr. Simon please')], NOW, 'America/Phoenix', { key: 'dr_ruiz', unlessLatestSays: true })
    expect(inForce(named)).toBe('dr_simon')
    const anyone = pooledView(base, raw, cfg, [line('Someone else is fine')], NOW, 'America/Phoenix', { key: 'dr_ruiz', unlessLatestSays: true })
    expect(inForce(anyone)).toBeNull()
  })
  it('"anyone" from the assistant returns to the combined list', () => {
    const v = pooledView(base, raw, cfg, [line('I do not mind who it is'), line('with Dr. Ruiz please')], NOW, 'America/Phoenix', { key: 'anyone', unlessLatestSays: false })
    expect(inForce(v)).toBeNull()
    expect(v.info.pools?.[0].anyone).toBe(true)
  })
})

describe('memberNamedIn and the name of the practice', () => {
  it('does not take "Simon Chiropractic Center" for Dr. Simon', () => {
    expect(memberNamedIn("You're booked for Thursday at 9:00 AM with Simon Chiropractic Center.", pools.members)).toBeNull()
    expect(memberNamedIn("You're booked with Andrew Simon on Thursday.", pools.members)?.key).toBe('dr_simon')
  })
})

describe('memberNamedIn and a practitioner who is only ruled out', () => {
  it('reads the one the booking is with', () => {
    expect(memberNamedIn("Tuesday at 9:00 AM is open, and I'll request Dr. Elena Ruiz for you since you asked for someone other than Dr. Simon. I've got you booked.", pools.members)?.key).toBe('dr_ruiz')
    expect(memberNamedIn("You're booked with Dr. Elena Ruiz instead of Dr. Simon.", pools.members)?.key).toBe('dr_ruiz')
  })
  it('still says nothing when two practitioners are offered', () => {
    expect(memberNamedIn('You would be seeing Dr. Simon or Dr. Ruiz.', pools.members)).toBeNull()
  })
})
