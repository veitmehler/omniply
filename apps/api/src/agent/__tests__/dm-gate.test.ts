import { describe, expect, it, vi } from 'vitest'
import {
  channelKeyForSendType,
  gateDmTurn,
  isAutomatedOutbound,
  isReactionOnly,
  ownerActiveInThread,
  parseDmChannelModes,
  parseDmIntent,
  resolveDmChannelModes,
  withholdReply,
  NOT_SENT_MARK,
} from '../dm-gate'

describe('channel modes', () => {
  it('fills defaults: WhatsApp all, Instagram/Facebook inquiries', () => {
    expect(resolveDmChannelModes(null)).toEqual({ whatsapp: 'all', instagram: 'inquiries', facebook: 'inquiries' })
    expect(resolveDmChannelModes({ instagram: 'off' })).toEqual({ whatsapp: 'all', instagram: 'off', facebook: 'inquiries' })
    expect(resolveDmChannelModes({ instagram: 'bogus', whatsapp: 42 })).toEqual(resolveDmChannelModes(null))
  })
  it('rejects invalid settings bodies', () => {
    expect(parseDmChannelModes({ instagram: 'sometimes' })).toBeNull()
    expect(parseDmChannelModes([])).toBeNull()
    expect(parseDmChannelModes({ facebook: 'off' })).toEqual({ whatsapp: 'all', instagram: 'inquiries', facebook: 'off' })
  })
  it('maps send types to settings keys', () => {
    expect(channelKeyForSendType('IG')).toBe('instagram')
    expect(channelKeyForSendType('FB')).toBe('facebook')
    expect(channelKeyForSendType('WhatsApp')).toBe('whatsapp')
    expect(channelKeyForSendType('SMS')).toBeNull()
  })
})

describe('layer 1: reaction-only messages', () => {
  // Dasha's inbox 2026-11-09 / 2026-11-06: these got a sales reply.
  it('treats reactions, emoji and thanks as nothing to answer', () => {
    for (const m of ['Wowwwwww yesss', 'Thank you!!', '❤️🙏', 'haha ok', 'Hahaha', 'Love it 😍', 'gracias!!', 'спасибо', '👍']) {
      expect(isReactionOnly(m), m).toBe(true)
    }
  })
  it('keeps anything with a question, a number or a real word', () => {
    for (const m of [
      'Thanks! Do you have anything for lower back tightness?',
      'What is pemf?',
      'I did pressure therapy a long time ago',
      'Hi, are you open Saturday',
      '$70 for a session?',
      'Higherdose https://go.shopmy.us/p-51888140 Code JASYRA15',
    ]) {
      expect(isReactionOnly(m), m).toBe(false)
    }
  })
})

describe('layer 2: owner-active thread', () => {
  const now = new Date('2026-11-09T21:09:00Z')
  const agentReplies = ['Hey! Happy to help, what brings you to Whealth today?']

  it('flags a thread the owner wrote in by hand within 7 days', () => {
    // _dashofhealth thread: Dasha's Russian message 3 days earlier.
    const r = ownerActiveInThread({
      now,
      agentReplies,
      thread: [
        { direction: 'outbound', body: 'Тебе надо обязательно такие записывать для whealth', dateAdded: '2026-11-06T00:07:10Z' },
        { direction: 'inbound', body: 'Wowwwwww yesss', dateAdded: '2026-11-09T21:09:23Z' },
      ],
    })
    expect(r.active).toBe(true)
    expect(r.lastOwnerMessageAt?.toISOString()).toBe('2026-11-06T00:07:10.000Z')
  })
  it('counts empty outbound bodies (shared reels, stickers) as the owner', () => {
    const r = ownerActiveInThread({ now, agentReplies, thread: [{ direction: 'outbound', body: '', dateAdded: '2026-11-08T03:00:00Z' }] })
    expect(r.active).toBe(true)
  })
  it('does not count the agent\'s own replies, even with a link appended', () => {
    const r = ownerActiveInThread({
      now,
      agentReplies,
      thread: [
        { direction: 'outbound', body: 'Hey! Happy to help, what brings you to Whealth today?\n\nhttps://cabaretehealth.com/book-online', dateAdded: '2026-11-08T03:00:00Z' },
        { direction: 'inbound', body: 'hi', dateAdded: '2026-11-09T21:00:00Z' },
      ],
    })
    expect(r.active).toBe(false)
  })
  it('expires after the window', () => {
    const r = ownerActiveInThread({ now, agentReplies, thread: [{ direction: 'outbound', body: 'see you soon', dateAdded: '2026-10-30T00:00:00Z' }] })
    expect(r.active).toBe(false)
  })
  it('is inactive on an unreadable thread', () => {
    expect(ownerActiveInThread({ now, agentReplies, thread: [] }).active).toBe(false)
  })
})

describe('layer 3: intent verdict parsing', () => {
  it('accepts the documented JSON and nothing else', () => {
    expect(parseDmIntent({ intent: 'not_inquiry', reason: 'promo code' })).toEqual({ intent: 'not_inquiry', reason: 'promo code' })
    expect(parseDmIntent({ intent: 'INQUIRY' })).toEqual({ intent: 'inquiry', reason: null })
    expect(parseDmIntent({ intent: 'maybe' })).toBeNull()
    expect(parseDmIntent('inquiry')).toBeNull()
  })
})

describe('gateDmTurn orchestration', () => {
  const loadThread = vi.fn(async () => ({ thread: [], agentReplies: [] }))
  const classify = vi.fn(async () => ({ intent: 'not_inquiry' as const, reason: 'creator pitch' }))

  it('off never replies and runs nothing', async () => {
    loadThread.mockClear()
    classify.mockClear()
    expect(await gateDmTurn({ mode: 'off', message: 'Do you have HBOT?', loadThread, classify })).toEqual({ reply: false, reason: 'channel-off' })
    expect(loadThread).not.toHaveBeenCalled()
    expect(classify).not.toHaveBeenCalled()
  })
  it('all: replies to a cold message, reactions included, after one look at the thread', async () => {
    loadThread.mockClear()
    classify.mockClear()
    expect(await gateDmTurn({ mode: 'all', message: 'Wowwwwww yesss', loadThread, classify })).toEqual({ reply: true })
    expect(loadThread).toHaveBeenCalledTimes(1)
    expect(classify).not.toHaveBeenCalled()
  })
  it('all: a thread the owner is writing in by hand is the owner\'s (Dasha started the WhatsApp conversation, 2026-11-30)', async () => {
    const v = await gateDmTurn({
      mode: 'all',
      message: 'Yes Thursday works, what time?',
      now: new Date('2026-11-30T15:00:00Z'),
      loadThread: async () => ({ thread: [{ direction: 'outbound', body: 'Hi Maria, it is Dasha. Are you still coming this week?', dateAdded: '2026-11-30T14:00:00Z', messageType: 'TYPE_WHATSAPP', source: 'app', status: 'read' }], agentReplies: [] }),
      classify,
    })
    expect(v).toMatchObject({ reply: false, reason: 'owner-active' })
  })
  it('all: the thread cannot be read → the prospect is served', async () => {
    expect(await gateDmTurn({ mode: 'all', message: 'Do you have HBOT?', loadThread: async () => { throw new Error('CRM down') }, classify })).toEqual({ reply: true })
  })
  it('inquiries: reaction → silent before any lookup', async () => {
    loadThread.mockClear()
    expect(await gateDmTurn({ mode: 'inquiries', message: 'Thank you!!', loadThread, classify })).toEqual({ reply: false, reason: 'reaction-only' })
    expect(loadThread).not.toHaveBeenCalled()
  })
  it('inquiries: owner-active thread → silent before the classifier', async () => {
    classify.mockClear()
    const v = await gateDmTurn({
      mode: 'inquiries',
      message: 'loll aw i can repost!',
      now: new Date('2026-11-02T15:32:00Z'),
      loadThread: async () => ({ thread: [{ direction: 'outbound', body: 'thanks love!', dateAdded: '2026-11-01T10:00:00Z' }], agentReplies: [] }),
      classify,
    })
    expect(v).toMatchObject({ reply: false, reason: 'owner-active' })
    expect(classify).not.toHaveBeenCalled()
  })
  it('inquiries: cold non-inquiry → silent with the classifier reason', async () => {
    const v = await gateDmTurn({ mode: 'inquiries', message: 'Higherdose https://go.shopmy.us/p-1 Code JASYRA15', loadThread, classify })
    expect(v).toEqual({ reply: false, reason: 'not-inquiry', detail: 'creator pitch' })
  })
  it('inquiries: cold inquiry → reply; classifier outage fails open', async () => {
    expect(await gateDmTurn({ mode: 'inquiries', message: 'Do you offer compression boots?', loadThread, classify: async () => ({ intent: 'inquiry', reason: null }) })).toEqual({ reply: true })
    expect(await gateDmTurn({ mode: 'inquiries', message: 'Do you offer compression boots?', loadThread, classify: async () => null })).toEqual({ reply: true })
  })
})

describe('only a hand-written message makes a thread the owner\'s (Veit, 2026-11-30)', () => {
  const now = new Date('2026-11-30T15:00:00Z')
  const at = '2026-11-29T10:00:00Z'
  const active = (m: Record<string, unknown>) => ownerActiveInThread({ now, agentReplies: ['Hi! How can I help?'], thread: [{ direction: 'outbound', dateAdded: at, ...m } as never] }).active
  it('counts a message typed by the owner, on the phone or in the CRM', () => {
    expect(active({ body: 'see you thursday!', messageType: 'TYPE_WHATSAPP', source: 'app', status: 'read' })).toBe(true)
    expect(active({ body: '', messageType: 'TYPE_WHATSAPP', source: 'app', status: 'delivered' })).toBe(true) // a voice note or a photo
  })
  it('does not count an automation\'s message', () => {
    expect(active({ body: "Hi Veit, you're booked at Whealth Recovery Center", messageType: 'TYPE_WHATSAPP', source: 'workflow', status: 'read' })).toBe(false)
    expect(active({ body: 'Our December offer is here', messageType: 'TYPE_SMS', source: 'campaign', status: 'delivered' })).toBe(false)
    expect(isAutomatedOutbound({ direction: 'outbound', body: 'x', dateAdded: at, source: 'bulk_actions' })).toBe(true)
  })
  it('does not count an activity record the CRM files in the thread', () => {
    expect(active({ body: 'HBOT Appointment at Whealth Recovery Center', messageType: 'TYPE_ACTIVITY_APPOINTMENT', source: 'app' })).toBe(false)
    expect(active({ body: 'DnD disabled by user', messageType: 'TYPE_ACTIVITY_CONTACT', source: 'app' })).toBe(false)
  })
  it('does not count a message that failed to send', () => {
    expect(active({ body: 'are you still coming?', messageType: 'TYPE_WHATSAPP', source: 'app', status: 'failed' })).toBe(false)
  })
  it('still does not count the agent\'s own reply', () => {
    expect(active({ body: 'Hi! How can I help?', messageType: 'TYPE_WHATSAPP', source: 'app', status: 'read' })).toBe(false)
  })
})


describe('the second look before a reply goes out (2026-12-07)', () => {
  // Dasha's thread of 4 December, as the CRM held it when the assistant's second reply was ready.
  const ourFirst = "Hi Seagal, thank you for sharing that, and I'm sorry your knees have been through so much."
  const thread = [
    { direction: 'inbound', body: 'Hi, I wanted to check 2 things. The first is my knees.', dateAdded: '2026-12-04T16:20:11Z', messageType: 'TYPE_WHATSAPP', source: null, status: 'delivered' },
    { direction: 'outbound', body: ourFirst, dateAdded: '2026-12-04T16:20:25Z', messageType: 'TYPE_WHATSAPP', source: 'app', status: 'read' },
    { direction: 'inbound', body: 'Thank you. Do they speak Hebrew?', dateAdded: '2026-12-04T16:21:23Z', messageType: 'TYPE_WHATSAPP', source: null, status: 'delivered' },
    { direction: 'outbound', body: 'No unfortunately', dateAdded: '2026-12-04T16:21:26Z', messageType: 'TYPE_WHATSAPP', source: 'app', status: 'read' },
  ]
  const now = new Date('2026-12-04T16:21:28Z')
  const agentReplies = ["Thanks for asking. The team speaks English, Spanish and Russian, so I can't confirm Hebrew.", ourFirst]

  it('withholds the reply when the owner answered by hand while the assistant was writing', () => {
    const r = withholdReply({ hasAction: false, thread, agentReplies, now })
    expect(r.withhold).toBe(true)
    expect(r.ownerWroteAt?.toISOString()).toBe('2026-12-04T16:21:26.000Z')
  })
  it('sends when nobody wrote by hand: our own earlier reply and an automation do not count', () => {
    const before = thread.slice(0, 3)
    expect(withholdReply({ hasAction: false, thread: before, agentReplies, now }).withhold).toBe(false)
    const reminder = [...before, { direction: 'outbound', body: 'Reminder: your appointment is tomorrow at 10:00.', dateAdded: '2026-12-04T16:21:25Z', messageType: 'TYPE_WHATSAPP', source: 'workflow', status: 'delivered' }]
    expect(withholdReply({ hasAction: false, thread: reminder, agentReplies, now }).withhold).toBe(false)
  })
  it('sends a reply that carries an action even then: the booking or the callback has already been made', () => {
    expect(withholdReply({ hasAction: true, thread, agentReplies, now })).toEqual({ withhold: false, ownerWroteAt: null })
  })
  it('names the mark a withheld turn is stored with', () => {
    expect(NOT_SENT_MARK).toBe('_not_sent')
  })
})
