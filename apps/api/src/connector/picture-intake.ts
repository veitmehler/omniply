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
 */
import { prisma, uploadImageToStorage } from '@omniply/shared'
import { assertSafePublicUrl } from '../lib/ssrf'
import { sniffImageMime } from '../lib/image-sniff'

export const MAX_PICTURE_BYTES = 15 * 1024 * 1024
const MAX_REDIRECTS = 3
const TIMEOUT_MS = 20_000
const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' }

export class PictureRefused extends Error {}

/** The bytes behind a link, read up to the size limit. */
async function fetchPicture(link: string): Promise<Buffer> {
  let url = link
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!/^https:\/\//i.test(url)) throw new PictureRefused('The link to a picture must start with https://.')
    try {
      await assertSafePublicUrl(url)
    } catch {
      throw new PictureRefused('That link cannot be used: it does not lead to a public web address.')
    }
    let res: Response
    try {
      res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: 'image/*' } })
    } catch {
      throw new PictureRefused('The picture could not be fetched from that link.')
    }
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get('location')
      if (!next) throw new PictureRefused('The picture could not be fetched from that link.')
      url = new URL(next, url).toString()
      continue
    }
    if (!res.ok) throw new PictureRefused(`The picture could not be fetched from that link (the site answered ${res.status}). A link from a design tool may have expired: export the picture again.`)
    const declared = Number(res.headers.get('content-length') ?? 0)
    if (declared > MAX_PICTURE_BYTES) throw new PictureRefused('That picture is larger than 15 MB.')
    const reader = res.body?.getReader()
    if (!reader) throw new PictureRefused('The picture could not be fetched from that link.')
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
  throw new PictureRefused('The picture could not be fetched from that link: too many redirects.')
}

/** Fetch a picture from a link, check it, and keep it in the seat's Omniply library. Returns our own copy. */
export async function takeInPicture(userId: string, link: string): Promise<{ url: string; mimeType: string }> {
  const bytes = await fetchPicture(link)
  const mimeType = sniffImageMime(bytes)
  if (!mimeType) throw new PictureRefused('That link does not lead to a picture (JPEG, PNG, GIF or WebP). A video must first be uploaded to the media storage of your Omniply CRM.')
  const { url, path } = await uploadImageToStorage(`data:${mimeType};base64,${bytes.toString('base64')}`, userId, `from-assistant.${EXT[mimeType]}`)
  await prisma.media.create({ data: { userId, s3Key: path, url, source: 'upload', mimeType, title: 'Added through your AI assistant' } })
  return { url, mimeType }
}
