import { describe, it, expect } from 'vitest'
import Fastify from 'fastify'
import { runInCostScope, currentCostScope } from '../cost-scope'

/** The same hook index.ts registers: a request's paid calls are counted for its route. */
function appWithScope() {
  const app = Fastify()
  app.addHook('preHandler', (request, _reply, done) => {
    runInCostScope({ kind: 'api', part: `${request.method} ${request.routeOptions?.url ?? 'unknown route'}` }, done)
  })
  app.post('/things/:id', async () => {
    await new Promise((r) => setTimeout(r, 2))
    return { scope: currentCostScope() ?? null }
  })
  app.get('/things', async () => ({ scope: currentCostScope() ?? null }))
  return app
}

describe('the cost scope of a web request', () => {
  it('reaches the handler of a request with a body, after awaits, named by the route and not by the address', async () => {
    const app = appWithScope()
    const res = await app.inject({ method: 'POST', url: '/things/42', payload: { a: 'x'.repeat(5000) } })
    expect(res.json().scope).toEqual({ kind: 'api', part: 'POST /things/:id' })
    await app.close()
  })
  it('keeps simultaneous requests apart', async () => {
    const app = appWithScope()
    const [a, b] = await Promise.all([app.inject({ method: 'POST', url: '/things/1', payload: {} }), app.inject({ method: 'GET', url: '/things' })])
    expect(a.json().scope.part).toBe('POST /things/:id')
    expect(b.json().scope.part).toBe('GET /things')
    await app.close()
  })
})
