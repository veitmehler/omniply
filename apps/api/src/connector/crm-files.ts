/**
 * Client AI connector: a file of the practice's CRM media storage under an address of our own.
 *
 * The storage serves its files from the CRM vendor's own domain (seen 2026-12-30 on the demo account's first
 * uploaded picture). Two standing rules met there: the vendor is never named to a client, and every answer passes
 * the brand replacement, which cut such an address in two, so the picture could be neither shown nor used. A
 * change of domain does not help: the practice's own CRM address serves the app, not the files (tried the same day).
 *
 * So a client's assistant is given an address on the connector's own name. It carries the real address, signed by
 * us: only an address we handed out is ever passed through, so this is not a way to fetch anything else through
 * our server. create_post reads the real address back out of it.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { assertSafePublicUrl } from '../lib/ssrf'
import { connectorBase, connectorOn } from './config'

export const FILES_PATH = '/files'
/** The names the storage serves files under. A link elsewhere is never signed. */
const STORAGE_HOSTS = new Set(['files.leadconnectorhq.com', 'storage.googleapis.com', 'assets.cdn.filesafe.space'])
const MAX_LINK = 1500

/** The signing key, drawn from a secret the server already holds for its own sign-ins. Null where there is none. */
function key(): Buffer | null {
  const secret = process.env.EMBED_JWT_SECRET
  return secret ? createHmac('sha256', secret).update('connector-file-link-v1').digest() : null
}
const signatureOf = (url: string, k: Buffer): string => createHmac('sha256', k).update(url).digest('base64url').slice(0, 24)

function storageUrl(link: string): URL | null {
  try {
    const u = new URL(link)
    return u.protocol === 'https:' && STORAGE_HOSTS.has(u.hostname.toLowerCase()) && link.length <= MAX_LINK ? u : null
  } catch {
    return null
  }
}

/**
 * The address a client's assistant is given for a file of the media storage. A link that is not the storage's, or a
 * server without the connector's own name or a signing secret, gets the link back as it is.
 */
export function neutralLink(realUrl: string): string {
  const u = storageUrl(realUrl)
  const k = key()
  if (!u || !k || !connectorOn()) return realUrl
  // The file's own name stays readable at the end, so that a picture and a video are still told apart by it.
  const name = encodeURIComponent(decodeURIComponent(u.pathname.split('/').pop() || 'file').replace(/[^\w.\- ]+/g, '-')) || 'file'
  return `${connectorBase()}${FILES_PATH}/${Buffer.from(realUrl).toString('base64url')}.${signatureOf(realUrl, k)}/${name}`
}

/** Whether a link is one of our own addresses for a storage file (whatever its signature says). */
export function looksNeutral(link: string): boolean {
  return connectorOn() && link.startsWith(`${connectorBase()}${FILES_PATH}/`)
}

/** The real address inside the token of one of our own addresses, or null where we did not sign it. Pure. */
export function realUrlOfToken(token: string): string | null {
  const k = key()
  const [body, signature, ...rest] = token.split('.')
  if (!k || !body || !signature || rest.length) return null
  let real: string
  try {
    real = Buffer.from(body, 'base64url').toString('utf8')
  } catch {
    return null
  }
  const want = Buffer.from(signatureOf(real, k))
  const got = Buffer.from(signature)
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null
  return storageUrl(real) ? real : null
}

/** The real address behind one of our own addresses, or null. */
export function realLinkOf(link: string): string | null {
  if (!looksNeutral(link)) return null
  const token = link.slice(`${connectorBase()}${FILES_PATH}/`.length).split('/')[0]
  return realUrlOfToken(token)
}

/** What is passed on from the storage's answer, and nothing else of it. */
const PASSED_ON = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']

/**
 * The file behind one of our own addresses, for passing through: its status, the headers to pass on and its body.
 * Null where the address is not one we signed, or the storage does not answer with a picture or a video.
 */
export async function openStorageFile(token: string, range?: string): Promise<{ status: 200 | 206; headers: Record<string, string>; body: ReadableStream<Uint8Array> | null } | null> {
  const real = realUrlOfToken(token)
  if (!real) return null
  await assertSafePublicUrl(real)
  const started = new AbortController()
  const timer = setTimeout(() => started.abort(), 20_000)
  try {
    // No redirect is followed: the storage answers a file's own address directly, and a redirect could lead anywhere.
    const res = await fetch(real, { redirect: 'manual', signal: started.signal, headers: range && /^bytes=[\d,\s-]+$/.test(range) ? { range } : {} })
    const type = (res.headers.get('content-type') ?? '').toLowerCase()
    if ((res.status !== 200 && res.status !== 206) || !/^(image|video)\//.test(type)) {
      await res.body?.cancel().catch(() => {})
      return null
    }
    const headers: Record<string, string> = { 'cache-control': 'public, max-age=3600', 'x-content-type-options': 'nosniff' }
    for (const h of PASSED_ON) {
      const v = res.headers.get(h)
      if (v) headers[h] = v
    }
    return { status: res.status as 200 | 206, headers, body: res.body }
  } finally {
    clearTimeout(timer)
  }
}
