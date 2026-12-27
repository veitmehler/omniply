/**
 * Who may say which CRM account a clinic's connection points at, and for which accounts this server may fetch
 * access with the agency's own rights.
 *
 * Found by reading on 2026-12-27 (fixed the same day on Veit's word): any signed-in member could change the CRM
 * account id stored on their connection (PUT /ghl/settings), and two refresh paths then fetched access for
 * WHATEVER id was stored, with the agency grant (lib/ghl/settings.ts: freshApiKey; lib/ghl/client.ts: the retry
 * after a 401). The agency grant covers every clinic under the agency, and a clinic's account id is not a secret:
 * it stands in the clinic's public chat-widget code. So a member of one clinic could have pointed our features at
 * another clinic's CRM.
 *
 * The rule now:
 *  - A connection made by the platform (auth type "oauth": set at purchase or through the CRM's own sign-on) is
 *    MANAGED. A member cannot change its account id or its key.
 *  - A connection a member made themselves with their own key (auth type "pi") can be changed by them. Their key
 *    reaches only their own CRM account, and this server never fetches access for it with the agency's rights.
 *
 * Pure: no imports, so both the route and the refresh paths can use it.
 */
export const MANAGED_AUTH_TYPE = 'oauth'

/** Customer-facing: names neither the CRM vendor nor how the connection is made. */
export const MANAGED_CONNECTION_MESSAGE = 'Your Omniply CRM connection was set up for you and cannot be changed here. Please contact support if it needs to change.'

interface ConnectionRow {
  ghlAuthType?: string | null
  ghlLocationId?: string | null
}

/** The connection was made by the platform, not typed in by a member. */
export function isManagedConnection(row: ConnectionRow | null | undefined): boolean {
  return row?.ghlAuthType === MANAGED_AUTH_TYPE
}

/** This server may fetch access for the row's CRM account with the agency grant. */
export function mayMintFor(row: ConnectionRow | null | undefined): boolean {
  return isManagedConnection(row) && !!row?.ghlLocationId
}

/**
 * A member's request to change the connection: null where it may go ahead, otherwise the reason it is refused.
 * On a managed connection the account id may be sent again unchanged (the settings form sends everything it
 * shows); a different id, or any key, is refused.
 */
export function connectionChangeRefused(existing: ConnectionRow | null | undefined, body: { ghlLocationId?: string | null; ghlApiKey?: string | null }): string | null {
  if (!isManagedConnection(existing)) return null
  const askedLocation = body.ghlLocationId?.trim()
  if (askedLocation && askedLocation !== (existing?.ghlLocationId ?? '')) return MANAGED_CONNECTION_MESSAGE
  if (body.ghlApiKey?.trim()) return MANAGED_CONNECTION_MESSAGE
  return null
}
