/**
 * Client AI connector: its addresses (.plans/client-ai-connector.implementation-plan.md, section 5).
 *
 * Everything here answers only under the connector's own public name. The proxy sends that name's traffic into
 * INTERNAL_PREFIX and refuses the prefix under every other name; the first hook below checks the name again.
 *
 * Public paths (as a chat tool or a browser sees them):
 *   GET  /.well-known/oauth-protected-resource[/mcp]   where the sign-in for this connection is
 *   GET  /.well-known/oauth-authorization-server       how the sign-in works
 *   POST /register                                     a chat tool introduces itself (the older way)
 *   GET  /authorize                                    a chat tool sends the client here to sign in and agree
 *   POST /signin, /signin/code, /consent               the pages' forms
 *   POST /token                                        the chat tool trades its code, or renews its keys
 *   POST /mcp                                          the connection itself
 *   GET  /approve/:token                               the sign-off page behind a link an assistant passed on
 *   POST /approve/:token[/signin|/code|/other]         its forms; GET /approve/:token/preview is the piece itself
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { logger } from '../lib/logger'
import { sendTransactionalEmail } from '../lib/alerts'
import { Readable } from 'node:stream'
import { FILES_PATH, openStorageFile } from './crm-files'
import { INTERNAL_PREFIX, MCP_PATH, connectionAddress, connectorBase, connectorOn, isConnectorHost } from './config'
import { SCOPES, parseScopes, scopesAsked } from './scopes'
import { clientFor } from './clients'
import {
  authRequestFor,
  callerForAccessKey,
  closeAuthRequest,
  createAuthRequest,
  emailCodeMatches,
  keysForAuthCode,
  keysForRefresh,
  newAuthCode,
  newEmailCodeFor,
  newSession,
  redirectUriMatches,
  registerClient,
  seatForEmail,
  seatForSession,
  endSession,
  endSignOffSession,
  newSignOffSession,
  seatForSignOffSession,
  SIGN_OFF_SESSION_MS,
  SESSION_MS,
  type IssuedKeys,
} from './store'
import { PAGE_HEADERS, codeEmail, codePage, consentPage, emailPage, problemPage, returnPage } from './pages'
import { answerMcp } from './protocol'
import { approvalFor, reopenApproval, takeApproval, type Approval } from './approvals'
import { approvalPreview, approvalView, runSignOff } from './approval-view'
import { PREVIEW_HEADERS, SIGN_OFF_HEADERS, otherAccountPage, settingDonePage, settingSignOffPage, signOffClosedPage, signOffDonePage, signOffPage } from './approval-pages'
import { runSettingSignOff, settingView } from './setting-signoff'
import { prisma } from '@omniply/shared'

const COOKIE = 'omniply_connector'
const API_PATHS = [MCP_PATH, '/token', '/register']

type Form = Record<string, string | string[] | undefined>
const one = (v: string | string[] | undefined): string => (Array.isArray(v) ? (v[0] ?? '') : (v ?? '')).trim()
const many = (v: string | string[] | undefined): string[] => (Array.isArray(v) ? v : v ? [v] : [])

/** The sign-off page's own sign-in: one hour, and sent only to the sign-off pages. */
const SIGN_OFF_COOKIE = 'omniply_signoff'

function cookieValue(request: FastifyRequest, name: string = COOKIE): string | undefined {
  const raw = request.headers.cookie
  if (!raw) return undefined
  for (const part of raw.split(';')) {
    const [k, ...rest] = part.trim().split('=')
    if (k === name) return rest.join('=')
  }
  return undefined
}
const signOffCookie = (request: FastifyRequest) => cookieValue(request, SIGN_OFF_COOKIE)

const page = (reply: FastifyReply, html: string, status = 200) => reply.status(status).headers(PAGE_HEADERS).send(html)

/** The way back to the chat tool, with what it needs to go on. */
function backTo(redirectUri: string, params: Record<string, string | null | undefined>): string {
  const u = new URL(redirectUri)
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v)
  // The chat tool can check that the answer came from us and from nobody else.
  u.searchParams.set('iss', connectorBase())
  return u.toString()
}

/**
 * A form on our own pages was sent from our own pages.
 *
 * Where the browser says so itself (Sec-Fetch-Site), that is taken. Otherwise the Origin must be ours, or hidden:
 * a browser sends no Origin, or "null", for a form under some privacy settings, and a real person must not be
 * locked out for that. Two other proofs stand behind this one: the request id in the form is unguessable, and the
 * remembered-browser cookie is not sent with a form posted from another site.
 */
export function fromOurPages(headers: { origin?: string; 'sec-fetch-site'?: string | string[] }): boolean {
  const site = Array.isArray(headers['sec-fetch-site']) ? headers['sec-fetch-site'][0] : headers['sec-fetch-site']
  if (site !== undefined) return site === 'same-origin'
  const origin = headers.origin
  return origin === undefined || origin === 'null' || origin === connectorBase()
}

/** A form that did not come from our pages: a plain page, not a raw error. */
const notOurForm = (reply: FastifyReply) =>
  page(reply, problemPage({ title: 'This form could not be accepted', text: 'It did not arrive from the Omniply sign-in page.' }), 403)

const resourceMetadataUrl = () => `${connectorBase()}/.well-known/oauth-protected-resource${MCP_PATH}`

/** "Sign in first", in the form a chat tool acts on: where to find out how, and what it may ask for. */
function challenge(reply: FastifyReply, hadKey: boolean): FastifyReply {
  const parts = [`resource_metadata="${resourceMetadataUrl()}"`, `scope="${SCOPES.join(' ')}"`]
  if (hadKey) parts.unshift('error="invalid_token"')
  return reply
    .status(401)
    .header('WWW-Authenticate', `Bearer ${parts.join(', ')}`)
    .send({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Sign in to Omniply to use this connection.' } })
}

const tokenError = (reply: FastifyReply, error: string, description: string, status = 400) =>
  reply.status(status).header('Cache-Control', 'no-store').header('Pragma', 'no-cache').send({ error, error_description: description })

const tokenAnswer = (reply: FastifyReply, keys: IssuedKeys) =>
  reply
    .status(200)
    .header('Cache-Control', 'no-store')
    .header('Pragma', 'no-cache')
    .send({ access_token: keys.accessToken, token_type: 'Bearer', expires_in: keys.expiresIn, refresh_token: keys.refreshToken, scope: keys.scopes.join(' ') })

export async function connectorRoutes(app: FastifyInstance) {
  // Forms and the token request arrive form-encoded. A key that repeats (the permission switches) becomes a list.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 16 * 1024 }, (_req, body, done) => {
    const out: Form = {}
    for (const [k, v] of new URLSearchParams(String(body))) {
      const had = out[k]
      out[k] = had === undefined ? v : Array.isArray(had) ? [...had, v] : [had, v]
    }
    done(null, out)
  })

  // Second lock behind the proxy: only under the connector's own name, and only where it is configured.
  app.addHook('onRequest', async (request, reply) => {
    if (!connectorOn() || !isConnectorHost(request.headers.host)) return reply.status(404).send({ error: 'Not found' })
  })

  // The addresses a program calls (not a person's browser) may be called from a chat tool's own web page.
  app.addHook('onSend', async (request, reply) => {
    const path = request.url.slice(INTERNAL_PREFIX.length).split('?')[0]
    if (path.startsWith('/.well-known/') || API_PATHS.includes(path)) {
      reply.header('Access-Control-Allow-Origin', '*')
      reply.header('Access-Control-Expose-Headers', 'WWW-Authenticate')
    }
  })
  for (const path of ['/.well-known/*', ...API_PATHS]) {
    app.options(path, async (_request, reply) =>
      reply
        .status(204)
        .header('Access-Control-Allow-Origin', '*')
        .header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        .header('Access-Control-Allow-Headers', 'authorization, content-type, accept, mcp-protocol-version, mcp-method, mcp-name, mcp-session-id')
        .header('Access-Control-Max-Age', '600')
        .send(),
    )
  }

  // ── Where the sign-in is, and how it works ──
  const protectedResource = async (_request: FastifyRequest, reply: FastifyReply) =>
    reply.header('Cache-Control', 'public, max-age=300').send({
      resource: connectionAddress(),
      authorization_servers: [connectorBase()],
      scopes_supported: [...SCOPES],
      bearer_methods_supported: ['header'],
      resource_name: 'Omniply',
    })
  app.get('/.well-known/oauth-protected-resource', protectedResource)
  app.get(`/.well-known/oauth-protected-resource${MCP_PATH}`, protectedResource)

  app.get('/.well-known/oauth-authorization-server', async (_request, reply) =>
    reply.header('Cache-Control', 'public, max-age=300').send({
      issuer: connectorBase(),
      authorization_endpoint: `${connectorBase()}/authorize`,
      token_endpoint: `${connectorBase()}/token`,
      registration_endpoint: `${connectorBase()}/register`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [...SCOPES],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    }),
  )

  // ── A chat tool introduces itself (the older way; the newer way needs no call) ──
  app.post<{ Body: Record<string, unknown> }>('/register', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    const body = request.body && typeof request.body === 'object' ? request.body : {}
    const out = await registerClient({
      name: body.client_name,
      redirectUris: body.redirect_uris,
      metadata: { client_name: body.client_name, client_uri: body.client_uri, application_type: body.application_type, software_id: body.software_id },
    })
    if ('error' in out) return reply.status(400).send({ error: /redirect/.test(out.error) ? 'invalid_redirect_uri' : 'invalid_client_metadata', error_description: out.error })
    return reply
      .status(201)
      .header('Cache-Control', 'no-store')
      .send({
        client_id: out.client.id,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: out.client.name,
        redirect_uris: out.client.redirectUris,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      })
  })

  // ── A chat tool sends the client here ──
  app.get<{ Querystring: Record<string, string | undefined> }>('/authorize', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
    const q = request.query
    const client = await clientFor(q.client_id)
    // Unknown chat tool or a redirect address it never registered: the person is told, and is never sent anywhere.
    if ('error' in client) return page(reply, problemPage({ title: 'This connection request cannot be used', text: 'The chat tool did not identify itself in a way Omniply accepts.' }), 400)
    const redirectUri = q.redirect_uri ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : '')
    if (!redirectUri || !redirectUriMatches(client.redirectUris, redirectUri)) {
      return page(reply, problemPage({ title: 'This connection request cannot be used', text: 'The address the chat tool wants you sent back to is not one it registered.' }), 400)
    }
    const refuse = (error: string, description: string) => reply.redirect(backTo(redirectUri, { error, error_description: description, state: q.state }), 302)
    if (q.response_type !== 'code') return refuse('unsupported_response_type', 'Only response_type=code is supported.')
    if (!q.code_challenge || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge)) return refuse('invalid_request', 'A code_challenge (S256) is required.')
    if ((q.code_challenge_method ?? 'plain') !== 'S256') return refuse('invalid_request', 'code_challenge_method must be S256.')
    // The keys are made for this connection and no other.
    const resource = (q.resource ?? connectionAddress()).replace(/\/$/, '')
    if (resource !== connectionAddress()) return refuse('invalid_target', 'The resource is not this connection.')

    const requestId = await createAuthRequest({ clientId: client.id, redirectUri, state: q.state ?? null, codeChallenge: q.code_challenge, scopesAsked: scopesAsked(q.scope), resource })
    const seat = await seatForSession(cookieValue(request))
    if (seat) return page(reply, consentPage({ requestId, clientName: client.name, accountName: seat.accountName, email: seat.email, scopes: scopesAsked(q.scope) }))
    return page(reply, emailPage({ requestId, clientName: client.name }))
  })

  const expired = (reply: FastifyReply) => page(reply, problemPage({ title: 'This sign-in has expired', text: 'It was open for more than ten minutes.' }), 400)

  app.post<{ Body: Form }>('/signin', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
    if (!fromOurPages(request.headers)) return notOurForm(reply)
    const pending = await authRequestFor(one(request.body?.request))
    if (!pending) return expired(reply)
    const email = one(request.body?.email).toLowerCase().slice(0, 254)
    const client = await clientFor(pending.clientId)
    const clientName = 'error' in client ? 'your chat tool' : client.name
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return page(reply, emailPage({ requestId: pending.id, clientName, email, error: 'Please enter an email address.' }))
    const seat = await seatForEmail(email)
    if (seat) {
      const code = await newEmailCodeFor(seat.userId)
      if (code) {
        const mail = codeEmail(code)
        const sent = await sendTransactionalEmail({ to: seat.email, ...mail })
        if (!sent) logger.warn({ userId: seat.userId }, '[connector] the sign-in code could not be emailed')
      } else {
        logger.warn({ userId: seat.userId }, '[connector] a seat asked for more sign-in codes than an hour allows')
      }
    }
    // The same page whether or not the address belongs to a seat: nobody learns who is a client.
    return page(reply, codePage({ requestId: pending.id, email }))
  })

  app.post<{ Body: Form }>('/signin/code', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    if (!fromOurPages(request.headers)) return notOurForm(reply)
    const pending = await authRequestFor(one(request.body?.request))
    if (!pending) return expired(reply)
    const email = one(request.body?.email).toLowerCase().slice(0, 254)
    const seat = await seatForEmail(email)
    if (!seat || !(await emailCodeMatches(seat.userId, one(request.body?.code)))) {
      return page(reply, codePage({ requestId: pending.id, email, error: 'That code did not work. Check it, or ask for a new one.' }))
    }
    const session = await newSession(seat.userId)
    reply.header('Set-Cookie', `${COOKIE}=${session}; Max-Age=${Math.floor(SESSION_MS / 1000)}; Path=/; HttpOnly; Secure; SameSite=Lax`)
    const client = await clientFor(pending.clientId)
    return page(reply, consentPage({ requestId: pending.id, clientName: 'error' in client ? 'your chat tool' : client.name, accountName: seat.accountName, email: seat.email, scopes: pending.scopesAsked }))
  })

  // The remembered person is not the one who wants to connect (two accounts, or a shared computer): forget this
  // browser and ask for an address again. The connection request itself stays open.
  app.post<{ Body: Form }>('/signin/other', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    if (!fromOurPages(request.headers)) return notOurForm(reply)
    const pending = await authRequestFor(one(request.body?.request))
    if (!pending) return expired(reply)
    await endSession(cookieValue(request))
    reply.header('Set-Cookie', `${COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`)
    const client = await clientFor(pending.clientId)
    return page(reply, emailPage({ requestId: pending.id, clientName: 'error' in client ? 'your chat tool' : client.name }))
  })

  app.post<{ Body: Form }>('/consent', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    if (!fromOurPages(request.headers)) return notOurForm(reply)
    const pending = await authRequestFor(one(request.body?.request))
    if (!pending) return expired(reply)
    const client = await clientFor(pending.clientId)
    const clientName = 'error' in client ? 'your chat tool' : client.name
    const seat = await seatForSession(cookieValue(request))
    if (!seat) return page(reply, emailPage({ requestId: pending.id, clientName, error: 'Please sign in again.' }))
    // Only what the chat tool asked for can be switched on, and only what the client left switched on is given.
    const chosen = parseScopes(many(request.body?.scope).join(' ')).filter((s) => pending.scopesAsked.includes(s))
    await closeAuthRequest(pending.id)
    if (one(request.body?.decision) !== 'allow' || chosen.length === 0) {
      return page(reply, returnPage({ url: backTo(pending.redirectUri, { error: 'access_denied', error_description: 'The request was not allowed.', state: pending.state }), clientName, allowed: false }))
    }
    const code = await newAuthCode({ request: pending, seat, scopes: chosen })
    logger.info({ accountId: seat.accountId, userId: seat.userId, clientId: pending.clientId.slice(0, 80), scopes: chosen }, '[connector] a seat allowed a connection')
    return page(reply, returnPage({ url: backTo(pending.redirectUri, { code, state: pending.state }), clientName, allowed: true }))
  })

  // ── The chat tool trades its code, or renews its keys ──
  app.post<{ Body: Form }>('/token', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
    const b = request.body && typeof request.body === 'object' ? request.body : {}
    const grant = one(b.grant_type)
    const clientId = one(b.client_id)
    if (!clientId) return tokenError(reply, 'invalid_client', 'client_id is required.', 401)
    const resource = one(b.resource).replace(/\/$/, '') || null
    if (resource && resource !== connectionAddress()) return tokenError(reply, 'invalid_target', 'The resource is not this connection.')
    if (grant === 'authorization_code') {
      const code = one(b.code)
      const verifier = one(b.code_verifier)
      if (!code || !verifier) return tokenError(reply, 'invalid_request', 'code and code_verifier are required.')
      const out = await keysForAuthCode({ code, clientId, redirectUri: one(b.redirect_uri) || null, codeVerifier: verifier, resource })
      if ('error' in out) {
        logger.warn({ clientId: clientId.slice(0, 80), why: out.why }, '[connector] a code was not accepted')
        return tokenError(reply, out.error, 'The authorization code is not valid.')
      }
      return tokenAnswer(reply, out)
    }
    if (grant === 'refresh_token') {
      const refreshToken = one(b.refresh_token)
      if (!refreshToken) return tokenError(reply, 'invalid_request', 'refresh_token is required.')
      const out = await keysForRefresh({ refreshToken, clientId })
      if ('error' in out) {
        logger.warn({ clientId: clientId.slice(0, 80), why: out.why }, '[connector] a renewal was not accepted')
        return tokenError(reply, out.error, 'The refresh token is not valid.')
      }
      return tokenAnswer(reply, out)
    }
    return tokenError(reply, 'unsupported_grant_type', 'Use authorization_code or refresh_token.')
  })

  // ── The connection itself ──
  app.post(MCP_PATH, { config: { rateLimit: { max: 240, timeWindow: '1 minute' } } }, async (request, reply) => {
    // A web page may call this only from an https origin (or this machine): the standard's guard against a page
    // on the user's own network pretending to be a chat tool. A program sends no Origin at all.
    const origin = request.headers.origin
    if (origin !== undefined && !/^https:\/\/[^\s/]+$/.test(origin) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return reply.status(403).send({ error: 'Forbidden' })
    const header = request.headers.authorization
    const bearer = header && /^Bearer\s+/i.test(header) ? header.replace(/^Bearer\s+/i, '').trim() : undefined
    const caller = await callerForAccessKey(bearer)
    if (!caller) return challenge(reply, !!bearer)
    const headers: Record<string, string | undefined> = {}
    for (const name of ['mcp-protocol-version', 'mcp-method', 'mcp-name']) {
      const v = request.headers[name]
      headers[name] = Array.isArray(v) ? v[0] : v
    }
    const answer = await answerMcp({ headers, body: request.body, caller })
    if (answer.headers) reply.headers(answer.headers)
    return answer.body === undefined ? reply.status(answer.status).send() : reply.status(answer.status).send(answer.body)
  })
  // No stream to listen on and no session to end.
  for (const method of ['GET', 'DELETE'] as const) {
    app.route({ method, url: MCP_PATH, handler: async (_request, reply) => reply.status(405).header('Allow', 'POST').send({ error: 'Method not allowed' }) })
  }

  // ── The sign-off page: the only way content is approved from outside the app ──
  // A link alone approves nothing. The page works for a seat of the request's own account who has signed in to
  // it with a fresh code from their email (good for one hour; the browser remembered from connecting a chat tool
  // does not count), and pressing the button runs the same approval the app runs.
  type TokenParams = { Params: { token: string }; Body: Form }
  const signOffPath = (token: string) => `/approve/${encodeURIComponent(token)}`
  const closed = (reply: FastifyReply, why: 'used' | 'expired' | 'unknown') => page(reply, signOffClosedPage(why), why === 'used' ? 410 : 404)
  const signInFor = (reply: FastifyReply, token: string, error?: string, email?: string, setting = false) =>
    page(
      reply,
      emailPage({
        requestId: '',
        clientName: '',
        heading: 'Confirm it is you',
        intro: setting
          ? 'To confirm this change, enter the email address you use for your Omniply account. We will send you a six-digit code. It is asked for every time you confirm from a link, and is then good for one hour.'
          : 'To approve, enter the email address you use for your Omniply account. We will send you a six-digit code. It is asked for every time you approve from a link, and is then good for one hour.',
        action: `${signOffPath(token)}/signin`,
        error,
        email,
      }),
    )
  const usable = async (reply: FastifyReply, token: string): Promise<Approval | null> => {
    const approval = await approvalFor(token)
    if (!approval || approval.closed) {
      closed(reply, approval?.closed ?? 'unknown')
      return null
    }
    return approval
  }

  app.get<{ Params: { token: string } }>('/approve/:token', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    const approval = await usable(reply, request.params.token)
    if (!approval) return reply
    const seat = await seatForSignOffSession(signOffCookie(request))
    // The address of a browser we remember from connecting is filled in, to save typing. It opens nothing.
    if (!seat) return signInFor(reply, request.params.token, undefined, (await seatForSession(cookieValue(request)))?.email, approval.kind === 'setting')
    if (seat.accountId !== approval.accountId) return page(reply, otherAccountPage({ token: request.params.token, email: seat.email }), 403)
    if (approval.kind === 'setting') {
      const change = await settingView(approval)
      if (!change) return closed(reply, 'unknown')
      return page(reply, settingSignOffPage({ token: request.params.token, view: change, email: seat.email, accountName: seat.accountName, askedFrom: approval.clientName }))
    }
    const view = await approvalView(approval, seat)
    if (!view) return closed(reply, 'unknown')
    return reply.status(200).headers(SIGN_OFF_HEADERS).send(signOffPage({ token: request.params.token, view, email: seat.email, accountName: seat.accountName, askedFrom: approval.clientName }))
  })

  app.get<{ Params: { token: string } }>('/approve/:token/preview', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    const approval = await approvalFor(request.params.token)
    const seat = await seatForSignOffSession(signOffCookie(request))
    // The piece is shown only to a signed-in seat of its own account, and only while the link is good.
    if (!approval || approval.closed || approval.kind === 'setting' || !seat || seat.accountId !== approval.accountId) return reply.status(404).send({ error: 'Not found' })
    const html = await approvalPreview(approval)
    if (!html) return reply.status(404).send({ error: 'Not found' })
    return reply.status(200).headers(PREVIEW_HEADERS).send(html)
  })

  app.post<TokenParams>('/approve/:token/signin', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
    if (!fromOurPages(request.headers)) return notOurForm(reply)
    const token = request.params.token
    const asked = await usable(reply, token)
    if (!asked) return reply
    const setting = asked.kind === 'setting'
    const email = one(request.body?.email).toLowerCase().slice(0, 254)
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return signInFor(reply, token, 'Please enter an email address.', email, setting)
    const seat = await seatForEmail(email)
    if (seat) {
      const code = await newEmailCodeFor(seat.userId)
      if (code) {
        const sent = await sendTransactionalEmail({ to: seat.email, ...codeEmail(code, setting ? 'setting' : 'approve') })
        if (!sent) logger.warn({ userId: seat.userId }, '[connector] the sign-off code could not be emailed')
      } else {
        logger.warn({ userId: seat.userId }, '[connector] a seat asked for more sign-in codes than an hour allows')
      }
    }
    return page(reply, codePage({ requestId: '', email, action: `${signOffPath(token)}/code`, resendAction: `${signOffPath(token)}/signin` }))
  })

  app.post<TokenParams>('/approve/:token/code', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    if (!fromOurPages(request.headers)) return notOurForm(reply)
    const token = request.params.token
    if (!(await usable(reply, token))) return reply
    const email = one(request.body?.email).toLowerCase().slice(0, 254)
    const seat = await seatForEmail(email)
    if (!seat || !(await emailCodeMatches(seat.userId, one(request.body?.code)))) {
      return page(reply, codePage({ requestId: '', email, error: 'That code did not work. Check it, or ask for a new one.', action: `${signOffPath(token)}/code`, resendAction: `${signOffPath(token)}/signin` }))
    }
    const session = await newSignOffSession(seat.userId)
    reply.header('Set-Cookie', `${SIGN_OFF_COOKIE}=${session}; Max-Age=${Math.floor(SIGN_OFF_SESSION_MS / 1000)}; Path=/approve; HttpOnly; Secure; SameSite=Lax`)
    return reply.redirect(signOffPath(token), 303)
  })

  app.post<TokenParams>('/approve/:token/other', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    if (!fromOurPages(request.headers)) return notOurForm(reply)
    const token = request.params.token
    const asked = await usable(reply, token)
    if (!asked) return reply
    await endSignOffSession(signOffCookie(request))
    reply.header('Set-Cookie', `${SIGN_OFF_COOKIE}=; Max-Age=0; Path=/approve; HttpOnly; Secure; SameSite=Lax`)
    return signInFor(reply, token, undefined, undefined, asked.kind === 'setting')
  })

  app.post<TokenParams>('/approve/:token', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
    if (!fromOurPages(request.headers)) return notOurForm(reply)
    const token = request.params.token
    const approval = await usable(reply, token)
    if (!approval) return reply
    const seat = await seatForSignOffSession(signOffCookie(request))
    if (!seat) return signInFor(reply, token, 'Please sign in again.', undefined, approval.kind === 'setting')
    if (seat.accountId !== approval.accountId) return page(reply, otherAccountPage({ token, email: seat.email }), 403)
    if (one(request.body?.decision) !== 'approve') return reply.redirect(signOffPath(token), 303)
    if (approval.kind === 'setting') {
      // A change to the settings: the same steps as for a piece, with the change itself as what is confirmed.
      const change = await settingView(approval)
      if (!change) return closed(reply, 'unknown')
      const show = (error?: string) => page(reply, settingSignOffPage({ token, view: change, email: seat.email, accountName: seat.accountName, askedFrom: approval.clientName, error }))
      if (change.blocked) return show()
      if (!(await takeApproval(approval.tokenHash, seat.userId))) return closed(reply, 'used')
      const out = await runSettingSignOff(approval, seat).catch((err: unknown) => {
        logger.error({ err, accountId: approval.accountId }, '[connector] a settings sign-off failed')
        return { ok: false as const, why: 'This could not be changed just now. Nothing was changed. Please try again in a moment.' }
      })
      const note = (ok: boolean, summary: string, before?: string, after?: string) =>
        prisma.connectorAction
          .create({ data: { accountId: approval.accountId, userId: seat.userId, connectionId: approval.connectionId, clientName: approval.clientName, tool: 'sign_off', kind: 'change', ok, summary: summary.slice(0, 300), targetKind: 'setting', targetId: approval.accountId, before: before ?? null, after: after ?? null, at: new Date() } })
          .catch((err: unknown) => logger.error({ err }, '[connector] a settings sign-off could not be recorded'))
      if (!out.ok) {
        await reopenApproval(approval.tokenHash)
        await note(false, 'Sign-off on a settings change did not go through')
        return show(out.why)
      }
      await note(true, out.summary, out.before, out.after)
      logger.info({ accountId: approval.accountId, userId: seat.userId }, '[connector] a seat confirmed a settings change')
      return page(reply, settingDonePage(out.done))
    }
    const view = await approvalView(approval, seat)
    if (!view) return closed(reply, 'unknown')
    const again = (error?: string) => reply.status(200).headers(SIGN_OFF_HEADERS).send(signOffPage({ token, view, email: seat.email, accountName: seat.accountName, askedFrom: approval.clientName, error }))
    if (view.blocked) return again()
    // Taken before the approval runs, so two presses cannot both approve.
    if (!(await takeApproval(approval.tokenHash, seat.userId))) return closed(reply, 'used')
    const result = await runSignOff(approval, seat).catch((err: unknown) => {
      logger.error({ err, kind: approval.kind, targetId: approval.targetId }, '[connector] a sign-off failed')
      return { ok: false as const, why: 'This could not be approved just now. Nothing was sent or published. Please try again in a moment.' }
    })
    const record = (ok: boolean, summary: string) =>
      prisma.connectorAction
        .create({ data: { accountId: approval.accountId, userId: seat.userId, connectionId: approval.connectionId, clientName: approval.clientName, tool: 'sign_off', kind: 'change', ok, summary: summary.slice(0, 300), targetKind: approval.kind, targetId: approval.targetId, at: new Date() } })
        .catch((err: unknown) => logger.error({ err }, '[connector] a sign-off could not be recorded'))
    if (!result.ok) {
      // The approval did not happen: the link stays usable.
      await reopenApproval(approval.tokenHash)
      await record(false, `Sign-off on the ${approval.kind} “${view.title}” did not go through`)
      return again(result.why)
    }
    await record(true, `${seat.email} approved the ${approval.kind} “${view.title}” on the sign-off page`)
    logger.info({ accountId: approval.accountId, userId: seat.userId, kind: approval.kind, targetId: approval.targetId }, '[connector] a seat signed off')
    return page(reply, signOffDonePage({ title: view.title, done: result.done }))
  })

  // A person who opens the address in a browser.
  // A file of a practice's CRM media storage, under our own name (crm-files.ts). Only an address we signed opens.
  // A catch-all, not named parts: the signed part is longer than the router lets a named part be (100 characters),
  // and such an address was simply "not found" (seen on staging, 2026-12-30).
  app.get<{ Params: { '*': string } }>(`${FILES_PATH}/*`, async (request, reply) => {
    const token = String(request.params['*'] ?? '').split('/')[0]
    const file = await openStorageFile(token, typeof request.headers.range === 'string' ? request.headers.range : undefined).catch((err) => {
      logger.warn({ err }, '[connector] a storage file could not be passed through')
      return null
    })
    if (!file) return reply.status(404).send({ error: 'Not found' })
    reply.status(file.status).headers(file.headers)
    return reply.send(file.body ? Readable.fromWeb(file.body as never) : '')
  })

  app.get('/', async (_request, reply) =>
    page(reply, problemPage({ title: 'Omniply connection for AI assistants', text: `To connect your chat tool, add this address as a custom connection: ${connectionAddress()}` })),
  )
}
