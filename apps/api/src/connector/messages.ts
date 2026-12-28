/**
 * Client AI connector: the one place every sentence passes that can reach a client's chat tool
 * (.plans/client-ai-connector.implementation-plan.md, section 7).
 *
 * Two jobs:
 *  - An error from inside the platform or from the CRM becomes a plain sentence in our own words. What really went
 *    wrong stays in our log.
 *  - The CRM vendor is never named to a client (standing rule: "your Omniply CRM"). Our own texts are checked by a
 *    test; this is the last line behind it, for a name that arrives inside data or an error we did not write.
 */

/** The vendor's names in every spelling we have met. Used by the scrubber and by the test over our own texts. */
export const VENDOR_NAMES = /\b(go\s?high\s?level|high\s?level|lead\s?connector|leadconnectorhq|msgsndr|ghl)\b/gi

/** A text with the vendor's name replaced. Pure. */
export function withoutVendor(text: string): string {
  return text.replace(VENDOR_NAMES, 'your Omniply CRM').replace(/your Omniply CRM(’s|'s)? (CRM|account|sub-?account|location)/gi, 'your Omniply CRM')
}

/** Every string inside a value, however deep, without the vendor's name. Pure. */
export function scrubbed<T>(value: T): T {
  if (typeof value === 'string') return withoutVendor(value) as unknown as T
  if (Array.isArray(value)) return value.map((v) => scrubbed(v)) as unknown as T
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = scrubbed(v)
    return out as T
  }
  return value
}

/** What a client's assistant is told when a tool could not do its work. Never the reason from inside. */
export const TRY_AGAIN = 'Omniply could not do this just now. Please try again in a moment.'
export const ALLOWANCE_USED = 'This account has used its allowance of rewrites and fixes for today. It starts again tomorrow. Reading and editing by hand still work.'

/**
 * The CRM refused our key (Veit, 2026-12-28, after a sign-off failed on a dead connection and the page said "try
 * again in a moment"): trying again does not help, so the client is told to contact us. Read from the error's own
 * words, because the CRM layer reports a refusal as a plain message. Pure.
 */
export function crmConnectionIsDown(message: string | null | undefined): boolean {
  return /invalid (private integration )?token|invalid jwt|unauthori[sz]ed|not authori[sz]ed|token (has |is )?(expired|invalid|revoked)|api error \(40[13]\)/i.test(String(message ?? ''))
}
export const CRM_DOWN_NEWSLETTER = 'Your Omniply CRM connection is not working, so the newsletter could not be scheduled. Nothing was sent. Please contact support.'
