/**
 * Client AI connector: which chat tool is asking (.plans/client-ai-connector.implementation-plan.md, section 5).
 *
 * A chat tool introduces itself in one of two ways, and both must work:
 *  - it registered itself with us before and got an id from us ("cc_…"); or
 *  - its id IS the https address of a small document it publishes about itself (name, redirect addresses). The
 *    standard prefers this way; we read the document and keep what it said for a day.
 *
 * Reading a document from an address a stranger supplies is the dangerous part: the address must be public https,
 * may not point into our own network, is not followed if it redirects, and the answer is small or it is refused.
 */
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { logger } from '../lib/logger'
import { redirectUriAcceptable, rememberMetadataClient, storedClient, type KnownClient } from './store'

const FETCH_TIMEOUT_MS = 5000
const MAX_DOCUMENT_BYTES = 16 * 1024
const KEEP_MS = 24 * 60 * 60 * 1000

/** The id is the https address of a metadata document, in the form the standard allows. Pure. */
export function isMetadataClientId(id: string): boolean {
  if (!id.startsWith('https://') || id.length > 500) return false
  let u: URL
  try {
    u = new URL(id)
  } catch {
    return false
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.hash) return false
  if (u.pathname === '/' || u.pathname === '') return false
  // No dot segments: the address must mean exactly what it says. The raw text is checked, since URL() resolves them.
  return !/(^|\/)\.\.?(\/|$)/.test(id.slice('https://'.length).split(/[?#]/)[0])
}

/** An address inside our own network, this machine, or a range that is not the public internet. Pure. */
export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip)
  if (kind === 4) {
    const [a, b] = ip.split('.').map(Number)
    return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a >= 224
  }
  if (kind === 6) {
    const x = ip.toLowerCase()
    if (x === '::1' || x === '::') return true
    if (x.startsWith('::ffff:')) return isPrivateAddress(x.slice(7))
    return x.startsWith('fc') || x.startsWith('fd') || x.startsWith('fe8') || x.startsWith('fe9') || x.startsWith('fea') || x.startsWith('feb') || x.startsWith('ff')
  }
  return true
}

export type Resolver = (host: string) => Promise<string[]>
const systemResolver: Resolver = async (host) => (await lookup(host, { all: true })).map((r) => r.address)

/**
 * What a metadata document says, checked: null with a reason where it may not be used.
 * The document's own client_id must be the address it was read from, letter for letter.
 */
export function readMetadataDocument(id: string, data: unknown): { name: unknown; redirectUris: string[]; metadata: Record<string, unknown> } | { error: string } {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 'the document is not a JSON object' }
  const d = data as Record<string, unknown>
  if (d.client_id !== id) return { error: 'the document names another client_id than its own address' }
  if ('client_secret' in d) return { error: 'the document carries a secret' }
  const method = d.token_endpoint_auth_method
  if (method !== undefined && method !== 'none' && method !== 'private_key_jwt') return { error: 'the document asks for a shared-secret sign-in' }
  const uris = Array.isArray(d.redirect_uris) ? d.redirect_uris.filter((u): u is string => typeof u === 'string') : []
  if (uris.length === 0 || uris.length > 20) return { error: 'the document names no usable redirect addresses' }
  if (!uris.every(redirectUriAcceptable)) return { error: 'a redirect address in the document is neither https nor this machine' }
  if (typeof d.client_name !== 'string' || !d.client_name.trim()) return { error: 'the document does not name the client' }
  // Kept: only the fields we understand, never the whole document.
  return { name: d.client_name, redirectUris: uris, metadata: { client_name: d.client_name, client_uri: typeof d.client_uri === 'string' ? d.client_uri.slice(0, 300) : undefined, token_endpoint_auth_method: method ?? 'none' } }
}

type Fetcher = (url: string, init: { redirect: 'error'; signal: AbortSignal; headers: Record<string, string> }) => Promise<{ ok: boolean; status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>

async function fetchMetadataClient(id: string, resolver: Resolver, fetcher: Fetcher): Promise<KnownClient | { error: string }> {
  const host = new URL(id).hostname
  let addresses: string[]
  try {
    addresses = isIP(host) ? [host] : await resolver(host)
  } catch {
    return { error: 'the address of the document does not resolve' }
  }
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) return { error: 'the address of the document is not on the public internet' }
  let res: Awaited<ReturnType<Fetcher>>
  try {
    res = await fetcher(id, { redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: 'application/json' } })
  } catch {
    return { error: 'the document could not be read' }
  }
  if (!res.ok) return { error: `the document answered ${res.status}` }
  const declared = Number(res.headers.get('content-length') ?? 0)
  if (declared > MAX_DOCUMENT_BYTES) return { error: 'the document is too large' }
  const text = await res.text()
  if (text.length > MAX_DOCUMENT_BYTES) return { error: 'the document is too large' }
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return { error: 'the document is not JSON' }
  }
  const read = readMetadataDocument(id, data)
  if ('error' in read) return read
  return rememberMetadataClient({ id, ...read })
}

/**
 * The chat tool behind a client_id, or the reason it is not known. A document read within the last day is used
 * as it was; an unreadable or invalid one is never kept.
 */
export async function clientFor(id: string | undefined, opts: { resolver?: Resolver; fetcher?: Fetcher; now?: Date } = {}): Promise<KnownClient | { error: string }> {
  if (!id) return { error: 'no client_id' }
  const now = opts.now ?? new Date()
  if (isMetadataClientId(id)) {
    const kept = await storedClient(id)
    if (kept && kept.kind === 'metadata' && kept.fetchedAt && now.getTime() - kept.fetchedAt.getTime() < KEEP_MS) return kept
    const fresh = await fetchMetadataClient(id, opts.resolver ?? systemResolver, opts.fetcher ?? (fetch as unknown as Fetcher))
    if ('error' in fresh) logger.warn({ clientId: id.slice(0, 200), why: fresh.error }, '[connector] a client metadata document was refused')
    return fresh
  }
  if (!/^cc_[A-Za-z0-9_-]{20,80}$/.test(id)) return { error: 'unknown client' }
  const row = await storedClient(id)
  return row && row.kind === 'registered' ? row : { error: 'unknown client' }
}
