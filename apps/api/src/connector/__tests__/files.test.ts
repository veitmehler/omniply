import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// A file of a practice's CRM media storage under an address of our own (crm-files.ts). The storage serves its files
// from the CRM vendor's domain; a client is never shown that name, and the brand replacement would cut such an
// address in two. Only an address we signed is ever passed through.
vi.mock('../../lib/ssrf', () => ({ assertSafePublicUrl: vi.fn(async () => undefined), SsrfError: class extends Error {} }))
vi.mock('@omniply/shared', async () => ({ prisma: (await import('./memdb')).mem.prisma }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock('../../lib/alerts', () => ({ sendTransactionalEmail: async () => true }))

import Fastify from 'fastify'
import { FILES_PATH, looksNeutral, neutralLink, openStorageFile, realLinkOf, realUrlOfToken } from '../crm-files'
import { connectorRoutes } from '../routes'
import { INTERNAL_PREFIX } from '../config'
import { VENDOR_NAMES, scrubbed } from '../messages'

// The address of the first picture uploaded to the demo account's storage (2026-12-30), with another id.
const REAL = 'https://files.leadconnectorhq.com/file/6b350b26c2705b5540b99a03/front desk (1).png'
const web = vi.fn()
const tokenOf = (link: string) => link.split(`${FILES_PATH}/`)[1].split('/')[0]

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('fetch', web)
  process.env.CONNECTOR_HOST = 'mcp.omniply.test'
  process.env.EMBED_JWT_SECRET = 'a-secret-of-the-test-server'
})
afterEach(() => {
  delete process.env.CONNECTOR_HOST
  delete process.env.EMBED_JWT_SECRET
})

describe('the address a client is given for a storage file', () => {
  it('is on our own name, survives the brand replacement and still ends in the file’s name', () => {
    const link = neutralLink(REAL)
    expect(link.startsWith('https://mcp.omniply.test/files/')).toBe(true)
    expect(link.match(VENDOR_NAMES)).toBeNull()
    expect(scrubbed({ url: link }).url).toBe(link)
    expect(link.endsWith('/front%20desk%20-1-.png')).toBe(true)
    expect(() => new URL(link)).not.toThrow()
    expect(looksNeutral(link)).toBe(true)
    // And the real address, by contrast, is what the brand replacement breaks.
    expect(scrubbed({ url: REAL }).url).not.toBe(REAL)
  })

  it('cannot be read: nothing in the address gives the real one away, however it is decoded', () => {
    // The first version only encoded the real address, and the assistant in Veit's test decoded it and named the
    // vendor from it (2026-12-30).
    const link = neutralLink(REAL)
    const token = tokenOf(link)
    for (const read of [link, token, Buffer.from(token, 'base64url').toString('latin1'), Buffer.from(token, 'base64').toString('latin1'), decodeURIComponent(link)]) {
      expect(read.toLowerCase()).not.toContain('leadconnector')
      expect(read).not.toContain('6b350b26c2705b5540b99a03')
      expect(read.match(VENDOR_NAMES)).toBeNull()
    }
    // The same file always gets the same address; another file gets another.
    expect(neutralLink(REAL)).toBe(link)
    expect(neutralLink(REAL.replace('front desk', 'back office'))).not.toBe(link)
  })

  it('gives the real address back, and only for an address we made', () => {
    const link = neutralLink(REAL)
    expect(realLinkOf(link)).toBe(REAL)
    const token = tokenOf(link)
    // One character changed anywhere, and it is not ours any more.
    for (const at of [0, 20, token.length - 1]) expect(realUrlOfToken(token.slice(0, at) + (token[at] === 'A' ? 'B' : 'A') + token.slice(at + 1)), `changed at ${at}`).toBeNull()
    // The first version's form, an encoded address with a signature behind a dot, opens nothing.
    expect(realUrlOfToken(`${Buffer.from(REAL).toString('base64url')}.AAAAAAAAAAAAAAAAAAAAAAAA`)).toBeNull()
    expect(realUrlOfToken(Buffer.from(REAL).toString('base64url'))).toBeNull()
    expect(realUrlOfToken('')).toBeNull()
    expect(realLinkOf('https://elsewhere.test/files/' + token + '/z.png')).toBeNull()
    // An address made on another server does not open here.
    process.env.EMBED_JWT_SECRET = 'another-server'
    expect(realLinkOf(link)).toBeNull()
  })

  it('leaves a link alone that is not the storage’s, and every link where the server cannot sign', () => {
    expect(neutralLink('https://cdn.omniply.test/u1/article.png')).toBe('https://cdn.omniply.test/u1/article.png')
    expect(neutralLink('http://files.leadconnectorhq.com/file/a/b.png')).toBe('http://files.leadconnectorhq.com/file/a/b.png')
    expect(neutralLink('https://files.leadconnectorhq.com.evil.test/file/a/b.png')).toBe('https://files.leadconnectorhq.com.evil.test/file/a/b.png')
    delete process.env.EMBED_JWT_SECRET
    expect(neutralLink(REAL)).toBe(REAL)
    process.env.EMBED_JWT_SECRET = 'a-secret-of-the-test-server'
    delete process.env.CONNECTOR_HOST
    expect(neutralLink(REAL)).toBe(REAL)
    expect(looksNeutral('https://mcp.omniply.test/files/x.y/z.png')).toBe(false)
  })
})

describe('passing a storage file through', () => {
  const picture = (init: { status?: number; type?: string; headers?: Record<string, string> } = {}) => new Response(init.status === 302 ? null : new Uint8Array([1, 2, 3]), { status: init.status ?? 200, headers: { 'content-type': init.type ?? 'image/png', 'content-length': '3', 'set-cookie': 'a=b', ...(init.headers ?? {}) } })

  it('fetches the real file, follows no redirect, and passes on only what describes the file', async () => {
    web.mockResolvedValue(picture())
    const file = await openStorageFile(tokenOf(neutralLink(REAL)))
    expect(web).toHaveBeenCalledWith(REAL, expect.objectContaining({ redirect: 'manual', headers: {} }))
    expect(file?.status).toBe(200)
    expect(file?.headers).toEqual({ 'cache-control': 'public, max-age=3600', 'x-content-type-options': 'nosniff', 'content-type': 'image/png', 'content-length': '3' })
    expect(file?.body).not.toBeNull()
  })

  it('passes a part of a video on when a part is asked for', async () => {
    web.mockResolvedValue(picture({ status: 206, type: 'video/mp4', headers: { 'content-range': 'bytes 0-2/900' } }))
    const file = await openStorageFile(tokenOf(neutralLink(REAL.replace('.png', '.mp4'))), 'bytes=0-2')
    expect(web).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ headers: { range: 'bytes=0-2' } }))
    expect(file).toMatchObject({ status: 206, headers: expect.objectContaining({ 'content-range': 'bytes 0-2/900', 'content-type': 'video/mp4' }) })
    // A range that is not a plain byte range is not passed on.
    await openStorageFile(tokenOf(neutralLink(REAL)), 'bytes=0-2\r\nx-evil: 1')
    expect(web).toHaveBeenLastCalledWith(REAL, expect.objectContaining({ headers: {} }))
  })

  it('opens nothing that we did not sign, and nothing that is not a picture or a video', async () => {
    expect(await openStorageFile(Buffer.from('https://internal.test/secret-address-that-is-long-enough-to-look-like-one').toString('base64url'))).toBeNull()
    expect(await openStorageFile('nonsense')).toBeNull()
    expect(web).not.toHaveBeenCalled()
    const token = tokenOf(neutralLink(REAL))
    web.mockResolvedValue(picture({ type: 'text/html' }))
    expect(await openStorageFile(token)).toBeNull()
    web.mockResolvedValue(picture({ status: 302, headers: { location: 'https://elsewhere.test/' } }))
    expect(await openStorageFile(token)).toBeNull()
    web.mockResolvedValue(picture({ status: 404 }))
    expect(await openStorageFile(token)).toBeNull()
  })
})

describe('the address itself, as a chat tool opens it', () => {
  it('answers with the file under the connector’s own name, however long the signed part is', async () => {
    const app = Fastify()
    await app.register(connectorRoutes, { prefix: INTERNAL_PREFIX })
    await app.ready()
    try {
      web.mockImplementation(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png', 'content-length': '3' } }))
      const link = neutralLink(REAL)
      const path = INTERNAL_PREFIX + new URL(link).pathname
      // The signed part alone is longer than the 100 characters a router lets a named part be.
      expect(tokenOf(link).length).toBeGreaterThan(100)
      const ok = await app.inject({ method: 'GET', url: path, headers: { host: 'mcp.omniply.test' } })
      expect(ok.statusCode).toBe(200)
      expect(ok.headers['content-type']).toBe('image/png')
      expect(ok.headers['cache-control']).toBe('public, max-age=3600')
      expect(ok.rawPayload.length).toBe(3)
      expect(web).toHaveBeenCalledWith(REAL, expect.anything())
      // Not under any other name, and not with a signature of somebody else's.
      expect((await app.inject({ method: 'GET', url: path, headers: { host: 'svc.omniply.test' } })).statusCode).toBe(404)
      const forged = path.replace(tokenOf(link), tokenOf(link).slice(0, -2) + (tokenOf(link).endsWith('AA') ? 'BB' : 'AA'))
      expect((await app.inject({ method: 'GET', url: forged, headers: { host: 'mcp.omniply.test' } })).statusCode).toBe(404)
      expect(web).toHaveBeenCalledTimes(1)
    } finally {
      await app.close()
    }
  })
})
