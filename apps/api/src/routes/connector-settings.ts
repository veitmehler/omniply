import type { FastifyInstance } from 'fastify'
import { prisma } from '@omniply/shared'
import { requireAccount } from '../middleware/account'
import { connectionAddress, connectorOn } from '../connector/config'
import { removeConnection } from '../connector/store'
import { parseScopes } from '../connector/scopes'

/**
 * The client's own side of the AI connector, shown in Settings inside the app
 * (.plans/client-ai-connector.implementation-plan.md): turn it on or off for the account, see which chat tools
 * are connected, remove one. Any seat of the account may do all three.
 *
 *   GET    /api/connector/settings
 *   PUT    /api/connector/settings            { enabled: boolean }
 *   DELETE /api/connector/connections/:id
 */
export async function connectorSettingsRoutes(app: FastifyInstance) {
  app.get('/connector/settings', async (request, reply) => {
    const account = await requireAccount(request, reply)
    if (!account) return
    const [row, connections] = await Promise.all([
      prisma.account.findUnique({ where: { id: account.accountId }, select: { aiConnectorEnabled: true } }),
      prisma.connectorConnection.findMany({
        where: { accountId: account.accountId, revokedAt: null },
        orderBy: { createdAt: 'desc' },
        select: { id: true, scopes: true, createdAt: true, lastUsedAt: true, client: { select: { name: true } }, user: { select: { email: true, name: true } } },
      }),
    ])
    return reply.send({
      // Not offered on a server that has no public name for the connector: the card stays hidden there.
      available: connectorOn(),
      enabled: !!row?.aiConnectorEnabled,
      address: connectorOn() ? connectionAddress() : null,
      connections: connections.map((c) => ({
        id: c.id,
        tool: c.client.name,
        connectedBy: c.user.name || c.user.email,
        scopes: parseScopes(c.scopes.join(' ')),
        connectedAt: c.createdAt.toISOString(),
        lastUsedAt: c.lastUsedAt ? c.lastUsedAt.toISOString() : null,
      })),
    })
  })

  app.put<{ Body: { enabled?: unknown } }>('/connector/settings', async (request, reply) => {
    const account = await requireAccount(request, reply)
    if (!account) return
    if (typeof request.body?.enabled !== 'boolean') return reply.status(400).send({ error: 'enabled must be true or false' })
    if (!connectorOn()) return reply.status(409).send({ error: 'The connection is not available on this server.' })
    await prisma.account.update({ where: { id: account.accountId }, data: { aiConnectorEnabled: request.body.enabled } })
    request.log.info({ accountId: account.accountId, userId: account.userId, enabled: request.body.enabled }, '[connector] switched by a seat')
    return reply.send({ ok: true, enabled: request.body.enabled })
  })

  app.delete<{ Params: { id: string } }>('/connector/connections/:id', async (request, reply) => {
    const account = await requireAccount(request, reply)
    if (!account) return
    // The connection must be one of this account's: an id from elsewhere answers as if it did not exist.
    const row = await prisma.connectorConnection.findFirst({ where: { id: request.params.id, accountId: account.accountId }, select: { id: true } })
    if (!row) return reply.status(404).send({ error: 'Connection not found' })
    await removeConnection(row.id)
    request.log.info({ accountId: account.accountId, userId: account.userId, connectionId: row.id }, '[connector] connection removed by a seat')
    return reply.send({ ok: true })
  })
}
