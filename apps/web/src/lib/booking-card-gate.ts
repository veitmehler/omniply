import { NextResponse } from 'next/server'

/**
 * The Settings card "AI booking calendars" never loaded: the web app had no forwarding route for its two API
 * calls, so the card stayed hidden since it was built (found 2026-12-11). The routes exist now, but they answer
 * 404 on production until Veit has looked at the card on staging and says it may show there (his ruling of
 * 2026-12-11: "Fix it on staging first"). To release it: delete this gate and its two uses.
 */
export function bookingCardHeldBack(): NextResponse | null {
  return process.env.VERCEL_ENV === 'production' ? NextResponse.json({ error: 'Not found' }, { status: 404 }) : null
}
