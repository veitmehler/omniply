import { describe, it, expect, vi } from 'vitest'

vi.mock('@omniply/shared', () => ({ prisma: {} }))
vi.mock('../../ghl/settings', () => ({ getGhlCredentials: vi.fn() }))
vi.mock('../../ghl/client', () => ({ getGhlFreeSlots: vi.fn(), createGhlAppointment: vi.fn(), deleteGhlCalendarEvent: vi.fn(), getGhlAppointmentState: vi.fn() }))

import { diaryTitle } from '../ghl-provider'

describe('the title of an appointment in the practice calendar', () => {
  it('is the name alone: it no longer says who booked it', () => {
    expect(diaryTitle({ name: 'Jane Doe', title: null })).toBe('Jane Doe')
    expect(diaryTitle({ name: ' Jane Doe ' })).toBe('Jane Doe')
    expect(diaryTitle({ name: 'Jane Doe', title: '  ' })).toBe('Jane Doe')
  })
  it('keeps the title a family booking brings', () => {
    expect(diaryTitle({ name: 'Jane Doe', title: 'Mia (family) · booked by Jane Doe' })).toBe('Mia (family) · booked by Jane Doe')
  })
})
