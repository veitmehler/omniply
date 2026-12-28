/**
 * Client AI connector: the sign-off page (.plans/client-ai-connector.implementation-plan.md, section 6).
 *
 * The one place where content is approved from outside the app. It shows who is signed in, what was asked for,
 * what will happen, what the assistant changed, and the piece itself, with one button. Plain HTML from this
 * server, no script; the piece is shown in a frame that can run nothing.
 *
 * WORDING: every sentence here is a draft for Veit's review. Never names the CRM vendor.
 */
import { PAGE_HEADERS, esc, hidden, page } from './pages'
import type { ApprovalView } from './approval-view'

/** The sign-off page may show one frame from this same server (the piece), and nothing else. */
export const SIGN_OFF_HEADERS: Record<string, string> = {
  ...PAGE_HEADERS,
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-src 'self'; base-uri 'none'; frame-ancestors 'none'",
}

/** The piece inside the frame: pictures and fonts may load, nothing may run, and only our own page may frame it. */
export const PREVIEW_HEADERS: Record<string, string> = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; img-src https: data:; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
  'X-Frame-Options': 'SAMEORIGIN',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
}

const kindWord = (kind: 'article' | 'newsletter') => (kind === 'article' ? 'article' : 'newsletter')
const shortDate = (d: Date) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }).format(d)

export function signOffPage(input: { token: string; view: ApprovalView; email: string; accountName: string | null; askedFrom: string; error?: string }): string {
  const { view } = input
  const path = `/approve/${encodeURIComponent(input.token)}`
  const points = view.openPoints.length
    ? `<h2>Points still open</h2><ul class="plain">${view.openPoints.map((p) => `<li>${p.flaggedWords ? `“${esc(p.flaggedWords)}”: ` : ''}${esc(p.why)}</li>`).join('')}</ul>`
    : ''
  const changes = view.changes.length
    ? `<h2>Changed through your assistant</h2><ul class="plain">${view.changes.map((c) => `<li>${esc(c.summary)} <span class="muted">(${esc(shortDate(c.at))})</span></li>`).join('')}</ul>`
    : ''
  const decision = view.blocked
    ? `<p class="note">${esc(view.blocked)}</p>${points}`
    : `<h2>What happens when you approve</h2><ul class="plain">${view.willHappen.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`
  return page(
    `Approve: ${view.title}`,
    `<h1>Approve this ${kindWord(view.kind)}?</h1>
<p><b>${esc(view.title)}</b></p>
<p class="muted">Signed in as ${esc(input.email)}${input.accountName ? ` for ${esc(input.accountName)}` : ''}. Your assistant in ${esc(input.askedFrom)} asked for this sign-off. Nothing has been approved yet.</p>
${input.error ? `<p class="err">${esc(input.error)}</p>` : ''}
${decision}
${changes}
<h2>The ${kindWord(view.kind)} as it stands now</h2>
<iframe class="piece" sandbox title="The ${kindWord(view.kind)} as it stands now" src="${esc(path)}/preview"></iframe>
${
  view.blocked
    ? ''
    : `<form method="post" action="${esc(path)}">${hidden('decision', 'approve')}<div class="row"><button type="submit">${esc(view.button)}</button></div></form>
<p class="muted" style="margin-top:14px">Not ready? Close this page. Nothing happens until you press the button, and this link stops working after 24 hours.</p>`
}
<form method="post" action="${esc(path)}/other" style="margin-top:14px"><button class="quiet" type="submit">Use a different email address</button></form>`,
    true,
  )
}

/** Signed in, but for another account than the one the request belongs to. */
export function otherAccountPage(input: { token: string; email: string }): string {
  const path = `/approve/${encodeURIComponent(input.token)}`
  return page(
    'A different account',
    `<h1>This sign-off belongs to a different account</h1>
<p>You are signed in as ${esc(input.email)}. The request was made for another Omniply account, so it cannot be approved with this sign-in.</p>
<form method="post" action="${esc(path)}/other"><div class="row"><button type="submit">Use a different email address</button></div></form>`,
  )
}

export function signOffDonePage(input: { title: string; done: string }): string {
  return page('Approved', `<h1>Approved.</h1><p><b>${esc(input.title)}</b></p><p>${esc(input.done)}</p><p class="muted">You can close this page and go back to your assistant.</p>`)
}

/** A link that cannot be used (any more). Says the same for a link that never existed, so nothing can be learned by trying links. */
export function signOffClosedPage(why: 'used' | 'expired' | 'unknown'): string {
  const text =
    why === 'used'
      ? 'This sign-off link has already been used.'
      : 'This sign-off link is not valid, or it has expired. A link works once and for 24 hours.'
  return page('This link cannot be used', `<h1>This link cannot be used</h1><p>${esc(text)}</p><p class="muted">Ask your assistant for a new one, or approve in the Omniply app.</p>`)
}
