/**
 * Making client-edited newsletter content safe to store. Used by the review screen's inline edits
 * (routes/newsletters.ts) and by the client AI connector's edit tool. Pure.
 */

/** Allowlist HTML sanitizer for client-edited section content (review UX).
 *  The render normalizer restyles everything anyway — this only has to make
 *  stored content safe: no scripts, no event handlers, no foreign tags. */
export function sanitizeEditedHtml(html: string): string {
  let out = html
    .replace(/<(script|style|iframe|object|embed|form)[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|style|iframe|object|embed|form)[^>]*\/?>(?:)/gi, '')
  const ALLOWED = new Set(['p', 'h2', 'h3', 'ul', 'ol', 'li', 'strong', 'em', 'b', 'i', 'a', 'br', 'div', 'span', 'u'])
  out = out.replace(/<\/?([a-z][a-z0-9]*)([^>]*)>/gi, (m, tag: string, attrs: string) => {
    const t = tag.toLowerCase()
    if (!ALLOWED.has(t)) return ''
    if (m.startsWith('</')) return `</${t}>`
    if (t === 'a') {
      const href = /href="(https?:[^"]+)"/i.exec(attrs)?.[1]
      return href ? `<a href="${href}" target="_blank">` : '<a>'
    }
    return `<${t}>`
  })
  return out
}

/** Deep-sanitize every string in a client-submitted section payload. */
export function sanitizeSectionPayload<T>(value: T): T {
  if (typeof value === 'string') return (value.includes('<') ? sanitizeEditedHtml(value) : value) as T
  if (Array.isArray(value)) return value.map((v) => sanitizeSectionPayload(v)) as T
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = sanitizeSectionPayload(v)
    return out as T
  }
  return value
}
