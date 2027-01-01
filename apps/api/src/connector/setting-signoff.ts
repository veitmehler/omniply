/**
 * Client AI connector: the sign-off on a settings change (Veit's ruling, 2027-01-01: "they need a proper
 * sign-off. That can't be easy to change. It has to be protected.").
 *
 * A new practice phone, a new booking link, turning the AI receptionist's replies up, and a text with a new web
 * address or phone number are never saved by a tool. The assistant asks; this is what the page behind the link
 * shows and what it does when the account holder, signed in with a fresh code from their email, presses the
 * button. The page reads the settings as they stand at that moment, so it never shows an old "now".
 *
 * WORDING: every sentence here is a draft for Veit's review. Never names the CRM vendor.
 */
import type { Approval } from './approvals'
import type { Seat } from './store'
import { afterChange, changeFromStored, changeLines, inShort, saveSettings, settingsOf, snapshot, type ChangeLine } from './practice-settings'

export interface SettingView {
  lines: ChangeLine[]
  /** Why there is nothing to confirm; null where there is. */
  blocked: string | null
}

const NOTHING_LEFT = 'Your settings already stand like this. There is nothing left to confirm.'
const NOT_POSSIBLE = 'This change can no longer be made as it was asked for, because your settings have changed since. Ask your assistant for a new link.'

async function look(approval: Approval) {
  const change = changeFromStored(approval.payload?.change)
  if (!change) return null
  const state = await settingsOf(approval.accountId, approval.userId)
  if (!state) return null
  const after = afterChange(state, change)
  return { state, after }
}

/** What the page shows for one request. Null where the request is not one we can show. */
export async function settingView(approval: Approval): Promise<SettingView | null> {
  const found = await look(approval)
  if (!found) return null
  if ('error' in found.after) return { lines: [], blocked: NOT_POSSIBLE }
  const lines = changeLines(found.state, found.after)
  return { lines, blocked: lines.length ? null : NOTHING_LEFT }
}

export type SettingSignOffResult = { ok: true; done: string; summary: string; before: string; after: string } | { ok: false; why: string }

/** The confirmed change is saved, exactly as the page showed it. */
export async function runSettingSignOff(approval: Approval, seat: Seat): Promise<SettingSignOffResult> {
  const found = await look(approval)
  if (!found) return { ok: false, why: NOT_POSSIBLE }
  if ('error' in found.after) return { ok: false, why: NOT_POSSIBLE }
  const lines = changeLines(found.state, found.after)
  if (!lines.length) return { ok: false, why: NOTHING_LEFT }
  await saveSettings(approval.accountId, found.state, found.after)
  return {
    ok: true,
    done: 'Your settings are changed. The change is in effect now. You can change it again at any time in the Omniply app, under Settings.',
    summary: `${seat.email} confirmed a settings change on the sign-off page: ${inShort(lines)}`,
    before: snapshot(found.state),
    after: snapshot(found.after),
  }
}
