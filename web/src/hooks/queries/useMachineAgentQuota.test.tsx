import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type ApiClient } from '@/api/client'
import type { AgentQuotaResponse } from '@/types/api'
import {
    _resetMachineQuotaCooldownsForTests,
    MAX_QUOTA_TIMEOUT_MS,
    useMachineAgentQuota,
    useResolvedPlanQuota
} from './useMachineAgentQuota'

function createWrapper(queryClient: QueryClient) {
    return function Wrapper(props: { children: ReactNode }) {
        return (
            <QueryClientProvider client={queryClient}>
                {props.children}
            </QueryClientProvider>
        )
    }
}

function makeQuota(remaining: number, resetAt = Date.now() + 3_600_000): AgentQuotaResponse {
    return {
        success: true,
        flavor: 'agy',
        groups: [{
            id: 'gemini',
            name: 'Gemini Models',
            families: ['gemini'],
            windows: [{
                id: 'g-5h',
                label: '5-Hour Limit',
                window: '5h',
                windowMinutes: 300,
                remainingPercent: remaining,
                usedPercent: 100 - remaining,
                resetAt
            }]
        }]
    }
}

describe('useMachineAgentQuota', () => {
    afterEach(() => {
        vi.useRealTimers()
    })

    it('does not disable quota for machine B when machine A returns a Machine not found 404', async () => {
        const getMachineAgentQuota = vi.fn(async (machineId: string) => {
            if (machineId === 'machine-missing') {
                throw new ApiError('Machine not found', 404, JSON.stringify({ error: 'Machine not found' }))
            }
            return makeQuota(80)
        })
        const api = { getMachineAgentQuota } as unknown as ApiClient
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

        const hookA = renderHook(
            () => useMachineAgentQuota({ api, machineId: 'machine-missing', flavor: 'agy' }),
            { wrapper: createWrapper(queryClient) }
        )
        await waitFor(() => expect(getMachineAgentQuota).toHaveBeenCalledWith('machine-missing', 'agy', { refresh: false }))
        hookA.unmount()

        const hookB = renderHook(
            () => useMachineAgentQuota({ api, machineId: 'machine-live', flavor: 'agy' }),
            { wrapper: createWrapper(queryClient) }
        )
        await waitFor(() => expect(hookB.result.current.quota?.groups?.[0].windows[0].remainingPercent).toBe(80))
        expect(getMachineAgentQuota).toHaveBeenCalledWith('machine-live', 'agy', { refresh: false })

        _resetMachineQuotaCooldownsForTests(api)
    })

    it('suppresses requests client-wide when a legacy Hub returns a generic route 404', async () => {
        const getMachineAgentQuota = vi.fn(async () => {
            throw new ApiError('404 Not Found', 404)
        })
        const api = { getMachineAgentQuota } as unknown as ApiClient
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

        const hookA = renderHook(
            () => useMachineAgentQuota({ api, machineId: 'machine-1', flavor: 'agy' }),
            { wrapper: createWrapper(queryClient) }
        )
        await waitFor(() => expect(getMachineAgentQuota).toHaveBeenCalledTimes(1))
        hookA.unmount()

        renderHook(
            () => useMachineAgentQuota({ api, machineId: 'machine-2', flavor: 'agy' }),
            { wrapper: createWrapper(queryClient) }
        )
        await act(async () => {
            await Promise.resolve()
        })
        expect(getMachineAgentQuota).toHaveBeenCalledTimes(1)

        _resetMachineQuotaCooldownsForTests(api)
    })

    it('routes manual refresh through TanStack Query lifecycle with refresh=true and tracks isFetching', async () => {
        let resolveRefresh: ((val: AgentQuotaResponse) => void) | null = null
        let calls = 0
        const getMachineAgentQuota = vi.fn((_machineId: string, _flavor: string, opts?: { refresh?: boolean }) => {
            calls += 1
            if (calls === 1) {
                return Promise.resolve(makeQuota(70))
            }
            expect(opts?.refresh).toBe(true)
            return new Promise<AgentQuotaResponse>((resolve) => {
                resolveRefresh = resolve
            })
        })
        const api = { getMachineAgentQuota } as unknown as ApiClient
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

        const { result } = renderHook(
            () => useMachineAgentQuota({ api, machineId: 'machine-1', flavor: 'agy' }),
            { wrapper: createWrapper(queryClient) }
        )
        await waitFor(() => expect(result.current.quota?.groups?.[0].windows[0].remainingPercent).toBe(70))

        let refreshPromise: Promise<unknown> | null = null
        act(() => {
            refreshPromise = result.current.refresh()
        })
        await waitFor(() => expect(result.current.isFetching).toBe(true))

        await act(async () => {
            resolveRefresh?.(makeQuota(95))
            await refreshPromise
        })
        await waitFor(() => expect(result.current.isFetching).toBe(false))
        expect(result.current.quota?.groups?.[0].windows[0].remainingPercent).toBe(95)

        _resetMachineQuotaCooldownsForTests(api)
    })

    it('queues manual refresh during an initial in-flight fetch without leaking refresh=true to later automatic fetches', async () => {
        const resolvers: Array<(val: AgentQuotaResponse) => void> = []
        const refreshFlags: boolean[] = []
        const getMachineAgentQuota = vi.fn((_m: string, _f: string, opts?: { refresh?: boolean }) => {
            refreshFlags.push(Boolean(opts?.refresh))
            return new Promise<AgentQuotaResponse>((resolve) => {
                resolvers.push(resolve)
            })
        })
        const api = { getMachineAgentQuota } as unknown as ApiClient
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

        const { result } = renderHook(
            () => useMachineAgentQuota({ api, machineId: 'machine-1', flavor: 'agy' }),
            { wrapper: createWrapper(queryClient) }
        )
        await waitFor(() => expect(getMachineAgentQuota).toHaveBeenCalledTimes(1))

        // Trigger manual refresh while initial request is still pending
        let queuedPromise: Promise<unknown> | null = null
        act(() => {
            queuedPromise = result.current.refresh()
        })

        // Finish initial request -> queued forced refresh runs next with refresh=true
        await act(async () => {
            resolvers[0]?.(makeQuota(60))
            await Promise.resolve()
        })
        await waitFor(() => expect(getMachineAgentQuota).toHaveBeenCalledTimes(2))
        expect(refreshFlags).toEqual([false, true])

        await act(async () => {
            resolvers[1]?.(makeQuota(90))
            await queuedPromise
        })
        await waitFor(() => expect(result.current.quota?.groups?.[0].windows[0].remainingPercent).toBe(90))

        // Subsequent automatic invalidation must use refresh=false (no flag leak)
        act(() => {
            void queryClient.invalidateQueries({ queryKey: ['machine-agent-quota', 'machine-1', 'agy'] })
        })
        await waitFor(() => expect(getMachineAgentQuota).toHaveBeenCalledTimes(3))
        expect(refreshFlags).toEqual([false, true, false])
        await act(async () => {
            resolvers[2]?.(makeQuota(88))
        })

        _resetMachineQuotaCooldownsForTests(api)
    })

    it('throttles rapid activity updates and prevents overlapping in-flight requests', async () => {
        vi.useFakeTimers()
        const now = 1_766_130_000_000
        vi.setSystemTime(now)

        let pendingResolve: ((val: AgentQuotaResponse) => void) | null = null
        const getMachineAgentQuota = vi.fn(() => {
            if (getMachineAgentQuota.mock.calls.length === 1) {
                return Promise.resolve(makeQuota(70, now + 3_600_000))
            }
            return new Promise<AgentQuotaResponse>((resolve) => {
                pendingResolve = resolve
            })
        })
        const api = { getMachineAgentQuota } as unknown as ApiClient
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

        const { rerender } = renderHook(
            (props: { signal: number }) => useMachineAgentQuota({
                api,
                machineId: 'machine-1',
                flavor: 'agy',
                activitySignal: props.signal
            }),
            {
                initialProps: { signal: 1 },
                wrapper: createWrapper(queryClient)
            }
        )
        await act(async () => {
            await Promise.resolve()
        })
        expect(getMachineAgentQuota).toHaveBeenCalledTimes(1)

        // Advance past staleTime so activity triggers a refresh, then fire 5 rapid updates while pending
        act(() => {
            vi.advanceTimersByTime(65_000)
        })
        for (let s = 2; s <= 6; s += 1) {
            rerender({ signal: s })
        }
        await act(async () => {
            await Promise.resolve()
        })
        expect(getMachineAgentQuota).toHaveBeenCalledTimes(2)

        await act(async () => {
            pendingResolve?.(makeQuota(65, now + 3_600_000))
            await Promise.resolve()
        })
        _resetMachineQuotaCooldownsForTests(api)
    })

    it('resumes polling automatically after a machine 404 cooldown expires without unrelated rerenders', async () => {
        vi.useFakeTimers()
        const now = 1_766_130_000_000
        vi.setSystemTime(now)

        let attempt = 0
        const getMachineAgentQuota = vi.fn(async () => {
            attempt += 1
            if (attempt === 1) {
                throw new ApiError('Machine not found', 404, JSON.stringify({ error: 'Machine not found' }))
            }
            return makeQuota(85, now + 3_600_000)
        })
        const api = { getMachineAgentQuota } as unknown as ApiClient
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

        const { result } = renderHook(
            () => useMachineAgentQuota({ api, machineId: 'machine-temp-missing', flavor: 'agy' }),
            { wrapper: createWrapper(queryClient) }
        )
        await act(async () => {
            await Promise.resolve()
        })
        expect(getMachineAgentQuota).toHaveBeenCalledTimes(1)

        // Advance past the 30s machine cooldown -> hook wakes itself up and fetches again
        await act(async () => {
            await vi.advanceTimersByTimeAsync(31_000)
        })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(50)
        })
        expect(getMachineAgentQuota).toHaveBeenCalledTimes(2)
        expect(result.current.quota?.groups?.[0].windows[0].remainingPercent).toBe(85)

        _resetMachineQuotaCooldownsForTests(api)
    })

    it('fires reset recalculation and forced refresh together both with and without another future window', async () => {
        vi.useFakeTimers()
        const now = 1_766_130_000_000
        vi.setSystemTime(now)

        const onRefreshWithTwoWindows = vi.fn()
        const quotaWithTwoWindows: AgentQuotaResponse = {
            success: true,
            flavor: 'agy',
            groups: [{
                id: 'gemini',
                name: 'Gemini Models',
                families: ['gemini'],
                windows: [
                    {
                        id: 'g-5h',
                        label: '5-Hour Limit',
                        window: '5h',
                        windowMinutes: 300,
                        remainingPercent: 0,
                        usedPercent: 100,
                        resetAt: now + 5_000
                    },
                    {
                        id: 'g-weekly',
                        label: 'Weekly Limit',
                        window: 'weekly',
                        windowMinutes: 10_080,
                        remainingPercent: 60,
                        usedPercent: 40,
                        resetAt: now + 86_400_000
                    }
                ]
            }]
        }

        const twoWindowHook = renderHook(() => useResolvedPlanQuota({
            model: 'gemini-3.1-pro',
            agentFlavor: 'agy',
            machineQuota: quotaWithTwoWindows,
            onResetRefresh: onRefreshWithTwoWindows
        }))
        expect(twoWindowHook.result.current?.headlineWindow.id).toBe('g-5h')

        await act(async () => {
            vi.advanceTimersByTime(5_500)
        })
        expect(onRefreshWithTwoWindows).toHaveBeenCalledTimes(1)
        expect(twoWindowHook.result.current?.headlineWindow.id).toBe('g-weekly')
        twoWindowHook.unmount()

        // Single-window case (no other future window)
        const onRefreshSingle = vi.fn()
        const singleWindowQuota = makeQuota(0, now + 10_000)
        const singleHook = renderHook(() => useResolvedPlanQuota({
            model: 'gemini-3.1-pro',
            agentFlavor: 'agy',
            machineQuota: singleWindowQuota,
            onResetRefresh: onRefreshSingle
        }))
        expect(singleHook.result.current?.headlineWindow.id).toBe('g-5h')

        await act(async () => {
            vi.advanceTimersByTime(5_000)
        })
        expect(onRefreshSingle).toHaveBeenCalledTimes(1)
        expect(singleHook.result.current).toBeNull()
        singleHook.unmount()
    })

    it('rearms capped reset timers exceeding MAX_QUOTA_TIMEOUT_MS until the actual deadline arrives', async () => {
        vi.useFakeTimers()
        const now = 1_766_130_000_000
        vi.setSystemTime(now)

        const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000
        const onResetRefresh = vi.fn()
        const quota = makeQuota(50, now + thirtyDaysMs)

        const { result, unmount } = renderHook(() => useResolvedPlanQuota({
            model: 'gemini-3.1-pro',
            agentFlavor: 'agy',
            machineQuota: quota,
            onResetRefresh
        }))

        // First capped segment fires before deadline: must NOT trigger refresh yet, must rearm
        await act(async () => {
            vi.advanceTimersByTime(MAX_QUOTA_TIMEOUT_MS)
        })
        expect(onResetRefresh).not.toHaveBeenCalled()
        expect(result.current?.headlineWindow.id).toBe('g-5h')

        // Remaining delay until 30 days + 250ms expires -> now fires refresh and drops expired window
        await act(async () => {
            vi.advanceTimersByTime(thirtyDaysMs - MAX_QUOTA_TIMEOUT_MS + 500)
        })
        expect(onResetRefresh).toHaveBeenCalledTimes(1)
        expect(result.current).toBeNull()
        unmount()
    })

    it('wakes polling after cooldown even when remounted against a shared pending 404 request', async () => {
        vi.useFakeTimers()
        const now = 1_766_130_000_000
        vi.setSystemTime(now)

        let rejectFirst: ((err: unknown) => void) | null = null
        let attempt = 0
        const getMachineAgentQuota = vi.fn(() => {
            attempt += 1
            if (attempt === 1) {
                return new Promise<AgentQuotaResponse>((_resolve, reject) => {
                    rejectFirst = reject
                })
            }
            return Promise.resolve(makeQuota(92, now + 3_600_000))
        })
        const api = { getMachineAgentQuota } as unknown as ApiClient
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

        const hook1 = renderHook(
            () => useMachineAgentQuota({ api, machineId: 'machine-remount', flavor: 'agy' }),
            { wrapper: createWrapper(queryClient) }
        )
        expect(getMachineAgentQuota).toHaveBeenCalledTimes(1)
        hook1.unmount()

        // Remount while the first request is still pending
        const hook2 = renderHook(
            () => useMachineAgentQuota({ api, machineId: 'machine-remount', flavor: 'agy' }),
            { wrapper: createWrapper(queryClient) }
        )
        await act(async () => {
            rejectFirst?.(new ApiError('Machine not found', 404, JSON.stringify({ error: 'Machine not found' })))
            await Promise.resolve()
        })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(31_000)
        })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(50)
        })

        expect(getMachineAgentQuota).toHaveBeenCalledTimes(2)
        expect(hook2.result.current.quota?.groups?.[0].windows[0].remainingPercent).toBe(92)
        _resetMachineQuotaCooldownsForTests(api)
    })

    it('resolves queued refreshes with null on machineId change and unmount without running against the new machine', async () => {
        const resolvers: Array<(val: AgentQuotaResponse) => void> = []
        const calledMachines: string[] = []
        const getMachineAgentQuota = vi.fn((machineId: string) => {
            calledMachines.push(machineId)
            return new Promise<AgentQuotaResponse>((resolve) => {
                resolvers.push(resolve)
            })
        })
        const api = { getMachineAgentQuota } as unknown as ApiClient
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

        const { result, rerender, unmount } = renderHook(
            (props: { machineId: string }) => useMachineAgentQuota({
                api,
                machineId: props.machineId,
                flavor: 'agy'
            }),
            {
                initialProps: { machineId: 'machine-A' },
                wrapper: createWrapper(queryClient)
            }
        )
        await waitFor(() => expect(calledMachines).toEqual(['machine-A']))

        // Queue a manual refresh for machine-A, then switch to machine-B
        let queuedForA: Promise<unknown> | null = null
        act(() => {
            queuedForA = result.current.refresh()
        })
        rerender({ machineId: 'machine-B' })
        await expect(queuedForA).resolves.toBeNull()
        await waitFor(() => expect(calledMachines).toEqual(['machine-A', 'machine-B']))

        // Queue a refresh for machine-B and unmount before initial fetch finishes -> resolves null
        let queuedForB: Promise<unknown> | null = null
        act(() => {
            queuedForB = result.current.refresh()
        })
        unmount()
        await expect(queuedForB).resolves.toBeNull()
        expect(calledMachines).toEqual(['machine-A', 'machine-B'])

        _resetMachineQuotaCooldownsForTests(api)
    })

    it('preserves the 60s activity throttle across session remounts for the same machine and flavor', async () => {
        vi.useFakeTimers()
        const now = 1_766_130_000_000
        vi.setSystemTime(now)

        const getMachineAgentQuota = vi.fn(async () => makeQuota(75, now + 3_600_000))
        const api = { getMachineAgentQuota } as unknown as ApiClient
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

        const hook1 = renderHook(
            () => useMachineAgentQuota({ api, machineId: 'machine-1', flavor: 'agy', activitySignal: 1 }),
            { wrapper: createWrapper(queryClient) }
        )
        await act(async () => {
            await vi.advanceTimersByTimeAsync(50)
        })
        expect(getMachineAgentQuota).toHaveBeenCalledTimes(1)
        hook1.unmount()

        // Remount 1 second later and bump activitySignal -> must still be throttled
        await act(async () => {
            vi.advanceTimersByTime(1_000)
        })
        const hook2 = renderHook(
            (props: { signal: number }) => useMachineAgentQuota({
                api,
                machineId: 'machine-1',
                flavor: 'agy',
                activitySignal: props.signal
            }),
            {
                initialProps: { signal: 1 },
                wrapper: createWrapper(queryClient)
            }
        )
        hook2.rerender({ signal: 2 })
        await act(async () => {
            await Promise.resolve()
        })
        expect(getMachineAgentQuota).toHaveBeenCalledTimes(1)

        _resetMachineQuotaCooldownsForTests(api)
    })
})
