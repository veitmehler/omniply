/**
 * Client AI connector: a post with a video that was made in the chat (Veit, 2026-12-29).
 *
 * Fetching a video and putting it into the practice's media storage can take minutes, longer than a chat tool
 * waits for an answer. So create_post only looks at the link, queues the work and hands back a ticket; the worker
 * fetches the video (up to 500 MB, the CRM's own limit), stores it and then plans the post. The outcome is kept
 * on the job, where check_video_post reads it, and is written into the client's record of actions.
 */
import type { GhlPostType } from '../lib/ghl/types'
import { getBoss, QUEUES } from '../queues'
import { getGhlCredentials } from '../lib/ghl/settings'
import { createGhlPost } from '../lib/ghl/client'
import { logger } from '../lib/logger'
import { recordAction } from './actions'
import { crmConnectionIsDown, scrubbed } from './messages'
import { PictureRefused, takeInVideo } from './picture-intake'
import type { Caller } from './store'

export interface VideoPostJob {
  caller: Pick<Caller, 'connectionId' | 'userId' | 'accountId' | 'clientName'>
  link: string
  accounts: Array<{ id: string; network: string }>
  text: string
  type: GhlPostType
  /** When the post is to go out (ISO). */
  at: string
  /** The time as the account holder was told it. */
  when: string
}

export interface VideoPostOutcome {
  ok: boolean
  posts: Array<{ id: string; network: string }>
  /** Set when the video was ready only after the time asked for: the post goes out as soon as the planner allows. */
  goesOutAt?: string
  error?: string
}

/** Queue the work. The same video for the same accounts and time is queued once, however often it is asked for. */
export async function queueVideoPost(job: VideoPostJob): Promise<string | null> {
  const boss = await getBoss()
  const key = Buffer.from(`${job.caller.accountId}|${job.link}|${job.at}|${job.accounts.map((a) => a.id).join(',')}`).toString('base64url').slice(0, 180)
  return boss.send(QUEUES.CONNECTOR_VIDEO_POST, job, { singletonKey: key, retryLimit: 0, expireInSeconds: 45 * 60 })
}

export type VideoPostState = { state: 'waiting' | 'working' | 'done' | 'failed'; job: VideoPostJob; outcome: VideoPostOutcome | null }

/** What became of a queued video post. Null for a ticket that is not this account's. */
export async function videoPostState(accountId: string, ticket: string): Promise<VideoPostState | null> {
  if (!/^[0-9a-f-]{36}$/i.test(ticket)) return null
  const boss = await getBoss()
  const job = await boss.getJobById<VideoPostJob>(QUEUES.CONNECTOR_VIDEO_POST, ticket, { includeArchive: true })
  if (!job || job.data?.caller?.accountId !== accountId) return null
  const outcome = job.state === 'completed' ? ((job.output ?? null) as VideoPostOutcome | null) : null
  const state = job.state === 'completed' ? 'done' : job.state === 'active' ? 'working' : job.state === 'created' || job.state === 'retry' ? 'waiting' : 'failed'
  return { state, job: job.data, outcome }
}

const MIN_LEAD_MS = 2 * 60_000

/** The worker's part: fetch the video, store it, plan one post per account, and write the outcome into the record. */
export async function runVideoPost(job: VideoPostJob): Promise<VideoPostOutcome> {
  const caller = { ...job.caller, scopes: [] } as Caller
  const where = [...new Set(job.accounts.map((a) => a.network))].join(', ')
  const made: Array<{ id: string; network: string }> = []
  const finish = async (outcome: VideoPostOutcome): Promise<VideoPostOutcome> => {
    await recordAction({
      caller,
      tool: 'create_post',
      kind: 'change',
      ok: outcome.ok,
      note: { summary: outcome.ok ? `Created a ${job.type === 'post' ? 'post' : job.type} with a video for ${job.when} on ${where}` : `The post with a video for ${job.when} could not be created: ${outcome.error}`.slice(0, 300), targetKind: 'post', targetId: made.map((m) => m.id).join(',') || undefined, after: outcome.ok ? job.text || undefined : undefined },
    })
    return outcome
  }
  try {
    const creds = await getGhlCredentials(job.caller.userId)
    if (!creds) return finish({ ok: false, posts: made, error: 'Your Omniply CRM is not connected.' })
    const video = await takeInVideo({ apiKey: creds.apiKey }, job.link)
    // The video may be ready only after the time asked for: the post then goes out as soon as the planner allows.
    const earliest = Date.now() + MIN_LEAD_MS
    const at = Math.max(Date.parse(job.at), earliest)
    for (const account of job.accounts) {
      const post = await createGhlPost({ apiKey: creds.apiKey, locationId: creds.locationId, userId: creds.ghlUserId, accountIds: [account.id], summary: job.text, type: job.type, media: [{ url: video.url, type: video.mimeType }], status: 'scheduled', scheduleDate: new Date(at).toISOString() })
      made.push({ id: post.ghlPostId, network: account.network })
    }
    return finish({ ok: true, posts: made, ...(at > Date.parse(job.at) ? { goesOutAt: new Date(at).toISOString() } : {}) })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    logger.warn({ err, accountId: job.caller.accountId, made: made.length }, '[connector] a post with a video could not be created')
    const said = err instanceof PictureRefused ? err.message : crmConnectionIsDown(message) ? 'Your Omniply CRM connection is not working. Please contact support.' : `The planner did not take the video or the post: ${scrubbed(message).slice(0, 240)}`
    return finish({ ok: false, posts: made, error: made.length ? `${said} The post for ${made.map((m) => m.network).join(', ')} IS in the planner; do not create that one again.` : said })
  }
}
