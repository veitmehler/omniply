'use client'

/**
 * Client AI connector (.plans/client-ai-connector.implementation-plan.md): the client's own side.
 *
 * One switch for the account (accounts.aiConnectorEnabled, off until a seat turns it on). While it is on, the card
 * shows the address to paste into a chat tool, the steps, the chat tools that are connected (each can be removed,
 * which stops it at once) and the latest things an assistant did.
 *
 * The section shows only where the API says the connector is available (the server has a public name for it).
 * Reads/writes /api/connector/settings and /api/connector/connections/:id (proxied to the API).
 *
 * WORDING: every sentence here is a draft for Veit's review. It never names the CRM vendor.
 */
import { useCallback, useEffect, useState } from 'react'
import { Check, Copy, Loader2, MessagesSquare } from 'lucide-react'

interface Connection {
  id: string
  tool: string
  connectedBy: string
  allowed: string[]
  connectedAt: string
  lastUsedAt: string | null
}
interface Action {
  id: string
  at: string
  title: string
  kind: 'read' | 'change'
  ok: boolean
  from: string
  summary: string | null
}
interface ConnectorState {
  available: boolean
  enabled: boolean
  address: string | null
  connections: Connection[]
  activity: Action[]
}

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
const moment = (iso: string) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

export function AiConnectorSection() {
  const [state, setState] = useState<ConnectorState | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [asking, setAsking] = useState<string | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/connector/settings', { cache: 'no-store' })
      if (!res.ok) return
      setState((await res.json()) as ConnectorState)
    } catch {
      // The section stays out of the way when it cannot load.
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  if (!state?.available) return null

  const toggle = async (enabled: boolean) => {
    setBusy(true)
    setError(null)
    try {
      const res = await fetch('/api/connector/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }) })
      if (!res.ok) throw new Error('save failed')
      await load()
    } catch {
      setError('Could not save. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  const copy = async () => {
    if (!state.address) return
    try {
      await navigator.clipboard.writeText(state.address)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // Copying is a convenience; the address stays selectable on the page.
    }
  }

  const remove = async (id: string) => {
    setRemoving(id)
    setError(null)
    try {
      const res = await fetch(`/api/connector/connections/${encodeURIComponent(id)}`, { method: 'DELETE' })
      if (!res.ok) throw new Error('remove failed')
      setAsking(null)
      await load()
    } catch {
      setError('Could not remove the connection. Please try again.')
    } finally {
      setRemoving(null)
    }
  }

  return (
    <div className="bg-card rounded-xl border border-border p-6">
      <div className="flex items-center gap-2 mb-1">
        <MessagesSquare className="h-4 w-4 text-muted-foreground" />
        <h2 className="text-base font-semibold text-card-foreground">Work with your own AI assistant</h2>
      </div>
      <p className="text-sm text-muted-foreground mb-4">
        Connect the AI chat tool you already use to your Omniply account. You can then go through your articles and
        newsletters in a conversation with your assistant. In your Omniply CRM it can answer messages, manage
        appointments and plan social posts when you ask it to. It can also work on your stories and on what your AI
        receptionist knows. Approving and publishing an article or a newsletter always stays with you: the assistant
        prepares it, and you sign it off on an Omniply page. The same goes for a new practice phone, a new booking
        link, and switching your AI receptionist&apos;s replies on.
      </p>

      <div className="flex items-start justify-between gap-4 rounded-lg border border-border bg-muted/30 p-4">
        <div>
          <p className="text-sm font-medium text-card-foreground">Allow AI assistants to connect</p>
          <p className="text-xs text-muted-foreground mt-1">
            {state.enabled
              ? 'On. A chat tool can connect once someone on your team signs in from it.'
              : 'Off. No chat tool can connect, and the ones connected before do not work.'}
          </p>
          {error && <p className="text-xs text-red-600 mt-1">{error}</p>}
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={state.enabled}
          aria-label="Allow AI assistants to connect"
          disabled={busy}
          onClick={() => void toggle(!state.enabled)}
          className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
            state.enabled ? 'bg-primary' : 'bg-muted-foreground/30'
          }`}
        >
          {busy ? (
            <Loader2 className="absolute left-1/2 top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 animate-spin text-white" />
          ) : (
            <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${state.enabled ? 'translate-x-6' : 'translate-x-1'}`} />
          )}
        </button>
      </div>

      {state.enabled && state.address && (
        <div className="mt-4 space-y-4">
          <div>
            <p className="text-sm font-medium text-card-foreground mb-1">Your connection address</p>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded-lg border border-border bg-muted/30 px-3 py-2 text-sm text-card-foreground">{state.address}</code>
              <button type="button" onClick={() => void copy()} className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm text-card-foreground hover:bg-muted/40">
                {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
          </div>

          <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
            <li>In your chat tool, add a custom connection. In Claude this is under Settings, Connectors, Add custom connector.</li>
            <li>Paste the address above.</li>
            <li>Sign in with the email address of your Omniply account. We send a six-digit code to it.</li>
            <li>Choose what the assistant may do, and allow the connection.</li>
          </ol>
          <p className="text-sm text-muted-foreground">
            Not sure whether your chat tool can do this? See the{' '}
            <a href="/connect-your-assistant" target="_blank" rel="noreferrer" className="underline underline-offset-2 text-card-foreground">
              step-by-step guide
            </a>
            .
          </p>
        </div>
      )}

      {state.connections.length > 0 && (
        <div className="mt-5">
          <p className="text-sm font-medium text-card-foreground mb-2">Connected chat tools</p>
          <ul className="divide-y divide-border rounded-lg border border-border">
            {state.connections.map((c) => (
              <li key={c.id} className="flex flex-wrap items-start justify-between gap-3 p-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-card-foreground">{c.tool}</p>
                  <p className="text-xs text-muted-foreground">
                    Connected by {c.connectedBy} on {day(c.connectedAt)}. {c.lastUsedAt ? `Last used ${moment(c.lastUsedAt)}.` : 'Not used yet.'}
                  </p>
                  <p className="text-xs text-muted-foreground mt-1">May: {c.allowed.join('; ')}.</p>
                </div>
                {asking === c.id ? (
                  <div className="flex items-center gap-2">
                    <button type="button" disabled={removing === c.id} onClick={() => void remove(c.id)} className="rounded-lg bg-red-600 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50">
                      {removing === c.id ? 'Removing' : 'Yes, remove'}
                    </button>
                    <button type="button" onClick={() => setAsking(null)} className="rounded-lg border border-border px-3 py-1.5 text-xs text-card-foreground">
                      Keep
                    </button>
                  </div>
                ) : (
                  <button type="button" onClick={() => setAsking(c.id)} className="rounded-lg border border-border px-3 py-1.5 text-xs text-card-foreground hover:bg-muted/40">
                    Remove
                  </button>
                )}
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground mt-2">Removing a connection stops it at once. A connection nobody uses for 60 days is removed automatically.</p>
        </div>
      )}

      {state.activity.length > 0 && (
        <div className="mt-5">
          <p className="text-sm font-medium text-card-foreground mb-2">What your assistant did lately</p>
          <ul className="space-y-1.5">
            {state.activity.slice(0, 10).map((a) => (
              <li key={a.id} className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs">
                <span className="text-card-foreground">
                  {a.summary ?? a.title}
                  <span className="text-muted-foreground"> ({a.kind === 'change' ? 'changed something' : 'looked something up'}, {a.from}{a.ok ? '' : ', did not succeed'})</span>
                </span>
                <span className="text-muted-foreground">{moment(a.at)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
