/**
 * When a callback request reaches the front desk (Veit, 2026-11-30, option C).
 *
 * Until now request_callback needed a name AND a phone number. On Dasha's
 * account a visitor agreed a callback for the next morning, typed her number,
 * was asked for her full name (already on her CRM contact) and never answered:
 * nothing was filed, nobody was told (2026-11-23).
 *
 * The number is what a callback needs. The notification is one tag on the CRM
 * contact ("callback-requested"), which starts the clinic's own workflow; the
 * workflow reads name and number from the contact when it runs. So the only
 * question is WHEN the tag goes on:
 *
 *   - a name is known (given in the chat, known from earlier in it, or on the
 *     CRM contact already): at once;
 *   - a number but no name anywhere: the number is saved on the contact at
 *     once and the tag waits up to CALLBACK_HOLD_SECONDS for a name. If the
 *     name comes, the tag goes on then; if not, when the hold ends. Either
 *     way the front desk gets ONE notification;
 *   - a name that arrives after the notification went out is added to the
 *     contact quietly. The front desk is told again only when what they act
 *     on changes: the number, or the time to call.
 *
 * The clinic's CRM workflow is unchanged.
 */

/**
 * How long a number-only callback waits for a name. Measured on production over 90 days (2026-11-30): on website
 * chat, where the hold applies, a question about the name is answered within 14 seconds at the median and within
 * 2 minutes in 95% of cases (3 minutes: 97%). A longer hold delays every nameless callback to win very few names.
 * Adjustable without a deploy: CALLBACK_HOLD_SECONDS in the environment.
 */
const fromEnv = Number(process.env.CALLBACK_HOLD_SECONDS)
export const CALLBACK_HOLD_SECONDS = Number.isFinite(fromEnv) && fromEnv >= 10 && fromEnv <= 900 ? Math.round(fromEnv) : 120

/** One request_callback the assistant attached in this conversation, for the same person. */
export interface CallbackRow {
  phone: string
  preferredTime: string | null
  /** Its notification has gone out (or it rode on one that had). */
  notified: boolean
}

export type CallbackDecision =
  /** Put the tag on now. `updated`: the front desk was already told and the details changed. */
  | { kind: 'notify'; updated: boolean }
  /** A number, no name anywhere: save the number, wait for a name. */
  | { kind: 'hold' }
  /** Already told, and nothing they act on changed (a name was added, or the same details again). */
  | { kind: 'quiet' }

const tail = (phone: string): string => phone.replace(/\D/g, '').slice(-9)
const sameTime = (a: string | null, b: string | null): boolean => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase()

/** Stored action → row. A row from before this rule existed carries no flags and was notified when it was attached. */
export function callbackRowOf(action: Record<string, unknown> | null): CallbackRow {
  const a = action ?? {}
  return {
    phone: typeof a.phone === 'string' ? a.phone : '',
    preferredTime: typeof a.preferredTime === 'string' && a.preferredTime.trim() ? a.preferredTime : null,
    notified: a.notified === true || a.held !== true,
  }
}

export function decideCallback(opts: { current: { phone: string; preferredTime: string | null }; priors: CallbackRow[]; hasName: boolean }): CallbackDecision {
  const told = opts.priors.filter((p) => p.notified)
  if (told.length === 0) return opts.hasName ? { kind: 'notify', updated: false } : { kind: 'hold' }
  const phoneChanged = !told.some((p) => tail(p.phone) === tail(opts.current.phone))
  const last = told[told.length - 1]
  const timeChanged = Boolean(opts.current.preferredTime) && !sameTime(opts.current.preferredTime, last.preferredTime)
  return phoneChanged || timeChanged ? { kind: 'notify', updated: true } : { kind: 'quiet' }
}

// ── Safety net: a callback the chat agreed and the assistant never filed ────

const PHONE_IN_TEXT_RE = /(?:\+?\d[\d\s().-]{6,18}\d)/g
/** The assistant speaking of calling the visitor back, in the languages the assistant answers in. */
const CALLBACK_TALK_RE =
  /\b(?:call(?:ing)?\s+(?:you\s+)?back|callback|call-back|give\s+you\s+a\s+call|(?:team|someone|we)(?:'ll|\s+will)\s+call\s+you|te\s+llam\w+|llamar(?:te|le|emos|á|án)?|devolver\w*\s+la\s+llamada|r(?:ü|ue)ckruf|zur(?:ü|ue)ckrufen|rufen\s+sie\s+zur(?:ü|ue)ck|rappel\w*|vous\s+rappeler|перезвон\w*)\b/i

/**
 * The number to call when a finished conversation agreed a callback and none was filed: the visitor typed a
 * phone number, the assistant spoke of calling back, and no request_callback or request_human was attached.
 * null otherwise. Conservative on purpose: a spurious callback request costs the front desk a look at the
 * chat summary; a lost one costs the clinic a client.
 */
export function missedCallbackPhone(messages: Array<{ role: string; content: string; action?: unknown }>): string | null {
  const filed = messages.some((m) => {
    const t = (m.action as { type?: string } | null)?.type
    return t === 'request_callback' || t === 'request_human'
  })
  if (filed) return null
  if (!messages.some((m) => m.role === 'assistant' && CALLBACK_TALK_RE.test(m.content))) return null
  let phone: string | null = null
  for (const m of messages) {
    if (m.role !== 'visitor') continue
    for (const hit of m.content.match(PHONE_IN_TEXT_RE) ?? []) {
      const digits = hit.replace(/\D/g, '')
      if (digits.length >= 8 && digits.length <= 15) phone = hit.trim()
    }
  }
  return phone
}
