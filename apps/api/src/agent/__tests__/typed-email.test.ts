import { describe, it, expect } from 'vitest'
import { emailsIn, emailStoredBy, pendingTypedEmail, practiceOwnAddress, type EmailRow } from '../typed-email'

/**
 * An address the visitor wrote and nobody put on file (Meta Muse on the demo clinic, 2026-12-08): the visitor gave
 * it in the same message as the booking request, the booking took the reply's one action, and the assistant said
 * "your email is noted" without storing it.
 */
const v = (content: string): EmailRow => ({ role: 'visitor', content, action: null })
const a = (action: unknown = null, content = 'ok'): EmailRow => ({ role: 'assistant', content, action })

describe('addresses in what a visitor wrote', () => {
  it('finds an address in running text, without the full stop after it', () => {
    expect(emailsIn('Mobile: 210 960 8070. Email: jane.doe+clinic@example.com. Reason: back pain.')).toEqual(['jane.doe+clinic@example.com'])
    expect(emailsIn('send it to jane@mail.example.co.uk, thanks')).toEqual(['jane@mail.example.co.uk'])
  })
  it('finds nothing where there is none', () => {
    expect(emailsIn('call me at 9 @ the office')).toEqual([])
    expect(emailsIn('')).toEqual([])
  })
})

describe('the address an assistant reply put on file', () => {
  it('reads the two email actions and an address the code stored beside another action', () => {
    expect(emailStoredBy({ type: 'add_contact_email', email: 'a@example.com' })).toBe('a@example.com')
    expect(emailStoredBy({ type: 'capture_contact', email: 'b@example.com', name: null })).toBe('b@example.com')
    expect(emailStoredBy({ type: 'book_appointment', name: 'Jane Doe', phone: '555', emailStored: 'c@example.com' })).toBe('c@example.com')
  })
  it('is nothing for a booking without one, for no action, and for an action that failed', () => {
    expect(emailStoredBy({ type: 'book_appointment', name: 'Jane Doe', phone: '555' })).toBeNull()
    expect(emailStoredBy(null)).toBeNull()
    expect(emailStoredBy({ type: '_failed', attempted: 'add_contact_email', email: 'a@example.com' })).toBeNull()
  })
})

describe('the address still to be stored', () => {
  it('is the one written together with the booking request', () => {
    const rows = [v('Book an appointment'), a(), v('Jane Doe, Thursday 9:00, mobile 555-010-0199, email jane@example.com'), a({ type: 'book_appointment', name: 'Jane Doe', phone: '555-010-0199' })]
    expect(pendingTypedEmail(rows)).toBe('jane@example.com')
  })
  it('is nothing once the booking reply carries it', () => {
    const rows = [v('Jane Doe, Thursday 9:00, email jane@example.com'), a({ type: 'book_appointment', name: 'Jane Doe', phone: '555', emailStored: 'jane@example.com' })]
    expect(pendingTypedEmail(rows)).toBeNull()
  })
  it('is nothing when the assistant stored the address itself, in that reply or a later one', () => {
    expect(pendingTypedEmail([v('my email is jane@example.com'), a({ type: 'add_contact_email', email: 'jane@example.com' })])).toBeNull()
    expect(pendingTypedEmail([v('my email is jane@example.com'), a(), v('yes please'), a({ type: 'add_contact_email', email: 'jane@example.com' })])).toBeNull()
  })
  it('is the newer address when the visitor writes another one after an address was stored', () => {
    const rows = [v('guide to old@example.com please'), a({ type: 'capture_contact', email: 'old@example.com' }), v('book Thursday 9:00, confirmation to new@example.com'), a({ type: 'book_appointment', name: 'Jane Doe', phone: '555' })]
    expect(pendingTypedEmail(rows)).toBe('new@example.com')
  })
  it('is nothing when the visitor writes the address on file once more', () => {
    const rows = [
      v('Jane Doe, Thursday 9:00, email jane@example.com'),
      a({ type: 'book_appointment', name: 'Jane Doe', phone: '555', emailStored: 'jane@example.com' }),
      v('Yes, go ahead: Jane Doe, Thursday 9:00, email Jane@Example.com. Is it confirmed?'),
      a(),
    ]
    expect(pendingTypedEmail(rows)).toBeNull()
    // A different address after that is new.
    expect(pendingTypedEmail([...rows, v('Sorry, use jane.work@example.com instead'), a()])).toBe('jane.work@example.com')
  })
  it('stays pending across replies that store nothing', () => {
    const rows = [v('email jane@example.com'), a({ type: 'request_callback', name: 'Jane', phone: '555' }), v('is that a real booking?'), a()]
    expect(pendingTypedEmail(rows)).toBe('jane@example.com')
  })
  it('never takes an address of the practice itself for the visitor’s', () => {
    const own = practiceOwnAddress('PRACTICE FAQS: The office can be reached via email at WeCare@clinic.example.')
    expect(pendingTypedEmail([v('should I write to wecare@clinic.example instead?'), a()], own)).toBeNull()
    expect(pendingTypedEmail([v('I am jane@example.com, or should I write to wecare@clinic.example?'), a()], own)).toBe('jane@example.com')
  })
  it('is nothing when the visitor wrote none', () => {
    expect(pendingTypedEmail([v('Book an appointment'), a()])).toBeNull()
  })
})
