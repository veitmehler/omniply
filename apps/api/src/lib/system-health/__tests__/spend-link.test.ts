import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Fastify from 'fastify'

const db = vi.hoisted(() => ({
  providerSpend: { groupBy: vi.fn(), findFirst: vi.fn(), upsert: vi.fn(), aggregate: vi.fn() },
  platformSettings: { upsert: vi.fn(), findUnique: vi.fn() },
}))
vi.mock('@omniply/shared', () => ({ prisma: db }))
vi.mock('../../logger', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }))

import { EXPORT_PATH, LINKED_KIND, exportSpend, linkedRowId, readExport, spendExportOn, spendLinkSource, spendLinkToken, spendLinkView, syncSpendLink, tokenMatches, type LinkedRow } from '../spend-link'
import { spendLinkRoutes } from '../../../routes/spend-link'
import { NOT_FOR_A_PIECE } from '../../cost-sheet'

const TOKEN = 'a'.repeat(64)
const row = (over: Partial<LinkedRow> = {}): LinkedRow => ({ at: '2026-12-20T10:00:30.000Z', provider: 'anthropic', model: 'claude-sonnet-5-5', kind: 'newsletter', cost: 0.21, calls: 2, inputTokens: 900, outputTokens: 300, ...over })
const answer = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

beforeEach(() => {
  vi.clearAllMocks()
  delete process.env.SPEND_LINK_TOKEN
  delete process.env.SPEND_LINK_SOURCE_URL
  db.providerSpend.upsert.mockResolvedValue({})
  db.platformSettings.upsert.mockResolvedValue({})
})
afterEach(() => {
  delete process.env.SPEND_LINK_TOKEN
  delete process.env.SPEND_LINK_SOURCE_URL
})

describe('the settings of the spend link', () => {
  it('is off without a secret, and a short secret is no secret', () => {
    expect(spendLinkToken()).toBeNull()
    process.env.SPEND_LINK_TOKEN = 'short'
    expect(spendLinkToken()).toBeNull()
    expect(spendExportOn()).toBe(false)
    expect(tokenMatches('Bearer short')).toBe(false)
  })

  it('takes only an https address of the other server, without a path', () => {
    process.env.SPEND_LINK_SOURCE_URL = 'https://staging.example.com/'
    expect(spendLinkSource()).toBe('https://staging.example.com')
    process.env.SPEND_LINK_SOURCE_URL = 'http://staging.example.com'
    expect(spendLinkSource()).toBeNull()
    process.env.SPEND_LINK_SOURCE_URL = 'https://staging.example.com/api?x=1'
    expect(spendLinkSource()).toBeNull()
  })

  it('a server answers the address only where it holds the secret and does not itself read another server', () => {
    process.env.SPEND_LINK_TOKEN = TOKEN
    expect(spendExportOn()).toBe(true)
    process.env.SPEND_LINK_SOURCE_URL = 'https://staging.example.com'
    expect(spendExportOn()).toBe(false)
  })

  it('knows the secret from anything else', () => {
    process.env.SPEND_LINK_TOKEN = TOKEN
    expect(tokenMatches(`Bearer ${TOKEN}`)).toBe(true)
    expect(tokenMatches(`Bearer ${'b'.repeat(64)}`)).toBe(false)
    expect(tokenMatches(TOKEN)).toBe(false)
    expect(tokenMatches(undefined)).toBe(false)
  })
})

describe('what a server gives of its own spend', () => {
  it('gives its meter rows oldest first, and never what it read from another server', async () => {
    db.providerSpend.groupBy.mockResolvedValue([
      { at: new Date('2026-12-20T10:00:30.000Z'), provider: 'anthropic', model: 'm', kind: 'newsletter', _sum: { cost: 0.2, calls: 2, inputTokens: 10, outputTokens: 5 } },
      { at: new Date('2026-12-20T10:01:30.000Z'), provider: 'gemini', model: 'g', kind: null, _sum: { cost: 0.01, calls: 1, inputTokens: null, outputTokens: null } },
    ])
    const out = await exportSpend(new Date('2026-12-20T00:00:00.000Z'))
    expect(out.more).toBe(false)
    expect(out.rows).toEqual([
      { at: '2026-12-20T10:00:30.000Z', provider: 'anthropic', model: 'm', kind: 'newsletter', cost: 0.2, calls: 2, inputTokens: 10, outputTokens: 5 },
      { at: '2026-12-20T10:01:30.000Z', provider: 'gemini', model: 'g', kind: null, cost: 0.01, calls: 1, inputTokens: 0, outputTokens: 0 },
    ])
    const where = db.providerSpend.groupBy.mock.calls[0][0].where
    expect(where.OR).toEqual([{ kind: null }, { kind: { not: LINKED_KIND } }])
    expect(where.at).toEqual({ gte: new Date('2026-12-20T00:00:00.000Z') })
  })

  it('says so when there is more than one answer holds', async () => {
    db.providerSpend.groupBy.mockResolvedValue([1, 2, 3].map((n) => ({ at: new Date(`2026-12-20T10:0${n}:00.000Z`), provider: 'p', model: 'm', kind: null, _sum: { cost: n, calls: 1, inputTokens: 0, outputTokens: 0 } })))
    const out = await exportSpend(new Date(0), 2)
    expect(out.rows).toHaveLength(2)
    expect(out.more).toBe(true)
  })
})

describe('what the reading server accepts', () => {
  it('takes a proper row as it is', () => {
    expect(readExport({ rows: [row()], more: false })).toEqual({ rows: [row()], more: false, refused: 0 })
  })

  it('leaves out a row that is not a spend row, and counts it: an amount is never guessed', () => {
    const read = readExport({
      rows: [row(), row({ cost: -1 }), row({ cost: Number.NaN }), row({ at: 'yesterday' }), row({ provider: '' }), row({ cost: 5000 }), row({ kind: LINKED_KIND }), { nothing: true }, row({ kind: null, cost: 0 })],
      more: true,
    })
    expect(read?.rows).toHaveLength(2)
    expect(read?.refused).toBe(7)
    expect(read?.more).toBe(true)
  })

  it('cannot read an answer that is not a list of rows', () => {
    expect(readExport(null)).toBeNull()
    expect(readExport({ error: 'Unauthorized' })).toBeNull()
  })

  it('gives the same row the same id, and another purpose another id', () => {
    expect(linkedRowId(row())).toBe(linkedRowId(row({ cost: 9 })))
    expect(linkedRowId(row())).not.toBe(linkedRowId(row({ kind: null })))
    expect(linkedRowId(row())).not.toBe(linkedRowId(row({ at: '2026-12-20T10:01:30.000Z' })))
    expect(linkedRowId(row())).toMatch(/^link_[0-9a-f]{32}$/)
  })
})

describe('one reading of the other server', () => {
  const link = () => {
    process.env.SPEND_LINK_TOKEN = TOKEN
    process.env.SPEND_LINK_SOURCE_URL = 'https://staging.example.com'
  }

  it('does nothing where the link is not set up', async () => {
    const fetcher = vi.fn()
    expect(await syncSpendLink(new Date(), fetcher)).toEqual({ linked: false, rows: 0, refused: 0, error: null })
    expect(fetcher).not.toHaveBeenCalled()
    expect(db.platformSettings.upsert).not.toHaveBeenCalled()
  })

  it('asks for everything the first time, with the secret, and files each row under "staging" with its purpose as the part', async () => {
    link()
    db.providerSpend.findFirst.mockResolvedValue(null)
    const fetcher = vi.fn().mockResolvedValue(answer({ rows: [row(), row({ kind: null, provider: 'gemini', cost: 0.01 })], more: false }))
    const now = new Date('2026-12-27T12:00:00.000Z')
    const out = await syncSpendLink(now, fetcher)
    expect(out).toEqual({ linked: true, rows: 2, refused: 0, error: null })
    const [url, init] = fetcher.mock.calls[0]
    expect(url).toBe(`https://staging.example.com${EXPORT_PATH}?since=${encodeURIComponent(new Date(0).toISOString())}`)
    expect(init.headers.authorization).toBe(`Bearer ${TOKEN}`)
    const first = db.providerSpend.upsert.mock.calls[0][0]
    expect(first.where).toEqual({ id: linkedRowId(row()) })
    expect(first.create).toMatchObject({ id: linkedRowId(row()), kind: LINKED_KIND, part: 'newsletter', provider: 'anthropic', cost: 0.21, calls: 2, at: new Date(row().at) })
    // A row already held is set to the other server's figure, never added to: reading twice changes nothing.
    expect(first.update).toEqual({ cost: 0.21, calls: 2, inputTokens: 900, outputTokens: 300 })
    expect(db.providerSpend.upsert.mock.calls[1][0].create.part).toBeNull()
    expect(db.platformSettings.upsert.mock.calls[0][0].update).toEqual({ spendLinkAt: now, spendLinkError: null })
  })

  it('later asks only for what is newer than what it holds, a little behind', async () => {
    link()
    db.providerSpend.findFirst.mockResolvedValue({ at: new Date('2026-12-27T11:50:00.000Z') })
    const fetcher = vi.fn().mockResolvedValue(answer({ rows: [], more: false }))
    await syncSpendLink(new Date(), fetcher)
    expect(fetcher.mock.calls[0][0]).toContain(encodeURIComponent('2026-12-27T11:40:00.000Z'))
    expect(db.providerSpend.findFirst.mock.calls[0][0].where).toEqual({ kind: LINKED_KIND })
  })

  it('goes on page after page while there is more, from the last moment given', async () => {
    link()
    db.providerSpend.findFirst.mockResolvedValue(null)
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(answer({ rows: [row({ at: '2026-12-20T10:00:00.000Z' }), row({ at: '2026-12-20T11:00:00.000Z' })], more: true }))
      .mockResolvedValueOnce(answer({ rows: [row({ at: '2026-12-20T11:00:00.000Z' }), row({ at: '2026-12-20T12:00:00.000Z' })], more: false }))
    const out = await syncSpendLink(new Date(), fetcher)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher.mock.calls[1][0]).toContain(encodeURIComponent('2026-12-20T11:00:00.000Z'))
    expect(out.rows).toBe(4)
    // The row given twice is filed under one id.
    const ids = db.providerSpend.upsert.mock.calls.map((c) => c[0].where.id)
    expect(new Set(ids).size).toBe(3)
  })

  it('stops instead of asking for ever when an answer does not move on', async () => {
    link()
    db.providerSpend.findFirst.mockResolvedValue({ at: new Date('2026-12-20T10:10:00.000Z') })
    const fetcher = vi.fn().mockResolvedValue(answer({ rows: [row({ at: '2026-12-20T10:00:00.000Z' })], more: true }))
    await syncSpendLink(new Date(), fetcher)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('keeps the reason and the time of the last good reading when the other server does not answer, and does not throw', async () => {
    link()
    db.providerSpend.findFirst.mockResolvedValue(null)
    const refusedAnswer = await syncSpendLink(new Date(), vi.fn().mockResolvedValue(answer({ error: 'Unauthorized' }, 401)))
    expect(refusedAnswer.error).toBe('the other server answered 401')
    expect(db.platformSettings.upsert.mock.calls[0][0].update).toEqual({ spendLinkError: 'the other server answered 401' })
    expect(db.providerSpend.upsert).not.toHaveBeenCalled()
    const down = await syncSpendLink(new Date(), vi.fn().mockRejectedValue(new Error('connect ETIMEDOUT')))
    expect(down.error).toBe('connect ETIMEDOUT')
  })

  it('says how many rows it left out', async () => {
    link()
    db.providerSpend.findFirst.mockResolvedValue(null)
    const out = await syncSpendLink(new Date('2026-12-27T12:00:00.000Z'), vi.fn().mockResolvedValue(answer({ rows: [row(), row({ cost: -3 })], more: false })))
    expect(out).toMatchObject({ rows: 1, refused: 1, error: null })
    expect(db.platformSettings.upsert.mock.calls[0][0].update.spendLinkError).toBe('1 rows left out as unreadable')
  })
})

describe('what the health page says about the link', () => {
  it('adds up what was read, by provider, dearest first', async () => {
    process.env.SPEND_LINK_TOKEN = TOKEN
    process.env.SPEND_LINK_SOURCE_URL = 'https://staging.example.com'
    db.platformSettings.findUnique.mockResolvedValue({ spendLinkAt: new Date('2026-12-27T12:00:00.000Z'), spendLinkError: null })
    db.providerSpend.findFirst.mockResolvedValue({ at: new Date('2026-12-27T11:58:00.000Z') })
    db.providerSpend.aggregate.mockResolvedValue({ _sum: { cost: 12.5 } })
    db.providerSpend.groupBy.mockResolvedValue([{ provider: 'anthropic', _sum: { cost: 26.49 } }, { provider: 'gemini', _sum: { cost: 41.52 } }])
    const view = await spendLinkView(new Date('2026-12-27T12:05:00.000Z'))
    expect(view).toEqual({ linked: true, lastReadAt: '2026-12-27T12:00:00.000Z', note: null, newestAt: '2026-12-27T11:58:00.000Z', last7d: 12.5, last30d: 68.01, byProvider30d: [{ provider: 'gemini', cost: 41.52 }, { provider: 'anthropic', cost: 26.49 }] })
  })

  it('is "not linked" on a server that reads nobody', async () => {
    db.platformSettings.findUnique.mockResolvedValue(null)
    db.providerSpend.findFirst.mockResolvedValue(null)
    db.providerSpend.aggregate.mockResolvedValue({ _sum: { cost: null } })
    db.providerSpend.groupBy.mockResolvedValue([])
    expect(await spendLinkView()).toMatchObject({ linked: false, lastReadAt: null, last7d: 0, last30d: 0, byProvider30d: [] })
  })
})

describe('the other server\'s spend in the cost overview', () => {
  it('counts as spend that belongs to no piece here', () => {
    expect(NOT_FOR_A_PIECE).toContain(LINKED_KIND)
  })
})

describe('the address the other server reads', () => {
  const app = async () => {
    const f = Fastify()
    await f.register(spendLinkRoutes)
    return f
  }

  it('does not exist where the link is off', async () => {
    const res = await (await app()).inject({ method: 'GET', url: EXPORT_PATH })
    expect(res.statusCode).toBe(404)
  })

  it('does not exist on the server that itself reads', async () => {
    process.env.SPEND_LINK_TOKEN = TOKEN
    process.env.SPEND_LINK_SOURCE_URL = 'https://staging.example.com'
    const res = await (await app()).inject({ method: 'GET', url: EXPORT_PATH, headers: { authorization: `Bearer ${TOKEN}` } })
    expect(res.statusCode).toBe(404)
  })

  it('refuses without the secret and gives nothing away', async () => {
    process.env.SPEND_LINK_TOKEN = TOKEN
    const f = await app()
    expect((await f.inject({ method: 'GET', url: EXPORT_PATH })).statusCode).toBe(401)
    const wrong = await f.inject({ method: 'GET', url: EXPORT_PATH, headers: { authorization: 'Bearer nope' } })
    expect(wrong.statusCode).toBe(401)
    expect(wrong.json()).toEqual({ error: 'Unauthorized' })
    expect(db.providerSpend.groupBy).not.toHaveBeenCalled()
  })

  it('answers the holder of the secret from the moment asked for', async () => {
    process.env.SPEND_LINK_TOKEN = TOKEN
    db.providerSpend.groupBy.mockResolvedValue([{ at: new Date('2026-12-20T10:00:30.000Z'), provider: 'anthropic', model: 'm', kind: 'worker', _sum: { cost: 0.2, calls: 2, inputTokens: 10, outputTokens: 5 } }])
    const f = await app()
    const res = await f.inject({ method: 'GET', url: `${EXPORT_PATH}?since=2026-12-20T00:00:00.000Z`, headers: { authorization: `Bearer ${TOKEN}` } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ rows: [{ at: '2026-12-20T10:00:30.000Z', provider: 'anthropic', model: 'm', kind: 'worker', cost: 0.2, calls: 2, inputTokens: 10, outputTokens: 5 }], more: false })
    expect(db.providerSpend.groupBy.mock.calls[0][0].where.at).toEqual({ gte: new Date('2026-12-20T00:00:00.000Z') })
    expect((await f.inject({ method: 'GET', url: `${EXPORT_PATH}?since=soon`, headers: { authorization: `Bearer ${TOKEN}` } })).statusCode).toBe(400)
  })
})
