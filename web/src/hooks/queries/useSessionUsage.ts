import { useCallback, useEffect, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, type ApiClient } from '@/api/client'
import type { SessionUsageResponse } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'

const UNSUPPORTED_COOLDOWN_MS = 5 * 60_000
const unsupportedUntilByApi = new WeakMap<ApiClient, number>()

function isEndpointUnsupported(api: ApiClient | null): boolean {
    if (!api) return true
    const until = unsupportedUntilByApi.get(api)
    if (until === undefined) return false
    if (Date.now() < until) return true
    unsupportedUntilByApi.delete(api)
    return false
}

function markEndpointUnsupported(api: ApiClient): void {
    unsupportedUntilByApi.set(api, Date.now() + UNSUPPORTED_COOLDOWN_MS)
}

export function resetSessionUsageUnsupportedCacheForTest(): void {
    // WeakMap entries are scoped per ApiClient instance; tests using fresh instances need no clearing.
}

export function useSessionUsage(args: {
    api: ApiClient | null
    sessionId: string
    enabled?: boolean
    /** Signal (e.g. latest usage timestamp or updatedAt) that nudges a debounced refresh when new usage lands. */
    activitySignal?: number | null
}): {
    usage: SessionUsageResponse | null
    isLoading: boolean
    isFetching: boolean
    refetch: () => Promise<unknown>
} {
    const queryClient = useQueryClient()
    const supported = !isEndpointUnsupported(args.api)
    const enabled = Boolean(
        args.api
        && typeof args.api.getSessionUsage === 'function'
        && args.sessionId
        && (args.enabled ?? true)
        && supported
    )

    const query = useQuery({
        queryKey: queryKeys.sessionUsage(args.sessionId),
        queryFn: async () => {
            if (!args.api) throw new Error('API unavailable')
            try {
                return await args.api.getSessionUsage(args.sessionId)
            } catch (error) {
                if (error instanceof ApiError && (error.status === 404 || error.status === 405 || error.status === 501)) {
                    markEndpointUnsupported(args.api)
                }
                throw error
            }
        },
        enabled,
        staleTime: 10_000,
        refetchOnWindowFocus: false,
        retry: false
    })

    const lastSignalRef = useRef<number | null | undefined>(args.activitySignal)
    useEffect(() => {
        if (!enabled) return
        if (lastSignalRef.current === args.activitySignal) return
        lastSignalRef.current = args.activitySignal
        if (!args.activitySignal || isEndpointUnsupported(args.api)) return

        const timer = window.setTimeout(() => {
            if (isEndpointUnsupported(args.api)) return
            void queryClient.invalidateQueries({
                queryKey: queryKeys.sessionUsage(args.sessionId),
                exact: true
            })
        }, 1200)
        return () => window.clearTimeout(timer)
    }, [enabled, args.api, args.activitySignal, args.sessionId, queryClient])

    const refetch = useCallback(async () => {
        if (isEndpointUnsupported(args.api)) return null
        return await query.refetch()
    }, [args.api, query.refetch])

    return {
        usage: query.data ?? null,
        isLoading: query.isLoading,
        isFetching: query.isFetching,
        refetch
    }
}
