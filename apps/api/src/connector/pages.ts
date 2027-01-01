/**
 * Client AI connector: the pages a client sees while connecting a chat tool
 * (.plans/client-ai-connector.implementation-plan.md, section 5).
 *
 * Plain HTML from this server: no script, nothing loaded from elsewhere, so the page can carry the strictest
 * content policy. Everything that came from outside (the chat tool's name, an email address, a redirect
 * address) is escaped before it is shown.
 *
 * WORDING: every sentence here is a draft for Veit's review before a client sees it. Never names the CRM vendor.
 */
import { SCOPE_LABELS, type Scope } from './scopes'

export const esc = (s: unknown): string =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)

/** Headers for every page: nothing may frame it, nothing may be loaded into it, it is never cached. */
export const PAGE_HEADERS: Record<string, string> = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  // Not 'no-referrer': under that policy a browser hides where a form was sent from (it sends "Origin: null"),
  // and our own forms could not be told from a stranger's (found on the first real try, 2026-12-27).
  'Referrer-Policy': 'same-origin',
}

const CSS = `
:root{--bg:#f6f5f1;--card:#fff;--fg:#1c1b19;--muted:#6b675f;--line:#dedad1;--accent:#0b6b4f;--warn:#9c2f1f}
@media (prefers-color-scheme:dark){:root{--bg:#151513;--card:#1e1d1b;--fg:#ecebe6;--muted:#a3a097;--line:#35332e;--accent:#5fd1a8;--warn:#f08a78}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:17px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;padding:32px 16px}
main{max-width:460px;margin:0 auto;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px}
main.wide{max-width:820px}
ul.plain{margin:0 0 14px;padding-left:20px}
ul.plain li{margin:0 0 6px}
iframe.piece{width:100%;height:560px;border:1px solid var(--line);border-radius:9px;background:#fff;margin:6px 0 4px}
h2{font-size:17px;margin:20px 0 8px}
.brand{font-weight:700;letter-spacing:.02em;margin:0 0 18px}
h1{font-size:22px;line-height:1.25;margin:0 0 10px}
p{margin:0 0 14px}
.muted{color:var(--muted);font-size:15px}
.err{color:var(--warn);font-size:15px}
label{display:block;font-weight:600;margin:0 0 6px}
input[type=email],input[type=text]{width:100%;font:inherit;padding:11px 12px;border:1px solid var(--line);border-radius:9px;background:transparent;color:inherit}
input.code{letter-spacing:.35em;font-size:22px;text-align:center}
button{font:inherit;font-weight:600;padding:11px 18px;border-radius:9px;border:1px solid var(--accent);background:var(--accent);color:var(--card);cursor:pointer}
button.quiet{background:transparent;color:var(--fg);border-color:var(--line)}
.row{display:flex;gap:10px;flex-wrap:wrap;margin-top:18px}
fieldset{border:0;padding:0;margin:0 0 6px}
legend{font-weight:700;padding:0;margin:14px 0 6px}
.opt{display:flex;gap:10px;align-items:flex-start;padding:9px 0;border-top:1px solid var(--line)}
.opt input{margin-top:5px;width:18px;height:18px;flex:none}
.opt b{display:block}
.opt span{display:block;color:var(--muted);font-size:15px}
.note{border:1px solid var(--line);border-radius:9px;padding:10px 12px;font-size:15px;margin:10px 0 0}
a{color:var(--accent)}
`

/** One of our pages. `wide` is for the sign-off page, which shows the piece itself. */
export function page(title: string, body: string, wide = false): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><style>${CSS}</style></head><body><main${wide ? ' class="wide"' : ''}><p class="brand">Omniply</p>${body}</main></body></html>`
}

export const hidden = (name: string, value: string): string => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`

/** Step 1: which seat is signing in. */
export function emailPage(input: { requestId: string; clientName: string; error?: string; email?: string; action?: string; heading?: string; intro?: string }): string {
  return page(
    'Sign in to Omniply',
    `<h1>${esc(input.heading ?? `Connect ${input.clientName} to Omniply`)}</h1>
<p>${esc(input.intro ?? 'Enter the email address you use for your Omniply account. We will send you a six-digit code to confirm it is you.')}</p>
${input.error ? `<p class="err">${esc(input.error)}</p>` : ''}
<form method="post" action="${esc(input.action ?? '/signin')}">${hidden('request', input.requestId)}
<label for="email">Email address</label>
<input id="email" type="email" name="email" autocomplete="email" required autofocus value="${esc(input.email ?? '')}">
<div class="row"><button type="submit">Send me a code</button></div></form>
<p class="muted" style="margin-top:18px">The connection must first be turned on in your Omniply settings. If it is not, no code will arrive.</p>`,
  )
}

/** Step 2: the code from the email. The page reads the same whether or not the address belongs to a seat. */
export function codePage(input: { requestId: string; email: string; error?: string; action?: string; resendAction?: string }): string {
  return page(
    'Enter your code',
    `<h1>Check your email</h1>
<p>If <b>${esc(input.email)}</b> belongs to an Omniply account with the connection turned on, a six-digit code is on its way. It is valid for ten minutes.</p>
${input.error ? `<p class="err">${esc(input.error)}</p>` : ''}
<form method="post" action="${esc(input.action ?? '/signin/code')}">${hidden('request', input.requestId)}${hidden('email', input.email)}
<label for="code">Six-digit code</label>
<input id="code" class="code" type="text" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,8}" maxlength="8" required autofocus>
<div class="row"><button type="submit">Continue</button></div></form>
<form method="post" action="${esc(input.resendAction ?? '/signin')}" style="margin-top:14px">${hidden('request', input.requestId)}${hidden('email', input.email)}<button class="quiet" type="submit">Send a new code</button></form>`,
  )
}

/** Step 3: what the connection may do. Every switch is on unless the chat tool asked for less. */
export function consentPage(input: { requestId: string; clientName: string; accountName: string | null; email: string; scopes: Scope[] }): string {
  const group = (g: 'content' | 'crm' | 'settings') =>
    input.scopes
      .filter((s) => SCOPE_LABELS[s].group === g)
      .map((s) => `<label class="opt"><input type="checkbox" name="scope" value="${esc(s)}" checked><span><b>${esc(SCOPE_LABELS[s].title)}</b><span>${esc(SCOPE_LABELS[s].detail)}</span></span></label>`)
      .join('')
  const content = group('content')
  const crm = group('crm')
  const settings = group('settings')
  return page(
    'Allow this connection',
    `<h1>Allow ${esc(input.clientName)} to work with ${esc(input.accountName ?? 'your Omniply account')}?</h1>
<p class="muted">Signed in as ${esc(input.email)}. You can remove this connection at any time in your Omniply settings.</p>
<form method="post" action="/consent">${hidden('request', input.requestId)}
${content ? `<fieldset><legend>Your content</legend>${content}</fieldset>` : ''}
${crm ? `<fieldset><legend>Your Omniply CRM</legend>${crm}</fieldset><p class="note">With these on, ${esc(input.clientName)} and the company behind it can read your contacts' names, their messages and your appointments when you ask about them.</p>` : ''}
${settings ? `<fieldset><legend>Your settings</legend>${settings}</fieldset>` : ''}
<p class="note">Approving or publishing an article or a newsletter always needs your own sign-off on an Omniply page.${settings ? ' So does a new practice phone, a new booking link, and switching your AI receptionist’s replies on or up.' : ''} A reply, an appointment and a social post take effect as soon as you tell your assistant to go ahead.</p>
<div class="row"><button type="submit" name="decision" value="allow">Allow</button><button class="quiet" type="submit" name="decision" value="deny">Cancel</button></div></form>
<form method="post" action="/signin/other" style="margin-top:14px">${hidden('request', input.requestId)}<button class="quiet" type="submit">Use a different email address</button></form>`,
  )
}

/** The way back to the chat tool. A page of its own, so a strict content policy never blocks the hand-over. */
export function returnPage(input: { url: string; clientName: string; allowed: boolean }): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta http-equiv="refresh" content="0;url=${esc(input.url)}"><title>Returning to ${esc(input.clientName)}</title><style>${CSS}</style></head><body><main><p class="brand">Omniply</p><h1>${input.allowed ? 'Connected.' : 'Nothing was connected.'}</h1><p>Returning you to ${esc(input.clientName)}. If nothing happens, <a href="${esc(input.url)}">continue here</a>.</p></main></body></html>`
}

/** Something is wrong with the request itself, so there is nowhere safe to send the person back to. */
export function problemPage(input: { title: string; text: string }): string {
  return page(input.title, `<h1>${esc(input.title)}</h1><p>${esc(input.text)}</p><p class="muted">You can close this page and start again from your chat tool.</p>`)
}

/** The email with the code. Plain text and a simple HTML twin. */
export function codeEmail(code: string, purpose: 'connect' | 'approve' | 'setting' = 'connect'): { subject: string; text: string; html: string } {
  const spaced = `${code.slice(0, 3)} ${code.slice(3)}`
  const why =
    purpose === 'approve'
      ? 'You asked for it while opening a sign-off page for your Omniply content.'
      : purpose === 'setting'
        ? 'You asked for it while opening a sign-off page for a change to your Omniply settings.'
        : 'You asked for it while connecting an AI assistant to your Omniply account.'
  const harmless = purpose === 'approve' ? 'without the code nothing is approved' : purpose === 'setting' ? 'without the code nothing is changed' : 'without the code nothing is connected'
  return {
    subject: `Your Omniply code: ${spaced}`,
    text: `Your Omniply sign-in code is ${spaced}\n\nIt is valid for ten minutes. ${why}\n\nIf this was not you, ignore this email: ${harmless}.`,
    html: `<p>Your Omniply sign-in code is</p><p style="font-size:28px;letter-spacing:.2em;font-weight:700">${esc(spaced)}</p><p>It is valid for ten minutes. ${why}</p><p>If this was not you, ignore this email: ${harmless}.</p>`,
  }
}
