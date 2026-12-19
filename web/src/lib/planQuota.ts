import type {
    AgentQuotaCredits,
    AgentQuotaGroup,
    AgentQuotaResponse,
    AgentQuotaWindow
} from '@/types/api'
import { resolveModelBrand, type ModelBrandFamily } from '@/components/ModelBrandIcon'
import { isRateLimitActive, type SessionRateLimitStatus } from '@/lib/sessionTelemetry'

export type ResolvedPlanQuota = {
    source: 'machine' | 'rate-limit'
    planType: string | null
    description: string | null
    activeGroup: AgentQuotaGroup
    otherGroups: AgentQuotaGroup[]
    /** Optional i18n key for synthesized group names (e.g. Claude fallback). */
    activeGroupNameKey?: string | null
    /** Most constrained window in the active group (drives the circular progress ring). */
    headlineWindow: AgentQuotaWindow
    /** Used percentage 0..100 for the ring progress arc. */
    usedPercent: number
    /** Remaining percentage 0..100 for the headline window. */
    remainingPercent: number
    /** Earliest upcoming reset timestamp (epoch ms) in the active group, or headline window's resetAt. */
    nextResetAt: number | null
    credits: AgentQuotaCredits | null
    updatedAt: number | null
}

function isWindowActive(window: AgentQuotaWindow, nowMs: number): boolean {
    if (window.resetAt === null || window.resetAt === undefined) return true
    if (!Number.isFinite(window.resetAt)) return true
    return window.resetAt > nowMs
}

function brandMatchesGroup(brand: ModelBrandFamily | null, group: AgentQuotaGroup): boolean {
    if (!brand) return false
    const families = (group.families ?? []).map((f) => f.toLowerCase())
    if (families.includes(brand)) return true
    if (brand === 'openai' && (families.includes('gpt') || families.includes('codex'))) return true
    const haystack = `${group.name} ${group.description ?? ''}`.toLowerCase()
    if (brand === 'gemini') return haystack.includes('gemini')
    if (brand === 'claude') return haystack.includes('claude')
    if (brand === 'openai') return haystack.includes('gpt') || haystack.includes('openai') || haystack.includes('codex')
    return false
}

function pickHeadlineWindow(windows: readonly AgentQuotaWindow[]): AgentQuotaWindow {
    // Prefer the most constrained window (highest usedPercent / lowest remainingPercent).
    // On ties, prefer shorter windows (e.g. 5h over weekly) so imminent resets surface first.
    return [...windows].sort((a, b) => {
        if (b.usedPercent !== a.usedPercent) return b.usedPercent - a.usedPercent
        const aMins = a.windowMinutes ?? Number.MAX_SAFE_INTEGER
        const bMins = b.windowMinutes ?? Number.MAX_SAFE_INTEGER
        return aMins - bMins
    })[0]
}

function formatRateLimitWindowLabel(limitType: string): { window: string | null; label: string; windowMinutes: number | null } {
    const normalized = limitType.trim().toLowerCase()
    if (normalized.includes('five_hour') || normalized.includes('5h')) {
        return { window: '5h', label: '5-Hour Limit', windowMinutes: 300 }
    }
    if (normalized.includes('seven_day') || normalized.includes('weekly') || normalized.includes('7d')) {
        return { window: 'weekly', label: 'Weekly Limit', windowMinutes: 10_080 }
    }
    if (normalized.includes('daily') || normalized.includes('24h')) {
        return { window: 'daily', label: 'Daily Limit', windowMinutes: 1_440 }
    }
    return { window: null, label: limitType.trim() || '', windowMinutes: null }
}

/**
 * Returns the earliest future reset timestamp across active machine quota
 * windows and session rate-limit expiry so callers can schedule recalculation
 * and refresh right after a window expires.
 */
export function getEarliestPlanQuotaResetAt(args: {
    machineQuota?: AgentQuotaResponse | null
    rateLimit?: SessionRateLimitStatus | null
    nowMs?: number
}): number | null {
    const nowMs = args.nowMs ?? Date.now()
    let earliest: number | null = null
    const consider = (ts: number | null | undefined) => {
        if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= nowMs) return
        if (earliest === null || ts < earliest) {
            earliest = ts
        }
    }

    if (args.machineQuota?.success && Array.isArray(args.machineQuota.groups)) {
        for (const group of args.machineQuota.groups) {
            if (!Array.isArray(group.windows)) continue
            for (const w of group.windows) {
                consider(w.resetAt)
            }
        }
    }

    if (args.rateLimit && isRateLimitActive(args.rateLimit, nowMs)) {
        consider(args.rateLimit.endsAt)
    }

    return earliest
}

export function resolvePlanQuota(args: {
    model?: string | null
    agentFlavor?: string | null
    machineQuota?: AgentQuotaResponse | null
    rateLimit?: SessionRateLimitStatus | null
    nowMs?: number
}): ResolvedPlanQuota | null {
    const nowMs = args.nowMs ?? Date.now()
    const brand = resolveModelBrand(args.model, args.agentFlavor)

    if (args.machineQuota?.success && Array.isArray(args.machineQuota.groups)) {
        const candidateGroups = args.machineQuota.groups.filter(
            (group) => Array.isArray(group.windows) && group.windows.length > 0
        )

        if (candidateGroups.length > 0) {
            // Resolve the model's matching group against the original groups FIRST so
            // an expired group for the active brand never silently falls back to an
            // unrelated model family's quota group.
            const matchedIndex = candidateGroups.findIndex((g) => brandMatchesGroup(brand, g))
            let activeGroup: AgentQuotaGroup | null = null
            let otherGroups: AgentQuotaGroup[] = []

            if (matchedIndex >= 0) {
                const matched = candidateGroups[matchedIndex]
                const freshMatchedWindows = matched.windows.filter((w) => isWindowActive(w, nowMs))
                if (freshMatchedWindows.length > 0) {
                    activeGroup = { ...matched, windows: freshMatchedWindows }
                    otherGroups = candidateGroups
                        .filter((_, index) => index !== matchedIndex)
                        .map((group) => ({
                            ...group,
                            windows: group.windows.filter((w) => isWindowActive(w, nowMs))
                        }))
                        .filter((group) => group.windows.length > 0)
                }
            } else {
                const freshGroups = candidateGroups
                    .map((group) => ({
                        ...group,
                        windows: group.windows.filter((w) => isWindowActive(w, nowMs))
                    }))
                    .filter((group) => group.windows.length > 0)
                if (freshGroups.length > 0) {
                    activeGroup = freshGroups[0]
                    otherGroups = freshGroups.slice(1)
                }
            }

            if (activeGroup) {
                const headlineWindow = pickHeadlineWindow(activeGroup.windows)
                const futureResets = activeGroup.windows
                    .map((w) => w.resetAt)
                    .filter((ts): ts is number => typeof ts === 'number' && Number.isFinite(ts) && ts > nowMs)
                    .sort((a, b) => a - b)

                return {
                    source: 'machine',
                    planType: args.machineQuota.planType ?? null,
                    description: args.machineQuota.description ?? null,
                    activeGroup,
                    otherGroups,
                    activeGroupNameKey: null,
                    headlineWindow,
                    usedPercent: headlineWindow.usedPercent,
                    remainingPercent: headlineWindow.remainingPercent,
                    nextResetAt: headlineWindow.resetAt && headlineWindow.resetAt > nowMs
                        ? headlineWindow.resetAt
                        : (futureResets[0] ?? null),
                    credits: args.machineQuota.credits ?? null,
                    updatedAt: args.machineQuota.updatedAt ?? null
                }
            }
        }
    }

    if (args.rateLimit && isRateLimitActive(args.rateLimit, nowMs)) {
        const usedPercent = args.rateLimit.kind === 'reached'
            ? 100
            : args.rateLimit.utilization !== null
                ? Math.min(100, Math.max(0, Math.round(args.rateLimit.utilization * 1000) / 10))
                : 100
        const remainingPercent = Math.min(100, Math.max(0, Math.round((100 - usedPercent) * 10) / 10))
        const meta = formatRateLimitWindowLabel(args.rateLimit.limitType)
        const window: AgentQuotaWindow = {
            id: `rate-limit:${args.rateLimit.limitType || 'default'}`,
            label: meta.label,
            window: meta.window,
            windowMinutes: meta.windowMinutes,
            remainingPercent,
            usedPercent,
            resetAt: args.rateLimit.endsAt > 0 ? args.rateLimit.endsAt : null,
            description: null
        }
        const activeGroupNameKey = args.agentFlavor === 'claude'
            ? 'session.quota.group.claudePlan'
            : 'session.quota.group.planLimit'
        const activeGroup: AgentQuotaGroup = {
            id: 'session-rate-limit',
            name: args.agentFlavor === 'claude' ? 'Claude Plan' : 'Plan Limit',
            families: brand ? [brand] : undefined,
            windows: [window]
        }
        return {
            source: 'rate-limit',
            planType: null,
            description: null,
            activeGroup,
            otherGroups: [],
            activeGroupNameKey,
            headlineWindow: window,
            usedPercent,
            remainingPercent,
            nextResetAt: window.resetAt,
            credits: null,
            updatedAt: args.rateLimit.timestamp
        }
    }

    return null
}

export function formatQuotaResetCountdown(
    resetAt: number | null | undefined,
    nowMs: number,
    t: (key: string, params?: Record<string, string | number>) => string
): string | null {
    if (!resetAt || !Number.isFinite(resetAt)) return null
    const diffMs = resetAt - nowMs
    if (diffMs <= 0) return t('session.quota.resettingSoon')

    const totalMinutes = Math.ceil(diffMs / 60_000)
    const days = Math.floor(totalMinutes / (24 * 60))
    const hours = Math.floor((totalMinutes % (24 * 60)) / 60)
    const minutes = totalMinutes % 60

    if (days > 0) {
        return hours > 0
            ? t('session.quota.resetInDaysHours', { days, hours })
            : t('session.quota.resetInDays', { days })
    }
    if (hours > 0) {
        return minutes > 0
            ? t('session.quota.resetInHoursMinutes', { hours, minutes })
            : t('session.quota.resetInHours', { hours })
    }
    return t('session.quota.resetInMinutes', { minutes: Math.max(1, minutes) })
}

export function formatQuotaResetDateTime(resetAt: number | null | undefined, locale: string): string | null {
    if (!resetAt || !Number.isFinite(resetAt)) return null
    try {
        const date = new Date(resetAt)
        const now = new Date()
        const sameDay = date.getFullYear() === now.getFullYear()
            && date.getMonth() === now.getMonth()
            && date.getDate() === now.getDate()
        if (sameDay) {
            return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
        }
        return date.toLocaleString(locale, {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        })
    } catch {
        return null
    }
}
