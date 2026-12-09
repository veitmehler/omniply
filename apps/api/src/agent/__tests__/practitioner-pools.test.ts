import { describe, it, expect } from 'vitest'
import { parseBookingServices, servicePools, type BookingService } from '../../lib/booking/services'
import { pickPoolMember, pooledView, conversationFocus, pickSlots, type BookingInfo, type ServiceSlots } from '../booking'

/**
 * Practitioners with a calendar each (Veit, 2026-12-09). Calendars that share an appointment type in Settings are
 * one appointment with several practitioners. Before, such a clinic only worked for visitors who named one:
 * "Thursday at 2:00 PM?" without a name was answered "not open" although one practitioner had it free.
 */
const TZ = 'America/Phoenix'
const NOW = new Date('2026-12-09T15:20:00Z') // Wednesday 8:20 AM in Mesa
const svc = (key: string, label: string, extra: Partial<BookingService> = {}): BookingService => ({ key, label, calendarId: `cal-${key}`, synonyms: [], ...extra })
const VISIT = 'Chiropractic visit'
const SIMON = svc('dr_simon', 'Dr. Andrew Simon', { appointmentType: VISIT, synonyms: ['simon'] })
const RUIZ = svc('dr_ruiz', 'Dr. Elena Ruiz', { appointmentType: VISIT })
const CHEN = svc('dr_chen', 'Dr. Maya Chen', { appointmentType: 'chiropractic  VISIT' })
const MASSAGE = svc('massage', 'Sports Massage', { synonyms: ['massage'] })
const half = (d: number, from: number, to: number) => {
  const out: string[] = []
  for (let h = from; h < to; h++) for (const m of ['00', '30']) out.push(`2026-12-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:${m}:00-07:00`)
  return out
}
// Thursday, December 10: Simon in the morning, Ruiz 9:00 to 12:30, Chen in the afternoon. Friday: Simon and Chen.
const RAW = new Map<string, string[]>([
  ['dr_simon', [...half(10, 8, 13), ...half(11, 8, 13)]],
  ['dr_ruiz', half(10, 9, 13)],
  ['dr_chen', [...half(10, 13, 18), ...half(11, 13, 18)]],
  ['massage', half(10, 10, 12)],
])
const list = (s: BookingService): ServiceSlots => ({ key: s.key, label: s.label, slots: pickSlots(RAW.get(s.key) ?? [], NOW, TZ) })
const ALL = [SIMON, RUIZ, MASSAGE, CHEN]
const base: BookingInfo = { mode: 'direct-ghl', bookable: true, services: ALL.map(list), slots: ALL.flatMap((s) => list(s).slots) }
const said = (...texts: string[]) => texts.map((text, i) => ({ text, at: new Date(NOW.getTime() - i * 60_000) }))

describe('calendars that are the same appointment', () => {
  it('are grouped by the appointment type, however it is capitalised or spaced', () => {
    const pools = servicePools(ALL)
    expect(pools).toHaveLength(1)
    expect(pools[0]).toMatchObject({ key: 'chiropractic-visit', label: VISIT })
    expect(pools[0].members.map((m) => m.key)).toEqual(['dr_simon', 'dr_ruiz', 'dr_chen'])
  })
  it('need at least two calendars, and a code no service already uses', () => {
    expect(servicePools([SIMON, MASSAGE])).toEqual([])
    expect(servicePools([SIMON, RUIZ, svc('chiropractic-visit', 'Something else')])[0].key).toBe('chiropractic-visit-2')
    expect(servicePools(null)).toEqual([])
  })
  it('keep the appointment type through the stored settings', () => {
    const parsed = parseBookingServices({ services: [{ key: 'dr_simon', label: 'Dr. Andrew Simon', calendarId: 'c1', appointmentType: '  Chiropractic   visit ' }, { key: 'massage', label: 'Massage', calendarId: 'c2' }] })
    expect(parsed?.[0].appointmentType).toBe('Chiropractic visit')
    expect(parsed?.[1].appointmentType).toBeUndefined()
  })
})

describe('who gets a booking when the visitor has no preference', () => {
  const members = [SIMON, RUIZ, CHEN]
  it('is the practitioner with the most free times that day', () => {
    // Thursday 9:00: Simon (10 free that day) and Ruiz (8) are free.
    expect(pickPoolMember(members, RAW, '2026-12-10T09:00:00-07:00', NOW, TZ)?.key).toBe('dr_simon')
    const busier = new Map(RAW).set('dr_simon', ['2026-12-10T09:00:00-07:00'])
    expect(pickPoolMember(members, busier, '2026-12-10T09:00:00-07:00', NOW, TZ)?.key).toBe('dr_ruiz')
  })
  it('is the first in the Settings list when they are equal', () => {
    const equal = new Map([['dr_simon', half(10, 9, 11)], ['dr_ruiz', half(10, 9, 11)]])
    expect(pickPoolMember([RUIZ, SIMON], equal, '2026-12-10T09:00:00-07:00', NOW, TZ)?.key).toBe('dr_ruiz')
  })
  it('is the only one who is free, and nobody when none is', () => {
    expect(pickPoolMember(members, RAW, '2026-12-10T14:00:00-07:00', NOW, TZ)?.key).toBe('dr_chen')
    expect(pickPoolMember(members, RAW, '2026-12-10T19:00:00-07:00', NOW, TZ)).toBeNull()
  })
})

describe('the combined list', () => {
  const times = (info: BookingInfo, key: string, d = '2026-12-10') => (info.services ?? []).find((s) => s.key === key)?.slots.filter((s) => s.startIso.startsWith(d)).map((s) => s.timeLabel)
  it('shows one list for the practitioners and keeps other services as they are', () => {
    const v = pooledView(base, RAW, ALL, said('Do you have Thursday at 2:00 PM?'), NOW, TZ)
    expect(v.info.services?.map((s) => s.key)).toEqual(['chiropractic-visit', 'massage'])
    expect(v.raw.get('chiropractic-visit')).toHaveLength(new Set([...RAW.get('dr_simon')!, ...RAW.get('dr_ruiz')!, ...RAW.get('dr_chen')!].map((x) => Date.parse(x))).size)
    expect(v.raw.get('chiropractic-visit')).toContain('2026-12-10T14:00:00-07:00')
    expect(v.info.pools).toEqual([{ key: 'chiropractic-visit', label: VISIT, practitioners: ['Dr. Andrew Simon', 'Dr. Elena Ruiz', 'Dr. Maya Chen'] }])
    expect(v.forced).toEqual([])
    expect(times(v.info, 'massage')).toEqual(times(base, 'massage'))
  })
  it('is the one thing the conversation is about at a practice that offers nothing else', () => {
    const only = [SIMON, RUIZ, CHEN]
    const v = pooledView({ ...base, services: only.map(list) }, RAW, only, said('Do you have Thursday at 2:00 PM?'), NOW, TZ)
    expect(v.forced).toEqual(['chiropractic-visit'])
    expect(conversationFocus(said('Do you have Thursday at 2:00 PM?'), v.cfg, TZ, NOW, v.forced)).toEqual([{ serviceKeys: ['chiropractic-visit'], dayIso: '2026-12-10' }])
  })
  it('gives way to the practitioner the visitor asks for, also in the next message', () => {
    const v = pooledView(base, RAW, ALL, said('Great. Jane Doe, 480-555-0142.', 'Thursday at 9:00 AM with Dr. Ruiz?'), NOW, TZ)
    expect(v.info.services?.map((s) => s.key)).toEqual(['dr_ruiz', 'massage'])
    expect(v.forced).toEqual(['dr_ruiz'])
    expect(v.info.pools?.[0].asked).toEqual({ key: 'dr_ruiz', name: 'Dr. Elena Ruiz' })
    expect(times(v.info, 'dr_ruiz')?.[0]).toBe('9:00 AM')
  })
  it('comes back when the visitor says anyone will do', () => {
    const v = pooledView(base, RAW, ALL, said('ok, someone else is fine then', 'Thursday at 2:00 PM with Dr. Ruiz?'), NOW, TZ)
    expect(v.info.services?.map((s) => s.key)).toEqual(['chiropractic-visit', 'massage'])
    expect(v.info.pools?.[0]).toMatchObject({ anyone: true })
    expect(v.info.pools?.[0].asked).toBeUndefined()
  })
  it('does not take the visitor’s own name for a practitioner', () => {
    const v = pooledView(base, RAW, ALL, said('My name is John Simon, Thursday at 9 please'), NOW, TZ)
    expect(v.info.pools?.[0].asked).toBeUndefined()
  })
  it('changes nothing at a practice whose services share no appointment type', () => {
    const plain = [svc('hbot', 'HBOT'), MASSAGE]
    const info: BookingInfo = { ...base, services: [list(MASSAGE)] }
    const v = pooledView(info, RAW, plain, said('massage on Thursday?'), NOW, TZ)
    expect(v.info).toBe(info)
    expect(v.raw).toBe(RAW)
    expect(v.cfg).toBe(plain)
  })
})
