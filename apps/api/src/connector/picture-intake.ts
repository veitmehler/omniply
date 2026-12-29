/**
 * Client AI connector: taking in a picture the client made in their chat (Veit, 2026-12-29: "any image they
 * produce in a chat, like with a Canva connector").
 *
 * A chat tool cannot hand a file to a connection, only a link. So the link is fetched here, once, and the
 * picture is kept as our own copy in the client's Omniply library: the link of a design tool's export expires,
 * and a post that goes out next week must still find its picture.
 *
 * The link comes from an assistant, so it is treated as hostile:
 *  - only a public web address (never one inside our own network), checked again on every redirect;
 *  - at most three redirects, twenty seconds, fifteen megabytes;
 *  - the bytes must be a real JPEG, PNG, GIF or WebP, whatever the link or the server claims.
 *
 * A VIDEO made in the chat is taken the same way (further down), but goes into the media storage of the
 * practice's CRM instead of our library, and is written to a temporary file instead of memory.
 */
import { createWriteStream, openAsBlob } from 'node:fs'
import { open, rm, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prisma, uploadImageToStorage } from '@omniply/shared'
import { uploadGhlMediaFile } from '../lib/ghl/client'
import { assertSafePublicUrl } from '../lib/ssrf'
import { sniffImageMime } from '../lib/image-sniff'

export const MAX_PICTURE_BYTES = 15 * 1024 * 1024
const MAX_REDIRECTS = 3
const TIMEOUT_MS = 20_000
const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' }

export class PictureRefused extends Error {}

/**
 * The answer behind a link: every hop is a public https address, redirects are followed by hand (a redirect to an
 * address inside our network would get past a check made only once), and the size the server declares is within
 * the limit. The body is not read here.
 */
async function openLink(link: string, what: 'picture' | 'video', maxBytes: number, timeoutMs: number): Promise<Response> {
  const tooLarge = `That ${what} is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`
  let url = link
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!/^https:\/\//i.test(url)) throw new PictureRefused(`The link to a ${what} must start with https://.`)
    try {
      await assertSafePublicUrl(url)
    } catch {
      throw new PictureRefused('That link cannot be used: it does not lead to a public web address.')
    }
    let res: Response
    try {
      res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { Accept: what === 'picture' ? 'image/*' : 'video/*' } })
    } catch {
      throw new PictureRefused(`The ${what} could not be fetched from that link.`)
    }
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get('location')
      if (!next) throw new PictureRefused(`The ${what} could not be fetched from that link.`)
      url = new URL(next, url).toString()
      continue
    }
    if (!res.ok) throw new PictureRefused(`The ${what} could not be fetched from that link (the site answered ${res.status}). A link from a design tool may have expired: export the ${what} again.`)
    if (Number(res.headers.get('content-length') ?? 0) > maxBytes) throw new PictureRefused(tooLarge)
    if (!res.body) throw new PictureRefused(`The ${what} could not be fetched from that link.`)
    return res
  }
  throw new PictureRefused(`The ${what} could not be fetched from that link: too many redirects.`)
}

/** The bytes behind a link, read up to the size limit. */
async function fetchPicture(link: string): Promise<Buffer> {
  const res = await openLink(link, 'picture', MAX_PICTURE_BYTES, TIMEOUT_MS)
  const reader = res.body!.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_PICTURE_BYTES) {
      await reader.cancel().catch(() => {})
      throw new PictureRefused('That picture is larger than 15 MB.')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

/** Fetch a picture from a link, check it, and keep it in the seat's Omniply library. Returns our own copy. */
export async function takeInPicture(userId: string, link: string): Promise<{ url: string; mimeType: string }> {
  const bytes = await fetchPicture(link)
  const mimeType = sniffImageMime(bytes)
  if (!mimeType) throw new PictureRefused('That link does not lead to a picture (JPEG, PNG, GIF or WebP). A video is taken from a link that ends in .mp4, .mov or .webm.')
  const { url, path } = await uploadImageToStorage(`data:${mimeType};base64,${bytes.toString('base64')}`, userId, `from-assistant.${EXT[mimeType]}`)
  await prisma.media.create({ data: { userId, s3Key: path, url, source: 'upload', mimeType, title: 'Added through your AI assistant' } })
  return { url, mimeType }
}

// ── A video made in the chat ─────────────────────────────────────────────────

/** The CRM's media storage takes a video up to 500 MB. A video is fetched by a background job (video-post.ts), so no chat tool waits for it. */
export const MAX_VIDEO_BYTES = 500 * 1024 * 1024
const VIDEO_TIMEOUT_MS = 20 * 60_000

/** A video's real type from its first bytes: MP4 and QuickTime carry "ftyp" at byte 4, WebM starts with the EBML mark. */
export function sniffVideoMime(head: Buffer): { mimeType: string; ext: string } | null {
  if (head.length < 12) return null
  if (head.subarray(4, 8).toString('latin1') === 'ftyp') return head.subarray(8, 12).toString('latin1').startsWith('qt') ? { mimeType: 'video/quicktime', ext: 'mov' } : { mimeType: 'video/mp4', ext: 'mp4' }
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return { mimeType: 'video/webm', ext: 'webm' }
  return null
}

/**
 * A quick look at a video link before the work is queued: every hop a public address, the server answers, the
 * declared size is within the limit, and the first bytes are a video's. So a wrong link is refused while the
 * account holder is still in the conversation, not minutes later in the background.
 */
export async function lookAtVideoLink(link: string): Promise<{ mimeType: string }> {
  const res = await openLink(link, 'video', MAX_VIDEO_BYTES, TIMEOUT_MS)
  const reader = res.body!.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (size < 16) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      size += value.byteLength
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const kind = sniffVideoMime(Buffer.concat(chunks))
  if (!kind) throw new PictureRefused('That link does not lead to a video (MP4, MOV or WebM).')
  return { mimeType: kind.mimeType }
}

/**
 * Fetch a video from a link, check it, and put it into the media storage of the practice's CRM (Veit, 2026-12-29:
 * "they can produce their own video, and then we schedule it through the chat"). The video is written to a
 * temporary file, never held in memory, and the temporary file is removed again whatever happens.
 * Returns the link of the CRM's own copy.
 */
export async function takeInVideo(crm: { apiKey: string }, link: string): Promise<{ url: string; mimeType: string }> {
  const res = await openLink(link, 'video', MAX_VIDEO_BYTES, VIDEO_TIMEOUT_MS)
  const dir = await mkdtemp(join(tmpdir(), 'connector-video-'))
  const path = join(dir, 'video')
  try {
    const out = createWriteStream(path)
    const reader = res.body!.getReader()
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > MAX_VIDEO_BYTES) {
          await reader.cancel().catch(() => {})
          throw new PictureRefused(`That video is larger than ${Math.round(MAX_VIDEO_BYTES / 1024 / 1024)} MB.`)
        }
        if (!out.write(value)) await new Promise<void>((resume) => out.once('drain', () => resume()))
      }
    } finally {
      await new Promise<void>((done) => out.end(() => done()))
    }
    const handle = await open(path, 'r')
    const head = Buffer.alloc(16)
    await handle.read(head, 0, 16, 0)
    await handle.close()
    const kind = sniffVideoMime(head)
    if (!kind) throw new PictureRefused('That link does not lead to a video (MP4, MOV or WebM).')
    const blob = await openAsBlob(path, { type: kind.mimeType })
    const stored = await uploadGhlMediaFile(crm.apiKey, blob, `from-assistant-${Date.now()}.${kind.ext}`)
    return { url: stored.url, mimeType: kind.mimeType }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
