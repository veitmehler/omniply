import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@omniply/shared', async () => ({ prisma: (await import('./memdb')).mem.prisma }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

import { mem } from './memdb'
import { ALLOWANCE_USED, TRY_AGAIN, VENDOR_NAMES, scrubbed, withoutVendor } from '../messages'
import { recentActions, recordAction } from '../actions'
import { connectorHousekeeping, UNUSED_CONNECTION_DAYS } from '../housekeeping'
import { TOOLS, describeTool } from '../tools'
import { INSTRUCTIONS, SERVER_INFO, answerMcp } from '../protocol'
import { SCOPE_LABELS, SCOPES } from '../scopes'
import { codeEmail, codePage, consentPage, emailPage, problemPage, returnPage } from '../pages'
import type { Caller } from '../store'

const caller: Caller = { connectionId: 'con1', userId: 'u1', accountId: 'acc1', clientName: 'Chat Tool', scopes: [...SCOPES] }
const vendorIn = (text: string) => text.match(VENDOR_NAMES)

beforeEach(() => {
  mem.reset()
  mem.tables.account.push({ id: 'acc1', name: 'Clinic One', status: 'active', aiConnectorEnabled: true })
  mem.tables.user.push({ id: 'u1', email: 'owner@clinic-one.test', name: 'Dr. One', accountId: 'acc1' })
})

describe('the CRM vendor is never named to a client', () => {
  it('finds the name in every spelling we have met', () => {
    for (const s of ['GHL', 'ghl', 'GoHighLevel', 'Go High Level', 'HighLevel', 'High Level', 'LeadConnector', 'leadconnectorhq', 'msgsndr']) expect(vendorIn(`an error from ${s} came back`), s).not.toBeNull()
    for (const s of ['highlight', 'a high level of care', 'lead generation', 'right']) expect(vendorIn(s) && s !== 'a high level of care', s).toBeFalsy()
  })

  it('is absent from every word of ours a chat tool or a client can read', () => {
    const ours = [
      INSTRUCTIONS,
      JSON.stringify(SERVER_INFO),
      JSON.stringify(TOOLS.map(describeTool)),
      JSON.stringify(SCOPE_LABELS),
      TRY_AGAIN,
      ALLOWANCE_USED,
      emailPage({ requestId: 'req_x', clientName: 'Chat Tool' }),
      codePage({ requestId: 'req_x', email: 'a@b.co' }),
      consentPage({ requestId: 'req_x', clientName: 'Chat Tool', accountName: 'Clinic One', email: 'a@b.co', scopes: [...SCOPES] }),
      returnPage({ url: 'https://chat.example.com/cb', clientName: 'Chat Tool', allowed: true }),
      problemPage({ title: 'x', text: 'y' }),
      JSON.stringify(codeEmail('123456')),
    ]
    for (const text of ours) expect(vendorIn(text), text.slice(0, 80)).toBeNull()
  })

  it('is taken out of anything that arrives from inside, however deep', () => {
    expect(withoutVendor('GHL rejected the request')).toBe('your Omniply CRM rejected the request')
    expect(withoutVendor('The HighLevel sub-account is not connected')).toBe('The your Omniply CRM is not connected')
    expect(scrubbed({ a: 'LeadConnector said no', b: [{ c: 'GoHighLevel API 401' }], n: 5, z: null })).toEqual({ a: 'your Omniply CRM said no', b: [{ c: 'your Omniply CRM API 401' }], n: 5, z: null })
  })

  it('never leaves through a tool, even when the tool itself hands it out', async () => {
    const leaky = { name: 'leaky', title: 'x', description: 'x', scope: null, kind: 'read' as const, inputSchema: {}, run: async () => ({ structured: { message: 'Could not reach GoHighLevel (ghl 502)' } }) }
    TOOLS.push(leaky)
    try {
      const res = await answerMcp({ headers: {}, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'leaky' } }, caller })
      expect(vendorIn(JSON.stringify(res.body))).toBeNull()
    } finally {
      TOOLS.pop()
    }
  })

  it('answers a tool that broke with a plain sentence and nothing from inside', async () => {
    const broken = { name: 'broken', title: 'x', description: 'x', scope: null, kind: 'change' as const, inputSchema: {}, run: async () => { throw new Error('GHL 401 Invalid JWT at client.ts:112') } }
    TOOLS.push(broken)
    try {
      const res = await answerMcp({ headers: {}, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'broken' } }, caller })
      const result = (res.body as { result: { isError: boolean; structuredContent: { error: string } } }).result
      expect(result.isError).toBe(true)
      expect(result.structuredContent.error).toBe(TRY_AGAIN)
      expect(JSON.stringify(res.body)).not.toContain('JWT')
      expect(mem.tables.connectorAction[0]).toMatchObject({ tool: 'broken', kind: 'change', ok: false })
    } finally {
      TOOLS.pop()
    }
  })
})

describe('the record of every action', () => {
  it('keeps who, from where, what and when for every use of a tool', async () => {
    await answerMcp({ headers: {}, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami' } }, caller })
    expect(mem.tables.connectorAction).toHaveLength(1)
    expect(mem.tables.connectorAction[0]).toMatchObject({ accountId: 'acc1', userId: 'u1', connectionId: 'con1', clientName: 'Chat Tool', tool: 'whoami', kind: 'read', ok: true })
  })

  it('keeps the text before and after for a change, and nothing of what a read returned', async () => {
    await recordAction({ caller, tool: 'edit_article', kind: 'change', ok: true, note: { summary: 'Shortened the second section', targetKind: 'article', targetId: 'job1', before: 'long text', after: 'short text' } })
    await recordAction({ caller, tool: 'get_article', kind: 'read', ok: true, note: { targetKind: 'article', targetId: 'job1', before: 'should not be kept', after: 'nor this' } })
    const [change, read] = mem.tables.connectorAction
    expect(change).toMatchObject({ before: 'long text', after: 'short text', summary: 'Shortened the second section' })
    expect(read).toMatchObject({ before: null, after: null })
  })

  it('lists the account’s own actions, newest first, without the texts', async () => {
    await recordAction({ caller, tool: 'whoami', kind: 'read', ok: true })
    await recordAction({ caller, tool: 'edit_article', kind: 'change', ok: true, note: { summary: 'An edit', before: 'a', after: 'b' } })
    await recordAction({ caller: { ...caller, accountId: 'acc2' }, tool: 'whoami', kind: 'read', ok: true })
    const lines = await recentActions('acc1')
    expect(lines.map((l) => l.tool)).toEqual(['edit_article', 'whoami'])
    expect(lines[0]).toMatchObject({ kind: 'change', from: 'Chat Tool', summary: 'An edit', hasBeforeAfter: true })
    expect(JSON.stringify(lines)).not.toContain('"before"')
  })

  it('never stops a tool when the record cannot be written', async () => {
    const real = mem.prisma.connectorAction.create
    mem.prisma.connectorAction.create = async () => { throw new Error('database away') }
    try {
      await expect(recordAction({ caller, tool: 'whoami', kind: 'read', ok: true })).resolves.toBeUndefined()
    } finally {
      mem.prisma.connectorAction.create = real
    }
  })
})

describe('nightly housekeeping', () => {
  const now = new Date('2027-03-01T07:20:00Z')
  const daysAgo = (n: number) => new Date(now.getTime() - n * 86400000)

  it('removes a connection nobody has used for 60 days, and leaves the ones in use', async () => {
    mem.tables.connectorClient.push({ id: 'cc1', name: 'Chat Tool' })
    mem.tables.connectorConnection.push(
      { id: 'used', accountId: 'acc1', userId: 'u1', clientId: 'cc1', revokedAt: null, createdAt: daysAgo(200), lastUsedAt: daysAgo(3) },
      { id: 'forgotten', accountId: 'acc1', userId: 'u1', clientId: 'cc1', revokedAt: null, createdAt: daysAgo(200), lastUsedAt: daysAgo(UNUSED_CONNECTION_DAYS + 1) },
      { id: 'never-used-old', accountId: 'acc1', userId: 'u1', clientId: 'cc1', revokedAt: null, createdAt: daysAgo(90), lastUsedAt: null },
      { id: 'never-used-new', accountId: 'acc1', userId: 'u1', clientId: 'cc1', revokedAt: null, createdAt: daysAgo(2), lastUsedAt: null },
    )
    mem.tables.connectorToken.push({ id: 't1', connectionId: 'forgotten', accessHash: 'h' })
    const out = await connectorHousekeeping(now)
    expect(out.removed).toBe(2)
    const state = Object.fromEntries(mem.tables.connectorConnection.map((c) => [c.id, c.revokedAt !== null]))
    expect(state).toEqual({ used: false, forgotten: true, 'never-used-old': true, 'never-used-new': false })
    expect(mem.tables.connectorToken).toHaveLength(0)
  })

  it('clears records older than 180 days and sign-in leftovers whose time has passed', async () => {
    mem.tables.connectorAction.push({ id: 'old', accountId: 'acc1', at: daysAgo(181) }, { id: 'recent', accountId: 'acc1', at: daysAgo(10) })
    mem.tables.connectorAuthRequest.push({ id: 'req_old', expiresAt: daysAgo(1) }, { id: 'req_live', expiresAt: new Date(now.getTime() + 60000) })
    mem.tables.connectorSession.push({ sessionHash: 's_old', userId: 'u1', expiresAt: daysAgo(1) })
    const out = await connectorHousekeeping(now)
    expect(out.actionsCleared).toBe(1)
    expect(mem.tables.connectorAction.map((a) => a.id)).toEqual(['recent'])
    expect(mem.tables.connectorAuthRequest.map((r) => r.id)).toEqual(['req_live'])
    expect(mem.tables.connectorSession).toHaveLength(0)
  })
})
