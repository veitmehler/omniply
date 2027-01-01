import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { createHash } from 'node:crypto'

vi.mock('@omniply/shared', async () => ({ prisma: (await import('./memdb')).mem.prisma }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
const sent = vi.hoisted(() => ({ mails: [] as Array<{ to: string; subject: string; text: string }> }))
vi.mock('../../lib/alerts', () => ({
  sendTransactionalEmail: async (m: { to: string; subject: string; text: string }) => {
    sent.mails.push(m)
    return true
  },
}))

import { mem } from './memdb'
import { connectorRoutes, fromOurPages } from '../routes'
import { INTERNAL_PREFIX } from '../config'
import { clientFor, isMetadataClientId, isPrivateAddress, readMetadataDocument } from '../clients'

const HOST = 'mcp.example.com'
const BASE = `https://${HOST}`
const REDIRECT = 'https://chat.example.com/callback'
const VERIFIER = 'v'.repeat(50)
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url')
const P = INTERNAL_PREFIX

let app: FastifyInstance
async function build() {
  const f = Fastify()
  await f.register(connectorRoutes, { prefix: INTERNAL_PREFIX })
  await f.ready()
  return f
}
const form = (o: Record<string, string | string[]>) => {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(o)) for (const x of Array.isArray(v) ? v : [v]) p.append(k, x)
  return p.toString()
}
const post = (path: string, body: Record<string, string | string[]>, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: P + path, headers: { host: HOST, 'content-type': 'application/x-www-form-urlencoded', origin: BASE, ...headers }, payload: form(body) })
const get = (path: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url: P + path, headers: { host: HOST, ...headers } })
const rpc = (key: string | null, message: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: P + '/mcp', headers: { host: HOST, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers }, payload: JSON.stringify(message) })
const hiddenRequest = (html: string) => /name="request" value="(req_[^"]+)"/.exec(html)?.[1] ?? ''
const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie'] ?? '').split(';')[0]

async function registered(): Promise<string> {
  const res = await app.inject({ method: 'POST', url: P + '/register', headers: { host: HOST, 'content-type': 'application/json' }, payload: JSON.stringify({ client_name: 'Chat Tool', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }) })
  expect(res.statusCode).toBe(201)
  return res.json().client_id
}
const authorizeUrl = (clientId: string, over: Record<string, string> = {}) =>
  '/authorize?' + new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: CHALLENGE, code_challenge_method: 'S256', state: 'st4te', resource: `${BASE}/mcp`, ...over }).toString()

/** The whole sign-in, as a chat tool and a person go through it. Returns the keys. */
async function connect(scopes: string[] = ['content:read', 'content:write', 'conversations', 'calendars', 'social']) {
  const clientId = await registered()
  const start = await get(authorizeUrl(clientId))
  expect(start.statusCode).toBe(200)
  const requestId = hiddenRequest(start.body)
  sent.mails.length = 0
  const codeStep = await post('/signin', { request: requestId, email: 'owner@clinic-one.test' })
  expect(codeStep.body).toContain('Check your email')
  const code = /code is (\d{3}) (\d{3})/.exec(sent.mails[0].text)!
  const consent = await post('/signin/code', { request: requestId, email: 'owner@clinic-one.test', code: code[1] + code[2] })
  expect(consent.body).toContain('Allow Chat Tool to work with Clinic One?')
  const cookie = cookieOf(consent)
  const back = await post('/consent', { request: requestId, decision: 'allow', scope: scopes }, { cookie })
  const url = new URL(/href="([^"]+)"/.exec(back.body)![1].replace(/&amp;/g, '&'))
  const token = await post('/token', { grant_type: 'authorization_code', code: url.searchParams.get('code')!, code_verifier: VERIFIER, client_id: clientId, redirect_uri: REDIRECT, resource: `${BASE}/mcp` })
  return { clientId, cookie, back: url, token, keys: token.json() as { access_token: string; refresh_token: string; scope: string; expires_in: number; token_type: string } }
}

beforeEach(async () => {
  process.env.CONNECTOR_HOST = HOST
  mem.reset()
  mem.tables.account.push({ id: 'acc1', name: 'Clinic One', status: 'active', aiConnectorEnabled: true }, { id: 'acc2', name: 'Clinic Two', status: 'active', aiConnectorEnabled: false })
  mem.tables.user.push({ id: 'u1', email: 'owner@clinic-one.test', name: 'Dr. One', accountId: 'acc1' }, { id: 'u2', email: 'owner@clinic-two.test', accountId: 'acc2' })
  sent.mails.length = 0
  app = await build()
})
afterAll(() => {
  delete process.env.CONNECTOR_HOST
})

describe('the connector answers only under its own name', () => {
  it('does not exist under any other name, or where it is not configured', async () => {
    expect((await app.inject({ method: 'GET', url: P + '/.well-known/oauth-authorization-server', headers: { host: 'svc.example.com' } })).statusCode).toBe(404)
    expect((await app.inject({ method: 'POST', url: P + '/mcp', headers: { host: 'svc.example.com', 'content-type': 'application/json' }, payload: '{}' })).statusCode).toBe(404)
    delete process.env.CONNECTOR_HOST
    expect((await get('/.well-known/oauth-authorization-server')).statusCode).toBe(404)
  })
})

describe('how a chat tool finds the sign-in', () => {
  it('is told to sign in, and where, when it calls without a key', async () => {
    const res = await rpc(null, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    expect(res.statusCode).toBe(401)
    expect(res.headers['www-authenticate']).toBe(`Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp", scope="content:read content:write conversations calendars social settings"`)
  })

  it('is told its key is no good when it sends one that opens nothing', async () => {
    const res = await rpc('oma_' + 'x'.repeat(43), { jsonrpc: '2.0', id: 1, method: 'ping' })
    expect(res.statusCode).toBe(401)
    expect(String(res.headers['www-authenticate'])).toContain('error="invalid_token"')
  })

  it('publishes where the sign-in is, under both addresses a chat tool may look', async () => {
    for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
      const doc = (await get(path)).json()
      expect(doc.resource).toBe(`${BASE}/mcp`)
      expect(doc.authorization_servers).toEqual([BASE])
      expect(doc.bearer_methods_supported).toEqual(['header'])
    }
  })

  it('publishes how the sign-in works, with everything the chat tools insist on', async () => {
    const doc = (await get('/.well-known/oauth-authorization-server')).json()
    expect(doc).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/authorize`,
      token_endpoint: `${BASE}/token`,
      registration_endpoint: `${BASE}/register`,
      response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    })
    expect(doc.scopes_supported).not.toContain('offline_access')
  })
})

describe('a client connects a chat tool', () => {
  it('goes from the chat tool to a working connection, and the first conversation works', async () => {
    const { back, token, keys } = await connect(['content:read', 'calendars'])
    expect(back.origin + back.pathname).toBe(REDIRECT)
    expect(back.searchParams.get('state')).toBe('st4te')
    expect(back.searchParams.get('iss')).toBe(BASE)
    expect(token.statusCode).toBe(200)
    expect(token.headers['cache-control']).toBe('no-store')
    expect(keys).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'content:read calendars' })

    const hello = await rpc(keys.access_token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'chat', version: '1' } } })
    expect(hello.json().result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'omniply', title: 'Omniply' } })
    expect((await rpc(keys.access_token, { jsonrpc: '2.0', method: 'notifications/initialized' })).statusCode).toBe(202)

    const tools = (await rpc(keys.access_token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json().result.tools as Array<{ name: string; annotations: { readOnlyHint: boolean } }>
    // A connection that may read content and manage appointments: the reading tools for content and none that
    // change it, and the calendar tools.
    const CALENDAR = ['list_appointments', 'get_free_times', 'book_appointment', 'move_appointment', 'cancel_appointment']
    expect(tools.map((t) => t.name)).toEqual(['whoami', 'list_content', 'get_article', 'get_newsletter', ...CALENDAR])
    expect(tools.filter((t) => !CALENDAR.includes(t.name)).every((t) => t.annotations.readOnlyHint === true)).toBe(true)

    const who = (await rpc(keys.access_token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'whoami', arguments: {} } })).json().result
    expect(who.isError).toBe(false)
    expect(who.structuredContent).toMatchObject({ account: 'Clinic One', connectedBy: 'Dr. One', connectedFrom: 'Chat Tool', allowed: ['Read your articles and newsletters', 'See and change appointments'] })
    expect(JSON.parse(who.content[0].text)).toEqual(who.structuredContent)
  })

  it('shows a chat tool only the tools its connection may use', async () => {
    const { keys } = await connect(['calendars'])
    const tools = (await rpc(keys.access_token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json().result.tools as Array<{ name: string }>
    expect(tools.map((t) => t.name)).toEqual(['whoami', 'list_appointments', 'get_free_times', 'book_appointment', 'move_appointment', 'cancel_appointment'])
    const call = (await rpc(keys.access_token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_content' } })).json()
    expect(call.error.code).toBe(-32602)
  })

  it('remembers the browser: the second chat tool goes straight to the connect page', async () => {
    const { cookie } = await connect()
    const second = await registered()
    const res = await get(authorizeUrl(second), { cookie })
    expect(res.body).toContain('Allow Chat Tool to work with Clinic One?')
    expect(res.body).not.toContain('Send me a code')
  })

  it('lets a remembered browser sign in with a different address, and forgets the first person', async () => {
    const { cookie } = await connect()
    const second = await registered()
    const consent = await get(authorizeUrl(second), { cookie })
    expect(consent.body).toContain('Use a different email address')
    const requestId = hiddenRequest(consent.body)
    const other = await post('/signin/other', { request: requestId }, { cookie })
    expect(other.body).toContain('Send me a code')
    expect(String(other.headers['set-cookie'])).toContain('Max-Age=0')
    // The old cookie opens nothing any more: neither a new request nor a connect decision on this one.
    expect((await get(authorizeUrl(second), { cookie })).body).toContain('Send me a code')
    const decided = await post('/consent', { request: requestId, decision: 'allow', scope: ['content:read'] }, { cookie })
    expect(decided.body).toContain('Please sign in again.')
    // Sent from another website it does nothing.
    const { cookie: again } = await connect()
    const third = hiddenRequest((await get(authorizeUrl(second), { cookie: again })).body)
    expect((await post('/signin/other', { request: third }, { cookie: again, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' })).statusCode).toBe(403)
    expect((await get(authorizeUrl(second), { cookie: again })).body).toContain('Allow Chat Tool to work with Clinic One?')
  })

  it('sends the pages with the headers that keep them from being framed, cached or scripted', async () => {
    const res = await get(authorizeUrl(await registered()))
    expect(res.headers['x-frame-options']).toBe('DENY')
    expect(res.headers['cache-control']).toBe('no-store')
    expect(String(res.headers['content-security-policy'])).toContain("default-src 'none'")
    expect(res.body).not.toContain('<script')
  })
})

describe('what the sign-in refuses', () => {
  it('never sends the person anywhere for an unknown chat tool or a redirect address it did not register', async () => {
    const unknown = await get(authorizeUrl('cc_' + 'z'.repeat(43)))
    expect(unknown.statusCode).toBe(400)
    expect(unknown.headers.location).toBeUndefined()
    const wrong = await get(authorizeUrl(await registered(), { redirect_uri: 'https://evil.example.com/steal' }))
    expect(wrong.statusCode).toBe(400)
    expect(wrong.headers.location).toBeUndefined()
    expect(wrong.body).toContain('not one it registered')
  })

  it('sends a known chat tool back with the reason when its request is incomplete', async () => {
    const clientId = await registered()
    const noPkce = await get(authorizeUrl(clientId, { code_challenge: '' }))
    expect(noPkce.statusCode).toBe(302)
    expect(new URL(String(noPkce.headers.location)).searchParams.get('error')).toBe('invalid_request')
    const plain = await get(authorizeUrl(clientId, { code_challenge_method: 'plain' }))
    expect(new URL(String(plain.headers.location)).searchParams.get('error')).toBe('invalid_request')
    const other = await get(authorizeUrl(clientId, { resource: 'https://svc.example.com/mcp' }))
    expect(new URL(String(other.headers.location)).searchParams.get('error')).toBe('invalid_target')
    const implicit = await get(authorizeUrl(clientId, { response_type: 'token' }))
    expect(new URL(String(implicit.headers.location)).searchParams.get('error')).toBe('unsupported_response_type')
  })

  it('says the same thing for an address that is no client, and sends it nothing', async () => {
    const requestId = hiddenRequest((await get(authorizeUrl(await registered()))).body)
    const stranger = await post('/signin', { request: requestId, email: 'nobody@nowhere.test' })
    const switchedOff = await post('/signin', { request: requestId, email: 'owner@clinic-two.test' })
    expect(stranger.body).toContain('Check your email')
    expect(switchedOff.body).toContain('Check your email')
    expect(sent.mails).toHaveLength(0)
    const tried = await post('/signin/code', { request: requestId, email: 'nobody@nowhere.test', code: '123456' })
    expect(tried.body).toContain('That code did not work')
    expect(tried.headers['set-cookie']).toBeUndefined()
  })

  it('does not accept a form sent from another website, or a connect decision without a signed-in browser', async () => {
    const requestId = hiddenRequest((await get(authorizeUrl(await registered()))).body)
    expect((await post('/signin', { request: requestId, email: 'owner@clinic-one.test' }, { origin: 'https://evil.example.com' })).statusCode).toBe(403)
    const noSession = await post('/consent', { request: requestId, decision: 'allow', scope: ['content:read'] })
    expect(noSession.body).toContain('Please sign in again')
    expect(mem.tables.connectorAuthCode).toHaveLength(0)
  })

  it('connects nothing when the client cancels or switches everything off', async () => {
    const { cookie } = await connect()
    for (const body of [{ decision: 'deny', scope: ['content:read'] }, { decision: 'allow', scope: [] as string[] }]) {
      const requestId = hiddenRequest((await get(authorizeUrl(await registered()), { cookie })).body)
      const before = mem.tables.connectorAuthCode.length
      const res = await post('/consent', { request: requestId, ...body }, { cookie })
      expect(res.body).toContain('error=access_denied')
      expect(mem.tables.connectorAuthCode.length).toBe(before)
    }
  })

  it('gives a chat tool only what it asked for, even if the form is sent with more', async () => {
    const clientId = await registered()
    const { cookie } = await connect()
    const requestId = hiddenRequest((await get(authorizeUrl(clientId, { scope: 'content:read' }), { cookie })).body)
    const back = await post('/consent', { request: requestId, decision: 'allow', scope: ['content:read', 'conversations', 'calendars'] }, { cookie })
    const code = new URL(/href="([^"]+)"/.exec(back.body)![1].replace(/&amp;/g, '&')).searchParams.get('code')!
    const keys = (await post('/token', { grant_type: 'authorization_code', code, code_verifier: VERIFIER, client_id: clientId })).json()
    expect(keys.scope).toBe('content:read')
  })

  it('refuses a code traded with the wrong verifier, and a code traded twice', async () => {
    const { clientId, cookie } = await connect()
    const fresh = async () => {
      const requestId = hiddenRequest((await get(authorizeUrl(clientId), { cookie })).body)
      const back = await post('/consent', { request: requestId, decision: 'allow', scope: ['content:read'] }, { cookie })
      return new URL(/href="([^"]+)"/.exec(back.body)![1].replace(/&amp;/g, '&')).searchParams.get('code')!
    }
    const bad = await post('/token', { grant_type: 'authorization_code', code: await fresh(), code_verifier: 'w'.repeat(50), client_id: clientId })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error).toBe('invalid_grant')
    const code = await fresh()
    expect((await post('/token', { grant_type: 'authorization_code', code, code_verifier: VERIFIER, client_id: clientId })).statusCode).toBe(200)
    expect((await post('/token', { grant_type: 'authorization_code', code, code_verifier: VERIFIER, client_id: clientId })).json().error).toBe('invalid_grant')
  })

  it('answers a dead renewal key with the one error chat tools act on, and renews a live one', async () => {
    const { clientId, keys } = await connect()
    const next = await post('/token', { grant_type: 'refresh_token', refresh_token: keys.refresh_token, client_id: clientId })
    expect(next.statusCode).toBe(200)
    expect(next.json().access_token).not.toBe(keys.access_token)
    const again = await post('/token', { grant_type: 'refresh_token', refresh_token: keys.refresh_token, client_id: clientId })
    expect(again.statusCode).toBe(400)
    expect(again.json().error).toBe('invalid_grant')
    expect((await post('/token', { grant_type: 'password', client_id: clientId })).json().error).toBe('unsupported_grant_type')
  })

  it('stops a connection the moment the account turns the connector off', async () => {
    const { keys } = await connect()
    mem.tables.account[0].aiConnectorEnabled = false
    expect((await rpc(keys.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).statusCode).toBe(401)
  })
})

describe('a form sent by a real browser', () => {
  // Found on the first real try (2026-12-27): the phone's browser sent "Origin: null" and the form was refused.
  it('is accepted when the browser hides where it came from, as browsers do under some privacy settings', async () => {
    const requestId = hiddenRequest((await get(authorizeUrl(await registered()))).body)
    const hiddenOrigin = await post('/signin', { request: requestId, email: 'owner@clinic-one.test' }, { origin: 'null' })
    expect(hiddenOrigin.statusCode).toBe(200)
    expect(hiddenOrigin.body).toContain('Check your email')
    const sameOrigin = await post('/signin', { request: requestId, email: 'owner@clinic-one.test' }, { origin: 'null', 'sec-fetch-site': 'same-origin' })
    expect(sameOrigin.statusCode).toBe(200)
  })

  it('is refused, with a page and not a raw error, when the browser says it came from another site', async () => {
    const requestId = hiddenRequest((await get(authorizeUrl(await registered()))).body)
    const res = await post('/signin', { request: requestId, email: 'owner@clinic-one.test' }, { 'sec-fetch-site': 'cross-site' })
    expect(res.statusCode).toBe(403)
    expect(res.body).toContain('This form could not be accepted')
    expect(sent.mails).toHaveLength(0)
  })

  it('knows our own forms by what the browser reports', () => {
    expect(fromOurPages({ 'sec-fetch-site': 'same-origin', origin: 'null' })).toBe(true)
    expect(fromOurPages({ 'sec-fetch-site': 'same-site', origin: BASE })).toBe(false)
    expect(fromOurPages({ origin: BASE })).toBe(true)
    expect(fromOurPages({ origin: 'null' })).toBe(true)
    expect(fromOurPages({})).toBe(true)
    expect(fromOurPages({ origin: 'https://evil.example.com' })).toBe(false)
  })

  it('does not hide the origin of its own forms any more', async () => {
    const res = await get(authorizeUrl(await registered()))
    expect(res.headers['referrer-policy']).toBe('same-origin')
  })
})

describe('the conversation protocol', () => {
  it('offers its newest older version to a chat tool that asks for one it does not know', async () => {
    const { keys } = await connect()
    const res = await rpc(keys.access_token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } })
    expect(res.json().result.protocolVersion).toBe('2025-11-25')
  })

  it('speaks the 2026-07-28 revision too: no opening exchange, every answer complete in itself', async () => {
    const { keys } = await connect()
    const modern = { 'mcp-protocol-version': '2026-07-28' }
    const meta = { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } }
    const discover = (await rpc(keys.access_token, { jsonrpc: '2.0', id: 1, method: 'server/discover', params: meta }, { ...modern, 'mcp-method': 'server/discover' })).json().result
    expect(discover).toMatchObject({ resultType: 'complete', capabilities: { tools: {} }, cacheScope: 'private' })
    expect(discover.supportedVersions).toContain('2026-07-28')
    const list = (await rpc(keys.access_token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: meta }, { ...modern, 'mcp-method': 'tools/list' })).json().result
    expect(list.resultType).toBe('complete')
    expect(list.ttlMs).toBeGreaterThan(0)
    const call = await rpc(keys.access_token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { ...meta, name: 'whoami', arguments: {} } }, { ...modern, 'mcp-method': 'tools/call', 'mcp-name': 'whoami' })
    expect(call.json().result.structuredContent.account).toBe('Clinic One')
    const mismatch = await rpc(keys.access_token, { jsonrpc: '2.0', id: 4, method: 'tools/list', params: meta }, { ...modern, 'mcp-method': 'tools/call' })
    expect(mismatch.statusCode).toBe(400)
    expect(mismatch.json().error.code).toBe(-32020)
    const unknown = await rpc(keys.access_token, { jsonrpc: '2.0', id: 5, method: 'resources/list', params: meta }, { ...modern, 'mcp-method': 'resources/list' })
    expect(unknown.statusCode).toBe(404)
  })

  it('names the versions it speaks when asked for one it has never heard of', async () => {
    const { keys } = await connect()
    const res = await rpc(keys.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'mcp-protocol-version': '2031-01-01' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatchObject({ code: -32022, data: { requested: '2031-01-01' } })
  })

  it('takes one message at a time, has no stream to listen on, and refuses a web page on plain http', async () => {
    const { keys } = await connect()
    expect((await rpc(keys.access_token, [{ jsonrpc: '2.0', id: 1, method: 'ping' }])).statusCode).toBe(400)
    const listen = await app.inject({ method: 'GET', url: P + '/mcp', headers: { host: HOST, authorization: `Bearer ${keys.access_token}` } })
    expect(listen.statusCode).toBe(405)
    expect(listen.headers.allow).toBe('POST')
    expect((await rpc(keys.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'http://192.168.1.20' })).statusCode).toBe(403)
    expect((await rpc(keys.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'https://chat.example.com' })).statusCode).toBe(200)
  })
})

describe('a chat tool that introduces itself by a published document', () => {
  const ID = 'https://chat.example.com/oauth/client.json'
  const doc = { client_id: ID, client_name: 'Published Tool', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }
  const fetcher = (body: unknown, status = 200) => vi.fn(async () => ({ ok: status < 300, status, headers: { get: () => null }, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) }))
  const publicNet = async () => ['203.0.113.10']

  it('knows such an id by its form', () => {
    expect(isMetadataClientId(ID)).toBe(true)
    expect(isMetadataClientId('https://chat.example.com')).toBe(false)
    expect(isMetadataClientId('https://chat.example.com/')).toBe(false)
    expect(isMetadataClientId('http://chat.example.com/client.json')).toBe(false)
    expect(isMetadataClientId('https://user:pw@chat.example.com/client.json')).toBe(false)
    expect(isMetadataClientId('https://chat.example.com/a/../client.json')).toBe(false)
    expect(isMetadataClientId('https://chat.example.com/client.json#x')).toBe(false)
  })

  it('reads the document once, keeps what it said, and does not read it again within a day', async () => {
    const f = fetcher(doc)
    const first = await clientFor(ID, { resolver: publicNet, fetcher: f })
    expect(first).toMatchObject({ id: ID, kind: 'metadata', name: 'Published Tool', redirectUris: [REDIRECT] })
    await clientFor(ID, { resolver: publicNet, fetcher: f })
    expect(f).toHaveBeenCalledTimes(1)
    expect((f.mock.calls[0] as unknown[])[1]).toMatchObject({ redirect: 'error' })
  })

  it('refuses a document that names another id, carries a secret, or lists a redirect address on plain http', () => {
    expect(readMetadataDocument(ID, { ...doc, client_id: 'https://other.example.com/client.json' })).toHaveProperty('error')
    expect(readMetadataDocument(ID, { ...doc, client_secret: 's' })).toHaveProperty('error')
    expect(readMetadataDocument(ID, { ...doc, token_endpoint_auth_method: 'client_secret_post' })).toHaveProperty('error')
    expect(readMetadataDocument(ID, { ...doc, redirect_uris: ['http://evil.example.com/cb'] })).toHaveProperty('error')
    expect(readMetadataDocument(ID, { ...doc, client_name: '' })).toHaveProperty('error')
    expect(readMetadataDocument(ID, 'not an object')).toHaveProperty('error')
  })

  it('never reads from an address inside a private network, and never keeps a failed reading', async () => {
    expect(isPrivateAddress('10.0.0.5')).toBe(true)
    expect(isPrivateAddress('127.0.0.1')).toBe(true)
    expect(isPrivateAddress('169.254.169.254')).toBe(true)
    expect(isPrivateAddress('192.168.1.1')).toBe(true)
    expect(isPrivateAddress('100.72.17.10')).toBe(true)
    expect(isPrivateAddress('::1')).toBe(true)
    expect(isPrivateAddress('fd00::1')).toBe(true)
    expect(isPrivateAddress('203.0.113.10')).toBe(false)
    const f = fetcher(doc)
    expect(await clientFor(ID, { resolver: async () => ['203.0.113.10', '10.0.0.5'], fetcher: f })).toHaveProperty('error')
    expect(f).not.toHaveBeenCalled()
    expect(await clientFor(ID, { resolver: publicNet, fetcher: fetcher('nope', 500) })).toHaveProperty('error')
    expect(await clientFor(ID, { resolver: publicNet, fetcher: fetcher('x'.repeat(20000)) })).toHaveProperty('error')
    expect(mem.tables.connectorClient).toHaveLength(0)
  })

  it('can sign in like any other chat tool', async () => {
    mem.tables.connectorClient.push({ id: ID, kind: 'metadata', name: 'Published Tool', redirectUris: [REDIRECT], fetchedAt: new Date() })
    const res = await get(authorizeUrl(ID))
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('Connect Published Tool to Omniply')
  })
})
