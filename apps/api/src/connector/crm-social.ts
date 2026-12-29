/**
 * Client AI connector: the practice's social posts
 * (.plans/client-ai-connector.implementation-plan.md, section 4; phase 3; Veit's rulings of 2026-12-29).
 *
 * Four tools so far: the connected networks, the client's own pictures and videos, the planner's posts, and
 * creating a post.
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
 *    practice's CRM ("that flow has to work").
 *
 * HOW THE PLANNER STORES POSTS (seen on the demo account, 2026-12-29): one post per network account. So a post
 * for three accounts is created as three planner posts, as our own pipeline does, and the list shows them as three.
 *
 * NOT BUILT YET, on purpose: moving a post and changing its caption. The CRM's "edit" may replace a post as a
 * whole; what it does with the fields we do not send is proven on a real post first (a test write, which needs
 * Veit's yes), so that an edit can never drop a post's pictures.
 *
 * WORDING: every sentence an assistant is given here is a draft for Veit's review. Never names the CRM vendor.
 */
import { prisma } from '@omniply/shared'
import type { Caller } from './store'
import type { ConnectorTool, ToolResult } from './tools'
import { CRM_NOT_CONNECTED, isRefusal, withCrm } from './crm-conversations'
import { crmConnectionIsDown, scrubbed } from './messages'
import { memberIds } from './members'
import { PictureRefused, takeInPicture, takeInVideo } from './picture-intake'
import { logger } from '../lib/logger'
import { labelForSlot } from '../agent/booking'
import { getGhlCredentials } from '../lib/ghl/settings'
import { createGhlPost, listGhlAccounts, listGhlMediaFiles, listGhlPlannerPosts } from '../lib/ghl/client'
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
type Account = GhlSocialAccount & { deleted?: boolean }
const usable = (a: Account): boolean => !a.deleted && !a.isExpired

const listSocialAccounts: ConnectorTool = {
  name: 'list_social_accounts',
  title: 'List connected social networks',
  description:
    'Lists the social network accounts connected to the planner of the practice’s Omniply CRM: the network, the account’s name, whether it is a page or a personal profile, and whether it has to be reconnected. create_post needs the ids from this list.',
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
        accounts: shown.map((a) => ({ id: a.id, network: networkOf(a).words, name: a.name ?? null, kind: a.type === 'profile' ? 'personal profile' : a.type === 'page' ? 'page' : a.type ?? null, ...(a.isExpired ? { needsReconnecting: true } : {}) })),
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

    // The CRM's media storage. A failure there does not hide the library.
    let inCrm: Array<Record<string, unknown>> = []
    let crmNote: string | null = null
    const crm = await socialCrm(caller)
    if (isRefusal(crm)) crmNote = 'The media storage of your Omniply CRM could not be read: the CRM is not connected.'
    else {
      try {
        inCrm = (await listGhlMediaFiles(crm.apiKey, crm.locationId, { limit, query: search ?? undefined })).map((f) => ({ url: f.url, title: f.name, from: 'media storage of your Omniply CRM', kind: isVideo(f.url, f.contentType) ? 'video' : 'picture' }))
      } catch (err) {
        logger.warn({ err, accountId: caller.accountId }, '[connector] the media storage could not be read')
        crmNote = 'The media storage of your Omniply CRM could not be read just now.'
      }
    }
    return { structured: { pictures: [...library, ...inCrm], ...(crmNote ? { note: crmNote } : {}), use: 'Pass a picture’s url to create_post.' } }
  },
}

const STATE_WORDS: Record<string, string> = { scheduled: 'planned', published: 'went out', failed: 'failed', draft: 'draft, not planned', in_review: 'waiting for approval', in_progress: 'going out now', pending: 'going out now', notification_sent: 'reminder sent' }
const DAY = /^\d{4}-\d{2}-\d{2}$/
const MAX_LIST_DAYS = 62

const listScheduledPosts: ConnectorTool = {
  name: 'list_scheduled_posts',
  title: 'List planned posts',
  description:
    'Lists the posts in the social planner of the practice’s Omniply CRM for a period: when each goes out, on which network, what kind it is, its text and how many pictures or videos it carries, and its state. It shows every post, the ones Omniply wrote and the ones made by hand. The planner holds one post per network account, so a post that goes to three accounts appears three times. Default is today and the next 14 days; at most 62 days. Pass earlier dates to see what went out.',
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
          network: networkOf({ id: '', platform: p.platform ?? account?.platform }).words,
          ...(account?.name ? { account: account.name } : {}),
          kind: p.type ?? 'post',
          text: p.summary.length > 400 ? `${p.summary.slice(0, 400)}…` : p.summary,
          attached: videos ? `${videos} video` : p.media.length ? `${p.media.length} picture${p.media.length === 1 ? '' : 's'}` : 'nothing',
          state: STATE_WORDS[String(p.status ?? '').toLowerCase()] ?? p.status ?? 'unknown',
          ...(p.status === 'failed' && p.error ? { problem: scrubbed(p.error).slice(0, 200) } : {}),
          madeBy: ours.has(p.id) ? 'Omniply' : 'made in the planner',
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

/**
 * A link to a picture or video, as the planner takes it. A file already in the client's Omniply library or in
 * the media storage of their CRM is used where it is. Anything else is a picture or a video from the chat:
 * fetched, checked and kept as a copy (a picture in our library, a video in the CRM's media storage).
 */
async function mediaFor(caller: Caller, crm: Crm, members: string[], link: string): Promise<GhlMediaItem> {
  let url: URL
  try {
    url = new URL(link)
  } catch {
    throw new PictureRefused('A picture or video is passed as its full https link.')
  }
  if (url.protocol !== 'https:') throw new PictureRefused('The link to a picture must start with https://.')
  const own = await prisma.media.findFirst({ where: { url: link, userId: { in: members }, deletedAt: null }, select: { url: true, mimeType: true } })
  if (own) return { url: own.url, type: mimeOf(own.url, own.mimeType) }
  // A file of the CRM's media storage is used where it is, but only when the storage itself lists that exact
  // link: a link that merely looks like one of its files proves nothing.
  const fileName = decodeURIComponent(url.pathname.split('/').pop() ?? '')
  const inStorage = fileName ? (await listGhlMediaFiles(crm.apiKey, crm.locationId, { limit: 40, query: fileName.replace(/\.[a-z0-9]+$/i, '') }).catch(() => [])).find((f) => f.url === link) : undefined
  if (inStorage) return { url: link, type: mimeOf(link, inStorage.contentType) }
  // Anything else comes from the chat. A picture is kept in the client's Omniply library, a video in the media
  // storage of their CRM. Which of the two it is, is decided again from the file's own bytes.
  const taken = isVideo(link) ? await takeInVideo(crm, link) : await takeInPicture(caller.userId, link)
  return { url: taken.url, type: taken.mimeType }
}

const createPost: ConnectorTool = {
  name: 'create_post',
  title: 'Create a social post',
  description:
    'Creates a post of the practice’s own in the social planner of their Omniply CRM and schedules it: the text, the pictures or the video, the networks and the time. It then goes out by itself at that time. Use the account ids from list_social_accounts. Pictures and videos are the practice’s own: a url from list_my_pictures, or the https link of a picture or video made in this chat (a link that ends in .mp4, .mov or .webm is taken as a video, up to 300 MB). This tool does not generate pictures. A post for several accounts is stored as one planner post per account. Before you call it, show the account holder the exact text, the pictures, the networks and the time, and create it only after they say yes.',
  scope: 'social',
  kind: 'change',
  reachesOutside: true,
  inputSchema: {
    type: 'object',
    properties: {
      accounts: { type: 'array', items: { type: 'string' }, description: 'The ids of the accounts to post to, from list_social_accounts.' },
      when: { type: 'string', description: 'When it goes out: a date and time with its offset, for example 2027-01-14T09:30:00-05:00. At least a few minutes ahead.' },
      text: { type: 'string', description: 'The text of the post. A story takes none.' },
      media: { type: 'array', items: { type: 'string' }, description: 'https links of the pictures, or of one video. At most 10.' },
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
      const chosen = wanted.map((id) => connected.find((a) => a.id === id && !a.deleted))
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
    const owner = await prisma.account.findUnique({ where: { id: caller.accountId }, select: { ownerUserId: true } })
    const settings = await prisma.settings.findUnique({ where: { userId: owner?.ownerUserId ?? caller.userId }, select: { socialTimezone: true } }).catch(() => null)
    const when = labelForSlot(new Date(at).toISOString(), settings?.socialTimezone ?? null)
    const where = [...new Set(done.made.map((m) => m.network))].join(', ')
    const note = { summary: `Created a ${type === 'post' ? 'post' : type} for ${when} on ${where}`, targetKind: 'post' as const, targetId: done.made[0].id, after: text || undefined }
    if (done.failed) return { structured: { error: done.failed, created: done.made, when }, isError: true, note }
    return {
      structured: { created: true, posts: done.made, when, networks: where, kind: type, attached: done.media.length, note: 'The post is in the social planner of your Omniply CRM and goes out by itself at that time. It can be changed or removed there until then.' },
      note,
    }
  },
}

export const SOCIAL_TOOLS: ConnectorTool[] = [listSocialAccounts, listMyPictures, listScheduledPosts, createPost]
