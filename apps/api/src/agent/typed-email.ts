/**
 * An email address the visitor wrote in a chat and nobody put on file (Meta Muse on the demo clinic, 2026-12-08).
 *
 * The assistant attaches one action per reply. A visitor who writes "book Thursday at 9, my email is …" gets the
 * booking, and the address had no place to go: a booking carried a name and a phone only, and the assistant said
 * "your email is noted" and never stored it. The confirmation email went to whatever address the contact already
 * had, or to nobody.
 *
 * The practice's CRM has two confirmation automations (Veit, 2026-12-08). The first runs when an appointment is
 * confirmed and sends a text and an email, and skips the email when the contact has none. The second is started
 * by the tag `booking-email-confirm`, for an address given after the booking. So:
 *   - an address written before or with the booking request goes on the contact BEFORE the appointment is made,
 *     and the first automation sends both messages (agent/actions.ts, executeBooking);
 *   - an address written after a booking or a callback, which the assistant did not store, is stored by the
 *     existing step (executeAddEmail: contact, then the tag when this conversation booked).
 *
 * Only written chats: on the phone an address is heard, not written, and has to be spelled back first.
 * The newest address wins (Veit's ruling). An address of the practice itself is never the visitor's.
 */
import { prisma } from '@omniply/shared'

/** The channels in which the visitor's words are what they typed. */
export const TYPED_CHANNELS = ['web', 'ghl-dm']

const EMAIL_IN_TEXT_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g

export interface EmailRow {
  role: string
  content: string
  action: unknown
}

/** The email addresses in a text, as written. */
export function emailsIn(text: string): string[] {
  return (text.match(EMAIL_IN_TEXT_RE) ?? []).map((e) => e.replace(/^[._%+-]+/, ''))
}

/** The address an assistant row put on file: through its own action, or one the code stored with it. */
export function emailStoredBy(action: unknown): string | null {
  const a = action as Record<string, unknown> | null
  if (!a || typeof a.type !== 'string' || a.type.startsWith('_')) return null
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
  if (a.type === 'capture_contact' || a.type === 'add_contact_email') return str(a.email)
  return str(a.emailStored)
}

/**
 * The address the visitor wrote that is not on file yet: the last one they wrote, when no reply at or after that
 * message stored an address. Rows are in turn order, the visitor's message before the reply to it.
 *
 * A visitor who writes the address that is already on file once more ("…, email jane@example.com, please confirm")
 * has given nothing new. Storing it again would set the confirmation tag again and send the email a second time
 * (seen in the replay of the Muse conversation, 2026-12-08).
 */
export function pendingTypedEmail(rows: EmailRow[], notTheirs: (email: string) => boolean = () => false): string | null {
  const same = (x: string | null, y: string | null) => !!x && !!y && x.toLowerCase() === y.toLowerCase()
  let pending: string | null = null
  let onFile: string | null = null
  for (const row of rows) {
    if (row.role === 'visitor') {
      const found = emailsIn(row.content).filter((e) => !notTheirs(e))
      const last = found.length ? found[found.length - 1] : null
      if (last && !same(last, onFile)) pending = last
    } else {
      const stored = emailStoredBy(row.action)
      if (stored) {
        onFile = stored
        pending = null
      }
    }
  }
  return pending
}

/** An address the practice publishes about itself (it stands in the practice details) is not the visitor's. */
export const practiceOwnAddress =
  (knowledge: string) =>
  (email: string): boolean =>
    knowledge.toLowerCase().includes(email.toLowerCase())

/** The conversation's rows in turn order. Both rows of a turn are written in one transaction and share a time stamp. */
export async function conversationEmailRows(conversationId: string): Promise<Array<EmailRow & { id: string }>> {
  const rows = await prisma.agentMessage.findMany({
    where: { conversationId },
    orderBy: { createdAt: 'asc' },
    select: { id: true, role: true, content: true, action: true, createdAt: true },
  })
  return rows
    .map((r, i) => ({ r, i }))
    .sort((x, y) => x.r.createdAt.getTime() - y.r.createdAt.getTime() || Number(x.r.role !== 'visitor') - Number(y.r.role !== 'visitor') || x.i - y.i)
    .map(({ r }) => ({ id: r.id, role: r.role, content: r.content, action: r.action }))
}

/** The address still to be stored in this conversation, or null. Null on every channel that is not written. */
export async function typedEmailFor(conversationId: string, knowledge: string): Promise<string | null> {
  const convo = await prisma.agentConversation.findUnique({ where: { id: conversationId }, select: { channel: true } })
  if (!convo || !TYPED_CHANNELS.includes(convo.channel)) return null
  return pendingTypedEmail(await conversationEmailRows(conversationId), practiceOwnAddress(knowledge))
}

/**
 * Record on the reply's row that the code stored this address with it, so that the assistant is shown it as on
 * file and it is not stored a second time. A reply without an action gets the action the assistant would have
 * attached; a reply with one keeps it and carries the address beside it.
 */
export async function markEmailStored(conversationId: string, email: string, assistantMessageId?: string, opts: { overRejectedSave?: boolean } = {}): Promise<void> {
  const row = assistantMessageId
    ? await prisma.agentMessage.findUnique({ where: { id: assistantMessageId }, select: { id: true, action: true } })
    : await prisma.agentMessage.findFirst({ where: { conversationId, role: 'assistant' }, orderBy: { createdAt: 'desc' }, select: { id: true, action: true } })
  if (!row) return
  const a = row.action as Record<string, unknown> | null
  // A row that says its action failed or was rejected keeps saying so. The exception: the rejected step was the
  // assistant's own attempt to save the address, and the code has now saved it. The row then says what is true
  // (the address is stored), so the next turn is not told that nothing was saved and does not store it again.
  if (a && typeof a.type === 'string' && a.type.startsWith('_')) {
    if (opts.overRejectedSave && a.type === '_dropped') {
      await prisma.agentMessage.update({ where: { id: row.id }, data: { action: { type: 'add_contact_email', email, byCode: true, insteadOf: a.attempted ?? null } as never } })
    }
    return
  }
  const action = a && typeof a.type === 'string' ? { ...a, emailStored: email } : { type: 'add_contact_email', email, byCode: true }
  await prisma.agentMessage.update({ where: { id: row.id }, data: { action } })
}
