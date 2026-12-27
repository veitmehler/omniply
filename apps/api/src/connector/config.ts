/**
 * Client AI connector (.plans/client-ai-connector.implementation-plan.md): where it lives.
 *
 * It has a public name of its own (CONNECTOR_HOST, for example mcp.omniply.io). The proxy in front of the API sends
 * everything that arrives under that name into INTERNAL_PREFIX, and refuses that prefix under every other name. So
 * the connector answers only under its own name, and the booking connection for AI agents (the service address,
 * /mcp and /mcp/:token) is not reachable there. The routes check the name a second time themselves.
 *
 * Off where CONNECTOR_HOST is not set.
 */
export const INTERNAL_PREFIX = '/_connector'

/** The path of the connection itself, under the connector's own name. */
export const MCP_PATH = '/mcp'

export function connectorHost(): string | null {
  const h = (process.env.CONNECTOR_HOST ?? '').trim().toLowerCase()
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(h) ? h : null
}

export function connectorOn(): boolean {
  return connectorHost() !== null
}

/** https://mcp.example.com: the issuer of the sign-in, and the base of every public address. */
export function connectorBase(): string {
  const h = connectorHost()
  if (!h) throw new Error('The connector is not configured (CONNECTOR_HOST).')
  return `https://${h}`
}

/** The one address a client pastes into their chat tool, and the audience every key is bound to. */
export function connectionAddress(): string {
  return `${connectorBase()}${MCP_PATH}`
}

/** A request really arrived under the connector's own name (second lock behind the proxy). */
export function isConnectorHost(hostHeader: string | undefined): boolean {
  const want = connectorHost()
  if (!want || !hostHeader) return false
  return hostHeader.trim().toLowerCase().replace(/:\d+$/, '') === want
}
