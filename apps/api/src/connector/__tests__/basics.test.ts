import { describe, it, expect, afterEach } from 'vitest'
import { createHash } from 'node:crypto'
import { connectionAddress, connectorBase, connectorHost, connectorOn, isConnectorHost } from '../config'
import { newEmailCode, newSecret, pkceMatches, sameSecret, sha256 } from '../secrets'
import { parseScopes, scopesAsked, SCOPES } from '../scopes'

afterEach(() => { delete process.env.CONNECTOR_HOST })

describe('where the connector lives', () => {
  it('is off without a name of its own, and takes only a plain host name', () => {
    expect(connectorOn()).toBe(false)
    expect(() => connectorBase()).toThrow()
    process.env.CONNECTOR_HOST = 'https://mcp.example.com/path'
    expect(connectorHost()).toBeNull()
    process.env.CONNECTOR_HOST = 'MCP.Example.com'
    expect(connectorHost()).toBe('mcp.example.com')
    expect(connectionAddress()).toBe('https://mcp.example.com/mcp')
  })

  it('knows a request that arrived under its own name from any other', () => {
    process.env.CONNECTOR_HOST = 'mcp.example.com'
    expect(isConnectorHost('mcp.example.com')).toBe(true)
    expect(isConnectorHost('MCP.example.com:443')).toBe(true)
    expect(isConnectorHost('svc.example.com')).toBe(false)
    expect(isConnectorHost('mcp.example.com.evil.test')).toBe(false)
    expect(isConnectorHost(undefined)).toBe(false)
  })
})

describe('secrets', () => {
  it('makes long random secrets that say what they are, and never the same twice', () => {
    const a = newSecret('oma')
    expect(a).toMatch(/^oma_[A-Za-z0-9_-]{43}$/)
    expect(newSecret('oma')).not.toBe(a)
    expect(sha256(a)).toMatch(/^[0-9a-f]{64}$/)
  })

  it('makes six digits and keeps leading zeros', () => {
    for (let i = 0; i < 200; i++) expect(newEmailCode()).toMatch(/^\d{6}$/)
  })

  it('compares without leaking where two strings differ', () => {
    expect(sameSecret('abc', 'abc')).toBe(true)
    expect(sameSecret('abc', 'abd')).toBe(false)
    expect(sameSecret('abc', 'abcd')).toBe(false)
  })

  it('accepts only the verifier that hashes to the challenge', () => {
    const verifier = 'a'.repeat(43)
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    expect(pkceMatches(verifier, challenge)).toBe(true)
    expect(pkceMatches('b'.repeat(43), challenge)).toBe(false)
    // Too short to be a verifier at all, even if someone made its hash the challenge.
    expect(pkceMatches('short', createHash('sha256').update('short').digest('base64url'))).toBe(false)
  })
})

describe('what a connection may do', () => {
  it('reads known scopes only, each once, in our order', () => {
    expect(parseScopes('social content:read nonsense content:read')).toEqual(['content:read', 'social'])
    expect(parseScopes('')).toEqual([])
  })

  it('offers everything when the chat tool names nothing, and the client decides', () => {
    expect(scopesAsked(undefined)).toEqual([...SCOPES])
    expect(scopesAsked('calendars')).toEqual(['calendars'])
    expect(scopesAsked('made-up')).toEqual([...SCOPES])
  })
})
