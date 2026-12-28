import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import Fastify from 'fastify'

vi.mock('@omniply/shared', async () => ({ prisma: (await import('../../connector/__tests__/memdb')).mem.prisma }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
const who = vi.hoisted(() => ({ account: { userId: 'u1', accountId: 'acc1', ownerUserId: 'u1', memberUserIds: ['u1'] } as Record<string, unknown> | undefined }))
vi.mock('../../middleware/account', () => ({
  requireAccount: async (_req: unknown, reply: { status: (c: number) => { send: (b: unknown) => void } }) => {
    if (!who.account) reply.status(401).send({ error: 'Unauthorized' })
    return who.account
  },
}))

import { mem } from '../../connector/__tests__/memdb'
import { connectorSettingsRoutes } from '../connector-settings'

async function build() {
  const app = Fastify()
  await app.register(connectorSettingsRoutes)
  await app.ready()
  return app
}

beforeEach(() => {
  process.env.CONNECTOR_HOST = 'mcp.example.com'
  who.account = { userId: 'u1', accountId: 'acc1', ownerUserId: 'u1', memberUserIds: ['u1'] }
  mem.reset()
  mem.tables.account.push({ id: 'acc1', name: 'Clinic One', status: 'active', aiConnectorEnabled: false }, { id: 'acc2', name: 'Clinic Two', status: 'active', aiConnectorEnabled: true })
  mem.tables.user.push({ id: 'u1', email: 'owner@clinic-one.test', name: 'Dr. One', accountId: 'acc1' }, { id: 'u2', email: 'owner@clinic-two.test', name: null, accountId: 'acc2' })
  mem.tables.connectorClient.push({ id: 'cc1', name: 'Chat Tool' })
  mem.tables.connectorConnection.push(
    { id: 'mine', accountId: 'acc1', userId: 'u1', clientId: 'cc1', scopes: ['content:read', 'calendars'], revokedAt: null, createdAt: new Date('2027-01-02T10:00:00Z'), lastUsedAt: new Date('2027-01-03T10:00:00Z') },
    { id: 'removed-before', accountId: 'acc1', userId: 'u1', clientId: 'cc1', scopes: ['content:read'], revokedAt: new Date(), createdAt: new Date('2027-01-01T10:00:00Z'), lastUsedAt: null },
    { id: 'theirs', accountId: 'acc2', userId: 'u2', clientId: 'cc1', scopes: ['content:read'], revokedAt: null, createdAt: new Date('2027-01-02T10:00:00Z'), lastUsedAt: null },
  )
  mem.tables.connectorToken.push({ id: 't1', connectionId: 'mine', accessHash: 'h1' }, { id: 't2', connectionId: 'theirs', accessHash: 'h2' })
  mem.tables.connectorAction.push({ id: 'a1', accountId: 'acc1', tool: 'whoami', kind: 'read', ok: true, clientName: 'Chat Tool', summary: null, before: null, after: null, at: new Date('2027-01-03T10:00:00Z') }, { id: 'a2', accountId: 'acc2', tool: 'whoami', kind: 'read', ok: true, clientName: 'Chat Tool', summary: null, before: null, after: null, at: new Date('2027-01-03T10:00:00Z') })
})
afterAll(() => { delete process.env.CONNECTOR_HOST })

describe('the client’s own side of the AI connector', () => {
  it('needs a signed-in member', async () => {
    who.account = undefined
    const app = await build()
    expect((await app.inject({ method: 'GET', url: '/connector/settings' })).statusCode).toBe(401)
    expect((await app.inject({ method: 'PUT', url: '/connector/settings', payload: { enabled: true } })).statusCode).toBe(401)
    expect((await app.inject({ method: 'DELETE', url: '/connector/connections/mine' })).statusCode).toBe(401)
  })

  it('shows the switch, the address, this account’s live connections and its own actions only', async () => {
    const app = await build()
    const body = (await app.inject({ method: 'GET', url: '/connector/settings' })).json()
    expect(body).toMatchObject({ available: true, enabled: false, address: 'https://mcp.example.com/mcp' })
    expect(body.connections).toHaveLength(1)
    expect(body.connections[0]).toMatchObject({ id: 'mine', tool: 'Chat Tool', connectedBy: 'Dr. One', allowed: ['Read your articles and newsletters', 'See and change appointments'] })
    expect(body.activity.map((a: { id: string }) => a.id)).toEqual(['a1'])
  })

  it('hides the card’s offer on a server that has no public name for the connector', async () => {
    delete process.env.CONNECTOR_HOST
    const app = await build()
    const body = (await app.inject({ method: 'GET', url: '/connector/settings' })).json()
    expect(body).toMatchObject({ available: false, address: null })
    expect((await app.inject({ method: 'PUT', url: '/connector/settings', payload: { enabled: true } })).statusCode).toBe(409)
  })

  it('turns the connector on and off for the member’s own account only', async () => {
    const app = await build()
    expect((await app.inject({ method: 'PUT', url: '/connector/settings', payload: { enabled: 'yes' } })).statusCode).toBe(400)
    const on = await app.inject({ method: 'PUT', url: '/connector/settings', payload: { enabled: true } })
    expect(on.json()).toEqual({ ok: true, enabled: true })
    expect(mem.tables.account.find((a) => a.id === 'acc1')?.aiConnectorEnabled).toBe(true)
    await app.inject({ method: 'PUT', url: '/connector/settings', payload: { enabled: false } })
    expect(mem.tables.account.find((a) => a.id === 'acc1')?.aiConnectorEnabled).toBe(false)
    expect(mem.tables.account.find((a) => a.id === 'acc2')?.aiConnectorEnabled).toBe(true)
  })

  it('removes one of its own connections at once, keys included', async () => {
    const app = await build()
    expect((await app.inject({ method: 'DELETE', url: '/connector/connections/mine' })).statusCode).toBe(200)
    expect(mem.tables.connectorConnection.find((c) => c.id === 'mine')?.revokedAt).not.toBeNull()
    expect(mem.tables.connectorToken.map((t) => t.connectionId)).toEqual(['theirs'])
  })

  it('cannot remove, or even find, another account’s connection', async () => {
    const app = await build()
    expect((await app.inject({ method: 'DELETE', url: '/connector/connections/theirs' })).statusCode).toBe(404)
    expect(mem.tables.connectorConnection.find((c) => c.id === 'theirs')?.revokedAt).toBeNull()
    expect(mem.tables.connectorToken).toHaveLength(2)
  })
})
