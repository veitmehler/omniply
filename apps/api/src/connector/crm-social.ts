/**
 * Client AI connector: the practice's social posts
 * (.plans/client-ai-connector.implementation-plan.md, section 4; phase 3; Veit's rulings of 2026-12-29).
 *
 * Seven tools: the connected networks, the client's own pictures and videos, the planner's posts, creating a
 * post, asking what became of a post with a video, moving a post and changing its text.
 *
 * The rulings they follow:
 *  - WHOSE PICTURES: any picture the client made in a chat (passed as a link), uploaded, or already has in the
 *    media storage of their CRM, and the pictures of the articles we produced for them. Our picture generator is
 *    not offered here.
 *  - WHERE A NEW POST APPEARS: in the planner of the CRM only, like a post made by hand. Nothing is written into
 *    our own table of posts.
 *  - WHICH POSTS: any kind the planner can schedule (post, story, reel; several pictures; a video).
 *  - No "hold back" tool (dropped 2026-12-29).
 *
 *  - A VIDEO made in a chat is taken by its link too: fetched, checked, and put into the media storage of the
 *    practice's CRM ("that flow has to work"). That can take minutes, so it is done by a background job
 *    (video-post.ts): create_post looks at the link, queues the work and hands back a ticket.
 *
 * HOW THE PLANNER STORES POSTS (seen on the demo account, 2026-12-29): one post per network account. So a post
 * for three accounts is created as three planner posts, as our own pipeline does, and the list shows them as three.
 *
 * HOW THE PLANNER EDITS (proven on the demo account with one test post, on Veit's yes, 2026-12-29): an edit that
 * does not carry the post's accounts and media is refused and changes nothing; an edit that sends the whole post
 * back is taken, and keeps the pictures. So moving a post and changing its text read the post, change the one
 * thing, send everything back, and read the post again to see that nothing else moved.
 *
 * WORDING: every sentence an assistant is given here is a draft for Veit's review. Never names the CRM vendor.
 */
import { createHash, createHmac } from 'node:crypto'
import { prisma } from '@omniply/shared'
import type { Caller } from './store'
import type { ConnectorTool, ToolResult } from './tools'
import { CRM_NOT_CONNECTED, isRefusal, withCrm } from './crm-conversations'
import { crmConnectionIsDown, scrubbed } from './messages'
import { looksNeutral, neutralLink, realLinkOf } from './crm-files'
import { memberIds } from './members'
import { PictureRefused, lookAtVideoLink, takeInPicture } from './picture-intake'
import { queueVideoPost, videoPostState } from './video-post'
import { logger } from '../lib/logger'
import { labelForSlot } from '../agent/booking'
import { getGhlCredentials } from '../lib/ghl/settings'
import { createGhlPost, getGhlPlannerPost, listGhlAccounts, listGhlMediaFiles, listGhlPlannerPosts, replaceGhlPlannerPost } from '../lib/ghl/client'
import type { GhlMediaFile } from '../lib/ghl/client'
import type { GhlMediaItem, GhlPostType, GhlSocialAccount } from '../lib/ghl/types'

const refuse = (message: string, more: Record<string, unknown> = {}): ToolResult => ({ structured: { error: message, ...more }, isError: true })

interface Crm {
  apiKey: string
  locationId: string
  crmUserId: string
}
async function socialCrm(caller: Caller): Promise<Crm | ToolResult> {
  const creds = await getGhlCredentials(caller.userId).catch(() => null)
  return creds ? { apiKey: creds.apiKey, locationId: creds.locationId, crmUserId: creds.ghlUserId } : refuse(CRM_NOT_CONNECTED)
}

/** A network in the client's words, and the longest text it takes. */
const NETWORKS: Record<string, { words: string; maxText: number }> = {
  facebook: { words: 'Facebook', maxText: 63_206 },
  instagram: { words: 'Instagram', maxText: 2_200 },
  linkedin: { words: 'LinkedIn', maxText: 3_000 },
  threads: { words: 'Threads', maxText: 500 },
  google: { words: 'Google Business Profile', maxText: 1_500 },
  tiktok: { words: 'TikTok', maxText: 2_200 },
  youtube: { words: 'YouTube', maxText: 5_000 },
  pinterest: { words: 'Pinterest', maxText: 800 },
  bluesky: { words: 'Bluesky', maxText: 300 },
}
const networkOf = (a: GhlSocialAccount): { key: string; words: string; maxText: number } => {
  const key = String(a.platform ?? '').toLowerCase()
  return { key, ...(NETWORKS[key] ?? { words: key ? key[0].toUpperCase() + key.slice(1) : 'Unknown network', maxText: 2_000 }) }
}
/**
 * The network of a planner post. The planner names a post's own network only once the post has gone out: until then
 * it says "google" on every post, whatever account it belongs to (seen on the demo, 2026-12-29: posts planned for a
 * Facebook page and an Instagram account read "Google Business Profile", and the Google text limit was applied to
 * them). So the account the post belongs to is asked first; the post's own word counts only once it is out.
 */
/**
 * The id a client's assistant is given for a social account. The planner's own id carries the CRM's code for the
 * practice's account, the same code in every one of them, and an assistant in Veit's test named the vendor from
 * exactly that (2026-12-30: "the strongest clue"). So what leaves is a short id of our own, drawn from the real one
 * with a key only this server has. It is the same every time, so an id an assistant listed earlier still works.
 */
export function ownAccountId(realId: string): string {
  const secret = process.env.EMBED_JWT_SECRET
  const drawn = secret ? createHmac('sha256', secret).update(`connector-social-account-v1:${realId}`).digest() : createHash('sha256').update(`connector-social-account-v1:${realId}`).digest()
  return `acct_${drawn.toString('base64url').slice(0, 16)}`
}

/** The connected account an assistant means: by our own id, or by the planner's (a chat that listed them before 2026-12-30 holds those). */
function accountMeant<T extends { id: string }>(accounts: T[], given: string): T | undefined {
  return accounts.find((a) => ownAccountId(a.id) === given) ?? accounts.find((a) => a.id === given)
}

function networkOfPost(post: { accountId: string | null; platform: string | null | undefined; status: string | null | undefined }, accounts: GhlSocialAccount[]): { key: string; words: string; maxText: number } {
  const account = post.accountId ? accounts.find((a) => a.id === post.accountId) : undefined
  if (account?.platform) return networkOf(account)
  return networkOf({ id: '', platform: String(post.status ?? '').toLowerCase() === 'published' ? (post.platform ?? undefined) : undefined })
}
type Account = GhlSocialAccount & { deleted?: boolean }
const usable = (a: Account): boolean => !a.deleted && !a.isExpired

const listSocialAccounts: ConnectorTool = {
  name: 'list_social_accounts',
  title: 'List connected social networks',
  description:
    'Lists the social network accounts connected to the planner of the practice’s Omniply CRM: the network, the account’s name, whether it is a page, an account or a personal profile, and whether it has to be reconnected. create_post needs the ids from this list.',
  scope: 'social',
  kind: 'read',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  run: async (caller) => {
    const crm = await socialCrm(caller)
    if (isRefusal(crm)) return crm
    const accounts = await withCrm(() => listGhlAccounts(crm.apiKey, crm.locationId))
    if (isRefusal(accounts)) return accounts
    const shown = (accounts as Account[]).filter((a) => !a.deleted)
    return {
      structured: {
        accounts: shown.map((a) => ({ id: ownAccountId(a.id), network: networkOf(a).words, name: a.name ?? null, kind: a.type === 'page' ? 'page' : a.type === 'profile' ? (networkOf(a).key === 'instagram' ? 'account' : 'personal profile') : a.type ?? null, ...(a.isExpired ? { needsReconnecting: true } : {}) })),
        ...(shown.length ? {} : { note: 'No social network is connected yet. That is done in the social planner of your Omniply CRM.' }),
        ...(shown.some((a) => a.isExpired) ? { reconnect: 'An account marked needsReconnecting cannot be posted to until it is reconnected in the social planner of your Omniply CRM.' } : {}),
      },
    }
  },
}

/** The sources of our own library that count as the client's pictures: what they uploaded, and what we made for their content. */
const NOT_PICTURES = ['carousel_slide', 'quote_card', 'pitch_story', 'social_video', 'diagram']
const isVideo = (url: string, type?: string | null): boolean => /^video\//i.test(type ?? '') || /\.(mp4|mov|webm|m4v)(\?|$)/i.test(url)
const mimeOf = (url: string, type?: string | null): string => {
  if (type && /^(image|video)\/[a-z0-9.+-]+$/i.test(type)) return type.toLowerCase()
  const ext = (new URL(url).pathname.split('.').pop() ?? '').toLowerCase()
  return ({ jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', mp4: 'video/mp4', mov: 'video/mov', webm: 'video/webm', m4v: 'video/mp4' } as Record<string, string>)[ext] ?? 'image/jpeg'
}

const listMyPictures: ConnectorTool = {
  name: 'list_my_pictures',
  title: 'List my pictures',
  description:
    'Lists the practice’s own pictures and videos that can go into a post: what they uploaded to Omniply, the pictures of the articles Omniply produced for them, and the files in the media storage of their Omniply CRM. Newest first. A picture made in this chat (for example with a design tool) does not need to be in this list: pass its https link to create_post.',
  scope: 'social',
  kind: 'read',
  inputSchema: {
    type: 'object',
    properties: { search: { type: 'string', description: 'Words from the picture’s title or file name.' }, limit: { type: 'number', description: 'How many from each place, at most 40. Default 20.' } },
    additionalProperties: false,
  },
  run: async (caller, args) => {
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 40)
    const search = typeof args.search === 'string' && args.search.trim() ? args.search.trim().slice(0, 80) : null
    const members = await memberIds(caller.accountId)
    const rows = await prisma.media.findMany({
      where: { userId: { in: members }, deletedAt: null, source: { notIn: NOT_PICTURES }, ...(search ? { OR: [{ title: { contains: search, mode: 'insensitive' } }, { altText: { contains: search, mode: 'insensitive' } }] } : {}) },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { url: true, title: true, altText: true, source: true, createdAt: true },
    })
    const library = rows.map((m) => ({ url: m.url, title: m.title ?? m.altText ?? null, from: m.source === 'upload' ? 'uploaded to Omniply' : 'made by Omniply for your content', added: m.createdAt.toISOString().slice(0, 10) }))
    const inLibrary = await prisma.media.count({ where: { userId: { in: members }, deletedAt: null, source: { notIn: NOT_PICTURES }, ...(search ? { OR: [{ title: { contains: search, mode: 'insensitive' } }, { altText: { contains: search, mode: 'insensitive' } }] } : {}) } })

    // The CRM's media storage. A failure there does not hide the library.
    let inCrm: Array<Record<string, unknown>> = []
    let crmNote: string | null = null
    const crm = await socialCrm(caller)
    if (isRefusal(crm)) crmNote = 'The media storage of your Omniply CRM could not be read: the CRM is not connected.'
    else {
      try {
        inCrm = (await listGhlMediaFiles(crm.apiKey, crm.locationId, { limit, query: search ?? undefined })).map((f) => ({ url: neutralLink(f.url), title: f.name, from: 'media storage of your Omniply CRM', kind: isVideo(f.url, f.contentType) ? 'video' : 'picture' }))
      } catch (err) {
        logger.warn({ err, accountId: caller.accountId }, '[connector] the media storage could not be read')
        crmNote = 'The media storage of your Omniply CRM could not be read just now.'
      }
    }
    // How many there are, and where there are none: an assistant cannot tell "that is all" from "the newest few".
    const found = search ? ' that match' : ''
    const libraryNote = inLibrary > library.length ? `${inLibrary} in your Omniply library${found}, the newest ${library.length} shown. Pass a higher limit (at most 40) or search to see others.` : `${inLibrary} in your Omniply library${found}, all shown.`
    const storageNote = crmNote ?? (inCrm.length ? `${inCrm.length} from the media storage of your Omniply CRM shown${inCrm.length >= limit ? ', there may be more' : ''}.` : `The media storage of your Omniply CRM holds no files${found}.`)
    return { structured: { pictures: [...library, ...inCrm], howMany: `${libraryNote} ${storageNote}`, ...(crmNote ? { note: crmNote } : {}), use: 'Pass a picture’s url to create_post.' } }
  },
}

/** A post's text is shown whole, so that it can be read before it is changed. Past this it is cut, and said so. */
const MAX_SHOWN_TEXT = 3_000
const STATE_WORDS: Record<string, string> = { scheduled: 'planned', published: 'went out', failed: 'failed', draft: 'draft, not planned', in_review: 'waiting for approval', in_progress: 'going out now', pending: 'going out now', notification_sent: 'reminder sent' }
const DAY = /^\d{4}-\d{2}-\d{2}$/
const MAX_LIST_DAYS = 62

const listScheduledPosts: ConnectorTool = {
  name: 'list_scheduled_posts',
  title: 'List planned posts',
  description:
    'Lists the posts in the social planner of the practice’s Omniply CRM for a period: when each goes out, on which network, what kind it is, its text and how many pictures or videos it carries, and its state. It shows every post: the ones Omniply wrote, the ones made through this connection and the ones made by hand in the planner. The planner holds one post per network account, so a post that goes to three accounts appears three times. Default is today and the next 14 days; at most 62 days. Pass earlier dates to see what went out.',
  scope: 'social',
  kind: 'read',
  inputSchema: {
    type: 'object',
    properties: { from: { type: 'string', description: 'First day, YYYY-MM-DD. Default today.' }, to: { type: 'string', description: 'Last day, YYYY-MM-DD. Default 14 days after "from".' } },
    additionalProperties: false,
  },
  run: async (caller, args) => {
    const crm = await socialCrm(caller)
    if (isRefusal(crm)) return crm
    if (typeof args.from === 'string' && !DAY.test(args.from)) return refuse('"from" must be a date written YYYY-MM-DD.')
    if (typeof args.to === 'string' && !DAY.test(args.to)) return refuse('"to" must be a date written YYYY-MM-DD.')
    const from = typeof args.from === 'string' ? new Date(`${args.from}T00:00:00Z`) : new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z')
    const to = typeof args.to === 'string' ? new Date(`${args.to}T23:59:59Z`) : new Date(from.getTime() + 14 * 86_400_000)
    if (!(to > from)) return refuse('"to" must be after "from".')
    if (to.getTime() - from.getTime() > MAX_LIST_DAYS * 86_400_000) return refuse(`A period of at most ${MAX_LIST_DAYS} days can be listed at once.`)

    const read = await withCrm(async () => {
      const [list, accounts] = await Promise.all([listGhlPlannerPosts(crm.apiKey, crm.locationId, { from, to, limit: 100 }), listGhlAccounts(crm.apiKey, crm.locationId).catch(() => [] as GhlSocialAccount[])])
      return { list, accounts }
    })
    if (isRefusal(read)) return read
    // Which of them Omniply wrote: the ones our own table of posts knows by the planner's id.
    const members = await memberIds(caller.accountId)
    const ours = new Set((await prisma.post.findMany({ where: { userId: { in: members }, ghlPostId: { in: read.list.posts.map((p) => p.id) } }, select: { ghlPostId: true } })).map((p) => p.ghlPostId))
    // And which were made through a connection like this one: our record of the tool calls knows them by the same id.
    // A post for several accounts is several planner posts; the record of that one call holds all their ids.
    const viaConnection = new Set(
      (await prisma.connectorAction.findMany({ where: { accountId: caller.accountId, tool: 'create_post', targetKind: 'post' }, orderBy: { at: 'desc' }, take: 1000, select: { targetId: true } }).catch(() => [] as Array<{ targetId: string | null }>)).flatMap((a) => String(a.targetId ?? '').split(',')).filter(Boolean),
    )
    const owner = await prisma.account.findUnique({ where: { id: caller.accountId }, select: { ownerUserId: true } })
    const settings = await prisma.settings.findUnique({ where: { userId: owner?.ownerUserId ?? caller.userId }, select: { socialTimezone: true } }).catch(() => null)
    const now = Date.now()
    const posts = read.list.posts
      .sort((a, b) => Date.parse(a.at ?? '') - Date.parse(b.at ?? ''))
      .map((p) => {
        const account = read.accounts.find((a) => a.id === p.accountId)
        const videos = p.media.filter((m) => isVideo(m.url, m.type)).length
        return {
          id: p.id,
          when: p.at ? labelForSlot(p.at, settings?.socialTimezone ?? null) : null,
          at: p.at,
          network: networkOfPost(p, read.accounts).words,
          ...(account?.name ? { account: account.name } : {}),
          kind: p.type ?? 'post',
          text: p.summary.length > MAX_SHOWN_TEXT ? `${p.summary.slice(0, MAX_SHOWN_TEXT)}…` : p.summary,
          ...(p.summary.length > MAX_SHOWN_TEXT ? { textCut: `The text is ${p.summary.length} characters long; the first ${MAX_SHOWN_TEXT} are shown.` } : {}),
          attached: videos ? `${videos} video` : p.media.length ? `${p.media.length} picture${p.media.length === 1 ? '' : 's'}` : 'nothing',
          state: STATE_WORDS[String(p.status ?? '').toLowerCase()] ?? p.status ?? 'unknown',
          ...(p.status === 'failed' && p.error ? { problem: scrubbed(p.error).slice(0, 200) } : {}),
          madeBy: ours.has(p.id) ? 'Omniply' : viaConnection.has(p.id) ? 'made through this connection' : 'made in the planner',
          stillToGoOut: p.status === 'scheduled' && !!p.at && Date.parse(p.at) > now,
        }
      })
    return {
      structured: {
        timezone: settings?.socialTimezone ?? null,
        posts,
        ...(read.list.total > read.list.posts.length ? { note: `The planner holds ${read.list.total} posts in this period; the first ${read.list.posts.length} are shown. Ask for a shorter period to see the rest.` } : {}),
      },
    }
  },
}

const MAX_MEDIA = 10
const MIN_LEAD_MS = 2 * 60_000
const MAX_AHEAD_MS = 366 * 86_400_000
const TYPES: GhlPostType[] = ['post', 'story', 'reel']

/** How far the storage's list is read to find one file: ten pages of a hundred. */
const STORAGE_PAGE = 100
const STORAGE_PAGES = 10

/**
 * The file of the CRM's media storage that has exactly this address, or undefined. First a search by the last part
 * of the address, which finds a file whose name was never changed. Then the list itself, page by page: the
 * storage searches by a file's NAME, and a file uploaded as "Essiac Tea.jpg" has the address part "essiac-tea",
 * so the search alone called a file "no longer in the storage" that was listed right there (2026-12-30).
 */
async function storageFile(crm: Crm, link: string, url: URL): Promise<GhlMediaFile | undefined> {
  const part = decodeURIComponent(url.pathname.split('/').pop() ?? '').replace(/\.[a-z0-9]+$/i, '')
  if (part) {
    const hit = (await listGhlMediaFiles(crm.apiKey, crm.locationId, { limit: 40, query: part }).catch(() => [] as GhlMediaFile[])).find((f) => f.url === link)
    if (hit) return hit
  }
  for (let page = 0; page < STORAGE_PAGES; page++) {
    const files = await listGhlMediaFiles(crm.apiKey, crm.locationId, { limit: STORAGE_PAGE, offset: page * STORAGE_PAGE }).catch(() => [] as GhlMediaFile[])
    const hit = files.find((f) => f.url === link)
    if (hit) return hit
    if (files.length < STORAGE_PAGE) return undefined
  }
  return undefined
}

/**
 * A link the client already owns: a file in their Omniply library or in the media storage of their CRM, used
 * where it is. Null for anything else, which is then a picture or a video from the chat.
 */
async function ownFile(crm: Crm, members: string[], link: string): Promise<GhlMediaItem | null> {
  let url: URL
  try {
    url = new URL(link)
  } catch {
    throw new PictureRefused('A picture or video is passed as its full https link.')
  }
  if (url.protocol !== 'https:') throw new PictureRefused('The link to a picture must start with https://.')
  // A file of the media storage is handed out under our own address (crm-files.ts): the real one is read back.
  const ours = looksNeutral(link)
  if (ours) {
    const real = realLinkOf(link)
    if (!real) throw new PictureRefused('That link is not one of the files in the media storage of your Omniply CRM. Use a url from list_my_pictures.')
    link = real
    url = new URL(real)
  }
  const own = await prisma.media.findFirst({ where: { url: link, userId: { in: members }, deletedAt: null }, select: { url: true, mimeType: true } })
  if (own) return { url: own.url, type: mimeOf(own.url, own.mimeType) }
  // A file of the CRM's media storage is used where it is, but only when the storage itself lists that exact
  // link: a link that merely looks like one of its files proves nothing.
  const inStorage = await storageFile(crm, link, url)
  if (inStorage) return { url: link, type: mimeOf(link, inStorage.contentType) }
  // One of our own addresses whose file the storage no longer lists: it is not fetched as a picture from the chat.
  if (ours) throw new PictureRefused('That file is no longer in the media storage of your Omniply CRM. Use a url from list_my_pictures.')
  return null
}

/** A picture for a post: the client's own file where it is one, else a picture from the chat, fetched, checked and kept in their Omniply library. */
async function mediaFor(caller: Caller, crm: Crm, members: string[], link: string): Promise<GhlMediaItem> {
  const own = await ownFile(crm, members, link)
  if (own) return own
  const taken = await takeInPicture(caller.userId, link)
  return { url: taken.url, type: taken.mimeType }
}

/** A video from a link needs this much time before the post can go out: it is fetched and stored first. */
const VIDEO_LEAD_MS = 15 * 60_000

const createPost: ConnectorTool = {
  name: 'create_post',
  title: 'Create a social post',
  description:
    'Creates a post of the practice’s own in the social planner of their Omniply CRM and schedules it: the text, the pictures or the video, the networks and the time. It then goes out by itself at that time. Use the account ids from list_social_accounts. Pictures and videos are the practice’s own: a url from list_my_pictures, or the https link of a picture or video made in this chat (a link that ends in .mp4, .mov or .webm is taken as a video, up to 500 MB). A picture made with another tool is passed as the direct link of the picture file itself, at full size: a link that opens a page of that tool is not a picture, so export the picture there first and pass the link of the exported file. A video from a link is fetched in the background: the answer then carries a ticket instead of the finished post, and the time must be at least 15 minutes ahead; check_video_post says when the post is in the planner. This tool does not generate pictures. A post for several accounts is stored as one planner post per account. Before you call it, show the account holder the exact text, the pictures, the networks and the time, and create it only after they say yes.',
  scope: 'social',
  kind: 'change',
  reachesOutside: true,
  inputSchema: {
    type: 'object',
    properties: {
      accounts: { type: 'array', items: { type: 'string' }, description: 'The ids of the accounts to post to, from list_social_accounts.' },
      when: { type: 'string', description: 'When it goes out: a date and time with its offset, for example 2027-01-14T09:30:00-05:00. At least a few minutes ahead.' },
      text: { type: 'string', description: 'The text of the post. A story takes none. Where no text is given for a post or a reel, ask the account holder whether it should go out without one.' },
      media: { type: 'array', items: { type: 'string' }, description: 'https links of the pictures, or of one video. At most 10. Each is the direct link of a file, not of a page that shows it.' },
      type: { type: 'string', enum: TYPES, description: 'post (default), story or reel.' },
    },
    required: ['accounts', 'when'],
    additionalProperties: false,
  },
  run: async (caller, args) => {
    const crm = await socialCrm(caller)
    if (isRefusal(crm)) return crm
    const nothing = ' Nothing was created.'
    const type = (typeof args.type === 'string' ? args.type : 'post') as GhlPostType
    if (!TYPES.includes(type)) return refuse(`The kind of post must be one of: ${TYPES.join(', ')}.${nothing}`)
    const text = typeof args.text === 'string' ? args.text.trim() : ''
    const links = Array.isArray(args.media) ? args.media.filter((m): m is string => typeof m === 'string' && !!m.trim()).map((m) => m.trim()) : []
    const wanted = Array.isArray(args.accounts) ? [...new Set(args.accounts.filter((a): a is string => typeof a === 'string' && !!a))] : []
    if (!wanted.length) return refuse(`Say which accounts to post to, with their ids from list_social_accounts.${nothing}`)
    if (links.length > MAX_MEDIA) return refuse(`A post takes at most ${MAX_MEDIA} pictures.${nothing}`)
    const at = Date.parse(String(args.when ?? ''))
    if (Number.isNaN(at) || !/([zZ]|[+-]\d{2}:?\d{2})$/.test(String(args.when))) return refuse(`"when" must be a date and time with its offset, for example 2027-01-14T09:30:00-05:00.${nothing}`)
    if (at < Date.now() + MIN_LEAD_MS) return refuse(`The time must be at least a few minutes ahead.${nothing}`)
    if (at > Date.now() + MAX_AHEAD_MS) return refuse(`The time is more than a year ahead.${nothing}`)

    const done = await withCrm(async () => {
      const connected = (await listGhlAccounts(crm.apiKey, crm.locationId)) as Account[]
      const chosen = wanted.map((id) => accountMeant(connected.filter((a) => !a.deleted), id))
      if (chosen.some((a) => !a)) return refuse(`At least one of these accounts is not connected to this practice’s planner. Use the ids from list_social_accounts.${nothing}`)
      const accounts = chosen as Account[]
      const expired = accounts.filter((a) => !usable(a))
      if (expired.length) return refuse(`${expired.map((a) => `${networkOf(a).words} (${a.name ?? 'account'})`).join(', ')} has to be reconnected in the social planner of your Omniply CRM before it can be posted to.${nothing}`)
      const networks = accounts.map(networkOf)

      // What each kind of post and each network takes.
      const videos = links.filter((l) => isVideo(l)).length
      if (videos && links.length > 1) return refuse(`A post takes pictures or one video, not both.${nothing}`)
      if (type === 'reel' && videos !== 1) return refuse(`A reel is exactly one video.${nothing}`)
      if (type === 'story') {
        if (links.length !== 1) return refuse(`A story is exactly one picture or one video.${nothing}`)
        if (text) return refuse(`A story takes no text. Leave the text out, or make it a post.${nothing}`)
        const other = networks.filter((n) => n.key !== 'facebook' && n.key !== 'instagram')
        if (other.length) return refuse(`A story goes to Facebook and Instagram only, not to ${other.map((n) => n.words).join(', ')}.${nothing}`)
      }
      if (!text && !links.length) return refuse(`A post needs a text or a picture.${nothing}`)
      if (networks.some((n) => n.key === 'instagram') && !links.length) return refuse(`Instagram needs a picture or a video.${nothing}`)
      const tightest = networks.reduce((a, b) => (b.maxText < a.maxText ? b : a))
      if (text.length > tightest.maxText) return refuse(`The text has ${text.length} characters; ${tightest.words} takes at most ${tightest.maxText}. Shorten it, or post to ${tightest.words} separately.${nothing}`)

      const members = await memberIds(caller.accountId)
      // A video that is not yet the client's own file comes from the chat: it is looked at now and fetched by
      // a background job, because that can take longer than a chat tool waits.
      if (videos === 1) {
        let own: GhlMediaItem | null
        try {
          own = await ownFile(crm, members, links[0])
          if (!own) {
            if (at < Date.now() + VIDEO_LEAD_MS) return refuse(`A video from a link is fetched and stored first, so the time must be at least 15 minutes ahead.${nothing}`)
            await lookAtVideoLink(links[0])
          }
        } catch (err) {
          if (err instanceof PictureRefused) return refuse(`${err.message}${nothing}`)
          throw err
        }
        if (!own) {
          const ticket = await queueVideoPost({ caller: { connectionId: caller.connectionId, userId: caller.userId, accountId: caller.accountId, clientName: caller.clientName }, link: links[0], accounts: accounts.map((a) => ({ id: a.id, network: networkOf(a).words })), text, type, at: new Date(at).toISOString(), when: labelForSlot(new Date(at).toISOString(), await timeZoneOf(caller)) })
          return { queued: ticket ?? 'already', networks }
        }
      }
      const media: GhlMediaItem[] = []
      for (const link of links) {
        try {
          media.push(await mediaFor(caller, crm, members, link))
        } catch (err) {
          if (err instanceof PictureRefused) return refuse(`${err.message}${nothing}`)
          throw err
        }
      }
      // One planner post per account: that is how the planner stores them, and how our own pipeline creates them.
      const made: Array<{ id: string; network: string }> = []
      for (const account of accounts) {
        try {
          const post = await createGhlPost({ apiKey: crm.apiKey, locationId: crm.locationId, userId: crm.crmUserId, accountIds: [account.id], summary: text, type, media, status: 'scheduled', scheduleDate: new Date(at).toISOString() })
          made.push({ id: post.ghlPostId, network: networkOf(account).words })
        } catch (err) {
          // What the planner says about a post it does not take is passed on (without the vendor's name); a dead
          // connection is left to withCrm.
          const message = err instanceof Error ? err.message : String(err)
          if (crmConnectionIsDown(message) && !made.length) throw err
          logger.warn({ err, accountId: caller.accountId }, '[connector] the planner did not take a post')
          const said = `The planner did not take the post for ${networkOf(account).words}: ${scrubbed(message).slice(0, 300)}`
          if (!made.length) return refuse(`${said}${nothing}`)
          // Some are in the planner already: say exactly which, so that nothing is created twice.
          return { made, networks, media, failed: `${said} The post for ${made.map((m) => m.network).join(', ')} IS in the planner; do not create that one again.` }
        }
      }
      return { made, networks, media, failed: null as string | null }
    })
    if (isRefusal(done)) return done
    // Times are said in the practice's own time zone, which the account's owner holds.
    const when = labelForSlot(new Date(at).toISOString(), await timeZoneOf(caller))
    if ('queued' in done) {
      const where = [...new Set(done.networks.map((n) => n.words))].join(', ')
      if (done.queued === 'already') return { structured: { accepted: true, note: 'This video is already being fetched for exactly this post. Nothing was started twice. Use list_scheduled_posts in a few minutes to see it.' } }
      return {
        structured: { accepted: true, ticket: done.queued, when, networks: where, kind: type, note: 'The video is being fetched and put into the media storage of your Omniply CRM. The post is planned as soon as that is done, usually within a few minutes. It is NOT in the planner yet: call check_video_post with this ticket to see when it is, and tell the account holder the result.' },
        note: { summary: `Started fetching a video for a ${type === 'post' ? 'post' : type} planned for ${when} on ${where}`, targetKind: 'post' },
      }
    }
    const where = [...new Set(done.made.map((m) => m.network))].join(', ')
    const note = { summary: `Created a ${type === 'post' ? 'post' : type} for ${when} on ${where}`, targetKind: 'post' as const, targetId: done.made.map((m) => m.id).join(','), after: text || undefined }
    if (done.failed) return { structured: { error: done.failed, created: done.made, when }, isError: true, note }
    return {
      structured: { created: true, posts: done.made, when, networks: where, kind: type, attached: done.media.length, note: 'The post is in the social planner of your Omniply CRM and goes out by itself at that time. It can be changed or removed there until then.' },
      note,
    }
  },
}

const checkVideoPost: ConnectorTool = {
  name: 'check_video_post',
  title: 'Check a post with a video',
  description:
    'Says what became of a post with a video that create_post took in with a ticket: still being fetched, in the planner (with the ids of the posts), or not possible and why. Use the ticket from create_post.',
  scope: 'social',
  kind: 'read',
  inputSchema: { type: 'object', properties: { ticket: { type: 'string', description: 'The ticket from create_post.' } }, required: ['ticket'], additionalProperties: false },
  run: async (caller, args) => {
    const found = await videoPostState(caller.accountId, String(args.ticket ?? ''))
    if (!found) return refuse('There is no such ticket for this practice. A ticket comes from create_post when a video is taken from a link.')
    const zone = await timeZoneOf(caller)
    if (found.state === 'waiting' || found.state === 'working') return { structured: { state: 'the video is still being fetched', plannedFor: found.job.when, note: 'Ask again in a minute or two.' } }
    const out = found.outcome
    if (found.state === 'failed' || !out) return refuse('The video could not be fetched and stored in time, so no post was created. Create the post again; if it fails again, upload the video to the media storage of your Omniply CRM and use its link from list_my_pictures.')
    if (!out.ok) return refuse(out.error ?? 'The post could not be created.', out.posts.length ? { created: out.posts } : {})
    return { structured: { state: 'in the planner', posts: out.posts, when: out.goesOutAt ? labelForSlot(out.goesOutAt, zone) : found.job.when, ...(out.goesOutAt ? { note: 'The video was ready only after the time asked for, so the post goes out at this time instead.' } : {}) } }
  },
}

// ── Changing a post that has not gone out ────────────────────────────────────

const POST_ID = /^[A-Za-z0-9]{12,40}$/
const NO_SUCH_POST = 'There is no post with this id in the planner of this practice. Use list_scheduled_posts to see the ids.'
/** The settings of a post beyond its accounts, text, media and time. Sent back with an edit only where they hold something. */
const EXTRAS = ['followUpComment', 'tags', 'categoryId', 'ogTagsDetails', 'tiktokPostDetails', 'gmbPostDetails', 'linkedinPostDetails', 'pinterestPostDetails', 'facebookPostDetails', 'instagramPostDetails', 'youtubePostDetails', 'communityPostDetails']
const holdsSomething = (v: unknown): boolean => {
  if (v == null || v === '' || v === false) return false
  if (Array.isArray(v)) return v.length > 0
  // The planner adds its own bookkeeping ("shortenedLinks") to some of these; that alone is not a setting.
  if (typeof v === 'object') return Object.entries(v as Record<string, unknown>).some(([k, x]) => k !== 'shortenedLinks' && holdsSomething(x))
  return true
}

interface Planned {
  raw: Record<string, unknown>
  text: string
  at: string
  type: string
  network: { key: string; words: string; maxText: number }
  media: number
}
/** A post of this practice's planner that is still to go out, or a refusal. Another practice's id finds nothing. */
async function plannedPost(crm: Crm, id: unknown): Promise<Planned | ToolResult> {
  if (typeof id !== 'string' || !POST_ID.test(id)) return refuse(NO_SUCH_POST)
  const raw = await getGhlPlannerPost(crm.apiKey, crm.locationId, id)
  if (!raw) return refuse(NO_SUCH_POST)
  const at = typeof raw.scheduleDate === 'string' ? raw.scheduleDate : typeof raw.displayDate === 'string' ? raw.displayDate : ''
  if (raw.status !== 'scheduled' || !(Date.parse(at) > Date.now())) return refuse('That post has gone out already, or is not planned for a time, so it cannot be changed from here. Nothing was changed.')
  if (!Array.isArray(raw.accountIds) || !raw.accountIds.length) return refuse('That post cannot be changed from here: change it in the social planner of your Omniply CRM. Nothing was changed.')
  // Which network it is for is read from its account (see networkOfPost). Without the accounts the post can still be changed.
  const accounts = await listGhlAccounts(crm.apiKey, crm.locationId).catch(() => [] as GhlSocialAccount[])
  const network = networkOfPost({ accountId: typeof raw.accountIds[0] === 'string' ? raw.accountIds[0] : null, platform: typeof raw.platform === 'string' ? raw.platform : null, status: 'scheduled' }, accounts)
  return { raw, text: typeof raw.summary === 'string' ? raw.summary : '', at, type: typeof raw.type === 'string' ? raw.type : 'post', network, media: Array.isArray(raw.media) ? raw.media.length : 0 }
}

/**
 * Send the whole post back with one thing changed, then read it again: the accounts and the media must be as
 * they were. Returns null when all is well, or what to tell the account holder.
 */
async function replacePost(crm: Crm, id: string, post: Planned, change: { summary?: string; scheduleDate?: string }): Promise<string | null> {
  const body: Record<string, unknown> = {
    accountIds: post.raw.accountIds,
    type: post.type,
    userId: typeof post.raw.createdBy === 'string' && post.raw.createdBy ? post.raw.createdBy : crm.crmUserId,
    summary: change.summary ?? post.text,
    media: Array.isArray(post.raw.media) ? post.raw.media : [],
    status: 'scheduled',
    scheduleDate: change.scheduleDate ?? post.at,
  }
  const extras = EXTRAS.filter((k) => holdsSomething(post.raw[k]))
  for (const k of extras) body[k] = post.raw[k]
  try {
    await replaceGhlPlannerPost(crm.apiKey, crm.locationId, id, body)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (crmConnectionIsDown(message)) throw err
    logger.warn({ err, extras }, '[connector] the planner did not take an edit')
    // The planner changes nothing when it refuses. A post with settings of its own is not retried without them:
    // that would be the one way to lose something.
    return extras.length
      ? 'This post has settings of its own in the planner that cannot be carried through this connection. Change it in the social planner of your Omniply CRM. Nothing was changed.'
      : `The planner did not take the change: ${scrubbed(message).slice(0, 300)} Nothing was changed.`
  }
  const after = await getGhlPlannerPost(crm.apiKey, crm.locationId, id).catch(() => null)
  const kept = after && Array.isArray(after.media) && after.media.length === post.media && Array.isArray(after.accountIds) && after.accountIds.length === (post.raw.accountIds as unknown[]).length
  if (!kept) {
    logger.error({ postId: id, mediaBefore: post.media, mediaAfter: after && Array.isArray(after.media) ? after.media.length : null }, '[connector] a planner post does not read back as it was after an edit')
    return 'The change was sent, but the post does not read back as expected. Ask the account holder to look at this post in the social planner of their Omniply CRM before it goes out.'
  }
  return null
}

/** The practice's own time zone, which the account's owner holds: times are said in it. */
async function timeZoneOf(caller: Caller): Promise<string | null> {
  const owner = await prisma.account.findUnique({ where: { id: caller.accountId }, select: { ownerUserId: true } })
  return (await prisma.settings.findUnique({ where: { userId: owner?.ownerUserId ?? caller.userId }, select: { socialTimezone: true } }).catch(() => null))?.socialTimezone ?? null
}

const POST_ID_ARG = { type: 'string', description: 'The post’s id from list_scheduled_posts.' }

const movePost: ConnectorTool = {
  name: 'move_post',
  title: 'Move a planned post',
  description:
    'Moves one post of the social planner that has not gone out yet to another time. Its text, pictures and networks stay as they are. The planner holds one post per network account: to move a post that goes to several accounts, move each of them. Before you call this, tell the account holder which post moves from when to when, and move it only after they say yes.',
  scope: 'social',
  kind: 'change',
  reachesOutside: true,
  inputSchema: {
    type: 'object',
    properties: { post_id: POST_ID_ARG, new_time: { type: 'string', description: 'The new date and time with its offset, for example 2027-01-14T09:30:00-05:00. At least a few minutes ahead.' } },
    required: ['post_id', 'new_time'],
    additionalProperties: false,
  },
  run: async (caller, args) => {
    const crm = await socialCrm(caller)
    if (isRefusal(crm)) return crm
    const at = Date.parse(String(args.new_time ?? ''))
    if (Number.isNaN(at) || !/([zZ]|[+-]\d{2}:?\d{2})$/.test(String(args.new_time))) return refuse('"new_time" must be a date and time with its offset, for example 2027-01-14T09:30:00-05:00. Nothing was changed.')
    if (at < Date.now() + MIN_LEAD_MS) return refuse('The new time must be at least a few minutes ahead. Nothing was changed.')
    if (at > Date.now() + MAX_AHEAD_MS) return refuse('The new time is more than a year ahead. Nothing was changed.')
    const id = String(args.post_id ?? '')
    const done = await withCrm(async () => {
      const post = await plannedPost(crm, id)
      if (isRefusal(post)) return post
      const problem = await replacePost(crm, id, post, { scheduleDate: new Date(at).toISOString() })
      return problem ? refuse(problem) : post
    })
    if (isRefusal(done)) return done
    // Where the post is one we wrote, our own record of it follows.
    await prisma.post.updateMany({ where: { ghlPostId: id, userId: { in: await memberIds(caller.accountId) } }, data: { scheduledAt: new Date(at) } }).catch((err) => logger.warn({ err }, '[connector] our own record of a moved post could not be updated'))
    const zone = await timeZoneOf(caller)
    const from = labelForSlot(done.at, zone)
    const to = labelForSlot(new Date(at).toISOString(), zone)
    return { structured: { moved: true, postId: id, network: done.network.words, from, to }, note: { summary: `Moved a ${done.network.words} post from ${from} to ${to}`, targetKind: 'post', targetId: id } }
  },
}

const editPostCaption: ConnectorTool = {
  name: 'edit_post_caption',
  title: 'Change the text of a planned post',
  description:
    'Changes the text of one post of the social planner that has not gone out yet. Its pictures, networks and time stay as they are. The planner holds one post per network account: to change a post that goes to several accounts, change each of them. A story has no text. Before you call this, show the account holder the exact new text, and save it only after they say yes.',
  scope: 'social',
  kind: 'change',
  reachesOutside: true,
  inputSchema: { type: 'object', properties: { post_id: POST_ID_ARG, text: { type: 'string', description: 'The complete new text of the post.' } }, required: ['post_id', 'text'], additionalProperties: false },
  run: async (caller, args) => {
    const crm = await socialCrm(caller)
    if (isRefusal(crm)) return crm
    if (typeof args.text !== 'string') return refuse('Give the complete new text of the post. Nothing was changed.')
    const text = args.text.trim()
    const id = String(args.post_id ?? '')
    const done = await withCrm(async () => {
      const post = await plannedPost(crm, id)
      if (isRefusal(post)) return post
      if (post.type === 'story') return refuse('A story has no text. Nothing was changed.')
      if (!text && !post.media) return refuse('This post has no picture, so it needs a text. Nothing was changed.')
      if (text.length > post.network.maxText) return refuse(`The text has ${text.length} characters; ${post.network.words} takes at most ${post.network.maxText}. Nothing was changed.`)
      if (text === post.text) return refuse('The post already has exactly this text.')
      const problem = await replacePost(crm, id, post, { summary: text })
      return problem ? refuse(problem) : post
    })
    if (isRefusal(done)) return done
    await prisma.post.updateMany({ where: { ghlPostId: id, userId: { in: await memberIds(caller.accountId) } }, data: { content: text } }).catch((err) => logger.warn({ err }, '[connector] our own record of an edited post could not be updated'))
    const when = labelForSlot(done.at, await timeZoneOf(caller))
    return { structured: { changed: true, postId: id, network: done.network.words, goesOut: when }, note: { summary: `Changed the text of the ${done.network.words} post of ${when}`, targetKind: 'post', targetId: id, before: done.text, after: text } }
  },
}

export const SOCIAL_TOOLS: ConnectorTool[] = [listSocialAccounts, listMyPictures, listScheduledPosts, checkVideoPost, createPost, movePost, editPostCaption]
