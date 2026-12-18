import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { Store } from '../../store'
import type { WebAppEnv } from '../middleware/auth'
import { createUsageRoutes } from './usage'

function createApp(store: Store, namespace: string): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', namespace)
        await next()
    })
    app.route('/api', createUsageRoutes(store))
    return app
}

describe('GET /api/usage/summary', () => {
    it('returns a no-store summary for the hub owner', async () => {
        const store = new Store(':memory:')
        try {
            const response = await createApp(store, 'default').request('/api/usage/summary?range=30d')

            expect(response.status).toBe(200)
            expect(response.headers.get('cache-control')).toBe('no-store')
            const body = await response.json() as { range: { from: number | null; to: number | null }; totals: { requests: number } }
            expect(typeof body.range.from).toBe('number')
            expect(typeof body.range.to).toBe('number')
            expect(body.totals.requests).toBe(0)
        } finally {
            store.close()
        }
    })

    it('rejects non-default namespaces', async () => {
        const store = new Store(':memory:')
        try {
            const response = await createApp(store, 'tenant').request('/api/usage/summary')

            expect(response.status).toBe(403)
            expect(await response.json()).toEqual({ error: 'Usage summary is only available to the hub owner' })
        } finally {
            store.close()
        }
    })

    it('validates IANA time zones', async () => {
        const store = new Store(':memory:')
        try {
            for (const timeZone of ['America/New_York', 'Asia/Shanghai']) {
                const response = await createApp(store, 'default').request(`/api/usage/summary?timeZone=${encodeURIComponent(timeZone)}`)
                expect(response.status).toBe(200)
            }
            for (const timeZone of ['Mars/Olympus', 'x'.repeat(101)]) {
                const response = await createApp(store, 'default').request(`/api/usage/summary?timeZone=${encodeURIComponent(timeZone)}`)
                expect(response.status).toBe(400)
            }
        } finally {
            store.close()
        }
    })

    it('supports 24h range filter', async () => {
        const store = new Store(':memory:')
        try {
            const session = store.sessions.getOrCreateSession(
                'range-24h-session',
                { path: '/tmp', host: 'test', flavor: 'claude' },
                null,
                'default',
                'claude-sonnet-4-6'
            )
            const now = Date.now()
            store.messages.copyMessageToSession(session.id, {
                content: {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'assistant',
                            message: {
                                id: 'old-msg',
                                model: 'claude-sonnet-4-6',
                                usage: { input_tokens: 100, output_tokens: 50 }
                            }
                        }
                    }
                },
                createdAt: now - 3 * 24 * 60 * 60 * 1000,
                localId: null,
                invokedAt: now - 3 * 24 * 60 * 60 * 1000,
                scheduledAt: null
            })
            store.messages.copyMessageToSession(session.id, {
                content: {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'assistant',
                            message: {
                                id: 'recent-msg',
                                model: 'claude-opus-4-6',
                                usage: { input_tokens: 20, output_tokens: 10, cache_read_input_tokens: 80 }
                            }
                        }
                    }
                },
                createdAt: now - 60_000,
                localId: null,
                invokedAt: now - 60_000,
                scheduledAt: null
            })

            const response = await createApp(store, 'default').request('/api/usage/summary?range=24h')
            expect(response.status).toBe(200)
            const body = await response.json() as { totals: { requests: number; totalTokens: number } }
            expect(body.totals.requests).toBe(1)
            expect(body.totals.totalTokens).toBe(110)
        } finally {
            store.close()
        }
    })
})

describe('GET /api/sessions/:id/usage', () => {
    it('returns full per-session usage breakdown for the owning namespace', async () => {
        const store = new Store(':memory:')
        try {
            const session = store.sessions.getOrCreateSession(
                'session-usage-1',
                { path: '/tmp', host: 'test', flavor: 'claude' },
                null,
                'tenant',
                undefined
            )
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            id: 'msg-1',
                            model: 'claude-opus-4-6',
                            usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 400 }
                        }
                    }
                }
            })
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            id: 'msg-2',
                            model: 'claude-haiku-4-5',
                            usage: { input_tokens: 30, output_tokens: 20 }
                        }
                    }
                }
            })

            const response = await createApp(store, 'tenant').request(`/api/sessions/${session.id}/usage`)
            expect(response.status).toBe(200)
            expect(response.headers.get('cache-control')).toBe('no-store')
            const body = await response.json() as {
                sessionId: string
                totals: { inputTokens: number; outputTokens: number; cacheReadTokens: number; totalTokens: number; uncachedTokens: number; requests: number }
                byModel: Array<{ key: string; totalTokens: number; requests: number }>
                latestModel: string | null
            }
            expect(body.sessionId).toBe(session.id)
            expect(body.totals.requests).toBe(2)
            expect(body.totals.inputTokens).toBe(530)
            expect(body.totals.outputTokens).toBe(60)
            expect(body.totals.cacheReadTokens).toBe(400)
            expect(body.totals.totalTokens).toBe(590)
            expect(body.totals.uncachedTokens).toBe(190)
            expect(body.byModel.map((row) => row.key)).toEqual(['claude-opus-4-6', 'claude-haiku-4-5'])
            expect(body.latestModel).toBe('claude-haiku-4-5')

            const crossNs = await createApp(store, 'default').request(`/api/sessions/${session.id}/usage`)
            expect(crossNs.status).toBe(404)
        } finally {
            store.close()
        }
    })

    it('returns 404 for unknown sessions', async () => {
        const store = new Store(':memory:')
        try {
            const response = await createApp(store, 'default').request('/api/sessions/does-not-exist/usage')
            expect(response.status).toBe(404)
        } finally {
            store.close()
        }
    })
})
