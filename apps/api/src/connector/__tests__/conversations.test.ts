import { describe, it, expect, vi, beforeEach } from 'vitest'

// The conversation tools of the client AI connector (plan phase 3). The CRM is a stand-in here: what is tested is
// what the connector does around it. It reads and writes only the caller's own CRM account, replies only where
// the person wrote and only on a channel that takes a plain message, keeps nothing of what was read, and never
// names the CRM vendor.
vi.mock('@omniply/shared', async () => ({ prisma: (await import('./memdb')).mem.prisma, brandSettingsForUser: vi.fn(async () => null), ghlSettingsForUser: vi.fn(async () => null) }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
const crm = vi.hoisted(() => ({ creds: vi.fn(), search: vi.fn(), messages: vi.fn(), send: vi.fn(), email: vi.fn(), sendEmail: vi.fn() }))
vi.mock('../../lib/ghl/settings', () => ({ getGhlCredentials: (...a: unknown[]) => crm.creds(...a), getNewsletterEmailConfig: vi.fn(async () => null) }))
vi.mock('../../lib/ghl/client', async (orig) => ({
  ...(await orig<typeof import('../../lib/ghl/client')>()),
  searchGhlConversations: (...a: unknown[]) => crm.search(...a),
  listGhlConversationMessages: (...a: unknown[]) => crm.messages(...a),
  sendGhlReply: (...a: unknown[]) => crm.send(...a),
  getGhlEmailMessage: (...a: unknown[]) => crm.email(...a),
  sendGhlEmailReply: (...a: unknown[]) => crm.sendEmail(...a),
}))

import { mem } from './memdb'
import { answerMcp } from '../protocol'
import { TOOLS, describeTool, toolsFor } from '../tools'
import { SCOPES } from '../scopes'
import { TRY_AGAIN, VENDOR_NAMES } from '../messages'
import { CRM_DOWN, CRM_NOT_CONNECTED, channelOf, emailHtml, emailWords, plain, replySubject } from '../crm-conversations'
import type { Caller } from '../store'
import { conversationMessageOf } from '../../lib/ghl/client'

const one: Caller = { connectionId: 'con1', userId: 'u1', accountId: 'acc1', clientName: 'Chat Tool', scopes: [...SCOPES] }
type Answer = { isError: boolean; structuredContent: Record<string, unknown> }
async function call(name: string, args: Record<string, unknown>, caller: Caller = one): Promise<Answer> {
  const res = await answerMcp({ headers: {}, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, caller })
  return (res.body as { result: Answer }).result
}

const CONV = { id: 'convAAAA1111', contactId: 'contact1', name: 'Jamie Rivers', lastMessageBody: 'Can I come in on Friday?', lastMessageDate: Date.UTC(2027, 0, 5, 14, 30), lastMessageDirection: 'inbound', lastMessageType: 'TYPE_SMS', type: 'TYPE_PHONE', unreadCount: 2 }
const THREAD = [
  { id: 'm1', direction: 'outbound', body: 'Hi Jamie, this is Clinic One.', dateAdded: '2027-01-04T10:00:00Z', messageType: 'TYPE_SMS', source: 'app', status: 'delivered', emailMessageIds: [], subject: null },
  { id: 'm2', direction: 'inbound', body: 'Can I come in on Friday?', dateAdded: '2027-01-05T14:30:00Z', messageType: 'TYPE_SMS', source: null, status: null, emailMessageIds: [], subject: null },
  { id: 'm3', direction: null, body: null, dateAdded: '2027-01-05T14:31:00Z', messageType: 'TYPE_ACTIVITY_APPOINTMENT', source: null, status: null, emailMessageIds: [], subject: null },
]

beforeEach(() => {
  mem.reset()
  vi.clearAllMocks()
  mem.tables.account.push({ id: 'acc1', name: 'Clinic One', status: 'active', aiConnectorEnabled: true })
  mem.tables.user.push({ id: 'u1', email: 'owner@clinic-one.test', name: 'Dr. One', accountId: 'acc1' })
  crm.creds.mockResolvedValue({ apiKey: 'key-of-clinic-one', locationId: 'loc1', ghlUserId: 'gu1', accountIds: {} })
  crm.search.mockImplementation(async (_key: string, _loc: string, opts: { id?: string }) => (opts?.id ? (opts.id === CONV.id ? [CONV] : []) : [CONV]))
  crm.messages.mockResolvedValue(THREAD)
  crm.send.mockResolvedValue({ messageId: 'm1' })
  crm.sendEmail.mockResolvedValue({ messageId: 'e9' })
  crm.email.mockResolvedValue({ subject: 'Question about my appointment', html: '<div>Hello,<br>can I bring my <b>daughter</b> along?</div>', threadId: 'thread7', direction: 'inbound' })
})

describe('the conversation tools a connection is shown', () => {
  it('are two reads and one change that reaches a person, and only with the conversations permission', () => {
    const shown = (toolsFor(['conversations']).map(describeTool) as Array<{ name: string; annotations: { readOnlyHint: boolean; openWorldHint: boolean } }>).filter((t) => t.name !== 'whoami')
    expect(shown.map((t) => [t.name, t.annotations.readOnlyHint, t.annotations.openWorldHint])).toEqual([['list_conversations', true, false], ['get_conversation', true, false], ['send_reply', false, true]])
    expect(toolsFor(['content:read', 'content:write', 'calendars', 'social']).some((t) => t.scope === 'conversations')).toBe(false)
    expect(JSON.stringify(TOOLS.map(describeTool)).match(VENDOR_NAMES)).toBeNull()
  })
})

describe('reading conversations', () => {
  it('lists the recent ones from the caller’s own CRM account, in the client’s words', async () => {
    const out = await call('list_conversations', {})
    expect(out.isError).toBe(false)
    expect(crm.creds).toHaveBeenCalledWith('u1')
    expect(crm.search).toHaveBeenCalledWith('key-of-clinic-one', 'loc1', { status: 'all', limit: 15 })
    expect(out.structuredContent.conversations).toEqual([{ id: CONV.id, contact: 'Jamie Rivers', channel: 'text message', unreadMessages: 2, lastMessage: { from: 'them', text: 'Can I come in on Friday?', at: '2027-01-05T14:30:00.000Z' } }])
    await call('list_conversations', { only_unread: true, limit: 500 })
    expect(crm.search).toHaveBeenLastCalledWith('key-of-clinic-one', 'loc1', { status: 'unread', limit: 30 })
  })

  it('shows one conversation oldest first, without the entries that carry no message, and says whether a reply is possible', async () => {
    const out = (await call('get_conversation', { id: CONV.id })).structuredContent as { contact: string; channel: string; canReplyHere: boolean; messages: Array<{ from: string; text: string; by: string }> }
    expect(out).toMatchObject({ contact: 'Jamie Rivers', channel: 'text message', canReplyHere: true })
    expect(out.messages.map((m) => [m.from, m.text, m.by])).toEqual([['the practice', 'Hi Jamie, this is Clinic One.', 'text message'], ['them', 'Can I come in on Friday?', 'text message']])
    // The conversation was looked up inside the caller's own account first.
    expect(crm.search).toHaveBeenCalledWith('key-of-clinic-one', 'loc1', { id: CONV.id, limit: 1 })
  })

  it('finds nothing under an id that is not in the caller’s own CRM account, and reads no messages for it', async () => {
    for (const id of ['convOfSomeoneElse99', '../conversations/search', '', 'x'.repeat(200)]) {
      const out = await call('get_conversation', { id })
      expect(out.isError, id).toBe(true)
      expect(String(out.structuredContent.error), id).toContain('no conversation with this id')
    }
    expect(crm.messages).not.toHaveBeenCalled()
    expect((await call('send_reply', { id: 'convOfSomeoneElse99', message: 'Hello' })).isError).toBe(true)
    expect(crm.send).not.toHaveBeenCalled()
  })

  it('keeps nothing of what was read: the record holds that a read happened, no name and no message', async () => {
    await call('list_conversations', {})
    await call('get_conversation', { id: CONV.id })
    expect(mem.tables.connectorAction.map((a) => [a.tool, a.kind, a.summary, a.before, a.after])).toEqual([['list_conversations', 'read', null, null, null], ['get_conversation', 'read', null, null, null]])
    expect(JSON.stringify(mem.tables.connectorAction)).not.toContain('Jamie')
    expect(JSON.stringify(mem.tables.connectorAction)).not.toContain('Friday')
  })
})

describe('sending a reply', () => {
  it('sends one plain message on the channel the person last wrote on, and records what was sent, not to whom', async () => {
    const out = await call('send_reply', { id: CONV.id, message: '  Yes, <b>Friday</b> at 10 works.  \n\n\n\nSee you then. ' })
    expect(out.isError).toBe(false)
    expect(crm.send).toHaveBeenCalledWith('key-of-clinic-one', { type: 'SMS', contactId: 'contact1', message: 'Yes, Friday at 10 works.\n\nSee you then.' })
    expect(out.structuredContent).toEqual({ sent: true, to: 'Jamie Rivers', by: 'text message', text: 'Yes, Friday at 10 works.\n\nSee you then.' })
    expect(mem.tables.connectorAction[0]).toMatchObject({ tool: 'send_reply', kind: 'change', ok: true, summary: 'Sent a reply in a conversation by text message', targetKind: 'conversation', targetId: CONV.id, after: 'Yes, Friday at 10 works.\n\nSee you then.' })
    expect(JSON.stringify(mem.tables.connectorAction)).not.toContain('Jamie')
  })

  it('follows the person to the channel they last wrote on', async () => {
    crm.messages.mockResolvedValue([...THREAD, { direction: 'inbound', body: 'Also on WhatsApp now', dateAdded: '2027-01-06T09:00:00Z', messageType: 'TYPE_WHATSAPP', source: null, status: null }])
    await call('send_reply', { id: CONV.id, message: 'Got it.' })
    expect(crm.send).toHaveBeenCalledWith('key-of-clinic-one', { type: 'WhatsApp', contactId: 'contact1', message: 'Got it.' })
    expect(['TYPE_FACEBOOK', 'TYPE_INSTAGRAM', 'TYPE_LIVE_CHAT', 'TYPE_SMS', 'sms'].map((t) => channelOf(t).send)).toEqual(['FB', 'IG', 'Live_Chat', 'SMS', 'SMS'])
  })

  it('sends nothing where a reply is not possible: a call, nobody wrote, no text, too long', async () => {
    crm.messages.mockResolvedValueOnce([{ direction: 'inbound', body: 'Missed call', dateAdded: '2027-01-06T09:00:00Z', messageType: 'TYPE_CALL', source: null, status: null }])
    expect(String((await call('send_reply', { id: CONV.id, message: 'Hello' })).structuredContent.error)).toContain('phone call')
    crm.messages.mockResolvedValueOnce([THREAD[0]])
    expect(String((await call('send_reply', { id: CONV.id, message: 'Hello' })).structuredContent.error)).toContain('has not written in this conversation')
    expect((await call('send_reply', { id: CONV.id, message: ' <p> </p> ' })).isError).toBe(true)
    expect(String((await call('send_reply', { id: CONV.id, message: 'x'.repeat(1601) })).structuredContent.error)).toContain('too long for a text message')
    expect(String((await call('send_reply', { id: CONV.id, message: 'x'.repeat(6001) })).structuredContent.error)).toContain('too long')
    expect((await call('send_reply', { id: CONV.id })).isError).toBe(true)
    expect(crm.send).not.toHaveBeenCalled()
    expect(channelOf('TYPE_ACTIVITY_APPOINTMENT')).toEqual({ words: 'other entry', send: null })
  })
})

describe('answering an email', () => {
  const EMAIL_THREAD = [
    ...THREAD,
    { id: 'mail-entry-1', direction: 'inbound', body: '', dateAdded: '2027-01-06T09:00:00Z', messageType: 'TYPE_EMAIL', source: null, status: null, emailMessageIds: ['email-old', 'email-new'], subject: null },
  ]

  it('shows an email with its subject and its text', async () => {
    crm.messages.mockResolvedValue(EMAIL_THREAD.map((m) => ({ ...m })))
    const out = (await call('get_conversation', { id: CONV.id })).structuredContent as { channel: string; canReplyHere: boolean; messages: Array<{ subject?: string; text: string; by: string }> }
    expect(out).toMatchObject({ channel: 'email', canReplyHere: true })
    expect(crm.email).toHaveBeenCalledWith('key-of-clinic-one', 'email-new')
    expect(out.messages.at(-1)).toMatchObject({ subject: 'Question about my appointment', text: 'Hello, can I bring my daughter along?', by: 'email' })
  })

  it('replies in the thread of the email it answers, under its subject, as properly formed paragraphs', async () => {
    crm.messages.mockResolvedValue(EMAIL_THREAD.map((m) => ({ ...m })))
    const out = await call('send_reply', { id: CONV.id, message: 'Hi Jamie,\n\nyes, of course. <She> is welcome & so are you.\nSee you Friday.\n\nDr. One' })
    expect(out.isError).toBe(false)
    expect(crm.sendEmail).toHaveBeenCalledWith('key-of-clinic-one', {
      contactId: 'contact1',
      subject: 'Re: Question about my appointment',
      html: '<p>Hi Jamie,</p>\n<p>yes, of course. is welcome &amp; so are you.<br>See you Friday.</p>\n<p>Dr. One</p>',
      replyMessageId: 'email-new',
      threadId: 'thread7',
    })
    expect(crm.send).not.toHaveBeenCalled()
    expect(out.structuredContent).toMatchObject({ sent: true, by: 'email', subject: 'Re: Question about my appointment' })
    expect(mem.tables.connectorAction.at(-1)).toMatchObject({ tool: 'send_reply', summary: 'Sent a reply in a conversation by email', targetId: CONV.id })
    expect(JSON.stringify(mem.tables.connectorAction)).not.toContain('Question about my appointment')
  })

  it('marks a subject as a reply once, and falls back where the email cannot be read', async () => {
    expect(replySubject('Question')).toBe('Re: Question')
    expect(replySubject('RE: Question')).toBe('RE: Question')
    expect(replySubject('re : Question')).toBe('re : Question')
    expect(replySubject('  ')).toBe('Re: your message')
    expect(emailHtml('One & <two>\n\n\nThree\nFour')).toBe('<p>One &amp; &lt;two&gt;</p>\n<p>Three<br>Four</p>')
    crm.messages.mockResolvedValue(EMAIL_THREAD.map((m) => ({ ...m })))
    crm.email.mockRejectedValue(new Error('not found'))
    await call('send_reply', { id: CONV.id, message: 'Thank you.' })
    expect(crm.sendEmail).toHaveBeenCalledWith('key-of-clinic-one', { contactId: 'contact1', subject: 'Re: your message', html: '<p>Thank you.</p>', replyMessageId: 'email-new', threadId: 'mail-entry-1' })
  })
})

describe('who wrote, and whether a reply is possible', () => {
  // The first incoming email of the demo account (2026-12-29), as the CRM's message list gave it: no `direction`
  // and no `body` on the entry itself. Read as "the practice wrote", the reply to it was refused.
  const INCOMING_EMAIL_AS_LISTED = { id: 'entryIncoming1', conversationId: 'convAAAA1111', contactId: 'contact1', contentType: 'text/html', dateAdded: '2026-12-29T19:06:45.348Z', messageType: 'TYPE_EMAIL', type: 3, source: 'app', meta: { email: { direction: 'inbound', messageIds: ['emailIncoming1'], subject: 'Re: Your appointment is canceled' } } }

  it('reads who wrote an email from where the CRM puts it', () => {
    expect(conversationMessageOf(INCOMING_EMAIL_AS_LISTED)).toMatchObject({ id: 'entryIncoming1', direction: 'inbound', messageType: 'TYPE_EMAIL', emailMessageIds: ['emailIncoming1'], subject: 'Re: Your appointment is canceled', body: null })
    expect(conversationMessageOf({ id: 'm', direction: 'outbound', messageType: 'TYPE_SMS', body: 'Hi' })).toMatchObject({ direction: 'outbound', emailMessageIds: [] })
    expect(conversationMessageOf({ id: 'm', messageType: 'TYPE_EMAIL', meta: { email: { messageIds: ['e'] } } })?.direction).toBeNull()
    expect(conversationMessageOf(null)).toBeNull()
  })

  it('answers the one incoming email of a conversation, in its thread', async () => {
    crm.messages.mockResolvedValue([conversationMessageOf(INCOMING_EMAIL_AS_LISTED)])
    crm.email.mockResolvedValue({ subject: 'Re: Your appointment is canceled', html: '<p>Can I get a new time?</p>', threadId: 'entryIncoming1', direction: 'inbound', dateAdded: '2026-12-29T19:06:45.347Z' })
    const read = (await call('get_conversation', { id: CONV.id })).structuredContent as { canReplyHere: boolean; whyNot?: string; messages: Array<{ from: string; subject?: string; text: string }> }
    expect(read).toMatchObject({ channel: 'email', canReplyHere: true })
    expect(read.whyNot).toBeUndefined()
    expect(read.messages).toEqual([{ from: 'them', subject: 'Re: Your appointment is canceled', text: 'Can I get a new time?', at: '2026-12-29T19:06:45.347Z', by: 'email' }])
    const sent = await call('send_reply', { id: CONV.id, message: 'Thank you, this is a test reply.' })
    expect(sent.isError).toBe(false)
    expect(crm.sendEmail).toHaveBeenCalledWith('key-of-clinic-one', { contactId: 'contact1', subject: 'Re: Your appointment is canceled', html: '<p>Thank you, this is a test reply.</p>', replyMessageId: 'emailIncoming1', threadId: 'entryIncoming1' })
  })

  it('says no reply is possible where the person has not written, and then sends none: the two tools agree', async () => {
    const onlyOurs = [THREAD[0], { id: 'notice1', direction: 'outbound', body: '', dateAdded: '2027-01-04T11:00:00Z', messageType: 'TYPE_EMAIL', source: 'workflow', status: 'delivered', emailMessageIds: ['emailNotice1'], subject: 'Your appointment is booked' }]
    crm.messages.mockResolvedValue(onlyOurs.map((m) => ({ ...m })))
    crm.email.mockResolvedValue({ subject: 'Your appointment is booked', html: '<p>See you then.</p>', threadId: 'notice1', direction: 'outbound', dateAdded: '2027-01-04T11:00:00Z' })
    const read = (await call('get_conversation', { id: CONV.id })).structuredContent as { canReplyHere: boolean; whyNot?: string; messages: Array<{ from: string }> }
    expect(read.canReplyHere).toBe(false)
    expect(read.whyNot).toBe('The person has not written in this conversation, so there is nothing to reply to.')
    expect(read.messages.map((m) => m.from)).toEqual(['the practice', 'the practice'])
    const sent = await call('send_reply', { id: CONV.id, message: 'Hello' })
    expect(sent.isError).toBe(true)
    expect(sent.structuredContent.error).toBe('The person has not written in this conversation, so there is nothing to reply to. Nothing was sent.')
    expect(crm.sendEmail).not.toHaveBeenCalled()
    expect(crm.send).not.toHaveBeenCalled()
  })

  it('reads a thread email by email, and answers the email the person wrote, not the practice’s own last one', async () => {
    // One entry of the list stands for the whole thread: our notice, their reply, our answer.
    crm.messages.mockResolvedValue([{ id: 'threadEntry', direction: 'outbound', body: '', dateAdded: '2027-01-04T11:00:00Z', messageType: 'TYPE_EMAIL', source: 'app', status: 'delivered', emailMessageIds: ['e1', 'e2', 'e3'], subject: 'Your appointment is booked' }])
    const EMAILS: Record<string, { subject: string; html: string; threadId: string; direction: string; dateAdded: string }> = {
      e1: { subject: 'Your appointment is booked', html: '<p>See you Friday.</p>', threadId: 'threadEntry', direction: 'outbound', dateAdded: '2027-01-04T11:00:00Z' },
      e2: { subject: 'Re: Your appointment is booked', html: '<p>Can I come at 3 instead?</p>', threadId: 'threadEntry', direction: 'inbound', dateAdded: '2027-01-04T12:00:00Z' },
      e3: { subject: 'Re: Your appointment is booked', html: '<p>Let me check.</p>', threadId: 'threadEntry', direction: 'outbound', dateAdded: '2027-01-04T13:00:00Z' },
    }
    crm.email.mockImplementation(async (_key: string, id: string) => EMAILS[id])
    const read = (await call('get_conversation', { id: CONV.id })).structuredContent as { canReplyHere: boolean; messages: Array<{ from: string; text: string }> }
    expect(read.canReplyHere).toBe(true)
    expect(read.messages.map((m) => [m.from, m.text])).toEqual([['the practice', 'See you Friday.'], ['them', 'Can I come at 3 instead?'], ['the practice', 'Let me check.']])
    await call('send_reply', { id: CONV.id, message: 'Yes, 3 works.' })
    expect(crm.sendEmail).toHaveBeenCalledWith('key-of-clinic-one', expect.objectContaining({ subject: 'Re: Your appointment is booked', replyMessageId: 'e2', threadId: 'threadEntry' }))
  })

  it('puts a thread’s later email after a text that came in between', async () => {
    crm.messages.mockResolvedValue([
      { id: 'threadEntry', direction: 'outbound', body: '', dateAdded: '2027-01-04T11:00:00Z', messageType: 'TYPE_EMAIL', source: 'app', status: null, emailMessageIds: ['e1', 'e2'], subject: null },
      { id: 'sms1', direction: 'inbound', body: 'Texting you too', dateAdded: '2027-01-04T11:30:00Z', messageType: 'TYPE_SMS', source: null, status: null, emailMessageIds: [], subject: null },
    ])
    crm.email.mockImplementation(async (_key: string, id: string) => (id === 'e1' ? { subject: 'Hello', html: '<p>First</p>', threadId: 'threadEntry', direction: 'outbound', dateAdded: '2027-01-04T11:00:00Z' } : { subject: 'Re: Hello', html: '<p>Second</p>', threadId: 'threadEntry', direction: 'inbound', dateAdded: '2027-01-04T12:00:00Z' }))
    const read = (await call('get_conversation', { id: CONV.id })).structuredContent as { channel: string; messages: Array<{ text: string }> }
    expect(read.messages.map((m) => m.text)).toEqual(['First', 'Texting you too', 'Second'])
    // The person last wrote by email, so the reply goes there.
    expect(read.channel).toBe('email')
  })
})

describe('an email as the words a person reads', () => {
  // Shapes taken from the demo account's emails of 2026-12-29.
  const AUTOMATED = '<html><head><title>x</title><style>@media only screen and (max-width: 480px) { .email-col { display: block !important; } }</style></head><body><!-- preheader --><h1>Your appointment is booked</h1><p>Tuesday &amp; Thursday&nbsp;only &#8211; call 507-483-5331</p><script>track()</script></body></html>'
  const TOP_REPLY = '<div>did this get rebooked?</div><div class="protonmail_quote">On Tuesday, December 29th, 2026 at 11:28 AM, Onboarding Demo Account &lt;team+clinic@mg.msgsndr.net&gt; wrote:<blockquote><style>.a{color:red}</style>IMPORTANT: This is a DEMO practice <a href="https://x.test/unsubscribe?token=abc">unsubscribe</a></blockquote></div>'
  const PHONE_REPLY = 'Hello&nbsp;<br><br>Sent from Proton Mail for iOS.<br><br>-------- Original Message --------<br>On Tuesday, 12/29/26 at 15:37 Onboarding Demo Account &lt;team+clinic@mg.msgsndr.net&gt; wrote:<br>IMPORTANT: This is a DEMO practice https://x.test/unsubscribe?token=abc'

  it('leaves out styling, scripts and comments, and writes entities as characters', () => {
    expect(plain(AUTOMATED)).toBe('Your appointment is booked Tuesday & Thursday only – call 507-483-5331')
    expect(plain('&amp;lt;b&amp;gt; stays text')).toBe('&lt;b&gt; stays text')
    expect(plain('<p> </p>')).toBeNull()
  })

  it('leaves out the earlier email a reply quotes, and says so', () => {
    expect(emailWords(TOP_REPLY)).toEqual({ text: 'did this get rebooked?', quoteLeftOut: true })
    expect(emailWords(PHONE_REPLY)).toEqual({ text: 'Hello Sent from Proton Mail for iOS.', quoteLeftOut: true })
    expect(emailWords(AUTOMATED).quoteLeftOut).toBe(false)
    // A sentence of the person's own that starts with "On" is theirs, not the start of a quote.
    expect(emailWords('<p>On Monday I can come. On Tuesday, Dec 29, 2026 at 11:28 AM, Clinic &lt;a@b.test&gt; wrote:</p><blockquote>old</blockquote>').text).toBe('On Monday I can come.')
  })

  it('keeps the whole email where leaving the quote out would leave nothing, and never cuts an address in two', () => {
    const under = '<blockquote>Can you come at 3?</blockquote><p>Yes, 3 works.</p>'
    expect(emailWords(under)).toEqual({ text: 'Can you come at 3? Yes, 3 works.', quoteLeftOut: false })
    expect(plain('Write to team+clinic@mg.msgsndr.net, or jamie@example.test.')).toBe('Write to the practice’s sending address, or jamie@example.test.')
  })

  it('shows a reply without its quote in the conversation, with a note', async () => {
    crm.messages.mockResolvedValue([{ id: 'entry1', direction: 'inbound', body: '', dateAdded: '2026-12-29T19:06:45Z', messageType: 'TYPE_EMAIL', source: 'app', status: null, emailMessageIds: ['e1'], subject: null }])
    crm.email.mockResolvedValue({ subject: 'Re: Your appointment is canceled', html: TOP_REPLY, threadId: 'entry1', direction: 'inbound', dateAdded: '2026-12-29T19:06:45Z' })
    const read = (await call('get_conversation', { id: CONV.id })).structuredContent as { messages: Array<Record<string, unknown>> }
    expect(read.messages).toEqual([{ from: 'them', subject: 'Re: Your appointment is canceled', text: 'did this get rebooked?', at: '2026-12-29T19:06:45Z', by: 'email', note: 'The earlier email quoted under it is left out here.' }])
    expect(JSON.stringify(read)).not.toMatch(/unsubscribe|color:red|Omniply CRM\.net/)
  })
})

describe('when the CRM is not there for this account', () => {
  it('says the CRM is not connected, and calls nothing', async () => {
    crm.creds.mockResolvedValue(null)
    for (const [tool, args] of [['list_conversations', {}], ['get_conversation', { id: CONV.id }], ['send_reply', { id: CONV.id, message: 'Hello' }]] as const) {
      expect((await call(tool, args)).structuredContent, tool).toEqual({ error: CRM_NOT_CONNECTED })
    }
    expect(crm.search).not.toHaveBeenCalled()
    expect(crm.send).not.toHaveBeenCalled()
  })

  it('tells the client to contact support when the CRM refuses our connection, and keeps the vendor’s name and internals out of every other failure', async () => {
    crm.search.mockRejectedValue(new Error('Invalid Private Integration token'))
    expect((await call('list_conversations', {})).structuredContent).toEqual({ error: CRM_DOWN })
    crm.search.mockRejectedValue(new Error('GHL API error (500) from leadconnectorhq'))
    const failed = await call('list_conversations', {})
    expect(failed.structuredContent).toEqual({ error: TRY_AGAIN })
    expect(mem.tables.connectorAction.at(-1)).toMatchObject({ tool: 'list_conversations', ok: false })
    crm.search.mockImplementation(async (_k: string, _l: string, opts: { id?: string }) => (opts?.id ? [CONV] : [CONV]))
    crm.send.mockRejectedValue(new Error('GoHighLevel: the 24 hour messaging window has closed'))
    const late = await call('send_reply', { id: CONV.id, message: 'Hello' })
    expect(JSON.stringify(late.structuredContent).match(VENDOR_NAMES)).toBeNull()
    for (const text of [CRM_DOWN, CRM_NOT_CONNECTED]) expect(text.match(VENDOR_NAMES)).toBeNull()
  })

  it('never lets a vendor’s name inside a message or a contact’s name out unscrubbed', async () => {
    crm.search.mockResolvedValue([{ ...CONV, name: 'Sam (GHL test)', lastMessageBody: 'Sent from my LeadConnector app' }])
    const out = await call('list_conversations', {})
    expect(JSON.stringify(out.structuredContent).match(VENDOR_NAMES)).toBeNull()
  })
})
