import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ApiError, type ApiClient } from '@/api/client'
import type { AgentQuotaResponse } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'
import {
    getEarliestPlanQuotaResetAt,
    resolvePlanQuota,
    type ResolvedPlanQuota
} from '@/lib/planQuota'
import type { SessionRateLimitStatus } from '@/lib/sessionTelemetry'

const QUOTA_SUPPORTED_FLAVORS = new Set(['agy', 'gemini', 'codex'])
const QUOTA_STALE_TIME_MS = 60_000
const QUOTA_POLL_INTERVAL_MS = 120_000
const UNSUPPORTED_COOLDOWN_MS = 5 * 60_000
const MACHINE_NOT_FOUND_COOLDOWN_MS = 30_000
export const MAX_QUOTA_TIMEOUT_MS = 2_147_483_000

const unsupportedRouteUntilByApi = new WeakMap<ApiClient, number>()
const missingMachineUntilByApi = new WeakMap<ApiClient, Map<string, number>>()
const lastRequestStartedByApi = new WeakMap<ApiClient, Map<string, number>>()

function getQuotaTargetKey(machineId: string, flavor: string): string {
    return `${machineId}\0${flavor}`
}

function getLastRequestStartedAt(api: ApiClient | null, targetKey: string | null): number {
    if (!api || !targetKey) return 0
    return lastRequestStartedByApi.get(api)?.get(targetKey) ?? 0
}

function recordRequestStartedAt(api: ApiClient, targetKey: string, nowMs: number): void {
    let byTarget = lastRequestStartedByApi.get(api)
    if (!byTarget) {
        byTarget = new Map()
        lastRequestStartedByApi.set(api, byTarget)
    }
    byTarget.set(targetKey, nowMs)
}

function getQuotaRouteCooldownUntil(api: ApiClient | null): number | null {
    if (!api) return null
    const until = unsupportedRouteUntilByApi.get(api)
    if (until === undefined) return null
    if (Date.now() < until) return until
    unsupportedRouteUntilByApi.delete(api)
    return null
}

function getMissingMachineCooldownUntil(api: ApiClient | null, machineId: string | null): number | null {
    if (!api || !machineId) return null
    const byMachine = missingMachineUntilByApi.get(api)
    if (!byMachine) return null
    const until = byMachine.get(machineId)
    if (until === undefined) return null
    if (Date.now() < until) return until
    byMachine.delete(machineId)
    return null
}

function isQuotaRouteUnsupported(api: ApiClient | null): boolean {
    if (!api) return true
    return getQuotaRouteCooldownUntil(api) !== null
}

function isMachineResourceMissing(api: ApiClient | null, machineId: string | null): boolean {
    return getMissingMachineCooldownUntil(api, machineId) !== null
}

function isResourceNotFoundError(error: ApiError): boolean {
    if (error.status !== 404) return false
    const message = error.message.toLowerCase()
    const bodyText = typeof error.body === 'string' ? error.body.toLowerCase() : ''
    const combined = `${message} ${bodyText}`
    return combined.includes('machine not found') || combined.includes('not_found')
}

function recordQuotaApiError(api: ApiClient, machineId: string, error: unknown): number | null {
    if (!(error instanceof ApiError)) return null
    if (error.status === 405 || error.status === 501) {
        const until = Date.now() + UNSUPPORTED_COOLDOWN_MS
        unsupportedRouteUntilByApi.set(api, until)
        return until
    }
    if (error.status === 404) {
        if (isResourceNotFoundError(error)) {
            let byMachine = missingMachineUntilByApi.get(api)
            if (!byMachine) {
                byMachine = new Map()
                missingMachineUntilByApi.set(api, byMachine)
            }
            const until = Date.now() + MACHINE_NOT_FOUND_COOLDOWN_MS
            byMachine.set(machineId, until)
            return until
        }
        const until = Date.now() + UNSUPPORTED_COOLDOWN_MS
        unsupportedRouteUntilByApi.set(api, until)
        return until
    }
    return null
}

export function _resetMachineQuotaCooldownsForTests(api: ApiClient): void {
    unsupportedRouteUntilByApi.delete(api)
    missingMachineUntilByApi.delete(api)
    lastRequestStartedByApi.delete(api)
}

type QueuedForcedRefresh = {
    api: ApiClient
    targetKey: string
    promises: Array<{ resolve: (val: AgentQuotaResponse | null) => void }>
}

export function useMachineAgentQuota(args: {
    api: ApiClient | null
    machineId: string | null | undefined
    flavor: string | null | undefined
    enabled?: boolean
    /** Advances when the session records new turns/usage, triggering a bounded refresh. */
    activitySignal?: number | null
}): {
    quota: AgentQuotaResponse | null
    isLoading: boolean
    isFetching: boolean
    refresh: () => Promise<unknown>
} {
    const normalizedFlavor = (args.flavor ?? '').trim().toLowerCase()
    const machineId = args.machineId?.trim() || null
    const targetKey = machineId && normalizedFlavor ? getQuotaTargetKey(machineId, normalizedFlavor) : null
    const [cooldownUntil, setCooldownUntil] = useState<number | null>(() => {
        const routeUntil = getQuotaRouteCooldownUntil(args.api)
        const machineUntil = getMissingMachineCooldownUntil(args.api, machineId)
        if (routeUntil && machineUntil) return Math.max(routeUntil, machineUntil)
        return routeUntil ?? machineUntil
    })
    // Monotonic wake counter guarantees a re-render on cooldown expiry even
    // when local `cooldownUntil` was already null (e.g. remount during a 404).
    const [, setCooldownWakeTick] = useState(0)

    const routeCooldownUntil = getQuotaRouteCooldownUntil(args.api)
    const machineCooldownUntil = getMissingMachineCooldownUntil(args.api, machineId)
    const activeCooldownUntil = routeCooldownUntil && machineCooldownUntil
        ? Math.max(routeCooldownUntil, machineCooldownUntil)
        : (routeCooldownUntil ?? machineCooldownUntil)

    const baseEnabled = Boolean(
        args.api
        && typeof args.api.getMachineAgentQuota === 'function'
        && machineId
        && QUOTA_SUPPORTED_FLAVORS.has(normalizedFlavor)
        && (args.enabled ?? true)
    )
    const enabled = baseEnabled && activeCooldownUntil === null

    // Schedule a cleanup-safe wake-up right after any active cooldown expires so
    // polling resumes without waiting for an unrelated rerender.
    useEffect(() => {
        const deadline = activeCooldownUntil ?? cooldownUntil
        if (!baseEnabled || !deadline) return
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
            setCooldownUntil(null)
            setCooldownWakeTick((tick) => tick + 1)
            return
        }
        const delay = Math.min(remaining + 50, MAX_QUOTA_TIMEOUT_MS)
        const timer = window.setTimeout(() => {
            setCooldownUntil(null)
            setCooldownWakeTick((tick) => tick + 1)
        }, delay)
        return () => window.clearTimeout(timer)
    }, [activeCooldownUntil, baseEnabled, cooldownUntil])

    const mountedRef = useRef(true)
    useEffect(() => {
        mountedRef.current = true
        return () => {
            mountedRef.current = false
        }
    }, [])

    // Mirrors useAgyModels: consumed on the next managed query execution so
    // forced refreshes share TanStack Query's concurrency, cache, and isFetching state.
    const forceRefreshRef = useRef(false)
    const pendingForcedRefreshRef = useRef<QueuedForcedRefresh | null>(null)
    const [hasPendingForcedRefresh, setHasPendingForcedRefresh] = useState(false)
    const inFlightRef = useRef(false)

    // Resolve obsolete queued refresh waiters on query identity change or unmount
    // so a refresh queued for machine A can never run against machine B or hang.
    useEffect(() => {
        return () => {
            const queued = pendingForcedRefreshRef.current
            if (queued) {
                pendingForcedRefreshRef.current = null
                setHasPendingForcedRefresh(false)
                for (const waiter of queued.promises) {
                    waiter.resolve(null)
                }
            }
        }
    }, [args.api, targetKey])

    const query = useQuery({
        queryKey: queryKeys.machineAgentQuota(machineId ?? '', normalizedFlavor),
        queryFn: async () => {
            const refresh = forceRefreshRef.current
            forceRefreshRef.current = false
            if (!args.api || !machineId || !targetKey) throw new Error('API unavailable')
            if (isQuotaRouteUnsupported(args.api)) {
                throw new Error('Quota endpoint unsupported')
            }
            inFlightRef.current = true
            recordRequestStartedAt(args.api, targetKey, Date.now())
            try {
                return await args.api.getMachineAgentQuota(machineId, normalizedFlavor, { refresh })
            } catch (error) {
                const until = recordQuotaApiError(args.api, machineId, error)
                if (until !== null && mountedRef.current) {
                    setCooldownUntil(until)
                }
                throw error
            } finally {
                inFlightRef.current = false
            }
        },
        enabled,
        staleTime: QUOTA_STALE_TIME_MS,
        refetchInterval: () => {
            if (!enabled) return false
            if (isQuotaRouteUnsupported(args.api) || isMachineResourceMissing(args.api, machineId)) {
                return false
            }
            return QUOTA_POLL_INTERVAL_MS
        },
        refetchIntervalInBackground: false,
        refetchOnWindowFocus: false,
        retry: false
    })

    // Drain any manual refresh queued while an automatic/initial fetch was in
    // flight ONLY after TanStack Query finishes transitioning back to idle and
    // only if the target identity still matches.
    useEffect(() => {
        if (!hasPendingForcedRefresh || query.isFetching || inFlightRef.current) return
        const queued = pendingForcedRefreshRef.current
        pendingForcedRefreshRef.current = null
        setHasPendingForcedRefresh(false)
        if (!queued) return
        if (
            !baseEnabled
            || !args.api
            || !targetKey
            || queued.api !== args.api
            || queued.targetKey !== targetKey
            || isQuotaRouteUnsupported(args.api)
        ) {
            for (const waiter of queued.promises) {
                waiter.resolve(null)
            }
            return
        }
        forceRefreshRef.current = true
        void query.refetch({ cancelRefetch: false })
            .then((res) => {
                for (const waiter of queued.promises) {
                    waiter.resolve(res.data ?? null)
                }
            })
            .catch(() => {
                for (const waiter of queued.promises) {
                    waiter.resolve(null)
                }
            })
            .finally(() => {
                forceRefreshRef.current = false
            })
    }, [args.api, baseEnabled, hasPendingForcedRefresh, query.isFetching, query.refetch, targetKey])

    // Refresh when new session usage/activity arrives, throttled from request
    // start (shared across remounts/session switches) and guarded against overlap.
    const lastActivityRef = useRef<number | null>(args.activitySignal ?? null)
    useEffect(() => {
        const nextSignal = args.activitySignal ?? null
        if (!enabled || nextSignal === null || nextSignal === lastActivityRef.current) {
            lastActivityRef.current = nextSignal
            return
        }
        lastActivityRef.current = nextSignal
        if (isQuotaRouteUnsupported(args.api) || isMachineResourceMissing(args.api, machineId)) {
            return
        }
        if (inFlightRef.current || query.isFetching) {
            return
        }
        const lastStarted = getLastRequestStartedAt(args.api, targetKey)
        const lastUpdated = query.dataUpdatedAt || 0
        const latestActivityBoundary = Math.max(lastStarted, lastUpdated)
        if (Date.now() - latestActivityBoundary < QUOTA_STALE_TIME_MS) {
            return
        }
        void query.refetch({ cancelRefetch: false })
    }, [args.activitySignal, args.api, enabled, machineId, query.dataUpdatedAt, query.isFetching, query.refetch, targetKey])

    const refresh = useCallback(async () => {
        if (!baseEnabled || !args.api || !machineId || !targetKey) return null
        if (isQuotaRouteUnsupported(args.api)) return null
        // Allow manual refresh to re-probe a machine that previously 404'd.
        missingMachineUntilByApi.get(args.api)?.delete(machineId)
        setCooldownUntil(getQuotaRouteCooldownUntil(args.api))

        if (inFlightRef.current || query.isFetching) {
            return await new Promise<AgentQuotaResponse | null>((resolve) => {
                const existing = pendingForcedRefreshRef.current
                if (!existing || existing.api !== args.api || existing.targetKey !== targetKey) {
                    if (existing) {
                        for (const waiter of existing.promises) {
                            waiter.resolve(null)
                        }
                    }
                    pendingForcedRefreshRef.current = {
                        api: args.api!,
                        targetKey,
                        promises: [{ resolve }]
                    }
                } else {
                    existing.promises.push({ resolve })
                }
                setHasPendingForcedRefresh(true)
            })
        }

        forceRefreshRef.current = true
        try {
            const result = await query.refetch({ cancelRefetch: false })
            return result.data ?? null
        } finally {
            forceRefreshRef.current = false
        }
    }, [args.api, baseEnabled, machineId, query.isFetching, query.refetch, targetKey])

    const quota = query.data?.success ? query.data : null
    return {
        quota,
        isLoading: query.isLoading,
        isFetching: query.isFetching || hasPendingForcedRefresh,
        refresh
    }
}

/**
 * Single owner for plan quota resolution and reset scheduling.
 * Schedules one timer at the earliest upcoming window/rate-limit reset that
 * both advances `nowMs` (dropping expired windows immediately) and triggers a
 * forced machine quota refresh once the deadline has passed. Rearms cleanly
 * across multi-segment timers when the deadline exceeds `MAX_QUOTA_TIMEOUT_MS`.
 */
export function useResolvedPlanQuota(args: {
    model?: string | null
    agentFlavor?: string | null
    machineQuota?: AgentQuotaResponse | null
    rateLimit?: SessionRateLimitStatus | null
    onResetRefresh?: () => Promise<unknown> | void
}): ResolvedPlanQuota | null {
    const [nowMs, setNowMs] = useState(() => Date.now())
    const refreshRef = useRef(args.onResetRefresh)
    refreshRef.current = args.onResetRefresh

    const earliestResetAt = useMemo(
        () => getEarliestPlanQuotaResetAt({
            machineQuota: args.machineQuota,
            rateLimit: args.rateLimit,
            nowMs
        }),
        [args.machineQuota, args.rateLimit, nowMs]
    )

    useEffect(() => {
        if (!earliestResetAt) return
        const remaining = earliestResetAt - Date.now()
        if (remaining <= 0) {
            setNowMs(Date.now())
            void refreshRef.current?.()
            return
        }
        const delay = Math.min(remaining + 250, MAX_QUOTA_TIMEOUT_MS)
        const timer = window.setTimeout(() => {
            const now = Date.now()
            setNowMs(now)
            if (now >= earliestResetAt) {
                void refreshRef.current?.()
            }
        }, delay)
        return () => window.clearTimeout(timer)
    }, [earliestResetAt, nowMs])

    return useMemo(
        () => resolvePlanQuota({
            model: args.model,
            agentFlavor: args.agentFlavor,
            machineQuota: args.machineQuota,
            rateLimit: args.rateLimit,
            nowMs
        }),
        [args.model, args.agentFlavor, args.machineQuota, args.rateLimit, nowMs]
    )
}
