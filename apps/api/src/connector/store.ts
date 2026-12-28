/**
 * Client AI connector: what is kept, and the rules for it (.plans/client-ai-connector.implementation-plan.md).
 *
 *  - A chat tool's request to connect lives ten minutes.
 *  - The code sent to a seat's email lives ten minutes and takes five tries; at most five codes an hour per seat.
 *  - A remembered browser lives 30 days.
 *  - The one-time code a chat tool trades for its keys lives one minute and works once. A second use means it
 *    was copied: the connection it made is removed.
 *  - An access key lives one hour. A renewal key lives 60 days from its last use, works once and is replaced. A
 *    second use of a renewal key means it was copied: the connection is removed.
 *  - A connection works only while it is not removed, its account has the connector turned on, and the account is
 *    active.
 */
import { prisma } from '@omniply/shared'
import { newEmailCode, newSecret, pkceMatches, sameSecret, sha256 } from './secrets'
import { parseScopes, type Scope } from './scopes'

const MINUTE = 60 * 1000
export const AUTH_REQUEST_MS = 10 * MINUTE
export const EMAIL_CODE_MS = 10 * MINUTE
export const EMAIL_CODE_TRIES = 5
export const EMAIL_CODES_PER_HOUR = 5
export const SESSION_MS = 30 * 24 * 60 * MINUTE
export const AUTH_CODE_MS = 1 * MINUTE
export const ACCESS_MS = 60 * MINUTE
export const REFRESH_MS = 60 * 24 * 60 * MINUTE

// ── Chat tools ────────────────────────────────────────────────────────────────────────────────────────────────

export interface KnownClient {
  id: string
  kind: 'registered' | 'metadata'
  name: string
  redirectUris: string[]
}

const cleanName = (raw: unknown): string => {
  const s = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 80) : ''
  return s || 'An AI assistant'
}

/**
 * A redirect address a chat tool may name. The standard: "All redirect URIs MUST be either localhost or use
 * HTTPS". So https anywhere, or http on this machine only (command-line tools); nothing else.
 */
export function redirectUriAcceptable(uri: string): boolean {
  let u: URL
  try {
    u = new URL(uri)
  } catch {
    return false
  }
  if (u.hash || u.username || u.password) return false
  if (u.protocol === 'https:') return true
  return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]')
}

/**
 * The redirect address of this request is one the chat tool registered. Exact match, with one exception the
 * standard makes for tools running on the user's own machine: for http on this machine the port may differ.
 */
export function redirectUriMatches(registered: string[], asked: string): boolean {
  if (registered.includes(asked)) return true
  let a: URL
  try {
    a = new URL(asked)
  } catch {
    return false
  }
  const loopback = (u: URL) => u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]')
  if (!loopback(a)) return false
  return registered.some((r) => {
    try {
      const u = new URL(r)
      return loopback(u) && u.hostname === a.hostname && u.pathname === a.pathname && u.search === a.search
    } catch {
      return false
    }
  })
}

/** A chat tool registers itself. Returns its id, or the reason it is refused. */
export async function registerClient(input: { name: unknown; redirectUris: unknown; metadata: Record<string, unknown> }): Promise<{ client: KnownClient } | { error: string }> {
  const uris = Array.isArray(input.redirectUris) ? input.redirectUris.filter((u): u is string => typeof u === 'string') : []
  if (uris.length === 0 || uris.length > 10) return { error: 'redirect_uris must hold one to ten addresses' }
  if (!uris.every(redirectUriAcceptable)) return { error: 'every redirect address must be https, or http on this machine' }
  const row = await prisma.connectorClient.create({
    data: { id: newSecret('cc'), kind: 'registered', name: cleanName(input.name), redirectUris: uris, metadataJson: input.metadata as object },
    select: { id: true, name: true, redirectUris: true },
  })
  return { client: { ...row, kind: 'registered' } }
}

/** Keep (or refresh) what a chat tool's own metadata document said. The id is the document's address. */
export async function rememberMetadataClient(input: { id: string; name: unknown; redirectUris: string[]; metadata: Record<string, unknown> }): Promise<KnownClient> {
  const data = { kind: 'metadata', name: cleanName(input.name), redirectUris: input.redirectUris, metadataJson: input.metadata as object, fetchedAt: new Date() }
  const row = await prisma.connectorClient.upsert({ where: { id: input.id }, create: { id: input.id, ...data }, update: data, select: { id: true, name: true, redirectUris: true } })
  return { ...row, kind: 'metadata' }
}

export async function storedClient(id: string): Promise<(KnownClient & { fetchedAt: Date | null }) | null> {
  if (!id || id.length > 500) return null
  const row = await prisma.connectorClient.findUnique({ where: { id }, select: { id: true, kind: true, name: true, redirectUris: true, fetchedAt: true } })
  return row ? { ...row, kind: row.kind === 'metadata' ? 'metadata' : 'registered' } : null
}

// ── A request to connect, while the client signs in and agrees ────────────────────────────────────────────────

export interface AuthRequest {
  id: string
  clientId: string
  redirectUri: string
  state: string | null
  codeChallenge: string
  scopesAsked: Scope[]
  resource: string
}

export async function createAuthRequest(input: Omit<AuthRequest, 'id'>, now: Date = new Date()): Promise<string> {
  const id = newSecret('req')
  await prisma.connectorAuthRequest.create({ data: { id, ...input, expiresAt: new Date(now.getTime() + AUTH_REQUEST_MS) } })
  return id
}

export async function authRequestFor(id: string | undefined, now: Date = new Date()): Promise<AuthRequest | null> {
  if (!id || !/^req_[A-Za-z0-9_-]{20,80}$/.test(id)) return null
  const row = await prisma.connectorAuthRequest.findUnique({ where: { id } })
  if (!row || row.expiresAt <= now) return null
  return { id: row.id, clientId: row.clientId, redirectUri: row.redirectUri, state: row.state, codeChallenge: row.codeChallenge, scopesAsked: parseScopes(row.scopesAsked.join(' ')), resource: row.resource }
}

export async function closeAuthRequest(id: string): Promise<void> {
  await prisma.connectorAuthRequest.deleteMany({ where: { id } })
}

// ── Who is signing in ─────────────────────────────────────────────────────────────────────────────────────────

export interface Seat {
  userId: string
  accountId: string
  email: string
  accountName: string | null
}

/** The seat an email address belongs to, where its account has the connector turned on and is active. */
export async function seatForEmail(email: string): Promise<Seat | null> {
  const clean = email.trim().toLowerCase()
  if (!/^[^\s@]{1,64}@[^\s@]{1,190}$/.test(clean)) return null
  const user = await prisma.user.findFirst({
    where: { email: { equals: clean, mode: 'insensitive' } },
    select: { id: true, email: true, accountId: true, account: { select: { name: true, status: true, aiConnectorEnabled: true } } },
  })
  if (!user?.accountId || !user.account || !user.account.aiConnectorEnabled || user.account.status !== 'active') return null
  return { userId: user.id, accountId: user.accountId, email: user.email, accountName: user.account.name }
}

export async function seatForUser(userId: string): Promise<Seat | null> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, accountId: true, account: { select: { name: true, status: true, aiConnectorEnabled: true } } } })
  if (!user?.accountId || !user.account || !user.account.aiConnectorEnabled || user.account.status !== 'active') return null
  return { userId: user.id, accountId: user.accountId, email: user.email, accountName: user.account.name }
}

/** A new six-digit code for a seat, or null when the seat has had its five for this hour. The code is returned
 *  once, to be emailed; only its hash is kept. */
export async function newEmailCodeFor(userId: string, now: Date = new Date()): Promise<string | null> {
  const lastHour = await prisma.connectorEmailCode.count({ where: { userId, createdAt: { gt: new Date(now.getTime() - 60 * MINUTE) } } })
  if (lastHour >= EMAIL_CODES_PER_HOUR) return null
  const code = newEmailCode()
  await prisma.connectorEmailCode.create({ data: { userId, codeHash: sha256(`${userId}:${code}`), expiresAt: new Date(now.getTime() + EMAIL_CODE_MS), createdAt: now } })
  return code
}

/** The code a person typed is the newest one sent to this seat, still valid, within its five tries. One use. */
export async function emailCodeMatches(userId: string, typed: string, now: Date = new Date()): Promise<boolean> {
  const code = typed.replace(/\D/g, '')
  const row = await prisma.connectorEmailCode.findFirst({ where: { userId, usedAt: null, expiresAt: { gt: now } }, orderBy: { createdAt: 'desc' } })
  if (!row || row.attempts >= EMAIL_CODE_TRIES) return false
  const ok = code.length === 6 && sameSecret(sha256(`${userId}:${code}`), row.codeHash)
  await prisma.connectorEmailCode.update({ where: { id: row.id }, data: ok ? { usedAt: now } : { attempts: { increment: 1 } } })
  return ok
}

/** Remember this browser for 30 days. Returns the cookie value; only its hash is kept. */
export async function newSession(userId: string, now: Date = new Date()): Promise<string> {
  const value = newSecret('oms')
  await prisma.connectorSession.create({ data: { sessionHash: sha256(value), userId, expiresAt: new Date(now.getTime() + SESSION_MS) } })
  return value
}

export async function seatForSession(cookieValue: string | undefined, now: Date = new Date()): Promise<Seat | null> {
  if (!cookieValue || !/^oms_[A-Za-z0-9_-]{20,80}$/.test(cookieValue)) return null
  const row = await prisma.connectorSession.findUnique({ where: { sessionHash: sha256(cookieValue) } })
  if (!row || row.expiresAt <= now) return null
  void prisma.connectorSession.update({ where: { sessionHash: row.sessionHash }, data: { lastSeenAt: now } }).catch(() => {})
  return seatForUser(row.userId)
}

export async function endSession(cookieValue: string | undefined): Promise<void> {
  if (cookieValue) await prisma.connectorSession.deleteMany({ where: { sessionHash: sha256(cookieValue) } })
}

/**
 * The sign-off page has a sign-in of its own (Veit, 2026-12-28): a fresh code by email, good for one hour, so
 * several pieces can be approved in one sitting. The browser that is remembered for 30 days from connecting a
 * chat tool does NOT open it: an assistant that works inside the client's own browser would otherwise be
 * recognized as the client and could press the button itself.
 *
 * Kept in the same table under a fingerprint of its own, so neither kind of sign-in is ever taken for the other.
 */
export const SIGN_OFF_SESSION_MS = 60 * MINUTE
const signOffHash = (value: string): string => sha256(`sign-off:${value}`)

export async function newSignOffSession(userId: string, now: Date = new Date()): Promise<string> {
  const value = newSecret('oms')
  await prisma.connectorSession.create({ data: { sessionHash: signOffHash(value), userId, expiresAt: new Date(now.getTime() + SIGN_OFF_SESSION_MS) } })
  return value
}

export async function seatForSignOffSession(cookieValue: string | undefined, now: Date = new Date()): Promise<Seat | null> {
  if (!cookieValue || !/^oms_[A-Za-z0-9_-]{20,80}$/.test(cookieValue)) return null
  const row = await prisma.connectorSession.findUnique({ where: { sessionHash: signOffHash(cookieValue) } })
  if (!row || row.expiresAt <= now) return null
  return seatForUser(row.userId)
}

export async function endSignOffSession(cookieValue: string | undefined): Promise<void> {
  if (cookieValue) await prisma.connectorSession.deleteMany({ where: { sessionHash: signOffHash(cookieValue) } })
}

// ── Codes and keys ────────────────────────────────────────────────────────────────────────────────────────────

/** The client agreed: the one-time code the chat tool gets back through its redirect address. */
export async function newAuthCode(input: { request: AuthRequest; seat: Seat; scopes: Scope[] }, now: Date = new Date()): Promise<string> {
  const code = newSecret('omc')
  await prisma.connectorAuthCode.create({
    data: {
      codeHash: sha256(code),
      clientId: input.request.clientId,
      userId: input.seat.userId,
      accountId: input.seat.accountId,
      redirectUri: input.request.redirectUri,
      codeChallenge: input.request.codeChallenge,
      scopes: input.scopes,
      resource: input.request.resource,
      expiresAt: new Date(now.getTime() + AUTH_CODE_MS),
    },
  })
  return code
}

export interface IssuedKeys {
  accessToken: string
  refreshToken: string
  expiresIn: number
  scopes: Scope[]
}

async function issueKeys(connectionId: string, scopes: Scope[], now: Date): Promise<IssuedKeys> {
  const accessToken = newSecret('oma')
  const refreshToken = newSecret('omr')
  await prisma.connectorToken.create({
    data: {
      connectionId,
      accessHash: sha256(accessToken),
      accessExpiresAt: new Date(now.getTime() + ACCESS_MS),
      refreshHash: sha256(refreshToken),
      refreshExpiresAt: new Date(now.getTime() + REFRESH_MS),
    },
  })
  return { accessToken, refreshToken, expiresIn: Math.floor(ACCESS_MS / 1000), scopes }
}

export async function removeConnection(connectionId: string, now: Date = new Date()): Promise<void> {
  await prisma.connectorConnection.updateMany({ where: { id: connectionId, revokedAt: null }, data: { revokedAt: now } })
  await prisma.connectorToken.deleteMany({ where: { connectionId } })
}

export type GrantError = 'invalid_grant' | 'invalid_client' | 'invalid_target'

/** A chat tool trades its one-time code for keys. Everything it sends must match what the code was made for. */
export async function keysForAuthCode(
  input: { code: string; clientId: string; redirectUri: string | null; codeVerifier: string; resource: string | null },
  now: Date = new Date(),
): Promise<IssuedKeys | { error: GrantError; why: string }> {
  const row = await prisma.connectorAuthCode.findUnique({ where: { codeHash: sha256(input.code) } })
  if (!row) return { error: 'invalid_grant', why: 'unknown code' }
  if (row.usedAt) {
    // Used before: somebody has a copy. What the first use made is taken away.
    if (row.connectionId) await removeConnection(row.connectionId, now)
    return { error: 'invalid_grant', why: 'the code was already used' }
  }
  if (row.expiresAt <= now) return { error: 'invalid_grant', why: 'the code has expired' }
  if (row.clientId !== input.clientId) return { error: 'invalid_grant', why: 'the code was made for another client' }
  // Newer chat tools no longer repeat the redirect address here (the verifier below proves the same thing); one
  // that does must repeat it exactly.
  if (input.redirectUri !== null && row.redirectUri !== input.redirectUri) return { error: 'invalid_grant', why: 'the redirect address differs' }
  if (!pkceMatches(input.codeVerifier, row.codeChallenge)) return { error: 'invalid_grant', why: 'the code verifier does not match' }
  if (input.resource && input.resource !== row.resource) return { error: 'invalid_target', why: 'the resource differs' }

  // Claim the code first: of two trades arriving together only one gets through.
  const claimed = await prisma.connectorAuthCode.updateMany({ where: { codeHash: row.codeHash, usedAt: null }, data: { usedAt: now } })
  if (claimed.count === 0) return { error: 'invalid_grant', why: 'the code was already used' }

  const scopes = parseScopes(row.scopes.join(' '))
  // One connection per seat and chat tool: signing in again from the same tool replaces what it may do.
  const existing = await prisma.connectorConnection.findFirst({ where: { accountId: row.accountId, userId: row.userId, clientId: row.clientId, revokedAt: null }, select: { id: true } })
  const connection = existing
    ? await prisma.connectorConnection.update({ where: { id: existing.id }, data: { scopes }, select: { id: true } })
    : await prisma.connectorConnection.create({ data: { accountId: row.accountId, userId: row.userId, clientId: row.clientId, scopes }, select: { id: true } })
  if (existing) await prisma.connectorToken.deleteMany({ where: { connectionId: existing.id } })
  await prisma.connectorAuthCode.update({ where: { codeHash: row.codeHash }, data: { connectionId: connection.id } })
  return issueKeys(connection.id, scopes, now)
}

/** A chat tool renews its keys. The renewal key works once; a second use removes the connection. */
export async function keysForRefresh(input: { refreshToken: string; clientId: string }, now: Date = new Date()): Promise<IssuedKeys | { error: GrantError; why: string }> {
  const row = await prisma.connectorToken.findUnique({
    where: { refreshHash: sha256(input.refreshToken) },
    select: { id: true, connectionId: true, refreshExpiresAt: true, rotatedAt: true, connection: { select: { clientId: true, revokedAt: true, scopes: true } } },
  })
  if (!row) return { error: 'invalid_grant', why: 'unknown renewal key' }
  if (row.connection.clientId !== input.clientId) return { error: 'invalid_grant', why: 'the renewal key belongs to another client' }
  if (row.connection.revokedAt) return { error: 'invalid_grant', why: 'the connection was removed' }
  if (row.rotatedAt) {
    await removeConnection(row.connectionId, now)
    return { error: 'invalid_grant', why: 'the renewal key was already used; the connection was removed' }
  }
  if (!row.refreshExpiresAt || row.refreshExpiresAt <= now) return { error: 'invalid_grant', why: 'the renewal key has expired' }
  const claimed = await prisma.connectorToken.updateMany({ where: { id: row.id, rotatedAt: null }, data: { rotatedAt: now, accessExpiresAt: now } })
  if (claimed.count === 0) {
    await removeConnection(row.connectionId, now)
    return { error: 'invalid_grant', why: 'the renewal key was already used; the connection was removed' }
  }
  // Old rows of this connection whose renewal key is long spent are cleared, so the table does not grow for ever.
  void prisma.connectorToken.deleteMany({ where: { connectionId: row.connectionId, rotatedAt: { lt: new Date(now.getTime() - 24 * 60 * MINUTE) } } }).catch(() => {})
  return issueKeys(row.connectionId, parseScopes(row.connection.scopes.join(' ')), now)
}

export interface Caller {
  connectionId: string
  userId: string
  accountId: string
  clientName: string
  scopes: Scope[]
}

const touched = new Map<string, number>()

/** Whose key this is, and what it may do; null when it opens nothing (unknown, expired, removed, switched off). */
export async function callerForAccessKey(bearer: string | undefined, now: Date = new Date()): Promise<Caller | null> {
  if (!bearer || !/^oma_[A-Za-z0-9_-]{20,80}$/.test(bearer)) return null
  const row = await prisma.connectorToken.findUnique({
    where: { accessHash: sha256(bearer) },
    select: {
      accessExpiresAt: true,
      connection: { select: { id: true, userId: true, accountId: true, scopes: true, revokedAt: true, client: { select: { name: true } }, account: { select: { status: true, aiConnectorEnabled: true } } } },
    },
  })
  if (!row || row.accessExpiresAt <= now) return null
  const c = row.connection
  if (c.revokedAt || !c.account.aiConnectorEnabled || c.account.status !== 'active') return null
  // "Last used" is for the Settings list; once a minute is exact enough.
  if ((touched.get(c.id) ?? 0) < now.getTime() - MINUTE) {
    touched.set(c.id, now.getTime())
    if (touched.size > 2000) touched.clear()
    void prisma.connectorConnection.update({ where: { id: c.id }, data: { lastUsedAt: now } }).catch(() => {})
  }
  return { connectionId: c.id, userId: c.userId, accountId: c.accountId, clientName: c.client.name, scopes: parseScopes(c.scopes.join(' ')) }
}

/** What the trial and the nightly housekeeping clear: everything whose time has passed. */
export async function clearExpired(now: Date = new Date()): Promise<void> {
  await prisma.connectorAuthRequest.deleteMany({ where: { expiresAt: { lt: now } } })
  await prisma.connectorAuthCode.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 24 * 60 * MINUTE) } } })
  await prisma.connectorEmailCode.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 24 * 60 * MINUTE) } } })
  await prisma.connectorSession.deleteMany({ where: { expiresAt: { lt: now } } })
}
