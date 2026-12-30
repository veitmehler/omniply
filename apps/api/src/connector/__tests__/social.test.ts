import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// The social tools of the client AI connector (plan phase 3; Veit's rulings of 2026-12-29). The CRM, our file
// storage and the web are stand-ins: what is tested is what the connector does around them. A new post goes into
// the planner only, never into our own table of posts; pictures are the client's own (their library, the CRM's
// storage, or a link from the chat that is fetched, checked and copied); a link from an assistant is treated as
// hostile.
const store = vi.hoisted(() => ({ upload: vi.fn() }))
vi.mock('@omniply/shared', async () => ({ prisma: (await import('./memdb')).mem.prisma, brandSettingsForUser: vi.fn(async () => null), ghlSettingsForUser: vi.fn(async () => null), uploadImageToStorage: (...a: unknown[]) => store.upload(...a) }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
const crm = vi.hoisted(() => ({ creds: vi.fn(), accounts: vi.fn(), files: vi.fn(), create: vi.fn(), safe: vi.fn(), upload: vi.fn(), planner: vi.fn(), one: vi.fn(), replace: vi.fn() }))
vi.mock('../../lib/ghl/settings', () => ({ getGhlCredentials: (...a: unknown[]) => crm.creds(...a), getNewsletterEmailConfig: vi.fn(async () => null) }))
vi.mock('../../lib/ghl/client', async (orig) => ({
  ...(await orig<typeof import('../../lib/ghl/client')>()),
  listGhlAccounts: (...a: unknown[]) => crm.accounts(...a),
  listGhlMediaFiles: (...a: unknown[]) => crm.files(...a),
  createGhlPost: (...a: unknown[]) => crm.create(...a),
  uploadGhlMediaFile: (...a: unknown[]) => crm.upload(...a),
  listGhlPlannerPosts: (...a: unknown[]) => crm.planner(...a),
  getGhlPlannerPost: (...a: unknown[]) => crm.one(...a),
  replaceGhlPlannerPost: (...a: unknown[]) => crm.replace(...a),
}))
vi.mock('../../lib/ssrf', () => ({ assertSafePublicUrl: (...a: unknown[]) => crm.safe(...a), SsrfError: class extends Error {} }))
vi.mock('../../mcp/core', () => ({ availability: vi.fn(), looksLikePhone: () => true }))
const boss = vi.hoisted(() => ({ send: vi.fn(), getJobById: vi.fn() }))
vi.mock('../../queues', () => ({ QUEUES: { CONNECTOR_VIDEO_POST: 'connector-video-post' }, getBoss: async () => boss }))

import { mem } from './memdb'
import { answerMcp } from '../protocol'
import { TOOLS, describeTool, toolsFor } from '../tools'
import { SCOPES } from '../scopes'
import { VENDOR_NAMES } from '../messages'
import { CRM_NOT_CONNECTED } from '../crm-conversations'
import { MAX_PICTURE_BYTES, sniffVideoMime } from '../picture-intake'
import { runVideoPost, type VideoPostJob } from '../video-post'
import type { Caller } from '../store'
import { ownAccountId } from '../crm-social'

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
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42', 'latin1'), Buffer.alloc(64, 2)])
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
  let n = 0
  crm.create.mockImplementation(async () => ({ ghlPostId: `post${++n}` }))
  crm.upload.mockResolvedValue({ fileId: 'f1', url: 'https://files.crm.test/loc1/media/from-assistant.mp4' })
  crm.planner.mockResolvedValue({ posts: [], total: 0 })
  boss.send.mockResolvedValue('0b0f3a2c-9d1e-4f5a-8b7c-8d9e0a1b2c3d')
  crm.safe.mockResolvedValue(undefined)
  store.upload.mockResolvedValue({ url: 'https://cdn.omniply.test/u1/copy.png', path: 'u1/copy.png' })
  web.mockResolvedValue(answer(PNG))
})
afterEach(() => vi.unstubAllGlobals())

describe('the social tools a connection is shown', () => {
  it('are four reads and three changes that reach the public, and only with the social permission', () => {
    const shown = (toolsFor(['social']).map(describeTool) as Array<{ name: string; annotations: { readOnlyHint: boolean; openWorldHint: boolean } }>).filter((t) => t.name !== 'whoami')
    expect(shown.map((t) => [t.name, t.annotations.readOnlyHint, t.annotations.openWorldHint])).toEqual([['list_social_accounts', true, false], ['list_my_pictures', true, false], ['list_scheduled_posts', true, false], ['check_video_post', true, false], ['create_post', false, true], ['move_post', false, true], ['edit_post_caption', false, true]])
    expect(toolsFor(['content:read', 'content:write', 'conversations', 'calendars']).some((t) => t.scope === 'social')).toBe(false)
    expect(JSON.stringify(TOOLS.map(describeTool)).match(VENDOR_NAMES)).toBeNull()
    // Nothing here holds a post back, deletes one or generates a picture.
    expect(TOOLS.map((t) => t.name).join(' ')).not.toMatch(/hold|delete|generate/)
  })
})

describe('connected networks', () => {
  it('lists them in the client’s words, marks the one to reconnect, and leaves out removed ones', async () => {
    const out = (await call('list_social_accounts', {})).structuredContent as { accounts: Array<Record<string, unknown>>; reconnect?: string }
    expect(out.accounts).toEqual([{ id: ownAccountId('acc-fb'), network: 'Facebook', name: 'Clinic One', kind: 'page' }, { id: ownAccountId('acc-ig'), network: 'Instagram', name: 'clinic.one', kind: 'account' }, { id: ownAccountId('acc-li'), network: 'LinkedIn', name: 'Clinic One', kind: 'page', needsReconnecting: true }])
    expect(out.reconnect).toContain('reconnected')
    crm.creds.mockResolvedValue(null)
    expect((await call('list_social_accounts', {})).structuredContent).toEqual({ error: CRM_NOT_CONNECTED })
  })

  it('hands out ids of our own: the planner’s id, which carries the CRM’s code for the account, never leaves', async () => {
    // The shape the planner really uses: the same account code at the front of every id (Veit's test, 2026-12-30).
    crm.accounts.mockResolvedValue([{ ...FB, id: 'LOCATIONCODE123456789_aaa_111_page' }, { ...IG, id: 'LOCATIONCODE123456789_bbb_222_profile' }])
    const out = (await call('list_social_accounts', {})).structuredContent as { accounts: Array<{ id: string }> }
    expect(JSON.stringify(out)).not.toContain('LOCATIONCODE')
    expect(out.accounts.map((a) => a.id)).toEqual([ownAccountId('LOCATIONCODE123456789_aaa_111_page'), ownAccountId('LOCATIONCODE123456789_bbb_222_profile')])
    expect(out.accounts.every((a) => /^acct_[A-Za-z0-9_-]{16}$/.test(a.id))).toBe(true)
    expect(new Set(out.accounts.map((a) => a.id)).size).toBe(2)
    // The same id every time, and create_post takes it.
    expect(((await call('list_social_accounts', {})).structuredContent as { accounts: Array<{ id: string }> }).accounts[0].id).toBe(out.accounts[0].id)
    const made = await call('create_post', { accounts: [out.accounts[0].id], when: WHEN, text: 'Hello' })
    expect(made.structuredContent).toMatchObject({ created: true })
    expect(crm.create.mock.calls.at(-1)?.[0]).toMatchObject({ accountIds: ['LOCATIONCODE123456789_aaa_111_page'] })
    // An id that is neither ours nor the planner's is refused.
    expect(JSON.stringify((await call('create_post', { accounts: ['acct_notOneOfOurs000'], when: WHEN, text: 'Hello' })).structuredContent)).toContain('not connected')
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
    expect((out as unknown as { howMany: string }).howMany).toBe('2 in your Omniply library, all shown. 2 from the media storage of your Omniply CRM shown.')
  })

  it('says how many there are when it shows only the newest, and that a place is empty', async () => {
    crm.files.mockResolvedValue([])
    const out = (await call('list_my_pictures', { limit: 1 })).structuredContent as { pictures: unknown[]; howMany: string }
    expect(out.pictures).toHaveLength(1)
    expect(out.howMany).toBe('2 in your Omniply library, the newest 1 shown. Pass a higher limit (at most 40) or search to see others. The media storage of your Omniply CRM holds no files.')
    const none = (await call('list_my_pictures', { search: 'zebra' })).structuredContent as { pictures: unknown[]; howMany: string }
    expect(none.howMany).toBe('0 in your Omniply library that match, all shown. The media storage of your Omniply CRM holds no files that match.')
  })

  it('still shows the library when the CRM’s storage cannot be read', async () => {
    crm.files.mockRejectedValue(new Error('500'))
    const out = (await call('list_my_pictures', {})).structuredContent as { pictures: unknown[]; note: string }
    expect(out.pictures).toHaveLength(2)
    expect(out.note).toContain('could not be read')
  })
})

describe('creating a post', () => {
  it('schedules a planner post per chosen account, as the planner stores them, and writes nothing into our own table of posts', async () => {
    const out = await call('create_post', { accounts: ['acc-fb', 'acc-ig'], when: WHEN, text: 'We are open on Saturday.', media: ['https://cdn.omniply.test/u2/team.jpg'] })
    expect(out.isError).toBe(false)
    expect(crm.create).toHaveBeenCalledTimes(2)
    const same = { apiKey: 'key1', locationId: 'loc1', userId: 'gu1', summary: 'We are open on Saturday.', type: 'post', media: [{ url: 'https://cdn.omniply.test/u2/team.jpg', type: 'image/jpeg' }], status: 'scheduled', scheduleDate: WHEN }
    expect(crm.create).toHaveBeenNthCalledWith(1, { ...same, accountIds: ['acc-fb'] })
    expect(crm.create).toHaveBeenNthCalledWith(2, { ...same, accountIds: ['acc-ig'] })
    expect(out.structuredContent).toMatchObject({ created: true, posts: [{ id: 'post1', network: 'Facebook' }, { id: 'post2', network: 'Instagram' }], networks: 'Facebook, Instagram', kind: 'post', attached: 1 })
    expect(mem.tables.post).toHaveLength(0)
    // A picture of the client's own library is used where it is: nothing is fetched or copied.
    expect(web).not.toHaveBeenCalled()
    expect(store.upload).not.toHaveBeenCalled()
    expect(mem.tables.connectorAction[0]).toMatchObject({ tool: 'create_post', kind: 'change', ok: true, targetKind: 'post', targetId: 'post1,post2' })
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
  })

  it('takes a video made in the chat as a ticket: the link is looked at, the work is queued, and nothing is created yet', async () => {
    web.mockResolvedValueOnce(answer(MP4))
    const out = await call('create_post', { accounts: ['acc-fb', 'acc-ig'], when: WHEN, type: 'reel', text: 'Our new room', media: ['https://export.design.test/abc/clip.mp4?sig=1'] })
    expect(out.isError).toBe(false)
    expect(out.structuredContent).toMatchObject({ accepted: true, ticket: '0b0f3a2c-9d1e-4f5a-8b7c-8d9e0a1b2c3d', networks: 'Facebook, Instagram', kind: 'reel' })
    expect(String(out.structuredContent.note)).toContain('NOT in the planner yet')
    expect(crm.safe).toHaveBeenCalledWith('https://export.design.test/abc/clip.mp4?sig=1')
    const [queue, job, options] = boss.send.mock.calls[0] as [string, VideoPostJob, { singletonKey: string; retryLimit: number }]
    expect(queue).toBe('connector-video-post')
    expect(job).toMatchObject({ caller: { connectionId: 'con1', userId: 'u1', accountId: 'acc1' }, link: 'https://export.design.test/abc/clip.mp4?sig=1', accounts: [{ id: 'acc-fb', network: 'Facebook' }, { id: 'acc-ig', network: 'Instagram' }], text: 'Our new room', type: 'reel', at: WHEN })
    expect(options).toMatchObject({ retryLimit: 0 })
    expect(crm.upload).not.toHaveBeenCalled()
    expect(crm.create).not.toHaveBeenCalled()
    // The same request again is not started twice.
    boss.send.mockResolvedValueOnce(null)
    web.mockResolvedValueOnce(answer(MP4))
    const again = await call('create_post', { accounts: ['acc-fb', 'acc-ig'], when: WHEN, type: 'reel', text: 'Our new room', media: ['https://export.design.test/abc/clip.mp4?sig=1'] })
    expect(String(again.structuredContent.note)).toContain('already being fetched')
  })

  it('refuses a wrong video link while the account holder is still in the conversation, and a time too close', async () => {
    web.mockResolvedValueOnce(answer('<html>not a video</html>'))
    const bad = await call('create_post', { accounts: ['acc-fb'], when: WHEN, type: 'reel', media: ['https://elsewhere.test/loc1/media/other.mp4'] })
    expect(String(bad.structuredContent.error)).toContain('does not lead to a video')
    const soon = await call('create_post', { accounts: ['acc-fb'], when: new Date(Date.now() + 5 * 60_000).toISOString(), type: 'reel', media: ['https://export.design.test/abc/clip.mp4'] })
    expect(String(soon.structuredContent.error)).toContain('at least 15 minutes ahead')
    expect(boss.send).not.toHaveBeenCalled()
  })

  it('the background job fetches the video into the CRM’s media storage, plans a post per account and writes the record', async () => {
    const job: VideoPostJob = { caller: { connectionId: 'con1', userId: 'u1', accountId: 'acc1', clientName: 'Chat Tool' }, link: 'https://export.design.test/abc/clip.mp4?sig=1', accounts: [{ id: 'acc-fb', network: 'Facebook' }, { id: 'acc-ig', network: 'Instagram' }], text: 'Our new room', type: 'reel', at: WHEN, when: 'Friday, January 1 at 9:00 AM' }
    web.mockResolvedValueOnce(answer(MP4))
    const out = await runVideoPost(job)
    expect(out).toEqual({ ok: true, posts: [{ id: 'post1', network: 'Facebook' }, { id: 'post2', network: 'Instagram' }] })
    const [key, blob, name] = crm.upload.mock.calls[0] as [string, Blob, string]
    expect(key).toBe('key1')
    expect(blob.size).toBe(MP4.length)
    expect(blob.type).toBe('video/mp4')
    expect(name).toMatch(/^from-assistant-\d+\.mp4$/)
    // The planner is given the CRM's own copy, never the link from the chat.
    expect(crm.create).toHaveBeenNthCalledWith(1, expect.objectContaining({ accountIds: ['acc-fb'], type: 'reel', summary: 'Our new room', scheduleDate: WHEN, media: [{ url: 'https://files.crm.test/loc1/media/from-assistant.mp4', type: 'video/mp4' }] }))
    expect(mem.tables.connectorAction.at(-1)).toMatchObject({ tool: 'create_post', kind: 'change', ok: true, targetId: 'post1,post2', summary: 'Created a reel with a video for Friday, January 1 at 9:00 AM on Facebook, Instagram' })
    // A video that is ready only after the time asked for goes out as soon as the planner allows, and says so.
    web.mockResolvedValueOnce(answer(MP4))
    const late = await runVideoPost({ ...job, at: new Date(Date.now() - 60_000).toISOString() })
    expect(late.ok).toBe(true)
    expect(Date.parse(late.goesOutAt!)).toBeGreaterThan(Date.now())
    // A link that is no video after all: nothing is uploaded or planned, and the record says why.
    crm.upload.mockClear(); crm.create.mockClear()
    web.mockResolvedValueOnce(answer('<html>gone</html>'))
    const bad = await runVideoPost(job)
    expect(bad).toMatchObject({ ok: false, posts: [] })
    expect(bad.error).toContain('does not lead to a video')
    expect(crm.upload).not.toHaveBeenCalled()
    expect(crm.create).not.toHaveBeenCalled()
    expect(mem.tables.connectorAction.at(-1)).toMatchObject({ tool: 'create_post', ok: false })
  })

  it('says what became of a ticket, and knows only this practice’s tickets', async () => {
    const T = '0b0f3a2c-9d1e-4f5a-8b7c-8d9e0a1b2c3d'
    const data = { caller: { accountId: 'acc1' }, when: 'Friday, January 1 at 9:00 AM' }
    boss.getJobById.mockResolvedValueOnce({ state: 'active', data })
    expect((await call('check_video_post', { ticket: T })).structuredContent).toMatchObject({ state: 'the video is still being fetched' })
    boss.getJobById.mockResolvedValueOnce({ state: 'completed', data, output: { ok: true, posts: [{ id: 'post1', network: 'Facebook' }] } })
    expect((await call('check_video_post', { ticket: T })).structuredContent).toMatchObject({ state: 'in the planner', posts: [{ id: 'post1', network: 'Facebook' }], when: 'Friday, January 1 at 9:00 AM' })
    boss.getJobById.mockResolvedValueOnce({ state: 'completed', data, output: { ok: false, posts: [], error: 'That video is larger than 500 MB.' } })
    expect(String((await call('check_video_post', { ticket: T })).structuredContent.error)).toContain('larger than 500 MB')
    boss.getJobById.mockResolvedValueOnce({ state: 'failed', data })
    expect(String((await call('check_video_post', { ticket: T })).structuredContent.error)).toContain('could not be fetched and stored in time')
    boss.getJobById.mockResolvedValueOnce({ state: 'completed', data: { caller: { accountId: 'another-practice' } }, output: { ok: true, posts: [] } })
    expect(String((await call('check_video_post', { ticket: T })).structuredContent.error)).toContain('no such ticket')
    expect(String((await call('check_video_post', { ticket: 'not-a-ticket' })).structuredContent.error)).toContain('no such ticket')
  })

  it('knows a video by its first bytes, whatever the link says', () => {
    expect(sniffVideoMime(MP4)).toEqual({ mimeType: 'video/mp4', ext: 'mp4' })
    expect(sniffVideoMime(Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypqt  ', 'latin1'), Buffer.alloc(8)]))).toEqual({ mimeType: 'video/quicktime', ext: 'mov' })
    expect(sniffVideoMime(Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(12)]))).toEqual({ mimeType: 'video/webm', ext: 'webm' })
    expect(sniffVideoMime(PNG)).toBeNull()
    expect(sniffVideoMime(Buffer.from('<html>'))).toBeNull()
  })

  it('says exactly which post is in the planner when a later account fails, so that nothing is created twice', async () => {
    crm.create.mockResolvedValueOnce({ ghlPostId: 'postA' }).mockRejectedValueOnce(new Error('caption too long for this network'))
    const out = await call('create_post', { accounts: ['acc-fb', 'acc-ig'], when: WHEN, text: 'x', media: ['https://cdn.omniply.test/u2/team.jpg'] })
    expect(out.isError).toBe(true)
    expect(String(out.structuredContent.error)).toContain('did not take the post for Instagram')
    expect(String(out.structuredContent.error)).toContain('The post for Facebook IS in the planner')
    expect(out.structuredContent.created).toEqual([{ id: 'postA', network: 'Facebook' }])
    expect(mem.tables.connectorAction[0]).toMatchObject({ tool: 'create_post', targetId: 'postA' })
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
    expect(String(out.structuredContent.error)).toContain('The planner did not take the post for Facebook')
    expect(String(out.structuredContent.error).match(VENDOR_NAMES)).toBeNull()
    crm.create.mockRejectedValue(new Error('Invalid Private Integration token'))
    expect(String((await call('create_post', { accounts: ['acc-fb'], when: WHEN, text: 'x' })).structuredContent.error)).toContain('Please contact support')
  })
})

describe('a file of the CRM’s media storage, whose real address names the vendor', () => {
  const REAL = 'https://files.leadconnectorhq.com/file/6b350b26c2705b5540b99a03/front-desk.jpg'
  beforeEach(() => {
    process.env.CONNECTOR_HOST = 'mcp.omniply.test'
    process.env.EMBED_JWT_SECRET = 'a-secret-of-the-test-server'
    crm.files.mockResolvedValue([{ name: 'front-desk.jpg', url: REAL, contentType: 'image/jpeg' }])
  })
  afterEach(() => {
    delete process.env.CONNECTOR_HOST
    delete process.env.EMBED_JWT_SECRET
  })

  it('is listed under our own address, and a post made with that address carries the real file', async () => {
    const out = (await call('list_my_pictures', {})).structuredContent as { pictures: Array<{ url: string; from: string }> }
    const listed = out.pictures.find((p) => p.from === 'media storage of your Omniply CRM')!
    expect(listed.url.startsWith('https://mcp.omniply.test/files/')).toBe(true)
    expect(listed.url.endsWith('/front-desk.jpg')).toBe(true)
    expect(JSON.stringify(out).match(VENDOR_NAMES)).toBeNull()
    const made = await call('create_post', { accounts: ['acc-fb'], when: WHEN, text: 'Our front desk.', media: [listed.url] })
    expect(made.isError).toBe(false)
    expect(crm.create).toHaveBeenCalledWith(expect.objectContaining({ media: [{ url: REAL, type: 'image/jpeg' }] }))
    // Used where it is: nothing is fetched or copied.
    expect(web).not.toHaveBeenCalled()
    expect(store.upload).not.toHaveBeenCalled()
  })

  it('finds a file whose name is not the last part of its address: the storage searches by name', async () => {
    // As the demo's storage holds Veit's upload "Essiac Tea.jpg": the address ends in "essiac-tea.jpg", and a
    // search for "essiac-tea" finds nothing. The post was refused as "no longer in the storage" (2026-12-30).
    const TEA = 'https://files.leadconnectorhq.com/file/6b352604b508437894def75e/essiac-tea.jpg'
    const stored = [{ name: 'Essiac Tea.jpg', url: TEA, contentType: 'image/jpeg' }]
    crm.files.mockImplementation(async (_k: string, _l: string, opts: { query?: string } = {}) => (opts.query ? stored.filter((f) => f.name.toLowerCase().includes(opts.query!.toLowerCase())) : stored))
    const out = (await call('list_my_pictures', {})).structuredContent as { pictures: Array<{ url: string; from: string }> }
    const listed = out.pictures.find((p) => p.from === 'media storage of your Omniply CRM')!
    const made = await call('create_post', { accounts: ['acc-fb'], when: WHEN, text: 'Tea.', media: [listed.url] })
    expect(made.isError).toBe(false)
    expect(crm.create).toHaveBeenCalledWith(expect.objectContaining({ media: [{ url: TEA, type: 'image/jpeg' }] }))
    // And a video of the storage is used where it is, as a post made at once: no ticket, nothing fetched.
    const VIDEO = 'https://files.leadconnectorhq.com/file/6b352623a13ce70ecddef81a/off-seaon-on-court-warm-up.mp4'
    stored.push({ name: 'Off-Seaon - On-Court Warm Up.mp4', url: VIDEO, contentType: 'video/mp4' })
    const pics = (await call('list_my_pictures', {})).structuredContent as { pictures: Array<{ url: string; kind?: string }> }
    const video = pics.pictures.find((p) => p.kind === 'video')!
    const reel = await call('create_post', { accounts: ['acc-fb'], when: WHEN, text: 'Warm up.', type: 'reel', media: [video.url] })
    expect(reel.isError).toBe(false)
    expect(crm.create).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'reel', media: [{ url: VIDEO, type: 'video/mp4' }] }))
    expect(boss.send).not.toHaveBeenCalled()
    expect(web).not.toHaveBeenCalled()
  })

  it('refuses an address of ours that we did not sign, or whose file is gone from the storage', async () => {
    const out = (await call('list_my_pictures', {})).structuredContent as { pictures: Array<{ url: string; from: string }> }
    const good = out.pictures.find((p) => p.from === 'media storage of your Omniply CRM')!.url
    const token = good.split('/files/')[1].split('/')[0]
    const forged = good.replace(token, token.slice(0, -2) + (token.endsWith('AA') ? 'BB' : 'AA'))
    const bad = await call('create_post', { accounts: ['acc-fb'], when: WHEN, text: 'x', media: [forged] })
    expect(String(bad.structuredContent.error)).toContain('not one of the files in the media storage')
    crm.files.mockResolvedValue([])
    const gone = await call('create_post', { accounts: ['acc-fb'], when: WHEN, text: 'x', media: [good] })
    expect(gone.isError).toBe(true)
    expect(crm.create).not.toHaveBeenCalled()
    expect(JSON.stringify([bad.structuredContent, gone.structuredContent]).match(VENDOR_NAMES)).toBeNull()
  })
})

describe('the planner’s posts', () => {
  const AT = new Date(Date.now() + 2 * 86_400_000).toISOString()
  const PAST = new Date(Date.now() - 2 * 86_400_000).toISOString()
  beforeEach(() => {
    mem.tables.post.push({ id: 'p1', userId: 'u2', ghlPostId: 'plan-ours', status: 'scheduled' }, { id: 'p2', userId: 'stranger', ghlPostId: 'plan-hand', status: 'scheduled' })
    crm.planner.mockResolvedValue({
      total: 3,
      posts: [
        { id: 'plan-hand', platform: 'instagram', accountId: 'acc-ig', status: 'scheduled', type: 'reel', summary: 'Behind the scenes', media: [{ url: 'https://files.crm.test/loc1/media/tour.mp4', type: 'video/mp4' }], at: AT, error: null },
        { id: 'plan-ours', platform: 'facebook', accountId: 'acc-fb', status: 'scheduled', type: 'post', summary: 'x'.repeat(500), media: [{ url: 'https://cdn.omniply.test/a.png', type: 'image/png' }, { url: 'https://cdn.omniply.test/b.png', type: 'image/png' }], at: new Date(Date.now() + 86_400_000).toISOString(), error: null },
        { id: 'plan-old', platform: 'linkedin', accountId: 'acc-li', status: 'failed', type: 'post', summary: 'Last week', media: [], at: PAST, error: 'GHL could not reach LinkedIn' },
      ],
    })
  })

  it('lists every post of the period in order, the ones we wrote and the ones made by hand, in the client’s words', async () => {
    const out = (await call('list_scheduled_posts', {})).structuredContent as { posts: Array<Record<string, unknown>>; timezone: string }
    expect(out.timezone).toBe('America/New_York')
    expect(out.posts.map((p) => [p.id, p.network, p.kind, p.attached, p.state, p.madeBy, p.stillToGoOut])).toEqual([
      ['plan-old', 'LinkedIn', 'post', 'nothing', 'failed', 'made in the planner', false],
      ['plan-ours', 'Facebook', 'post', '2 pictures', 'planned', 'Omniply', true],
      ['plan-hand', 'Instagram', 'reel', '1 video', 'planned', 'made in the planner', true],
    ])
    // The text is shown whole, so that it can be read before it is changed.
    expect(String(out.posts[1].text)).toHaveLength(500)
    expect(out.posts[1].textCut).toBeUndefined()
    expect(out.posts[2].account).toBe('clinic.one')
    // A failed post says why, without the vendor's name. Another practice's row with the same planner id does not make a post "ours".
    expect(String(out.posts[0].problem)).toContain('could not reach LinkedIn')
    expect(JSON.stringify(out).match(VENDOR_NAMES)).toBeNull()
    const [, , period] = crm.planner.mock.calls[0] as [string, string, { from: Date; to: Date }]
    expect(Math.round((period.to.getTime() - period.from.getTime()) / 86_400_000)).toBe(14)
  })

  it('names the network of a planned post by its account: the planner itself says "google" until the post is out', async () => {
    // As the demo's planner returned the test posts of 2026-12-29: planned for a Facebook page and an Instagram
    // account, both with platform "google" and no accountId of their own (only accountIds, which the reader maps).
    const SOON = new Date(Date.now() + 2 * 86_400_000).toISOString()
    crm.planner.mockResolvedValue({
      total: 3,
      posts: [
        { id: 'planned-fb', platform: 'google', accountId: 'acc-fb', status: 'scheduled', type: 'post', summary: 'For Facebook', media: [], at: SOON, error: null },
        { id: 'planned-ig', platform: 'google', accountId: 'acc-ig', status: 'scheduled', type: 'post', summary: '', media: [], at: SOON, error: null },
        { id: 'planned-unknown', platform: 'google', accountId: 'acc-nobody', status: 'scheduled', type: 'post', summary: 'Whose?', media: [], at: SOON, error: null },
      ],
    })
    const out = (await call('list_scheduled_posts', {})).structuredContent as { posts: Array<Record<string, unknown>> }
    expect(Object.fromEntries(out.posts.map((p) => [p.id, p.network]))).toEqual({ 'planned-fb': 'Facebook', 'planned-ig': 'Instagram', 'planned-unknown': 'Unknown network' })
    expect(JSON.stringify(out)).not.toContain('Google Business Profile')
  })

  it('says which posts were made through this connection, every one of a post for several accounts, and cuts only a very long text', async () => {
    const SOON = new Date(Date.now() + 2 * 86_400_000).toISOString()
    crm.planner.mockResolvedValue({
      total: 3,
      posts: [
        { id: 'viaA', platform: 'google', accountId: 'acc-fb', status: 'scheduled', type: 'post', summary: 'y'.repeat(3500), media: [], at: SOON, error: null },
        { id: 'viaB', platform: 'google', accountId: 'acc-ig', status: 'scheduled', type: 'post', summary: 'Same post', media: [], at: SOON, error: null },
        { id: 'byHand', platform: 'google', accountId: 'acc-fb', status: 'scheduled', type: 'post', summary: 'By hand', media: [], at: SOON, error: null },
      ],
    })
    mem.tables.connectorAction.push(
      { id: 'a1', accountId: 'acc1', tool: 'create_post', kind: 'change', ok: true, targetKind: 'post', targetId: 'viaA,viaB', at: new Date() },
      // A post that was only moved through a connection is still one made by hand; another practice's record does not count.
      { id: 'a2', accountId: 'acc1', tool: 'move_post', kind: 'change', ok: true, targetKind: 'post', targetId: 'byHand', at: new Date() },
      { id: 'a3', accountId: 'acc2', tool: 'create_post', kind: 'change', ok: true, targetKind: 'post', targetId: 'byHand', at: new Date() },
    )
    const out = (await call('list_scheduled_posts', {})).structuredContent as { posts: Array<Record<string, unknown>> }
    expect(Object.fromEntries(out.posts.map((p) => [p.id, p.madeBy]))).toEqual({ viaA: 'made through this connection', viaB: 'made through this connection', byHand: 'made in the planner' })
    const long = out.posts.find((p) => p.id === 'viaA')!
    expect(String(long.text)).toHaveLength(3001)
    expect(long.textCut).toBe('The text is 3500 characters long; the first 3000 are shown.')
  })

  it('takes a period of at most 62 days, in dates it can read, and says when the planner holds more than it shows', async () => {
    expect((await call('list_scheduled_posts', { from: 'next week' })).isError).toBe(true)
    expect(String((await call('list_scheduled_posts', { from: '2027-01-01', to: '2027-06-01' })).structuredContent.error)).toContain('62 days')
    expect((await call('list_scheduled_posts', { from: '2027-02-01', to: '2027-01-01' })).isError).toBe(true)
    crm.planner.mockResolvedValue({ total: 240, posts: [] })
    expect(String((await call('list_scheduled_posts', { from: '2027-01-01', to: '2027-02-01' })).structuredContent.note)).toContain('holds 240 posts')
    crm.planner.mockRejectedValue(new Error('The token is not authorized for this scope.'))
    expect(String((await call('list_scheduled_posts', {})).structuredContent.error)).toContain('Please contact support')
  })
})

describe('changing a post that has not gone out', () => {
  const ID = '6b0f3a2c9d1e4f5a6b7c8d9e'
  const AT = new Date(Date.now() + 5 * 86_400_000).toISOString()
  const NEW = new Date(Date.now() + 9 * 86_400_000).toISOString()
  const MEDIA = [{ url: 'https://cdn.omniply.test/a.png', type: 'image/png' }, { url: 'https://cdn.omniply.test/b.png', type: 'image/png' }]
  // A post as the planner returns it, with its own bookkeeping in the settings fields.
  const POST = { _id: ID, locationId: 'loc1', platform: 'instagram', accountIds: ['acc-ig'], accountId: 'acc-ig', status: 'scheduled', type: 'post', summary: 'Old text', media: MEDIA, scheduleDate: AT, displayDate: AT, createdBy: 'maker1', deleted: false, tags: [], ogTagsDetails: {}, gmbPostDetails: { shortenedLinks: [] }, instagramPostDetails: {} }
  let now: Record<string, unknown>
  beforeEach(() => {
    now = { ...POST }
    crm.one.mockImplementation(async () => now)
    crm.replace.mockImplementation(async (_k: string, _l: string, _id: string, body: Record<string, unknown>) => void (now = { ...now, summary: body.summary, scheduleDate: body.scheduleDate, displayDate: body.scheduleDate, media: body.media, accountIds: body.accountIds }))
    mem.tables.post.push({ id: 'p1', userId: 'u2', ghlPostId: ID, status: 'scheduled', content: 'Old text', scheduledAt: new Date(AT) }, { id: 'p9', userId: 'stranger', ghlPostId: ID, status: 'scheduled', content: 'theirs', scheduledAt: new Date(AT) })
  })

  it('calls a planned post by its account’s network, and applies that network’s text limit, not Google’s', async () => {
    now = { ...POST, platform: 'google', accountIds: ['acc-fb'], accountId: undefined }
    const moved = await call('move_post', { post_id: ID, new_time: NEW })
    expect(moved.structuredContent).toMatchObject({ moved: true, network: 'Facebook' })
    expect(String(mem.tables.connectorAction.at(-1)?.summary)).toMatch(/^Moved a Facebook post/)
    // 2,000 characters is over Google's 1,500 and fine for Facebook.
    const long = await call('edit_post_caption', { post_id: ID, text: 'x'.repeat(2000) })
    expect(long.isError).toBe(false)
    expect(long.structuredContent).toMatchObject({ changed: true, network: 'Facebook' })
  })

  it('moves a post by sending the whole post back with only the time changed, and our own record follows', async () => {
    const out = await call('move_post', { post_id: ID, new_time: NEW })
    expect(out.isError).toBe(false)
    // Exactly the form the planner was proven to take: accounts, kind, maker, text, media, state, time. Empty settings are not sent.
    expect(crm.replace).toHaveBeenCalledWith('key1', 'loc1', ID, { accountIds: ['acc-ig'], type: 'post', userId: 'maker1', summary: 'Old text', media: MEDIA, status: 'scheduled', scheduleDate: NEW })
    expect(out.structuredContent).toMatchObject({ moved: true, postId: ID, network: 'Instagram' })
    expect((mem.tables.post[0].scheduledAt as Date).toISOString()).toBe(NEW)
    // Another practice's row with the same planner id is not touched.
    expect((mem.tables.post[1].scheduledAt as Date).toISOString()).toBe(AT)
    expect(mem.tables.connectorAction[0]).toMatchObject({ tool: 'move_post', kind: 'change', ok: true, targetKind: 'post', targetId: ID })
  })

  it('changes the text the same way, keeps the old and the new text on record, and our own record follows', async () => {
    const out = await call('edit_post_caption', { post_id: ID, text: '  New text.  ' })
    expect(out.isError).toBe(false)
    expect(crm.replace).toHaveBeenCalledWith('key1', 'loc1', ID, { accountIds: ['acc-ig'], type: 'post', userId: 'maker1', summary: 'New text.', media: MEDIA, status: 'scheduled', scheduleDate: AT })
    expect(mem.tables.post[0].content).toBe('New text.')
    expect(mem.tables.post[1].content).toBe('theirs')
    expect(mem.tables.connectorAction[0]).toMatchObject({ tool: 'edit_post_caption', before: 'Old text', after: 'New text.' })
  })

  it('carries a post’s own settings along, and changes nothing where the planner will not take them', async () => {
    now = { ...POST, followUpComment: 'Link in the first comment', instagramPostDetails: { collaborators: { 'acc-ig': ['partner'] } } }
    await call('move_post', { post_id: ID, new_time: NEW })
    expect(crm.replace.mock.calls[0][3]).toMatchObject({ followUpComment: 'Link in the first comment', instagramPostDetails: { collaborators: { 'acc-ig': ['partner'] } } })
    expect(crm.replace.mock.calls[0][3]).not.toHaveProperty('gmbPostDetails')
    // The planner refuses them: the post is NOT sent again without them, because that could lose the comment.
    crm.replace.mockClear()
    crm.replace.mockRejectedValue(new Error('instagramPostDetails.collaborators must be an object'))
    const out = await call('move_post', { post_id: ID, new_time: NEW })
    expect(String(out.structuredContent.error)).toContain('has settings of its own')
    expect(crm.replace).toHaveBeenCalledTimes(1)
  })

  it('says so when the post does not read back as it was', async () => {
    crm.replace.mockImplementation(async () => void (now = { ...now, media: [MEDIA[0]] }))
    const out = await call('edit_post_caption', { post_id: ID, text: 'New text.' })
    expect(out.isError).toBe(true)
    expect(String(out.structuredContent.error)).toContain('does not read back as expected')
  })

  it('passes on the planner’s refusal of a plain post, without the vendor’s name', async () => {
    crm.replace.mockRejectedValue(new Error('GHL: scheduleDate must be in the future'))
    const out = await call('move_post', { post_id: ID, new_time: NEW })
    expect(String(out.structuredContent.error)).toContain('The planner did not take the change')
    expect(String(out.structuredContent.error).match(VENDOR_NAMES)).toBeNull()
  })

  it('changes nothing for a post that is gone, has gone out, is not there, or belongs elsewhere', async () => {
    const both = async () => [await call('move_post', { post_id: ID, new_time: NEW }), await call('edit_post_caption', { post_id: ID, text: 'New text.' })]
    now = { ...POST, status: 'published' }
    for (const out of await both()) expect(String(out.structuredContent.error)).toContain('has gone out already')
    now = { ...POST, scheduleDate: '2020-01-01T10:00:00Z' }
    for (const out of await both()) expect(String(out.structuredContent.error)).toContain('has gone out already')
    crm.one.mockResolvedValue(null)
    for (const out of await both()) expect(String(out.structuredContent.error)).toContain('no post with this id')
    expect(String((await call('move_post', { post_id: '../other-practice', new_time: NEW })).structuredContent.error)).toContain('no post with this id')
    expect(crm.replace).not.toHaveBeenCalled()
  })

  it('checks the new time and the new text before anything is sent', async () => {
    const move = async (new_time: string) => String((await call('move_post', { post_id: ID, new_time })).structuredContent.error)
    expect(await move('Friday morning')).toContain('with its offset')
    expect(await move('2027-01-14T09:30:00')).toContain('with its offset')
    expect(await move(new Date(Date.now() + 20_000).toISOString())).toContain('a few minutes ahead')
    const text = async (t: unknown) => String((await call('edit_post_caption', { post_id: ID, text: t })).structuredContent.error)
    expect(await text('a'.repeat(2201))).toContain('Instagram takes at most 2200')
    expect(await text('Old text')).toContain('already has exactly this text')
    now = { ...POST, type: 'story' }
    expect(await text('x')).toContain('A story has no text')
    now = { ...POST, media: [] }
    expect(await text('   ')).toContain('needs a text')
    expect(crm.replace).not.toHaveBeenCalled()
  })
})
