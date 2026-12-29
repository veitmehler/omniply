import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// The social tools of the client AI connector (plan phase 3; Veit's rulings of 2026-12-29). The CRM, our file
// storage and the web are stand-ins: what is tested is what the connector does around them. A new post goes into
// the planner only, never into our own table of posts; pictures are the client's own (their library, the CRM's
// storage, or a link from the chat that is fetched, checked and copied); a link from an assistant is treated as
// hostile.
const store = vi.hoisted(() => ({ upload: vi.fn() }))
vi.mock('@omniply/shared', async () => ({ prisma: (await import('./memdb')).mem.prisma, brandSettingsForUser: vi.fn(async () => null), ghlSettingsForUser: vi.fn(async () => null), uploadImageToStorage: (...a: unknown[]) => store.upload(...a) }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
const crm = vi.hoisted(() => ({ creds: vi.fn(), accounts: vi.fn(), files: vi.fn(), create: vi.fn(), safe: vi.fn() }))
vi.mock('../../lib/ghl/settings', () => ({ getGhlCredentials: (...a: unknown[]) => crm.creds(...a), getNewsletterEmailConfig: vi.fn(async () => null) }))
vi.mock('../../lib/ghl/client', async (orig) => ({
  ...(await orig<typeof import('../../lib/ghl/client')>()),
  listGhlAccounts: (...a: unknown[]) => crm.accounts(...a),
  listGhlMediaFiles: (...a: unknown[]) => crm.files(...a),
  createGhlPost: (...a: unknown[]) => crm.create(...a),
}))
vi.mock('../../lib/ssrf', () => ({ assertSafePublicUrl: (...a: unknown[]) => crm.safe(...a), SsrfError: class extends Error {} }))
vi.mock('../../mcp/core', () => ({ availability: vi.fn(), looksLikePhone: () => true }))

import { mem } from './memdb'
import { answerMcp } from '../protocol'
import { TOOLS, describeTool, toolsFor } from '../tools'
import { SCOPES } from '../scopes'
import { VENDOR_NAMES } from '../messages'
import { CRM_NOT_CONNECTED } from '../crm-conversations'
import { MAX_PICTURE_BYTES } from '../picture-intake'
import type { Caller } from '../store'

const one: Caller = { connectionId: 'con1', userId: 'u1', accountId: 'acc1', clientName: 'Chat Tool', scopes: [...SCOPES] }
type Answer = { isError: boolean; structuredContent: Record<string, unknown> }
async function call(name: string, args: Record<string, unknown>): Promise<Answer> {
  const res = await answerMcp({ headers: {}, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, caller: one })
  return (res.body as { result: Answer }).result
}

const FB = { id: 'acc-fb', platform: 'facebook', type: 'page', name: 'Clinic One' }
const IG = { id: 'acc-ig', platform: 'instagram', type: 'profile', name: 'clinic.one' }
const LI = { id: 'acc-li', platform: 'linkedin', type: 'page', name: 'Clinic One', isExpired: true }
const WHEN = new Date(Date.now() + 3 * 86_400_000).toISOString()
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)])
const answer = (body: Buffer | string, init: { status?: number; headers?: Record<string, string> } = {}) => new Response(typeof body === 'string' ? body : new Uint8Array(body), { status: init.status ?? 200, headers: init.headers })
const web = vi.fn()

beforeEach(() => {
  mem.reset()
  vi.clearAllMocks()
  vi.stubGlobal('fetch', web)
  mem.tables.account.push({ id: 'acc1', name: 'Clinic One', status: 'active', aiConnectorEnabled: true, ownerUserId: 'u1' })
  mem.tables.user.push({ id: 'u1', email: 'owner@clinic-one.test', name: 'Dr. One', accountId: 'acc1' }, { id: 'u2', email: 'seat@clinic-one.test', accountId: 'acc1' }, { id: 'stranger', email: 'x@other.test', accountId: 'acc2' })
  mem.tables.settings.push({ userId: 'u1', socialTimezone: 'America/New_York' })
  mem.tables.media.push(
    { id: 'm1', userId: 'u2', url: 'https://cdn.omniply.test/u2/team.jpg', title: 'The team', source: 'upload', mimeType: 'image/jpeg', deletedAt: null, createdAt: new Date('2026-12-01') },
    { id: 'm2', userId: 'u1', url: 'https://cdn.omniply.test/u1/article.png', title: 'Desk posture', source: 'ai_featured', mimeType: 'image/png', deletedAt: null, createdAt: new Date('2026-12-20') },
    { id: 'm3', userId: 'u1', url: 'https://cdn.omniply.test/u1/slide.png', title: 'A carousel slide', source: 'carousel_slide', mimeType: 'image/png', deletedAt: null, createdAt: new Date('2026-12-21') },
    { id: 'm4', userId: 'stranger', url: 'https://cdn.omniply.test/stranger/theirs.jpg', title: 'Somebody else’s', source: 'upload', mimeType: 'image/jpeg', deletedAt: null, createdAt: new Date('2026-12-22') },
  )
  crm.creds.mockResolvedValue({ apiKey: 'key1', locationId: 'loc1', ghlUserId: 'gu1', accountIds: {} })
  crm.accounts.mockResolvedValue([FB, IG, LI, { id: 'acc-gone', platform: 'facebook', deleted: true }])
  crm.files.mockResolvedValue([{ name: 'front-desk.jpg', url: 'https://files.crm.test/loc1/media/front-desk.jpg', contentType: 'image/jpeg' }, { name: 'tour.mp4', url: 'https://files.crm.test/loc1/media/tour.mp4', contentType: 'video/mp4' }])
  crm.create.mockResolvedValue({ ghlPostId: 'post123456' })
  crm.safe.mockResolvedValue(undefined)
  store.upload.mockResolvedValue({ url: 'https://cdn.omniply.test/u1/copy.png', path: 'u1/copy.png' })
  web.mockResolvedValue(answer(PNG))
})
afterEach(() => vi.unstubAllGlobals())

describe('the social tools a connection is shown', () => {
  it('are two reads and one change that reaches the public, and only with the social permission', () => {
    const shown = (toolsFor(['social']).map(describeTool) as Array<{ name: string; annotations: { readOnlyHint: boolean; openWorldHint: boolean } }>).filter((t) => t.name !== 'whoami')
    expect(shown.map((t) => [t.name, t.annotations.readOnlyHint, t.annotations.openWorldHint])).toEqual([['list_social_accounts', true, false], ['list_my_pictures', true, false], ['create_post', false, true]])
    expect(toolsFor(['content:read', 'content:write', 'conversations', 'calendars']).some((t) => t.scope === 'social')).toBe(false)
    expect(JSON.stringify(TOOLS.map(describeTool)).match(VENDOR_NAMES)).toBeNull()
    // Nothing here holds a post back, deletes one or generates a picture.
    expect(TOOLS.map((t) => t.name).join(' ')).not.toMatch(/hold|delete|generate/)
  })
})

describe('connected networks', () => {
  it('lists them in the client’s words, marks the one to reconnect, and leaves out removed ones', async () => {
    const out = (await call('list_social_accounts', {})).structuredContent as { accounts: Array<Record<string, unknown>>; reconnect?: string }
    expect(out.accounts).toEqual([{ id: 'acc-fb', network: 'Facebook', name: 'Clinic One', kind: 'page' }, { id: 'acc-ig', network: 'Instagram', name: 'clinic.one', kind: 'personal profile' }, { id: 'acc-li', network: 'LinkedIn', name: 'Clinic One', kind: 'page', needsReconnecting: true }])
    expect(out.reconnect).toContain('reconnected')
    crm.creds.mockResolvedValue(null)
    expect((await call('list_social_accounts', {})).structuredContent).toEqual({ error: CRM_NOT_CONNECTED })
  })
})

describe('the client’s own pictures', () => {
  it('are the account’s uploads, the pictures made for its content and the CRM’s storage; nobody else’s, and no slides', async () => {
    const out = (await call('list_my_pictures', {})).structuredContent as { pictures: Array<{ url: string; from: string; kind?: string }> }
    expect(out.pictures.map((p) => [p.url.split('/').pop(), p.from, p.kind])).toEqual([
      ['article.png', 'made by Omniply for your content', undefined],
      ['team.jpg', 'uploaded to Omniply', undefined],
      ['front-desk.jpg', 'media storage of your Omniply CRM', 'picture'],
      ['tour.mp4', 'media storage of your Omniply CRM', 'video'],
    ])
    expect(JSON.stringify(out)).not.toContain('theirs.jpg')
    expect(JSON.stringify(out)).not.toContain('slide.png')
  })

  it('still shows the library when the CRM’s storage cannot be read', async () => {
    crm.files.mockRejectedValue(new Error('500'))
    const out = (await call('list_my_pictures', {})).structuredContent as { pictures: unknown[]; note: string }
    expect(out.pictures).toHaveLength(2)
    expect(out.note).toContain('could not be read')
  })
})

describe('creating a post', () => {
  it('schedules one post in the planner for the chosen accounts, and writes nothing into our own table of posts', async () => {
    const out = await call('create_post', { accounts: ['acc-fb', 'acc-ig'], when: WHEN, text: 'We are open on Saturday.', media: ['https://cdn.omniply.test/u2/team.jpg'] })
    expect(out.isError).toBe(false)
    expect(crm.create).toHaveBeenCalledTimes(1)
    expect(crm.create).toHaveBeenCalledWith({ apiKey: 'key1', locationId: 'loc1', userId: 'gu1', accountIds: ['acc-fb', 'acc-ig'], summary: 'We are open on Saturday.', type: 'post', media: [{ url: 'https://cdn.omniply.test/u2/team.jpg', type: 'image/jpeg' }], status: 'scheduled', scheduleDate: WHEN })
    expect(out.structuredContent).toMatchObject({ created: true, postId: 'post123456', networks: 'Facebook, Instagram', kind: 'post', attached: 1 })
    expect(mem.tables.post).toHaveLength(0)
    // A picture of the client's own library is used where it is: nothing is fetched or copied.
    expect(web).not.toHaveBeenCalled()
    expect(store.upload).not.toHaveBeenCalled()
    expect(mem.tables.connectorAction[0]).toMatchObject({ tool: 'create_post', kind: 'change', ok: true, targetKind: 'post', targetId: 'post123456' })
  })

  it('takes a picture made in the chat by its link: fetched once, checked, and kept as our own copy in the library', async () => {
    const out = await call('create_post', { accounts: ['acc-ig'], when: WHEN, text: 'New year, new habits.', media: ['https://export.design.test/abc/design.png?sig=1'] })
    expect(out.isError).toBe(false)
    expect(crm.safe).toHaveBeenCalledWith('https://export.design.test/abc/design.png?sig=1')
    expect(web).toHaveBeenCalledWith('https://export.design.test/abc/design.png?sig=1', expect.objectContaining({ redirect: 'manual' }))
    expect(store.upload).toHaveBeenCalledWith(expect.stringMatching(/^data:image\/png;base64,/), 'u1', 'from-assistant.png')
    expect(mem.tables.media.at(-1)).toMatchObject({ userId: 'u1', url: 'https://cdn.omniply.test/u1/copy.png', source: 'upload', mimeType: 'image/png' })
    // The planner is given our copy, never the link from the chat.
    expect(crm.create.mock.calls[0][0].media).toEqual([{ url: 'https://cdn.omniply.test/u1/copy.png', type: 'image/png' }])
  })

  it('uses a file of the CRM’s storage where it is, but only when the storage lists that exact link', async () => {
    await call('create_post', { accounts: ['acc-fb'], when: WHEN, type: 'reel', media: ['https://files.crm.test/loc1/media/tour.mp4'] })
    expect(crm.create.mock.calls[0][0]).toMatchObject({ type: 'reel', media: [{ url: 'https://files.crm.test/loc1/media/tour.mp4', type: 'video/mp4' }] })
    expect(web).not.toHaveBeenCalled()
    // A video that merely looks like one of the storage's files, or sits anywhere else, is not taken.
    const out = await call('create_post', { accounts: ['acc-fb'], when: WHEN, type: 'reel', media: ['https://elsewhere.test/loc1/media/other.mp4'] })
    expect(String(out.structuredContent.error)).toContain('A video cannot be taken from a link')
    expect(crm.create).toHaveBeenCalledTimes(1)
  })

  it('treats a link from the chat as hostile', async () => {
    const post = (media: string) => call('create_post', { accounts: ['acc-fb'], when: WHEN, text: 'x', media: [media] })
    // Not a public address.
    crm.safe.mockRejectedValueOnce(new Error('private'))
    expect(String((await post('https://10.0.0.5/a.png')).structuredContent.error)).toContain('does not lead to a public web address')
    expect(web).not.toHaveBeenCalled()
    // A redirect is followed by hand and checked again; one that leads inside is refused.
    web.mockResolvedValueOnce(answer('', { status: 302, headers: { location: 'https://169.254.169.254/latest' } }))
    crm.safe.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('private'))
    expect(String((await post('https://ok.test/a.png')).structuredContent.error)).toContain('does not lead to a public web address')
    expect(web).toHaveBeenCalledTimes(1)
    // Plain http, and something that is not a link.
    expect(String((await post('http://ok.test/a.png')).structuredContent.error)).toContain('https://')
    expect((await post('not a link')).isError).toBe(true)
    // Not a picture, whatever the link's ending says.
    web.mockResolvedValueOnce(answer('<html><script>alert(1)</script></html>', { headers: { 'content-type': 'image/png' } }))
    expect(String((await post('https://ok.test/b.png')).structuredContent.error)).toContain('does not lead to a picture')
    // Too large, declared or not.
    web.mockResolvedValueOnce(answer(PNG, { headers: { 'content-length': String(MAX_PICTURE_BYTES + 1) } }))
    expect(String((await post('https://ok.test/c.png')).structuredContent.error)).toContain('larger than 15 MB')
    // A link that has expired.
    web.mockResolvedValueOnce(answer('gone', { status: 403 }))
    expect(String((await post('https://ok.test/d.png')).structuredContent.error)).toContain('may have expired')
    expect(crm.create).not.toHaveBeenCalled()
    expect(store.upload).not.toHaveBeenCalled()
  })

  it('does not take somebody else’s library picture as the client’s own: it is fetched and checked like any link', async () => {
    await call('create_post', { accounts: ['acc-fb'], when: WHEN, text: 'x', media: ['https://cdn.omniply.test/stranger/theirs.jpg'] })
    expect(web).toHaveBeenCalledTimes(1)
  })

  it('refuses what a network or a kind of post does not take, before anything is created', async () => {
    const base = { accounts: ['acc-fb'], when: WHEN }
    const said = async (args: Record<string, unknown>) => String((await call('create_post', { ...base, ...args })).structuredContent.error)
    expect(await said({})).toContain('needs a text or a picture')
    expect(await said({ accounts: ['acc-ig'], text: 'x' })).toContain('Instagram needs a picture')
    expect(await said({ accounts: ['acc-li'], text: 'x' })).toContain('has to be reconnected')
    expect(await said({ accounts: ['acc-of-another-practice'], text: 'x' })).toContain('not connected to this practice')
    expect(await said({ accounts: ['acc-gone'], text: 'x' })).toContain('not connected to this practice')
    expect(await said({ accounts: [], text: 'x' })).toContain('Say which accounts')
    expect(await said({ type: 'story', text: 'x', media: ['https://cdn.omniply.test/u2/team.jpg'] })).toContain('A story takes no text')
    expect(await said({ type: 'reel', media: ['https://cdn.omniply.test/u2/team.jpg'] })).toContain('A reel is exactly one video')
    expect(await said({ type: 'advert', text: 'x' })).toContain('must be one of')
    expect(await said({ accounts: ['acc-ig'], text: 'a'.repeat(2201), media: ['https://cdn.omniply.test/u2/team.jpg'] })).toContain('Instagram takes at most 2200')
    expect(await said({ text: 'x', media: Array(11).fill('https://cdn.omniply.test/u2/team.jpg') })).toContain('at most 10')
    expect(await said({ text: 'x', when: 'tomorrow at nine' })).toContain('with its offset')
    expect(await said({ text: 'x', when: '2027-01-14T09:30:00' })).toContain('with its offset')
    expect(await said({ text: 'x', when: new Date(Date.now() + 30_000).toISOString() })).toContain('a few minutes ahead')
    expect(await said({ text: 'x', when: '2020-01-01T10:00:00Z' })).toContain('a few minutes ahead')
    expect(crm.create).not.toHaveBeenCalled()
  })

  it('passes on what the planner says about a post it does not take, without the vendor’s name', async () => {
    crm.create.mockRejectedValue(new Error('GHL: media type not supported for HighLevel social planner'))
    const out = await call('create_post', { accounts: ['acc-fb'], when: WHEN, text: 'x' })
    expect(out.isError).toBe(true)
    expect(String(out.structuredContent.error)).toContain('The planner did not take this post')
    expect(String(out.structuredContent.error).match(VENDOR_NAMES)).toBeNull()
    crm.create.mockRejectedValue(new Error('Invalid Private Integration token'))
    expect(String((await call('create_post', { accounts: ['acc-fb'], when: WHEN, text: 'x' })).structuredContent.error)).toContain('Please contact support')
  })
})
