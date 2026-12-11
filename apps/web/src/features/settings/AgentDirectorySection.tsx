'use client'

/**
 * Listing for AI assistants (platform connector, plan muse-connector phase 2).
 *
 * One switch: whether AI platforms that are connected to Omniply may find this practice and book it for their
 * user (accounts.agentDirectoryEnabled, on by default). The practice's own website and phone assistant and the
 * agent link on its website are not affected by it.
 *
 * The section shows only where the connector itself is switched on (the API says so), so no practice is offered
 * a listing nobody can reach yet. Reads/writes /api/agent-booking/directory (proxied to the API).
 */
import { useEffect, useState } from 'react'
import { Bot, Loader2 } from 'lucide-react'

interface DirectoryState {
  available: boolean
  enabled: boolean
  listed: boolean
}

export function AgentDirectorySection() {
  const [state, setState] = useState<DirectoryState | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetch('/api/agent-booking/directory', { cache: 'no-store' })
        if (!res.ok) return
        const data = (await res.json()) as DirectoryState
        if (!cancelled) setState(data)
      } catch {
        // The section stays out of the way when it cannot load.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  if (!state?.available) return null

  const toggle = async (enabled: boolean) => {
    setBusy(true)
    setError(null)
    try {
      const res = await fetch('/api/agent-booking/directory', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      })
      if (!res.ok) throw new Error('save failed')
      setState((await res.json()) as DirectoryState)
    } catch {
      setError('Could not save. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="bg-card rounded-xl border border-border p-6">
      <div className="flex items-center gap-2 mb-1">
        <Bot className="h-4 w-4 text-muted-foreground" />
        <h2 className="text-base font-semibold text-card-foreground">Bookable by AI assistants</h2>
      </div>
      <p className="text-sm text-muted-foreground mb-4">
        More and more people ask an AI assistant to find a practice and book the appointment for them. While this is
        on, AI assistants connected to Omniply can find your practice by name, city and service, see your free times
        and book for the person they work for. These bookings arrive in your calendar like any other.
      </p>

      <div className="flex items-start justify-between gap-4 rounded-lg border border-border bg-muted/30 p-4">
        <div>
          <p className="text-sm font-medium text-card-foreground">List my practice for AI assistants</p>
          <p className="text-xs text-muted-foreground mt-1">
            {!state.enabled
              ? 'Your practice is not listed. Your own website and phone assistant keep working as before.'
              : state.listed
                ? 'Your practice is listed.'
                : 'Not listed yet. A practice is listed once its assistant is set up and its name and city are filled in under Brand profile.'}
          </p>
          {error && <p className="text-xs text-red-600 mt-1">{error}</p>}
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={state.enabled}
          aria-label="List my practice for AI assistants"
          disabled={busy}
          onClick={() => void toggle(!state.enabled)}
          className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
            state.enabled ? 'bg-primary' : 'bg-muted-foreground/30'
          }`}
        >
          {busy ? (
            <Loader2 className="absolute left-1/2 top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 animate-spin text-white" />
          ) : (
            <span
              className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                state.enabled ? 'translate-x-6' : 'translate-x-1'
              }`}
            />
          )}
        </button>
      </div>
    </div>
  )
}
