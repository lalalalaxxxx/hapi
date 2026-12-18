import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { UsageSummaryResponse } from '@hapi/protocol/apiTypes'
import { AppContextProvider } from '@/lib/app-context'
import { I18nProvider } from '@/lib/i18n-context'
import SettingsUsagePage, { isLegacy24hFallbackResponse } from './usage'

afterEach(() => cleanup())

function makeSummary(spanDays: number, totalTokens = 50_000): UsageSummaryResponse {
    const to = 1_700_000_000_000
    const from = to - spanDays * 24 * 60 * 60 * 1000
    return {
        range: { from, to },
        totals: {
            inputTokens: totalTokens - 5_000,
            outputTokens: 5_000,
            cacheReadTokens: 30_000,
            cacheCreationTokens: 0,
            totalTokens,
            uncachedTokens: totalTokens - 30_000,
            requests: 10,
            sessions: 2
        },
        daily: [],
        byAgent: [],
        byModel: [],
        updatedAt: to
    }
}

describe('SettingsUsagePage legacy 24h compatibility', () => {
    beforeEach(() => {
        localStorage.clear()
        localStorage.setItem('hapi-lang', 'zh-CN')
    })

    it('detects legacy Hub responses that ignore 24h and return 7d', () => {
        expect(isLegacy24hFallbackResponse('24h', makeSummary(7))).toBe(true)
        expect(isLegacy24hFallbackResponse('24h', makeSummary(1))).toBe(false)
        expect(isLegacy24hFallbackResponse('7d', makeSummary(7))).toBe(false)
    })

    it('falls back to 7d and hides 24h option when a legacy Hub returns a 7-day range for 24h', async () => {
        const getUsageSummary = vi.fn(async (range: '24h' | '7d' | '30d' | 'all') => {
            // Simulate legacy Hub: always returns 7d for unknown '24h'
            return range === '24h' ? makeSummary(7, 77_000) : makeSummary(7, 77_000)
        })
        const api = { getUsageSummary } as unknown as ApiClient
        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } }
        })

        render(
            <QueryClientProvider client={queryClient}>
                <AppContextProvider value={{ api, token: 't', baseUrl: 'http://localhost' }}>
                    <I18nProvider>
                        <SettingsUsagePage />
                    </I18nProvider>
                </AppContextProvider>
            </QueryClientProvider>
        )

        const button24h = await screen.findByRole('radio', { name: '近 24 小时' })
        fireEvent.click(button24h)

        await waitFor(() => {
            expect(screen.queryByRole('radio', { name: '近 24 小时' })).not.toBeInTheDocument()
        })
        expect(screen.getByRole('radio', { name: '近 7 天' })).toHaveAttribute('aria-checked', 'true')
    })
})
