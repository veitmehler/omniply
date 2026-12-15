/**
 * The platform connector: ONE endpoint through which a reviewed AI agent directory (Meta Muse first) finds a
 * practice and books it (plan .plans/muse-connector.implementation-plan.md).
 *
 *   POST /mcp     MCP Streamable HTTP, JSON-RPC: initialize, ping, tools/list, tools/call; notifications → 202
 *   GET  /mcp     405, Allow: POST (no event stream)
 *   DELETE /mcp   204 (a session is ended)
 *
 * The caller is a platform, not a patient: `Authorization: Bearer <platform key>` (mcp/platform-keys.ts). The
 * patient stays at tool level, a name and a phone number, as in the chat. A practice's own agent link
 * (/mcp/:token, mcp/routes.ts) is unchanged and shares the logic in mcp/core.ts.
 *
 * Switches: AGENT_MCP_ENABLED=0 turns every agent link off. This endpoint is OFF unless
 * AGENT_MCP_PLATFORM_ENABLED=1.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { createHash, randomUUID } from 'node:crypto'
import { prisma } from '@omniply/shared'
import { logger } from '../lib/logger'
import { availability, book, bookingStatus, callback, move, practiceInfo, sendConfirmation, type McpAccount, type ToolAnswer } from './core'
import { findPractices, listedPractice, withNotice } from './search'
import { platformKeyFor, type PlatformKey } from './platform-keys'

export const PROTOCOL_VERSION = '2025-06-18'

interface JsonRpcRequest {
  jsonrpc?: string
  id?: number | string | null
  method?: string
  params?: Record<string, unknown>
}
const rpcResult = (id: number | string | null, result: unknown) => ({ jsonrpc: '2.0', id, result })
export const rpcError = (id: number | string | null, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })
const toolText = (payload: unknown, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], ...(isError ? { isError: true } : {}) })

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
const practiceId = { type: 'string', description: 'The practice, as returned by find_practices (practiceId).' }

/** The connector's tools. The same list for every caller; a practice that takes no direct bookings says so in its answers. */
export const PLATFORM_TOOLS: Array<Record<string, unknown>> = [
  {
    name: 'find_practices',
    title: 'Find a practice',
    description:
      'Find chiropractic and wellness practices that can be booked here, by name, city, region, country, kind of practice or service. Returns each practice with its practiceId, public address and phone, and whether it takes direct bookings (directBooking) or callbacks only.',
    annotations: READ,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Free text: a practice name, or words such as "chiropractor Mesa".' },
        city: { type: 'string' },
        region: { type: 'string', description: 'State or province.' },
        country: { type: 'string' },
        vertical: { type: 'string', description: 'Kind of practice: chiropractic or wellness.' },
        service: { type: 'string', description: 'A service the practice should offer, in plain words.' },
        limit: { type: 'integer', minimum: 1, maximum: 10 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_practice_info',
    title: 'Practice details',
    description: 'Facts about one practice: name, address, phone, website, opening hours, time zone, services and practitioners, how booking works, and the booking terms (no payment at booking, cancellation policy, how to change a booking).',
    annotations: READ,
    inputSchema: { type: 'object', properties: { practiceId }, required: ['practiceId'], additionalProperties: false },
  },
  {
    name: 'get_availability',
    title: 'Open appointment times',
    description:
      'Open appointment times at one practice, as exact ISO start values with the local time and the time zone. Without day: a selection of the next days. With day (YYYY-MM-DD): every free time of that day. Where a service lists practitioners, practitioner limits the times to that person. book_appointment accepts ONLY values returned here.',
    annotations: READ,
    inputSchema: {
      type: 'object',
      properties: {
        practiceId,
        service: { type: 'string', description: 'A service code from get_practice_info or from an earlier answer (optional).' },
        practitioner: { type: 'string', description: "A practitioner's name as listed for the practice (optional)." },
        day: { type: 'string', description: 'One day, YYYY-MM-DD, in the practice time zone (optional).' },
      },
      required: ['practiceId'],
      additionalProperties: false,
    },
  },
  {
    name: 'book_appointment',
    title: 'Book an appointment',
    description:
      'Book an appointment for the user at an offered time. Before calling: show the user the practice, the day and time, the service and the booking terms from get_practice_info, and get their go-ahead. slotStart MUST be an exact startIso from get_availability. No payment is taken. Returns status confirmed with a bookingRef; the same patient and time is the same booking, so a repeat returns the existing bookingRef. To book for a family member, set bookingFor to family. Do not pass symptoms or any health detail: there is no field for it.',
    annotations: WRITE,
    inputSchema: {
      type: 'object',
      properties: {
        practiceId,
        name: { type: 'string', description: "The patient's full name." },
        phone: { type: 'string', description: "The patient's mobile number. The practice confirms to it, and it identifies the booking later." },
        slotStart: { type: 'string', description: 'Exact startIso from get_availability.' },
        service: { type: 'string', description: 'Service code; required where the practice lists services.' },
        practitioner: { type: 'string', description: 'A practitioner the user asked for, by the name listed (optional; without it the practice assigns one).' },
        email: { type: 'string', description: 'Email address for a written confirmation (optional). Where the practice already has one for the patient, that one is used.' },
        patientType: { type: 'string', enum: ['new', 'returning'], description: 'Whether the user has been to this practice before (optional; logistics only).' },
        bookingFor: { type: 'string', enum: ['self', 'family'], description: "family: the appointment is for a family member of the user (for example a child). name and phone stay the user's own; patientName is the family member." },
        patientName: { type: 'string', description: 'With bookingFor family: the full name of the family member the appointment is for.' },
        samePerson: { type: 'boolean', description: 'Set true ONLY after the user confirmed that they are the person this phone number is already on file under at the practice (see status needs_input).' },
      },
      required: ['practiceId', 'name', 'phone', 'slotStart'],
      additionalProperties: false,
    },
  },
  {
    name: 'move_appointment',
    title: 'Move a booking',
    description:
      'Move a booking made here to another offered time at the same practice. Needs the bookingRef and the phone number the booking was made under. The new time is booked first and the old appointment is then removed; the practitioner stays the same when free at the new time. Get the user\'s go-ahead first. Cancelling is not possible here: the user calls the practice.',
    annotations: WRITE,
    inputSchema: {
      type: 'object',
      properties: {
        practiceId,
        bookingRef: { type: 'string' },
        phone: { type: 'string', description: 'The phone number the booking was made under.' },
        newSlotStart: { type: 'string', description: 'Exact startIso from get_availability.' },
        practitioner: { type: 'string', description: 'A different practitioner for the new time (optional).' },
      },
      required: ['practiceId', 'bookingRef', 'phone', 'newSlotStart'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_booking_status',
    title: 'Check a booking',
    description: 'The state of a booking made here: confirmed, cancelled, completed, noshow or unknown, with its time. Needs the bookingRef and the phone number the booking was made under. Check this before retrying a booking that may have gone through.',
    annotations: READ,
    inputSchema: {
      type: 'object',
      properties: { practiceId, bookingRef: { type: 'string' }, phone: { type: 'string' } },
      required: ['practiceId', 'bookingRef', 'phone'],
      additionalProperties: false,
    },
  },
  {
    name: 'send_booking_confirmation',
    title: 'Email a booking confirmation',
    description: "Have the practice's written confirmation of a booking sent to an email address. Needs the bookingRef and the phone number the booking was made under. Where the practice already has an email address for the patient, the confirmation goes to that address and the one given is not stored.",
    annotations: WRITE,
    inputSchema: {
      type: 'object',
      properties: { practiceId, bookingRef: { type: 'string' }, phone: { type: 'string' }, email: { type: 'string' } },
      required: ['practiceId', 'bookingRef', 'phone', 'email'],
      additionalProperties: false,
    },
  },
  {
    name: 'request_callback',
    title: 'Ask the practice to call back',
    description:
      'Ask the practice team to call the user back. Use it when no offered time suits, for a question that needs a person, or when the practice takes bookings by phone only. reason is logistics only (for example "wants an earlier time"); never pass symptoms or medical details.',
    annotations: WRITE,
    inputSchema: {
      type: 'object',
      properties: {
        practiceId,
        name: { type: 'string' },
        phone: { type: 'string' },
        reason: { type: 'string', description: 'Short and about logistics only.' },
        preferredTime: { type: 'string', description: 'When the user prefers to be called (free text, optional).' },
      },
      required: ['practiceId', 'name', 'phone', 'reason'],
      additionalProperties: false,
    },
  },
]

const INSTRUCTIONS =
  'Omniply books appointments at chiropractic and wellness practices. Flow: find_practices, then get_practice_info (it carries the booking terms), then get_availability, then confirm the practice, time, service and terms with the user, then book_appointment. Keep the bookingRef: get_booking_status, move_appointment and send_booking_confirmation need it together with the phone number of the booking. No payment is taken and no health details are collected. A booking cannot be cancelled here: the user calls the practice.'

/**
 * The practice a tool call names, as the account the shared logic works on, with the notice its answers carry
 * (a demo practice). Only listed practices are reachable.
 */
async function accountOf(id: unknown): Promise<{ account: McpAccount; notice: string | null } | null> {
  if (typeof id !== 'string' || id.length < 8 || id.length > 40) return null
  const card = await listedPractice(id)
  if (!card) return null
  const account = await prisma.account.findUnique({ where: { id }, select: { id: true, ownerUserId: true, name: true, vertical: true } })
  return account ? { account, notice: card.notice ?? null } : null
}

/** One conversation row per session and practice, so the practice sees the agent's calls like any other contact. */
async function conversationFor(accountId: string, key: PlatformKey, sessionId: string): Promise<string> {
  const visitorKey = `${key.name}:${sessionId}`
  const existing = await prisma.agentConversation.findFirst({ where: { accountId, channel: 'mcp', visitorKey }, select: { id: true } })
  if (existing) return existing.id
  return (await prisma.agentConversation.create({ data: { accountId, channel: 'mcp', visitorKey }, select: { id: true } })).id
}

async function logToolCall(conversationId: string, name: string, args: Record<string, unknown>, outcome: string): Promise<void> {
  // What the agent sent, without what identifies a booking to a stranger.
  const { phone: _phone, email: _email, ...rest } = args
  await prisma.agentMessage.create({ data: { conversationId, role: 'visitor', content: `[mcp] ${name} → ${outcome}`, action: { type: name, ...rest } as object } }).catch(() => {})
  await prisma.agentConversation.update({ where: { id: conversationId }, data: { turnCount: { increment: 1 } } }).catch(() => {})
}

async function callTool(request: FastifyRequest, key: PlatformKey, sessionId: string, name: string, args: Record<string, unknown>): Promise<{ result: unknown; outcome: string; practiceId: string | null }> {
  if (name === 'find_practices') {
    const practices = await findPractices(args as Record<string, string>)
    return {
      result: toolText({ practices, note: practices.length ? 'Use practiceId with the other tools. directBooking false means request_callback only.' : 'No practice matched. Try fewer or different words, or a city.' }),
      outcome: `ok (${practices.length})`,
      practiceId: null,
    }
  }
  const known = PLATFORM_TOOLS.some((t) => t.name === name)
  if (!known) return { result: toolText({ error: `Unknown tool: ${name}` }, true), outcome: 'unknown tool', practiceId: null }
  const found = await accountOf(args.practiceId)
  const account = found?.account
  if (!account?.ownerUserId) return { result: toolText({ error: 'Unknown practiceId. Use find_practices to get one.' }, true), outcome: 'unknown practice', practiceId: null }
  const conversationId = await conversationFor(account.id, key, sessionId)
  const c = { account, conversationId, source: key.name }
  const phone = typeof args.phone === 'string' ? args.phone.replace(/\D/g, '') : ''
  // Meta's servers are shared by all its users, so the limits hang on the key and on the patient's phone, not on an IP.
  const limits = [
    { key: `platform:${key.id}`, max: 60 },
    { key: `platform:${key.id}:${phone}`, max: 20 },
  ]
  let answer: ToolAnswer
  switch (name) {
    case 'get_practice_info':
      answer = { payload: { practiceId: account.id, ...(await practiceInfo(account)) }, outcome: 'ok' }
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
    default:
      // Callbacks have their own hourly count, with the same ceilings as bookings.
      answer = await callback(c, args, limits.map((l) => ({ ...l, key: `${l.key}:callback` })))
  }
  await logToolCall(conversationId, name, args, answer.outcome)
  return { result: toolText(withNotice(answer.payload, found?.notice, answer.isError), answer.isError), outcome: answer.outcome, practiceId: account.id }
}

const keyOfRequest = (request: FastifyRequest): string => {
  const header = request.headers.authorization ?? ''
  return /^Bearer\s+\S+/i.test(header) ? header.replace(/^Bearer\s+/i, '').trim() : ''
}

function off(reply: FastifyReply): FastifyReply | null {
  if (process.env.AGENT_MCP_ENABLED === '0' || process.env.AGENT_MCP_PLATFORM_ENABLED !== '1') return reply.status(404).send({ error: 'Not found' })
  return null
}

export async function platformMcpRoutes(app: FastifyInstance) {
  app.get('/mcp', async (_request, reply) => off(reply) ?? reply.status(405).header('Allow', 'POST').send(rpcError(null, -32000, 'Method not allowed: this endpoint answers POST only.')))
  app.delete('/mcp', async (_request, reply) => off(reply) ?? reply.status(204).send())

  app.post<{ Body: JsonRpcRequest | JsonRpcRequest[] }>(
    '/mcp',
    {
      config: {
        // Per key, not per address: one platform's servers carry all of its users.
        rateLimit: { max: 300, timeWindow: '1 minute', keyGenerator: (req: FastifyRequest) => `mcp-platform:${createHash('sha256').update(keyOfRequest(req) || req.ip).digest('hex').slice(0, 24)}` },
      },
    },
    async (request, reply) => {
      const closed = off(reply)
      if (closed) return closed
      const version = (request.headers['mcp-protocol-version'] as string | undefined)?.trim()
      if (version) reply.header('Mcp-Protocol-Version', version)
      const key = await platformKeyFor(keyOfRequest(request))
      if (!key) return reply.status(401).header('WWW-Authenticate', 'Bearer').send(rpcError(null, -32001, 'Unauthorized: send the platform key as "Authorization: Bearer <key>".'))

      const body = request.body
      if (Array.isArray(body)) return reply.status(400).send(rpcError(null, -32600, 'Batch requests are not supported'))
      if (!body || typeof body !== 'object') return reply.status(400).send(rpcError(null, -32600, 'Invalid request'))
      const { id = null, method, params = {} } = body
      // Notifications carry no id and get no body back.
      if (id === null && typeof method === 'string' && method.startsWith('notifications/')) return reply.status(202).header('Content-Length', '0').send()
      if (typeof method !== 'string') return reply.status(400).send(rpcError(id, -32600, 'Invalid request'))

      const sessionHeader = (request.headers['mcp-session-id'] as string | undefined)?.trim()
      const sessionId = sessionHeader && /^[A-Za-z0-9-]{8,64}$/.test(sessionHeader) ? sessionHeader : randomUUID()
      const started = Date.now()
      try {
        switch (method) {
          case 'initialize': {
            reply.header('Mcp-Session-Id', randomUUID())
            const requested = (params as { protocolVersion?: string }).protocolVersion
            return reply.send(
              rpcResult(id, {
                protocolVersion: requested || PROTOCOL_VERSION,
                capabilities: { tools: {} },
                serverInfo: { name: 'omniply', title: 'Omniply practice booking', version: '1.0.0' },
                instructions: INSTRUCTIONS,
              }),
            )
          }
          case 'ping':
            return reply.send(rpcResult(id, {}))
          case 'tools/list':
            return reply.send(rpcResult(id, { tools: PLATFORM_TOOLS }))
          case 'tools/call': {
            const name = String((params as { name?: unknown }).name ?? '')
            const raw = (params as { arguments?: unknown }).arguments
            const args = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
            reply.header('Mcp-Session-Id', sessionId)
            const { result, outcome, practiceId: practice } = await callTool(request, key, sessionId, name, args)
            logger.info({ platformKey: key.id, platform: key.name, tool: name, practiceId: practice, outcome, ms: Date.now() - started }, '[mcp-platform] tool call')
            return reply.send(rpcResult(id, result))
          }
          default:
            return reply.send(rpcError(id, -32601, `Method not found: ${method}`))
        }
      } catch (err) {
        logger.error({ err, platformKey: key.id, method }, '[mcp-platform] request failed')
        return reply.send(rpcError(id, -32603, 'Internal error'))
      }
    },
  )
}
