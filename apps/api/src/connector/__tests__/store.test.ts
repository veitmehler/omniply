import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createHash } from 'node:crypto'

vi.mock('@omniply/shared', async () => ({ prisma: (await import('./memdb')).mem.prisma }))

import { mem } from './memdb'

import * as S from '../store'
import type { Scope } from '../scopes'

const T0 = new Date('2027-01-05T10:00:00Z')
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000)
const VERIFIER = 'v'.repeat(50)
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url')
const RESOURCE = 'https://mcp.example.com/mcp'
const REDIRECT = 'https://chat.example.com/callback'

async function world() {
  mem.reset()
  mem.tables.account.push({ id: 'acc1', name: 'Clinic One', status: 'active', aiConnectorEnabled: true }, { id: 'acc2', name: 'Clinic Two', status: 'active', aiConnectorEnabled: false })
  mem.tables.user.push({ id: 'u1', email: 'Owner@Clinic-One.test', accountId: 'acc1' }, { id: 'u2', email: 'owner@clinic-two.test', accountId: 'acc2' })
  const reg = await S.registerClient({ name: 'Chat Tool', redirectUris: [REDIRECT], metadata: {} })
  if ('error' in reg) throw new Error(reg.error)
  return reg.client
}
async function codeFor(clientId: string, scopes: Scope[] = ['content:read', 'content:write'], when = T0) {
  const seat = (await S.seatForUser('u1'))!
  const id = await S.createAuthRequest({ clientId, redirectUri: REDIRECT, state: 's', codeChallenge: CHALLENGE, scopesAsked: scopes, resource: RESOURCE }, when)
  const request = (await S.authRequestFor(id, when))!
  return S.newAuthCode({ request, seat, scopes }, when)
}
const trade = (code: string, clientId: string, over: Partial<{ redirectUri: string; codeVerifier: string; resource: string | null }> = {}, when = T0) =>
  S.keysForAuthCode({ code, clientId, redirectUri: REDIRECT, codeVerifier: VERIFIER, resource: RESOURCE, ...over }, when)

beforeEach(() => vi.clearAllMocks())

describe('a chat tool introduces itself', () => {
  it('is registered with its redirect addresses and a cleaned name', async () => {
    mem.reset()
    const out = await S.registerClient({ name: '  <b>Chat</b> Tool  ', redirectUris: [REDIRECT, 'http://127.0.0.1:7777/cb'], metadata: {} })
    expect('client' in out && out.client.id).toMatch(/^cc_/)
    expect('client' in out && out.client.name).toBe('bChat/b Tool')
  })

  it('is refused without redirect addresses, or with one that is neither https nor this machine', async () => {
    expect(await S.registerClient({ name: 'x', redirectUris: [], metadata: {} })).toHaveProperty('error')
    expect(await S.registerClient({ name: 'x', redirectUris: ['http://evil.example.com/cb'], metadata: {} })).toHaveProperty('error')
    expect(await S.registerClient({ name: 'x', redirectUris: ['javascript:alert(1)'], metadata: {} })).toHaveProperty('error')
    expect(await S.registerClient({ name: 'x', redirectUris: ['https://ok.example.com/cb#frag'], metadata: {} })).toHaveProperty('error')
  })

  it('matches a redirect address exactly, except the port on this machine', () => {
    expect(S.redirectUriMatches([REDIRECT], REDIRECT)).toBe(true)
    expect(S.redirectUriMatches([REDIRECT], REDIRECT + '/other')).toBe(false)
    expect(S.redirectUriMatches([REDIRECT], 'https://chat.example.com.evil.test/callback')).toBe(false)
    expect(S.redirectUriMatches(['http://127.0.0.1:1/cb'], 'http://127.0.0.1:53211/cb')).toBe(true)
    expect(S.redirectUriMatches(['http://127.0.0.1:1/cb'], 'http://127.0.0.1:53211/other')).toBe(false)
    expect(S.redirectUriMatches(['http://localhost/cb'], 'http://127.0.0.1:5/cb')).toBe(false)
  })
})

describe('who is signing in', () => {
  it('finds a seat by email whatever the capitals, but only where the account has the connector on', async () => {
    await world()
    expect(await S.seatForEmail('owner@clinic-one.test')).toMatchObject({ userId: 'u1', accountId: 'acc1' })
    expect(await S.seatForEmail('owner@clinic-two.test')).toBeNull()
    expect(await S.seatForEmail('nobody@nowhere.test')).toBeNull()
    expect(await S.seatForEmail('not an email')).toBeNull()
  })

  it('accepts the newest code once, within ten minutes', async () => {
    await world()
    const code = (await S.newEmailCodeFor('u1', T0))!
    expect(code).toMatch(/^\d{6}$/)
    expect(await S.emailCodeMatches('u1', code, at(11))).toBe(false)
    expect(await S.emailCodeMatches('u1', ` ${code.slice(0, 3)} ${code.slice(3)} `, at(5))).toBe(true)
    expect(await S.emailCodeMatches('u1', code, at(6))).toBe(false)
  })

  it('stops after five wrong tries, even for the right code', async () => {
    await world()
    const code = (await S.newEmailCodeFor('u1', T0))!
    const wrong = code === '000000' ? '111111' : '000000'
    for (let i = 0; i < 5; i++) expect(await S.emailCodeMatches('u1', wrong, at(1))).toBe(false)
    expect(await S.emailCodeMatches('u1', code, at(2))).toBe(false)
  })

  it('sends at most five codes an hour to one seat', async () => {
    await world()
    for (let i = 0; i < 5; i++) expect(await S.newEmailCodeFor('u1', at(i))).not.toBeNull()
    expect(await S.newEmailCodeFor('u1', at(6))).toBeNull()
    expect(await S.newEmailCodeFor('u1', at(70))).not.toBeNull()
  })

  it('never accepts a code sent to another seat', async () => {
    await world()
    mem.tables.user.push({ id: 'u3', email: 'second@clinic-one.test', accountId: 'acc1' })
    const code = (await S.newEmailCodeFor('u1', T0))!
    await S.newEmailCodeFor('u3', T0)
    expect(await S.emailCodeMatches('u3', code, at(1))).toBe(false)
  })

  it('remembers a browser for 30 days and no longer', async () => {
    await world()
    const cookie = await S.newSession('u1', T0)
    expect(await S.seatForSession(cookie, at(60))).toMatchObject({ userId: 'u1' })
    expect(await S.seatForSession(cookie, at(31 * 24 * 60))).toBeNull()
    expect(await S.seatForSession('oms_' + 'x'.repeat(43), at(1))).toBeNull()
    await S.endSession(cookie)
    expect(await S.seatForSession(cookie, at(2))).toBeNull()
  })
})

describe('trading the one-time code for keys', () => {
  it('gives keys that open exactly this seat, with the scopes the client agreed to', async () => {
    const client = await world()
    const keys = await trade(await codeFor(client.id, ['content:read']), client.id)
    if ('error' in keys) throw new Error(keys.why)
    expect(keys.accessToken).toMatch(/^oma_/)
    expect(keys.refreshToken).toMatch(/^omr_/)
    expect(keys.expiresIn).toBe(3600)
    expect(await S.callerForAccessKey(keys.accessToken, at(1))).toMatchObject({ userId: 'u1', accountId: 'acc1', scopes: ['content:read'], clientName: 'Chat Tool' })
    // Nothing a chat tool holds is stored as it is.
    expect(JSON.stringify(mem.tables)).not.toContain(keys.accessToken)
    expect(JSON.stringify(mem.tables)).not.toContain(keys.refreshToken)
  })

  it('refuses a wrong verifier, another redirect address, another client, another resource and a late code', async () => {
    const client = await world()
    expect(await trade(await codeFor(client.id), client.id, { codeVerifier: 'w'.repeat(50) })).toMatchObject({ error: 'invalid_grant' })
    expect(await trade(await codeFor(client.id), client.id, { redirectUri: 'https://other.example.com/cb' })).toMatchObject({ error: 'invalid_grant' })
    expect(await trade(await codeFor(client.id), 'cc_someone_else')).toMatchObject({ error: 'invalid_grant' })
    expect(await trade(await codeFor(client.id), client.id, { resource: 'https://other.example.com/mcp' })).toMatchObject({ error: 'invalid_target' })
    expect(await trade(await codeFor(client.id), client.id, {}, at(2))).toMatchObject({ error: 'invalid_grant' })
    expect(await trade('omc_made_up_code_that_was_never_issued_0000000', client.id)).toMatchObject({ error: 'invalid_grant' })
  })

  it('works once: a second use of the code is refused and takes away what the first use made', async () => {
    const client = await world()
    const code = await codeFor(client.id)
    const first = await trade(code, client.id)
    if ('error' in first) throw new Error(first.why)
    expect(await trade(code, client.id)).toMatchObject({ error: 'invalid_grant' })
    expect(await S.callerForAccessKey(first.accessToken, at(1))).toBeNull()
  })

  it('keeps one connection per seat and chat tool: signing in again replaces the old keys', async () => {
    const client = await world()
    const first = await trade(await codeFor(client.id, ['content:read', 'calendars']), client.id)
    const second = await trade(await codeFor(client.id, ['content:read']), client.id)
    if ('error' in first || 'error' in second) throw new Error('trade failed')
    expect(mem.tables.connectorConnection).toHaveLength(1)
    expect(await S.callerForAccessKey(first.accessToken, at(1))).toBeNull()
    expect((await S.callerForAccessKey(second.accessToken, at(1)))?.scopes).toEqual(['content:read'])
  })
})

describe('using and renewing the keys', () => {
  const connected = async () => {
    const client = await world()
    const keys = await trade(await codeFor(client.id), client.id)
    if ('error' in keys) throw new Error(keys.why)
    return { client, keys }
  }

  it('an access key stops after an hour', async () => {
    const { keys } = await connected()
    expect(await S.callerForAccessKey(keys.accessToken, at(59))).not.toBeNull()
    expect(await S.callerForAccessKey(keys.accessToken, at(61))).toBeNull()
  })

  it('a renewal gives new keys, ends the old access key, and keeps the scopes', async () => {
    const { client, keys } = await connected()
    const next = await S.keysForRefresh({ refreshToken: keys.refreshToken, clientId: client.id }, at(30))
    if ('error' in next) throw new Error(next.why)
    expect(next.accessToken).not.toBe(keys.accessToken)
    expect(await S.callerForAccessKey(keys.accessToken, at(31))).toBeNull()
    expect((await S.callerForAccessKey(next.accessToken, at(31)))?.scopes).toEqual(['content:read', 'content:write'])
  })

  it('a renewal key used a second time removes the connection: somebody has a copy', async () => {
    const { client, keys } = await connected()
    const next = await S.keysForRefresh({ refreshToken: keys.refreshToken, clientId: client.id }, at(30))
    if ('error' in next) throw new Error(next.why)
    expect(await S.keysForRefresh({ refreshToken: keys.refreshToken, clientId: client.id }, at(40))).toMatchObject({ error: 'invalid_grant' })
    expect(await S.callerForAccessKey(next.accessToken, at(41))).toBeNull()
    expect(await S.keysForRefresh({ refreshToken: next.refreshToken, clientId: client.id }, at(42))).toMatchObject({ error: 'invalid_grant' })
  })

  it('a renewal key from another chat tool, an unknown one and one unused for 60 days are refused', async () => {
    const { client, keys } = await connected()
    expect(await S.keysForRefresh({ refreshToken: keys.refreshToken, clientId: 'cc_other' }, at(5))).toMatchObject({ error: 'invalid_grant' })
    expect(await S.keysForRefresh({ refreshToken: 'omr_' + 'z'.repeat(43), clientId: client.id }, at(5))).toMatchObject({ error: 'invalid_grant' })
    expect(await S.keysForRefresh({ refreshToken: keys.refreshToken, clientId: client.id }, at(61 * 24 * 60))).toMatchObject({ error: 'invalid_grant' })
  })

  it('a removed connection opens nothing and cannot be renewed', async () => {
    const { client, keys } = await connected()
    const caller = (await S.callerForAccessKey(keys.accessToken, at(1)))!
    await S.removeConnection(caller.connectionId, at(2))
    expect(await S.callerForAccessKey(keys.accessToken, at(3))).toBeNull()
    expect(await S.keysForRefresh({ refreshToken: keys.refreshToken, clientId: client.id }, at(3))).toMatchObject({ error: 'invalid_grant' })
  })

  it('stops working the moment the account turns the connector off or is no longer active', async () => {
    const { keys } = await connected()
    mem.tables.account[0].aiConnectorEnabled = false
    expect(await S.callerForAccessKey(keys.accessToken, at(1))).toBeNull()
    mem.tables.account[0].aiConnectorEnabled = true
    mem.tables.account[0].status = 'paused'
    expect(await S.callerForAccessKey(keys.accessToken, at(1))).toBeNull()
  })

  it('takes nothing that does not look like one of our access keys', async () => {
    await connected()
    expect(await S.callerForAccessKey(undefined)).toBeNull()
    expect(await S.callerForAccessKey('Bearer something')).toBeNull()
    expect(await S.callerForAccessKey('omr_' + 'a'.repeat(43))).toBeNull()
  })
})
