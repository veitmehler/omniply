/**
 * How the front desk's note on a booked appointment names where the booking came from.
 * It said "on a live call" for every booking; a call is named only when it was one (found in the real family
 * test of 2026-12-11, where a booking through the booking link for AI assistants was noted as a call).
 *
 * `source` is what the booking step knows: 'voice', 'widget' (the website chat), 'ghl-dm' / 'whatsapp' (messages),
 * 'mcp' (a practice's own booking link for AI assistants) or a platform key's name such as 'muse'.
 */
export function bookingNoteOrigin(source: string | null | undefined, agentLink: boolean): { heading: string; who: string } {
  if (agentLink) {
    const through = !source || source === 'mcp' ? 'through your booking link for AI assistants' : `through the Omniply connector for AI platforms (${source})`
    return { heading: `📅 Appointment booked by the person's own AI assistant, ${through}`, who: 'Booked by' }
  }
  if (source === 'voice') return { heading: '📅 Appointment booked by the AI assistant on a live call', who: 'Caller' }
  if (source === 'widget' || source === 'web') return { heading: '📅 Appointment booked by the AI assistant in the website chat', who: 'Visitor' }
  if (source === 'ghl-dm' || source === 'whatsapp') return { heading: '📅 Appointment booked by the AI assistant in a message conversation', who: 'Contact' }
  return { heading: '📅 Appointment booked by the AI assistant', who: 'Booked by' }
}

/**
 * What goes into the contact's "Booking Time" field, which the practice's confirmation text and email print:
 * "Dr. Andrew Simon - Thursday, December 17 at 5:30 PM", or the time alone where there is one calendar.
 * A plain hyphen, never a long dash (Veit, 2026-12-14): patients read this.
 */
export function bookingTimeLabel(serviceLabel: string | null | undefined, slotLabel: string): string {
  return serviceLabel ? `${serviceLabel} - ${slotLabel}` : slotLabel
}
