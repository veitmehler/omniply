import { describe, it, expect, vi, beforeEach } from 'vitest'

const db = vi.hoisted(() => ({ ghlSettings: { count: vi.fn(), updateMany: vi.fn(), update: vi.fn() } }))
const mint = vi.hoisted(() => vi.fn())
vi.mock('@omniply/shared', () => ({
  prisma: db,
  encrypt: (v: string) => `enc(${v})`,
  decrypt: (v: string) => v.replace(/^enc\((.*)\)$/, '$1'),
  ghlSettingsForUser: vi.fn(),
}))
vi.mock('../app-oauth', () => ({ mintLocationToken: (...a: unknown[]) => mint(...a) }))
vi.mock('../../logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

import { connectionChangeRefused, isManagedConnection, mayMintFor, MANAGED_CONNECTION_MESSAGE } from '../connection-guard'
import { registerGhlKeyLocation, listGhlTags } from '../client'

beforeEach(() => {
  vi.clearAllMocks()
  db.ghlSettings.updateMany.mockResolvedValue({ count: 1 })
})

describe('which CRM connections the platform holds itself', () => {
  it('knows a connection the platform made from one a member typed in', () => {
    expect(isManagedConnection({ ghlAuthType: 'oauth' })).toBe(true)
    expect(isManagedConnection({ ghlAuthType: 'pi' })).toBe(false)
    expect(isManagedConnection(null)).toBe(false)
  })

  it('fetches access with the agency grant only for a managed connection that names its CRM account', () => {
    expect(mayMintFor({ ghlAuthType: 'oauth', ghlLocationId: 'loc_1' })).toBe(true)
    expect(mayMintFor({ ghlAuthType: 'oauth', ghlLocationId: null })).toBe(false)
    expect(mayMintFor({ ghlAuthType: 'pi', ghlLocationId: 'loc_1' })).toBe(false)
  })

  it('refuses a member who points a managed connection elsewhere or types a key onto it', () => {
    const managed = { ghlAuthType: 'oauth', ghlLocationId: 'loc_mine' }
    expect(connectionChangeRefused(managed, { ghlLocationId: 'loc_other' })).toBe(MANAGED_CONNECTION_MESSAGE)
    expect(connectionChangeRefused(managed, { ghlLocationId: 'loc_mine', ghlApiKey: 'x' })).toBe(MANAGED_CONNECTION_MESSAGE)
    expect(connectionChangeRefused(managed, { ghlLocationId: ' loc_mine ' })).toBeNull()
    expect(connectionChangeRefused(managed, {})).toBeNull()
    expect(connectionChangeRefused({ ghlAuthType: 'pi', ghlLocationId: 'a' }, { ghlLocationId: 'b', ghlApiKey: 'k' })).toBeNull()
    expect(connectionChangeRefused(null, { ghlLocationId: 'b', ghlApiKey: 'k' })).toBeNull()
  })
})

describe('the retry after the CRM turns a key down', () => {
  const answers = (...list: Array<{ status: number; body: unknown }>) => {
    const f = vi.fn()
    for (const a of list) f.mockResolvedValueOnce({ ok: a.status < 300, status: a.status, text: async () => JSON.stringify(a.body) })
    vi.stubGlobal('fetch', f)
    return f
  }

  it('does not fetch access with the agency grant where no managed connection points at that CRM account', async () => {
    registerGhlKeyLocation('junk-key', 'loc_of_another_clinic')
    db.ghlSettings.count.mockResolvedValue(0)
    const f = answers({ status: 401, body: { message: 'Invalid JWT' } })
    await expect(listGhlTags('junk-key', 'loc_of_another_clinic')).rejects.toThrow()
    expect(db.ghlSettings.count).toHaveBeenCalledWith({ where: { ghlLocationId: 'loc_of_another_clinic', ghlAuthType: 'oauth' } })
    expect(mint).not.toHaveBeenCalled()
    expect(db.ghlSettings.updateMany).not.toHaveBeenCalled()
    expect(f).toHaveBeenCalledTimes(1)
  })

  it('still renews an expired key of a managed connection, and writes it only to managed rows', async () => {
    registerGhlKeyLocation('expired-key', 'loc_mine')
    db.ghlSettings.count.mockResolvedValue(1)
    mint.mockResolvedValue({ token: 'fresh-key', expiresAt: new Date('2027-01-01T00:00:00Z') })
    const f = answers({ status: 401, body: { message: 'Invalid JWT' } }, { status: 200, body: { tags: [{ id: 't1', name: 'newsletter' }] } })
    const tags = await listGhlTags('expired-key', 'loc_mine')
    expect(tags).toEqual([{ id: 't1', name: 'newsletter' }])
    expect(mint).toHaveBeenCalledWith('loc_mine')
    expect(db.ghlSettings.updateMany.mock.calls[0][0].where).toEqual({ ghlLocationId: 'loc_mine', ghlAuthType: 'oauth' })
    expect(f).toHaveBeenCalledTimes(2)
  })
})
