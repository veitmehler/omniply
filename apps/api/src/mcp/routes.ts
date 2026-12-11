/**
 * Direct agent booking — per-clinic MCP server (plan: .plans/mcp-booking-endpoint).
 *
 * POST /mcp/:token speaks the MCP Streamable-HTTP JSON-RPC subset
 * (initialize, tools/list, tools/call, ping) so protocol-speaking assistants
 * (Claude, ChatGPT, Gemini-class) can check availability and book WITHOUT a
 * browser. Every tool is a thin façade over the chat agent's battle-tested
 * executors (mcp/core.ts, shared with the platform connector in
 * mcp/platform.ts). The trust model is the public widget's (booking is a
 * front-desk capability): per-token auth, tight rate limits, E.164
 * validation, and server-side slot re-validation (a protocol client can
 * request arbitrary times; the chat UI only ever offered real ones).
 * A booking can be moved with its reference and the phone number it was made
 * under (Veit, 2026-12-10); cancelling stays with the practice.
 *
 * Kill-switch: AGENT_MCP_ENABLED=0 disables the whole surface.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { randomUUID } from 'node:crypto'
import { prisma } from '@omniply/shared'
import { logger } from '../lib/logger'
import { bookingInfoFor } from '../agent/booking'
import { availability, book, bookingStatus, callback, move, practiceInfo, sendConfirmation, underLimit, type McpAccount, type ToolAnswer } from './core'
import { platformMcpRoutes } from './platform'

const PROTOCOL_VERSION = '2025-06-18'

interface JsonRpcRequest {
  jsonrpc?: string
  id?: number | string | null
  method?: string
  params?: Record<string, unknown>
}

function rpcResult(id: number | string | null, result: unknown) {
  return { jsonrpc: '2.0', id, result }
}
function rpcError(id: number | string | null, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}
function toolText(payload: unknown, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], ...(isError ? { isError: true } : {}) }
}

/**
 * Tool definitions, gated by booking mode so agents see an honest surface. `services`: the services as an agent
 * names them (practitioners with a calendar each are one service with practitioners).
 */
export function toolDefsFor(
  bookable: boolean,
  services?: Array<{ key: string; label: string }> | null,
  practitioners = false,
): Array<Record<string, unknown>> {
  const defs: Array<Record<string, unknown>> = [
    {
      name: 'get_clinic_info',
      description:
        'Basic facts about this practice: name, phone, address, opening hours, website, how booking works here, and the booking terms.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'request_callback',
      description:
        'Ask the practice team to call the patient back. Use when no suitable slot exists, for questions needing a human, or when the practice takes bookings by phone. reason is logistics only; never pass symptoms or medical details.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: "Patient's full name" },
          phone: { type: 'string', description: "Patient's phone number (E.164 or local format)" },
          reason: { type: 'string', description: 'Short reason for the call' },
          preferredTime: { type: 'string', description: 'When the patient prefers to be called (free text)' },
        },
        required: ['name', 'phone', 'reason'],
        additionalProperties: false,
      },
    },
  ]
  if (bookable) {
    const serviceKeys = services?.map((s) => s.key) ?? []
    const multi = serviceKeys.length > 0
    const serviceMenu = multi ? services!.map((s) => `${s.key} = ${s.label}`).join(', ') : ''
    const practitioner = practitioners ? { practitioner: { type: 'string', description: "A practitioner's name as listed by get_clinic_info (optional; without it the practice assigns one)" } } : {}
    const ref = { bookingRef: { type: 'string', description: 'The bookingRef that book_appointment returned' }, phone: { type: 'string', description: 'The phone number the booking was made under' } }
    defs.splice(
      1,
      0,
      {
        name: 'get_availability',
        description: multi
          ? `Current open appointment slots PER SERVICE (${serviceMenu}). Returns exact ISO start times; book_appointment accepts ONLY these values, each valid ONLY for its own service. Pass day (YYYY-MM-DD) for every free time of one day.`
          : 'Current open appointment slots. Returns exact ISO start times; book_appointment accepts ONLY these values. Pass day (YYYY-MM-DD) for every free time of one day.',
        inputSchema: {
          type: 'object',
          properties: {
            ...(multi ? { service: { type: 'string', enum: serviceKeys, description: 'Limit the result to one service (optional)' } } : {}),
            ...practitioner,
            day: { type: 'string', description: 'One day, YYYY-MM-DD, in the practice time zone (optional)' },
          },
          additionalProperties: false,
        },
      },
      {
        name: 'book_appointment',
        description: multi
          ? 'Book an appointment at one of the offered slots. service is REQUIRED and slotStart MUST be an exact startIso that get_availability returned FOR THAT SERVICE. Returns a bookingRef; the same patient and time is the same booking.'
          : 'Book an appointment at one of the offered slots. slotStart MUST be an exact startIso value returned by get_availability. Returns a bookingRef; the same patient and time is the same booking.',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: "Patient's full name" },
            phone: { type: 'string', description: "Patient's phone number" },
            slotStart: { type: 'string', description: 'Exact startIso from get_availability' },
            ...(multi
              ? { service: { type: 'string', enum: serviceKeys, description: 'The service to book (from get_availability)' } }
              : {}),
            ...practitioner,
            email: { type: 'string', description: "Patient's email for the confirmation (optional)" },
            patientType: { type: 'string', enum: ['new', 'returning'], description: 'Whether the patient has been here before (optional; logistics only)' },
            bookingFor: { type: 'string', enum: ['self', 'family'], description: "family: the appointment is for a family member of the user (for example a child). name and phone stay the user's own; patientName is the family member." },
            patientName: { type: 'string', description: 'With bookingFor family: the full name of the family member the appointment is for.' },
            samePerson: { type: 'boolean', description: 'Set true ONLY after the user confirmed that they are the person this phone number is already on file under at the practice (see status needs_input).' },
          },
          required: multi ? ['name', 'phone', 'slotStart', 'service'] : ['name', 'phone', 'slotStart'],
          additionalProperties: false,
        },
      },
      {
        name: 'move_appointment',
        description:
          'Move a booking made here to another offered time. The new time is booked first and the old appointment is then removed; the practitioner stays the same when free. Cancelling is not possible here: the patient calls the practice.',
        inputSchema: {
          type: 'object',
          properties: { ...ref, newSlotStart: { type: 'string', description: 'Exact startIso from get_availability' }, ...practitioner },
          required: ['bookingRef', 'phone', 'newSlotStart'],
          additionalProperties: false,
        },
      },
      {
        name: 'get_booking_status',
        description: 'The state of a booking made here: confirmed, cancelled, completed, noshow or unknown, with its time.',
        inputSchema: { type: 'object', properties: ref, required: ['bookingRef', 'phone'], additionalProperties: false },
      },
      {
        name: 'send_booking_confirmation',
        description: "Have the practice's written confirmation of a booking sent to an email address. Where the practice already has an email address for the patient, the confirmation goes to that address and the one given is not stored.",
        inputSchema: { type: 'object', properties: { ...ref, email: { type: 'string' } }, required: ['bookingRef', 'phone', 'email'], additionalProperties: false },
      },
    )
  }
  return defs
}

/** In-memory booking throttle: protocol clients get 3 bookings/hour per token+IP. */
export function bookingAllowed(key: string, now = Date.now()): boolean {
  return underLimit(key, 3, now)
}

async function accountForToken(token: string): Promise<McpAccount | null> {
  if (!token || token.length < 12) return null
  return prisma.account.findUnique({
    where: { agentMcpToken: token },
    select: { id: true, ownerUserId: true, name: true, vertical: true },
  })
}

/** Session id ↔ agent_conversations row (channel 'mcp'), created lazily. */
async function conversationFor(accountId: string, sessionId: string | undefined): Promise<string> {
  if (sessionId) {
    const existing = await prisma.agentConversation.findFirst({
      where: { id: sessionId, accountId, channel: 'mcp' },
      select: { id: true },
    })
    if (existing) return existing.id
  }
  const created = await prisma.agentConversation.create({
    data: { accountId, channel: 'mcp', visitorKey: `mcp:${randomUUID()}` },
    select: { id: true },
  })
  return created.id
}

async function logToolCall(conversationId: string, name: string, args: unknown, outcome: string): Promise<void> {
  await prisma.agentMessage
    .create({
      data: {
        conversationId,
        role: 'visitor',
        content: `[mcp] ${name} → ${outcome}`,
        action: (typeof args === 'object' && args !== null ? { type: name, ...args } : { type: name }) as object,
      },
    })
    .catch(() => {})
  // turnCount gates the finalizer (and with it the AI Activity dashboard
  // record) — MCP conversations never bumped it, so protocol bookings were
  // invisible to both (found via Veit's widget count, 2026-10-21).
  await prisma.agentConversation
    .update({ where: { id: conversationId }, data: { turnCount: { increment: 1 } } })
    .catch(() => {})
}

/** The services and practitioners an agent is shown for this practice's tool list. */
async function surfaceFor(account: McpAccount): Promise<{ bookable: boolean; services: Array<{ key: string; label: string }> | null; practitioners: boolean }> {
  const booking = await bookingInfoFor(account.id, account.ownerUserId!, 'availability')
  return {
    bookable: booking.bookable,
    services: booking.services ? booking.services.map((s) => ({ key: s.key, label: s.label })) : null,
    practitioners: Boolean(booking.who?.members.length),
  }
}

export async function mcpRoutes(app: FastifyInstance) {
  // Whatever goes wrong on an agent link is answered in the protocol's own shape, never as an HTML or a bare
  // error object: a reviewer's client must be able to read it (plan muse-connector, protocol hygiene).
  app.setErrorHandler((error: { statusCode?: number; code?: string; message?: string }, request, reply) => {
    const status = error.statusCode ?? 500
    if (status === 429) return reply.status(429).send(rpcError(null, -32000, 'Rate limit exceeded. Retry after the time in the Retry-After header.'))
    if (status === 400 || String(error.code ?? '').startsWith('FST_ERR_CTP')) return reply.status(400).send(rpcError(null, -32700, 'Parse error: the body is not valid JSON.'))
    if (status === 413) return reply.status(413).send(rpcError(null, -32600, 'Request too large.'))
    logger.error({ err: error, url: request.url }, '[mcp] request failed before a handler ran')
    return reply.status(500).send(rpcError(null, -32603, 'Internal error'))
  })
  // A body that is empty (a DELETE, a bare GET with a content type) is not a parse error; a broken one is.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
    const text = typeof body === 'string' ? body.trim() : ''
    if (!text) return done(null, undefined)
    try {
      done(null, JSON.parse(text))
    } catch {
      done(Object.assign(new Error('Parse error'), { statusCode: 400 }), undefined)
    }
  })
  await app.register(platformMcpRoutes)

  app.post<{ Params: { token: string }; Body: JsonRpcRequest | JsonRpcRequest[] }>(
    '/mcp/:token',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      if (process.env.AGENT_MCP_ENABLED === '0') return reply.status(404).send({ error: 'Not found' })
      const account = await accountForToken(request.params.token)
      if (!account?.ownerUserId) return reply.status(404).send({ error: 'Not found' })

      const body = request.body
      if (Array.isArray(body)) {
        return reply.status(400).send(rpcError(null, -32600, 'Batch requests are not supported'))
      }
      const { id = null, method, params = {} } = body ?? {}

      // Notifications (no id): acknowledge, no body.
      if (id === null && typeof method === 'string' && method.startsWith('notifications/')) {
        return reply.status(202).send()
      }

      const sessionHeader = (request.headers['mcp-session-id'] as string | undefined)?.trim()

      try {
        switch (method) {
          case 'initialize': {
            const conversationId = await conversationFor(account.id, undefined)
            reply.header('Mcp-Session-Id', conversationId)
            const requested = (params as { protocolVersion?: string }).protocolVersion
            // Patient-facing name, never the internal account label ("<Buyer>'s
            // Account" — the exact bug the friendly-name sync exists to kill).
            const brand = await prisma.brandSettings.findFirst({
              where: { userId: account.ownerUserId! },
              select: { organizationName: true },
            })
            return reply.send(
              rpcResult(id, {
                protocolVersion: requested || PROTOCOL_VERSION,
                capabilities: { tools: {} },
                serverInfo: { name: `omniply-clinic`, title: brand?.organizationName ?? account.name ?? 'Clinic booking', version: '1.0.0' },
                instructions:
                  'Booking assistant for this practice. Call get_clinic_info first; use get_availability before book_appointment — slotStart must be an exact offered startIso. Where get_availability lists services, book_appointment also requires that service\'s key.',
              }),
            )
          }
          case 'ping':
            return reply.send(rpcResult(id, {}))
          case 'tools/list': {
            const surface = await surfaceFor(account)
            return reply.send(rpcResult(id, { tools: toolDefsFor(surface.bookable, surface.services, surface.practitioners) }))
          }
          case 'tools/call': {
            const name = String((params as { name?: unknown }).name ?? '')
            const raw = (params as { arguments?: unknown }).arguments
            const args = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
            const conversationId = await conversationFor(account.id, sessionHeader)
            reply.header('Mcp-Session-Id', conversationId)
            const result = await handleToolCall(request, account, conversationId, name, args)
            return reply.send(rpcResult(id, result))
          }
          default:
            return reply.send(rpcError(id, -32601, `Method not found: ${method}`))
        }
      } catch (err) {
        logger.error({ err, accountId: account.id, method }, '[mcp] request failed')
        return reply.send(rpcError(id, -32603, 'Internal error'))
      }
    },
  )
}

async function handleToolCall(
  request: FastifyRequest,
  account: McpAccount,
  conversationId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const c = { account, conversationId, source: 'mcp' }
  // A practice's own link is public: three bookings an hour per caller.
  const limits = [{ key: `${account.id}:${request.ip}`, max: 3 }]
  let answer: ToolAnswer
  switch (name) {
    case 'get_clinic_info':
      answer = { payload: await practiceInfo(account), outcome: 'ok' }
      break
    case 'get_availability':
      answer = await availability(account, args)
      break
    case 'book_appointment':
      answer = await book(c, args, limits)
      break
    case 'move_appointment':
      answer = await move(c, args, limits)
      break
    case 'get_booking_status':
      answer = await bookingStatus(account, args)
      break
    case 'send_booking_confirmation':
      answer = await sendConfirmation(account, args)
      break
    case 'request_callback':
      // Callbacks have their own hourly count, with the ceiling of bookings (Veit, 2026-12-11): one caller could
      // otherwise fill a front desk's task list.
      answer = await callback(c, args, limits.map((l) => ({ ...l, key: `${l.key}:callback` })))
      break
    default:
      return toolText({ error: `Unknown tool: ${name}` }, true)
  }
  // What the agent sent, without the phone and the email.
  const { phone: _phone, email: _email, ...rest } = args
  await logToolCall(conversationId, name, rest, answer.outcome)
  return toolText(answer.payload, answer.isError)
}
