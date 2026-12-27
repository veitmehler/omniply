import type { FastifyInstance } from 'fastify'
import { EXPORT_PATH, exportSpend, spendExportOn, tokenMatches } from '../lib/system-health/spend-link'

/**
 * The one address of the spend link (lib/system-health/spend-link.ts): what this server measured after a moment.
 * Read-only, and only amounts: when, provider, model, purpose, cost, calls, tokens. Answers only where the link's
 * secret is set and this server does not itself read another one; otherwise it does not exist (404).
 */
export async function spendLinkRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { since?: string } }>(EXPORT_PATH, async (request, reply) => {
    if (!spendExportOn()) return reply.status(404).send({ error: 'Not found' })
    if (!tokenMatches(request.headers.authorization)) return reply.status(401).send({ error: 'Unauthorized' })
    const since = request.query.since ? new Date(request.query.since) : new Date(0)
    if (Number.isNaN(since.getTime())) return reply.status(400).send({ error: 'since must be a date' })
    return reply.send(await exportSpend(since))
  })
}
