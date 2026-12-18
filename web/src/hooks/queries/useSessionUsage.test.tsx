import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type ApiClient } from '@/api/client'
import { useSessionUsage } from './useSessionUsage'

afterEach(() => cleanup())

function createWrapper() {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } }
    })
    return ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
}

describe('useSessionUsage', () => {
    it('stops re-requesting after a legacy Hub returns 404', async () => {
        const getSessionUsage = vi.fn(async () => {
            throw new ApiError('Not Found', 404)
        })
        const api = { getSessionUsage } as unknown as ApiClient

        const { result, rerender } = renderHook(
            ({ signal }: { signal: number }) => useSessionUsage({
                api,
                sessionId: 'sess-legacy',
                activitySignal: signal
            }),
            {
                wrapper: createWrapper(),
                initialProps: { signal: 1 }
            }
        )

        await waitFor(() => {
            expect(getSessionUsage).toHaveBeenCalledTimes(1)
        })

        // Subsequent manual refetch and activity signal updates should not spam 404
        await result.current.refetch()
        rerender({ signal: 2 })
        expect(getSessionUsage).toHaveBeenCalledTimes(1)
    })
})
