/**
 * A small stand-in for the database, for the connector's tests: its tables as arrays, with the handful of queries
 * the code uses. One shared instance, so the test and the mocked '@omniply/shared' look at the same rows.
 */
import { Prisma } from '@prisma/client'

type Row = Record<string, unknown>

function makeMem() {
  const tables: Record<string, Row[]> = {}
  const cond = (value: unknown, c: unknown): boolean => {
    if (c === null) return value === null || value === undefined
    if (c instanceof Date) return value instanceof Date && value.getTime() === c.getTime()
    if (typeof c === 'object' && c !== null) {
      const o = c as Record<string, unknown>
      // Dates by their time, everything else (numbers, day strings) as it is.
      const t = (x: unknown) => (x instanceof Date ? x.getTime() : (x as number | string))
      if ('equals' in o) return o.mode === 'insensitive' ? String(value).toLowerCase() === String(o.equals).toLowerCase() : value === o.equals
      if ('in' in o) return (o.in as unknown[]).includes(value)
      if ('notIn' in o) return !(o.notIn as unknown[]).includes(value)
      if ('contains' in o) return String(value ?? '').toLowerCase().includes(String(o.contains).toLowerCase())
      if ('gt' in o && !(value != null && t(value) > t(o.gt))) return false
      if ('gte' in o && !(value != null && t(value) >= t(o.gte))) return false
      if ('lt' in o && !(value != null && t(value) < t(o.lt))) return false
      if ('lte' in o && !(value != null && t(value) <= t(o.lte))) return false
      return true
    }
    return value === c
  }
  const match = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([k, c]) => (k === 'OR' ? (c as Row[]).some((w) => match(row, w)) : cond(row[k], c)))
  const apply = (row: Row, data: Row) => {
    for (const [k, v] of Object.entries(data)) {
      const o = v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v) ? (v as Row) : null
      // The database's own "no value" for a JSON column is stored as null.
      row[k] = v === Prisma.DbNull || v === Prisma.JsonNull ? null : o && 'increment' in o ? (row[k] as number) + (o.increment as number) : o && 'decrement' in o ? (row[k] as number) - (o.decrement as number) : v
    }
  }
  const join = (name: string, row: Row): Row => {
    if (name === 'connectorToken') {
      const connection = tables.connectorConnection.find((c) => c.id === row.connectionId)
      return { ...row, connection: connection ? join('connectorConnection', connection) : null }
    }
    if (name === 'connectorConnection') {
      return { ...row, client: tables.connectorClient.find((c) => c.id === row.clientId), account: tables.account.find((a) => a.id === row.accountId), user: tables.user.find((u) => u.id === row.userId) }
    }
    if (name === 'user') return { ...row, account: tables.account.find((a) => a.id === row.accountId) ?? null }
    if (name === 'articleJob') return { ...row, topic: tables.topic.find((t) => t.id === row.topicId) ?? null, sitePage: tables.sitePage.find((p) => p.jobId === row.id) ?? null }
    if (name === 'newsletter') return { ...row, topic: tables.newsletterTopic.find((t) => t.id === row.topicId) ?? null }
    return row
  }
  let n = 0
  const table = (name: string, key: string) => {
    tables[name] = []
    return {
      create: async ({ data }: { data: Row }) => {
        const row: Row = { createdAt: new Date(), attempts: 0, usedAt: null, revokedAt: null, rotatedAt: null, lastUsedAt: null, connectionId: null, ...data }
        if (row[key] === undefined) row[key] = `${name}_${++n}`
        tables[name].push(row)
        return row
      },
      findUnique: async ({ where }: { where: Row }) => {
        const r = tables[name].find((x) => match(x, where))
        return r ? join(name, r) : null
      },
      findFirst: async ({ where, orderBy }: { where: Row; orderBy?: Row }) => {
        let rows = tables[name].filter((x) => match(x, where))
        if (orderBy?.createdAt === 'desc') rows = [...rows].reverse()
        return rows[0] ? join(name, rows[0]) : null
      },
      findMany: async ({ where, take, skip, orderBy }: { where?: Row; take?: number; skip?: number; orderBy?: Row } = {}) => {
        let rows = tables[name].filter((x) => match(x, where))
        if (orderBy && Object.values(orderBy)[0] === 'desc') rows = [...rows].reverse()
        return rows.slice(skip ?? 0, (skip ?? 0) + (take ?? 1000)).map((r) => join(name, r))
      },
      count: async ({ where }: { where: Row }) => tables[name].filter((x) => match(x, where)).length,
      update: async ({ where, data }: { where: Row; data: Row }) => {
        const r = tables[name].find((x) => match(x, where))
        if (!r) throw new Error('not found')
        apply(r, data)
        return r
      },
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const rows = tables[name].filter((x) => match(x, where))
        rows.forEach((r) => apply(r, data))
        return { count: rows.length }
      },
      deleteMany: async ({ where }: { where: Row }) => {
        const before = tables[name].length
        tables[name] = tables[name].filter((x) => !match(x, where))
        return { count: before - tables[name].length }
      },
      upsert: async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
        const r = tables[name].find((x) => match(x, where))
        if (r) {
          apply(r, update)
          return r
        }
        tables[name].push({ ...create })
        return create
      },
    }
  }
  const prisma = {
    connectorClient: table('connectorClient', 'id'),
    connectorConnection: table('connectorConnection', 'id'),
    connectorToken: table('connectorToken', 'id'),
    connectorAuthRequest: table('connectorAuthRequest', 'id'),
    connectorAuthCode: table('connectorAuthCode', 'codeHash'),
    connectorEmailCode: table('connectorEmailCode', 'id'),
    connectorSession: table('connectorSession', 'sessionHash'),
    user: table('user', 'id'),
    account: table('account', 'id'),
    newsletter: table('newsletter', 'id'),
    articleJob: table('articleJob', 'id'),
    connectorAction: table('connectorAction', 'id'),
    connectorAllowance: table('connectorAllowance', 'accountId'),
    connectorApproval: table('connectorApproval', 'tokenHash'),
    contentVersion: table('contentVersion', 'id'),
    sitePage: table('sitePage', 'id'),
    topic: table('topic', 'id'),
    newsletterTopic: table('newsletterTopic', 'id'),
    articleEditRequest: table('articleEditRequest', 'id'),
    // What the calendar tools read of a practice's set-up, and the AI receptionist's own record of bookings (which they must not write).
    settings: table('settings', 'userId'),
    brandSettings: table('brandSettings', 'id'),
    voiceAgentConfig: table('voiceAgentConfig', 'accountId'),
    agentAppointment: table('agentAppointment', 'id'),
    // The client's pictures, and our own table of posts (which the social tools must not write).
    // The practice's stories, which the settings tools read and change.
    clientStory: table('clientStory', 'id'),
    media: table('media', 'id'),
    post: table('post', 'id'),
    // The one raw statement the connector uses: take one from today's allowance unless it is used up.
    $queryRaw: async (_strings: TemplateStringsArray, accountId: string, day: string, limit: number) => {
      const row = tables.connectorAllowance.find((r) => r.accountId === accountId && r.day === day)
      if (!row) {
        tables.connectorAllowance.push({ accountId, day, used: 1 })
        return [{ used: 1 }]
      }
      if ((row.used as number) >= limit) return []
      row.used = (row.used as number) + 1
      return [{ used: row.used }]
    },
  }
  return { tables, prisma, reset: () => Object.keys(tables).forEach((k) => (tables[k] = [])) }
}

export const mem = makeMem()
