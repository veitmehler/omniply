/**
 * What a connection may do. The client sees each as a switch on the connect page and can turn any of them off;
 * every tool names the one it needs, and a call without it is refused.
 */
export const SCOPES = ['content:read', 'content:write', 'conversations', 'calendars', 'social', 'settings'] as const
export type Scope = (typeof SCOPES)[number]

/** The switches as the client reads them. Customer-facing: wording is Veit's to review. */
export const SCOPE_LABELS: Record<Scope, { title: string; detail: string; group: 'content' | 'crm' | 'settings' }> = {
  'content:read': { title: 'Read your articles and newsletters', detail: 'See what is waiting for your review, with its sources and checks.', group: 'content' },
  'content:write': { title: 'Edit your articles and newsletters', detail: 'Change text and undo an edit. Approving still needs your own sign-off.', group: 'content' },
  conversations: { title: 'Read and answer conversations', detail: 'See messages from your contacts and send a reply when you ask for one.', group: 'crm' },
  calendars: { title: 'See and change appointments', detail: 'See your calendar and free times, and book, move or cancel when you ask.', group: 'crm' },
  social: { title: 'See and change social posts', detail: 'See what is planned, create posts with your own pictures and videos, and move a post or change its text.', group: 'crm' },
  settings: { title: 'See and change some settings', detail: 'Your stories, your business info and what your AI receptionist knows, and where it answers messages. A new phone number, a new booking link and switching replies on still need your own sign-off.', group: 'settings' },
}

export function isScope(v: unknown): v is Scope {
  return typeof v === 'string' && (SCOPES as readonly string[]).includes(v)
}

/** The scopes named in a space-separated string, known ones only, each once, in our own order. */
export function parseScopes(raw: string | null | undefined): Scope[] {
  const asked = new Set(String(raw ?? '').split(/\s+/).filter(Boolean))
  return SCOPES.filter((s) => asked.has(s))
}

/** What a chat tool gets when it names no scope at all: everything, and the client decides on the connect page. */
export function scopesAsked(raw: string | null | undefined): Scope[] {
  const named = parseScopes(raw)
  return named.length ? named : [...SCOPES]
}
