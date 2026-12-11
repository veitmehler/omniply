import type { NextRequest } from 'next/server'
import { proxyToApi } from '@/lib/api-proxy'
import { bookingCardHeldBack } from '@/lib/booking-card-gate'

export async function PUT(request: NextRequest) {
  return bookingCardHeldBack() ?? proxyToApi(request, '/api/agent-booking/services', { method: 'PUT' })
}
