/**
 * Client AI connector: a file of the practice's CRM media storage under an address of our own.
 *
 * The storage serves its files from the CRM vendor's own domain (seen 2026-12-30 on the demo account's first
 * uploaded picture). Two standing rules met there: the vendor is never named to a client, and every answer passes
 * the brand replacement, which cut such an address in two, so the picture could be neither shown nor used. A
 * change of domain does not help: the practice's own CRM address serves the app, not the files (tried the same day).
 *
 * So a client's assistant is given an address on the connector's own name. It carries the real address ENCRYPTED
 * with a key only this server has. The first version carried it merely encoded, and the assistant in Veit's test
 * decoded it and named the vendor from it (2026-12-30): what an assistant is handed, it reads. Only an address we
 * made opens, so this is not a way to fetch anything else through our server. create_post reads the real address
 * back out of it.
 */
import { createCipheriv, createDecipheriv, createHmac } from 'node:crypto'
import { assertSafePublicUrl } from '../lib/ssrf'
import { connectorBase, connectorOn } from './config'

export const FILES_PATH = '/files'
/** The names the storage serves files under. A link elsewhere is never taken in. */
const STORAGE_HOSTS = new Set(['files.leadconnectorhq.com', 'storage.googleapis.com', 'assets.cdn.filesafe.space'])
const MAX_LINK = 1500

/** The keys, drawn from a secret the server already holds for its own sign-ins. Null where there is none. */
function keys(): { seal: Buffer; nonce: Buffer } | null {
  const secret = process.env.EMBED_JWT_SECRET
  if (!secret) return null
  const draw = (label: string) => createHmac('sha256', secret).update(label).digest()
  return { seal: draw('connector-file-link-v2:seal'), nonce: draw('connector-file-link-v2:nonce') }
}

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
 * server without the connector's own name or a secret, gets the link back as it is.
 *
 * The same file always gets the same address (the starting value of the encryption is drawn from the address
 * itself), so a link an assistant showed earlier still names the same file later.
 */
export function neutralLink(realUrl: string): string {
  const u = storageUrl(realUrl)
  const k = keys()
  if (!u || !k || !connectorOn()) return realUrl
  const iv = createHmac('sha256', k.nonce).update(realUrl).digest().subarray(0, 12)
  const cipher = createCipheriv('aes-256-gcm', k.seal, iv)
  const sealed = Buffer.concat([iv, cipher.update(realUrl, 'utf8'), cipher.final(), cipher.getAuthTag()])
  // The file's own name stays readable at the end, so that a picture and a video are still told apart by it.
  const name = encodeURIComponent(decodeURIComponent(u.pathname.split('/').pop() || 'file').replace(/[^\w.\- ]+/g, '-')) || 'file'
  return `${connectorBase()}${FILES_PATH}/${sealed.toString('base64url')}/${name}`
}

/** Whether a link is one of our own addresses for a storage file (whatever it carries). */
export function looksNeutral(link: string): boolean {
  return connectorOn() && link.startsWith(`${connectorBase()}${FILES_PATH}/`)
}

/** The real address inside the token of one of our own addresses, or null where we did not make it. Pure. */
export function realUrlOfToken(token: string): string | null {
  const k = keys()
  if (!k || !/^[A-Za-z0-9_-]{40,2400}$/.test(token)) return null
  const sealed = Buffer.from(token, 'base64url')
  if (sealed.length < 12 + 16 + 8) return null
  try {
    const decipher = createDecipheriv('aes-256-gcm', k.seal, sealed.subarray(0, 12))
    decipher.setAuthTag(sealed.subarray(sealed.length - 16))
    const real = Buffer.concat([decipher.update(sealed.subarray(12, sealed.length - 16)), decipher.final()]).toString('utf8')
    return storageUrl(real) ? real : null
  } catch {
    // Not sealed by us, or changed on the way.
    return null
  }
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
