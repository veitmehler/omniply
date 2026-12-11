import type { NextRequest } from 'next/server'
import { proxyToApi } from '@/lib/api-proxy'
import { bookingCardHeldBack } from '@/lib/booking-card-gate'

export async function GET(request: NextRequest) {
  return bookingCardHeldBack() ?? proxyToApi(request, '/api/agent-booking/discovery', { method: 'GET' })
}
