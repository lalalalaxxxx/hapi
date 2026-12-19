import { useEffect, useState } from 'react'
import * as Popover from '@radix-ui/react-popover'
import {
    getCodexCollaborationModeLabel,
    getCopilotAgentModeLabel,
    getPermissionModeLabel
} from '@hapi/protocol'
import type { AgentQuotaWindow, PermissionMode, Session } from '@/types/api'
import { ModelBrandIcon } from '@/components/ModelBrandIcon'
import { CheckIcon, CopyIcon } from '@/components/icons'
import { formatDuration } from '@/chat/presentation'
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard'
import {
    formatQuotaResetCountdown,
    formatQuotaResetDateTime,
    type ResolvedPlanQuota
} from '@/lib/planQuota'
import { resolveEffectiveModelId } from '@/lib/sessionModelLabel'
import { formatAbsoluteDateTime, formatRelativeTime } from '@/lib/relativeTime'
import {
    formatCompactTokens,
    formatUsdAmount,
    isRateLimitActive,
    type SessionTelemetry
} from '@/lib/sessionTelemetry'
import { useTranslation } from '@/lib/use-translation'

function TelemetryIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M3 3v18h18" />
            <path d="M7 16l4-4 4 2 5-6" />
        </svg>
    )
}

function RefreshIcon(props: { spinning?: boolean }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.spinning ? 'animate-spin' : undefined}
        >
            <path d="M21 12a9 9 0 1 1-2.64-6.36" />
            <polyline points="21 3 21 9 15 9" />
        </svg>
    )
}

function formatResetTime(endsAt: number): string {
    const ms = endsAt < 1_000_000_000_000 ? endsAt * 1000 : endsAt
    if (!Number.isFinite(ms)) return ''
    try {
        return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    } catch {
        return ''
    }
}

function formatPercentText(value: number): string {
    const rounded = Math.round(value * 10) / 10
    return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`
}

function localizeQuotaWindowLabel(
    window: AgentQuotaWindow,
    t: (key: string, params?: Record<string, string | number>) => string
): string {
    if (window.window === '5h' || window.windowMinutes === 300) {
        return t('session.quota.window.5h')
    }
    if (window.window === 'weekly' || window.windowMinutes === 10_080) {
        return t('session.quota.window.weekly')
    }
    if (window.window === 'daily' || window.windowMinutes === 1_440) {
        return t('session.quota.window.daily')
    }
    if (typeof window.windowMinutes === 'number' && Number.isFinite(window.windowMinutes) && window.windowMinutes > 0) {
        if (window.windowMinutes % 1_440 === 0) {
            return t('session.quota.window.days', { days: window.windowMinutes / 1_440 })
        }
        if (window.windowMinutes % 60 === 0) {
            return t('session.quota.window.hours', { hours: window.windowMinutes / 60 })
        }
        return t('session.quota.window.minutes', { minutes: window.windowMinutes })
    }
    const trimmed = window.label.trim()
    if (!trimmed || trimmed.toLowerCase() === 'plan limit' || trimmed.toLowerCase() === 'quota') {
        return t('session.quota.window.generic')
    }
    return trimmed
}

function localizeQuotaGroupName(
    name: string,
    nameKey: string | null | undefined,
    t: (key: string) => string
): string {
    if (nameKey) return t(nameKey)
    const trimmed = name.trim()
    return trimmed || t('session.quota.group.planLimit')
}

function quotaTone(usedPercent: number): { text: string; bar: string } {
    if (usedPercent >= 90) return { text: 'text-red-500', bar: 'bg-red-500' }
    if (usedPercent >= 70) return { text: 'text-amber-500', bar: 'bg-amber-500' }
    return { text: 'text-emerald-600 dark:text-emerald-400', bar: 'bg-emerald-500' }
}

function formatCreditsBalance(raw: string | null): string | null {
    if (!raw) return null
    const num = Number(raw)
    if (Number.isFinite(num)) {
        return num.toLocaleString(undefined, { maximumFractionDigits: 2 })
    }
    return raw
}

function CopyableIdRow(props: { label: string; value: string }) {
    const { copied, copy } = useCopyToClipboard()
    const { t } = useTranslation()
    return (
        <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="shrink-0 text-[var(--app-hint)]">{props.label}</span>
            <button
                type="button"
                onClick={() => copy(props.value)}
                title={copied ? t('message.copied') : `${t('message.copy')}: ${props.value}`}
                className="inline-flex min-w-0 items-center gap-1 rounded px-1 py-0.5 font-mono text-[11px] text-[var(--app-fg)] transition-colors hover:bg-[var(--app-subtle-bg)]"
            >
                <span className="truncate max-w-[11rem]">{props.value}</span>
                {copied
                    ? <CheckIcon className="h-3 w-3 shrink-0 text-emerald-500" />
                    : <CopyIcon className="h-3 w-3 shrink-0 text-[var(--app-hint)]" />}
            </button>
        </div>
    )
}

function contextBarTone(usedPercentage: number | null): { text: string; bar: string } {
    if (usedPercentage !== null && usedPercentage >= 90) {
        return { text: 'text-red-500', bar: 'bg-red-500' }
    }
    if (usedPercentage !== null && usedPercentage >= 70) {
        return { text: 'text-amber-500', bar: 'bg-amber-500' }
    }
    return { text: 'text-[var(--app-fg)]', bar: 'bg-[var(--app-link)]' }
}

function QuotaWindowCard(props: {
    window: AgentQuotaWindow
    nowMs: number
    locale: string
    t: (key: string, params?: Record<string, string | number>) => string
}) {
    const { window: w, nowMs, locale, t } = props
    const tone = quotaTone(w.usedPercent)
    const label = localizeQuotaWindowLabel(w, t)
    const resetDate = formatQuotaResetDateTime(w.resetAt, locale)
    const countdown = formatQuotaResetCountdown(w.resetAt, nowMs, t)

    return (
        <div className="space-y-1">
            <div className="flex items-baseline justify-between gap-2 text-[11px]">
                <span className="min-w-0 truncate font-medium text-[var(--app-fg)]">{label}</span>
                <span className="shrink-0 tabular-nums">
                    <strong className={`font-semibold ${tone.text}`}>
                        {t('session.quota.remainingPercent', { percent: formatPercentText(w.remainingPercent) })}
                    </strong>
                    <span className="ml-1.5 text-[10px] text-[var(--app-hint)]">
                        {t('session.quota.usedPercent', { percent: formatPercentText(w.usedPercent) })}
                    </span>
                </span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-[var(--app-bg)] border border-[var(--app-border)]/40">
                <div
                    className={`h-full rounded-full transition-all ${tone.bar}`}
                    style={{ width: `${Math.min(100, Math.max(w.usedPercent > 0 ? 2 : 0, w.usedPercent))}%` }}
                />
            </div>
            {(resetDate || countdown) ? (
                <div className="flex items-center justify-between gap-2 text-[10px] text-[var(--app-hint)] tabular-nums">
                    <span>{t('session.quota.nextReset')}</span>
                    <span className="truncate">
                        {[countdown, resetDate].filter(Boolean).join(' · ')}
                    </span>
                </div>
            ) : null}
        </div>
    )
}

export function SessionTelemetryPopover(props: {
    session: Session
    telemetry: SessionTelemetry
    planQuota?: ResolvedPlanQuota | null
    machineLabel?: string | null
    onRefresh?: () => void
    isRefreshing?: boolean
    onOpenUsageDashboard?: () => void
    trigger?: React.ReactNode
    side?: 'top' | 'bottom'
    align?: 'start' | 'center' | 'end'
}) {
    const {
        session,
        telemetry,
        planQuota,
        machineLabel,
        onRefresh,
        isRefreshing,
        onOpenUsageDashboard,
        side = 'bottom',
        align = 'end'
    } = props
    const { t, locale } = useTranslation()
    const [open, setOpen] = useState(false)
    const [now, setNow] = useState(() => Date.now())

    const hasLiveTurn = Boolean(open && session.active && session.thinking && session.activeTurnStartedAt)
    useEffect(() => {
        if (!open) return
        setNow(Date.now())
        if (!hasLiveTurn && !planQuota?.nextResetAt) return
        const intervalMs = hasLiveTurn ? 1000 : 30_000
        const timer = window.setInterval(() => setNow(Date.now()), intervalMs)
        return () => window.clearInterval(timer)
    }, [open, hasLiveTurn, planQuota?.nextResetAt])

    const [rateLimitNow, setRateLimitNow] = useState(() => Date.now())
    useEffect(() => {
        const endsAt = telemetry.rateLimit?.endsAt ?? 0
        if (!endsAt) return
        const current = Date.now()
        setRateLimitNow(current)
        const remaining = endsAt - current
        if (remaining <= 0) return
        const delay = Math.min(remaining + 250, 2_147_483_000)
        const timer = window.setTimeout(() => setRateLimitNow(Date.now()), delay)
        return () => window.clearTimeout(timer)
    }, [telemetry.rateLimit?.endsAt])
    const activeRateLimit = isRateLimitActive(telemetry.rateLimit, rateLimitNow) ? telemetry.rateLimit : null

    const handleOpenChange = (nextOpen: boolean) => {
        setOpen(nextOpen)
        if (nextOpen) {
            onRefresh?.()
        }
    }

    const activeTurnElapsed = session.active && session.thinking && session.activeTurnStartedAt
        ? formatDuration(Math.max(0, now - session.activeTurnStartedAt))
        : null

    const showConcreteId = Boolean(
        telemetry.observedModel
        && telemetry.displayModel
        && telemetry.observedModel !== telemetry.displayModel
    )

    const contextTone = contextBarTone(telemetry.context?.usedPercentage ?? null)
    const permissionLabel = telemetry.permissionMode
        ? getPermissionModeLabel(telemetry.permissionMode as PermissionMode)
        : null
    const collaborationLabel = telemetry.collaborationMode
        ? getCodexCollaborationModeLabel(telemetry.collaborationMode as 'default' | 'plan')
        : null
    const copilotModeLabel = telemetry.copilotAgentMode
        ? getCopilotAgentModeLabel(telemetry.copilotAgentMode as 'interactive' | 'plan' | 'autopilot')
        : null

    const statusBadge = !session.active
        ? { label: t('misc.offline'), cls: 'bg-[var(--app-subtle-bg)] text-[var(--app-hint)]' }
        : session.thinking
            ? { label: activeTurnElapsed ? `${t('session.telemetry.thinking')} · ${activeTurnElapsed}` : t('session.telemetry.thinking'), cls: 'bg-blue-500/15 text-blue-500' }
            : { label: t('misc.online'), cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400' }

    const lastActiveAt = session.activeAt || session.updatedAt || session.createdAt
    const formattedCredits = planQuota?.credits?.hasCredits
        ? (planQuota.credits.unlimited ? t('session.quota.creditsUnlimited') : formatCreditsBalance(planQuota.credits.balance))
        : null

    return (
        <Popover.Root open={open} onOpenChange={handleOpenChange}>
            <Popover.Trigger asChild>
                {props.trigger ?? (
                    <button
                        type="button"
                        data-testid="session-telemetry-trigger"
                        className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors ${
                            open
                                ? 'bg-[var(--app-button)] text-[var(--app-button-text)] hover:opacity-90'
                                : 'text-[var(--app-hint)] hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)]'
                        }`}
                        title={t('session.telemetry.title')}
                        aria-label={t('session.telemetry.title')}
                        aria-expanded={open}
                    >
                        <TelemetryIcon />
                    </button>
                )}
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Content
                    side={side}
                    align={align}
                    sideOffset={8}
                    collisionPadding={10}
                    data-testid="session-telemetry-popover"
                    className="z-50 w-[min(23rem,calc(100vw-1.25rem))] max-h-[min(78dvh,38rem)] overflow-y-auto rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] p-3.5 text-xs text-[var(--app-fg)] shadow-xl"
                >
                    {/* Header */}
                    <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-[var(--app-divider)]">
                        <div className="flex min-w-0 items-center gap-2">
                            <span className="font-semibold text-sm text-[var(--app-fg)]">
                                {t('session.telemetry.title')}
                            </span>
                            <span className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[10px] font-medium ${statusBadge.cls}`}>
                                {statusBadge.label}
                            </span>
                        </div>
                        {onRefresh ? (
                            <button
                                type="button"
                                onClick={onRefresh}
                                disabled={isRefreshing}
                                title={t('session.telemetry.refresh')}
                                aria-label={t('session.telemetry.refresh')}
                                className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] disabled:opacity-50"
                            >
                                <RefreshIcon spinning={isRefreshing} />
                            </button>
                        ) : null}
                    </div>

                    <div className="mt-3 space-y-3">
                        {/* Plan Quota Section (Hero section) */}
                        {planQuota ? (
                            <section className="space-y-1.5" data-testid="session-plan-quota-section">
                                <div className="flex items-center justify-between gap-2">
                                    <span className="text-[10px] font-semibold uppercase tracking-wide text-[var(--app-hint)]">
                                        {t('session.quota.section.title')}
                                    </span>
                                    <span className="truncate text-[10px] font-medium text-[var(--app-fg)]">
                                        {localizeQuotaGroupName(planQuota.activeGroup.name, planQuota.activeGroupNameKey, t)}
                                        {planQuota.planType ? ` · ${planQuota.planType}` : ''}
                                    </span>
                                </div>
                                <div className="rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)]/60 px-2.5 py-2.5 space-y-2.5">
                                    {planQuota.activeGroup.windows.map((w) => (
                                        <QuotaWindowCard
                                            key={w.id}
                                            window={w}
                                            nowMs={now}
                                            locale={locale}
                                            t={t}
                                        />
                                    ))}
                                    {formattedCredits ? (
                                        <div className="flex items-center justify-between gap-2 border-t border-[var(--app-divider)] pt-1.5 text-[11px]">
                                            <span className="text-[var(--app-hint)]">{t('session.quota.credits')}</span>
                                            <span className="font-medium tabular-nums text-[var(--app-fg)]">{formattedCredits}</span>
                                        </div>
                                    ) : null}
                                    {planQuota.otherGroups.length > 0 ? (
                                        <div className="border-t border-[var(--app-divider)] pt-2 space-y-2">
                                            {planQuota.otherGroups.map((group) => (
                                                <div key={group.id} className="space-y-1.5">
                                                    <div className="text-[10px] font-medium text-[var(--app-hint)]">
                                                        {localizeQuotaGroupName(group.name, null, t)}
                                                    </div>
                                                    {group.windows.map((w) => (
                                                        <QuotaWindowCard
                                                            key={w.id}
                                                            window={w}
                                                            nowMs={now}
                                                            locale={locale}
                                                            t={t}
                                                        />
                                                    ))}
                                                </div>
                                            ))}
                                        </div>
                                    ) : null}
                                </div>
                            </section>
                        ) : activeRateLimit ? (
                            <section
                                className={`rounded-lg border px-2.5 py-2 ${
                                    activeRateLimit.kind === 'reached'
                                        ? 'border-red-500/40 bg-red-500/10 text-red-600 dark:text-red-400'
                                        : 'border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400'
                                }`}
                            >
                                <div className="flex items-center justify-between gap-2 font-medium">
                                    <span>
                                        {activeRateLimit.kind === 'reached'
                                            ? t('session.telemetry.rateLimitReached')
                                            : t('session.telemetry.rateLimitWarning')}
                                    </span>
                                    {activeRateLimit.utilization !== null ? (
                                        <span className="tabular-nums">{Math.round(activeRateLimit.utilization * 100)}%</span>
                                    ) : null}
                                </div>
                                <div className="mt-0.5 text-[11px] opacity-90">
                                    {[
                                        activeRateLimit.limitType,
                                        activeRateLimit.endsAt > 0
                                            ? t('session.telemetry.rateLimitResetsAt', { time: formatResetTime(activeRateLimit.endsAt) })
                                            : null
                                    ].filter(Boolean).join(' · ')}
                                </div>
                            </section>
                        ) : null}

                        {/* Model & Runtime Config */}
                        <section className="space-y-1.5">
                            <div className="text-[10px] font-semibold uppercase tracking-wide text-[var(--app-hint)]">
                                {t('session.telemetry.section.model')}
                            </div>
                            <div className="rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)]/50 px-2.5 py-2 space-y-1.5">
                                <div className="flex items-center justify-between gap-2">
                                    <div className="flex min-w-0 items-center gap-1.5">
                                        <ModelBrandIcon
                                            model={resolveEffectiveModelId({
                                                configuredModel: telemetry.configuredModel,
                                                observedModel: telemetry.observedModel,
                                                displayModel: telemetry.displayModel
                                            })}
                                            agentFlavor={telemetry.agentFlavor}
                                            className="h-4 w-4 shrink-0"
                                        />
                                        <span className="truncate font-semibold text-sm text-[var(--app-fg)]" title={telemetry.observedModel ?? telemetry.displayModel ?? undefined}>
                                            {telemetry.displayModel ?? t('session.telemetry.modelUnknown')}
                                        </span>
                                    </div>
                                    {telemetry.agentFlavor ? (
                                        <span className="shrink-0 rounded bg-[var(--app-bg)] px-1.5 py-0.5 text-[10px] text-[var(--app-hint)] border border-[var(--app-border)]">
                                            {telemetry.agentFlavor}{telemetry.cliVersion ? ` v${telemetry.cliVersion}` : ''}
                                        </span>
                                    ) : null}
                                </div>

                                {showConcreteId ? (
                                    <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--app-hint)]">
                                        <span>{t('session.telemetry.runtimeModel')}</span>
                                        <span className="truncate font-mono text-[var(--app-fg)]">{telemetry.observedModel}</span>
                                    </div>
                                ) : null}

                                {telemetry.provider ? (
                                    <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--app-hint)]">
                                        <span>{t('session.telemetry.provider')}</span>
                                        <span className="truncate font-medium text-[var(--app-fg)]">{telemetry.provider}</span>
                                    </div>
                                ) : null}

                                {/* Mode chips */}
                                <div className="flex flex-wrap gap-1 pt-0.5">
                                    {telemetry.reasoningEffort ? (
                                        <span className="rounded bg-[var(--app-bg)] px-1.5 py-0.5 text-[10px] text-[var(--app-hint)] border border-[var(--app-border)]">
                                            {t('session.telemetry.reasoning')}: <strong className="font-medium text-[var(--app-fg)]">{telemetry.reasoningEffort}</strong>
                                        </span>
                                    ) : null}
                                    {telemetry.isFastMode ? (
                                        <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                                            fast
                                        </span>
                                    ) : telemetry.serviceTier && telemetry.serviceTier.toLowerCase() !== 'standard' ? (
                                        <span className="rounded bg-[var(--app-bg)] px-1.5 py-0.5 text-[10px] text-[var(--app-hint)] border border-[var(--app-border)]">
                                            {telemetry.serviceTier}
                                        </span>
                                    ) : null}
                                    {permissionLabel ? (
                                        <span className="rounded bg-[var(--app-bg)] px-1.5 py-0.5 text-[10px] text-[var(--app-hint)] border border-[var(--app-border)]">
                                            {t('session.telemetry.permission')}: <strong className="font-medium text-[var(--app-fg)]">{permissionLabel}</strong>
                                        </span>
                                    ) : null}
                                    {collaborationLabel ? (
                                        <span className="rounded bg-blue-500/15 px-1.5 py-0.5 text-[10px] font-medium text-blue-500">
                                            {collaborationLabel}
                                        </span>
                                    ) : null}
                                    {copilotModeLabel ? (
                                        <span className="rounded bg-blue-500/15 px-1.5 py-0.5 text-[10px] font-medium text-blue-500">
                                            {copilotModeLabel}
                                        </span>
                                    ) : null}
                                    {telemetry.startingMode ? (
                                        <span className="rounded bg-[var(--app-bg)] px-1.5 py-0.5 text-[10px] text-[var(--app-hint)] border border-[var(--app-border)]">
                                            {t('session.telemetry.launchMode')}: {telemetry.startingMode}
                                        </span>
                                    ) : null}
                                    {telemetry.controlledByUser ? (
                                        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                                            {t('session.telemetry.localControl')}
                                        </span>
                                    ) : null}
                                </div>
                            </div>
                        </section>

                        {/* Context Window */}
                        {telemetry.context ? (
                            <section className="space-y-1.5">
                                <div className="flex items-center justify-between">
                                    <span className="text-[10px] font-semibold uppercase tracking-wide text-[var(--app-hint)]">
                                        {t('session.telemetry.section.context')}
                                    </span>
                                    <span className={`tabular-nums font-medium ${contextTone.text}`}>
                                        {telemetry.context.maxTokens
                                            ? `${telemetry.context.usedPercentage}% · ${formatCompactTokens(telemetry.context.usedTokens)} / ${formatCompactTokens(telemetry.context.maxTokens)}`
                                            : formatCompactTokens(telemetry.context.usedTokens)}
                                    </span>
                                </div>
                                {telemetry.context.usedPercentage !== null ? (
                                    <div className="h-1.5 overflow-hidden rounded-full bg-[var(--app-subtle-bg)]">
                                        <div
                                            className={`h-full rounded-full transition-all ${contextTone.bar}`}
                                            style={{ width: `${Math.max(2, telemetry.context.usedPercentage)}%` }}
                                        />
                                    </div>
                                ) : null}
                                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-[11px] text-[var(--app-hint)]">
                                    {telemetry.context.remainingTokens !== null ? (
                                        <span>
                                            {t('misc.contextRemaining', {
                                                value: formatCompactTokens(telemetry.context.remainingTokens),
                                                percent: telemetry.context.remainingPercentage ?? 0
                                            })}
                                        </span>
                                    ) : null}
                                    {telemetry.context.cacheReadTokens > 0 ? (
                                        <span>
                                            {t('session.telemetry.contextCacheHit', {
                                                value: formatCompactTokens(telemetry.context.cacheReadTokens),
                                                rate: telemetry.context.cacheHitRate !== null
                                                    ? `${telemetry.context.cacheHitRate.toFixed(0)}%`
                                                    : ''
                                            })}
                                        </span>
                                    ) : null}
                                </div>
                                {telemetry.usage && telemetry.usage.compactCount > 0 ? (
                                    <div className="text-[11px] text-[var(--app-hint)]">
                                        {telemetry.usage.tokensSavedByCompact > 0
                                            ? t('session.telemetry.compactionsWithSaved', {
                                                count: telemetry.usage.compactCount,
                                                saved: formatCompactTokens(telemetry.usage.tokensSavedByCompact)
                                            })
                                            : t('session.telemetry.compactions', { count: telemetry.usage.compactCount })}
                                        {telemetry.usage.economicsPartial ? ' *' : ''}
                                    </div>
                                ) : null}
                            </section>
                        ) : null}

                        {/* Cumulative Session Usage */}
                        <section className="space-y-1.5">
                            <div className="flex items-center justify-between gap-2">
                                <span className="text-[10px] font-semibold uppercase tracking-wide text-[var(--app-hint)]">
                                    {t('session.telemetry.section.usage')}
                                </span>
                                {telemetry.usage?.isPartialWindow ? (
                                    <span className="text-[10px] text-[var(--app-hint)]">
                                        {t('session.telemetry.partialWindow')}
                                    </span>
                                ) : null}
                            </div>

                            {telemetry.usage ? (
                                <div className="space-y-2">
                                    <div className="grid grid-cols-2 gap-1.5">
                                        <div className="rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)]/40 px-2.5 py-1.5">
                                            <div className="text-[10px] text-[var(--app-hint)]">{t('session.telemetry.totalTokens')}</div>
                                            <div className="mt-0.5 text-sm font-semibold tabular-nums text-[var(--app-fg)]">
                                                {formatCompactTokens(telemetry.usage.totalTokens)}
                                            </div>
                                        </div>
                                        <div className="rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)]/40 px-2.5 py-1.5">
                                            <div className="text-[10px] text-[var(--app-hint)]">{t('session.telemetry.uncachedTokens')}</div>
                                            <div className="mt-0.5 text-sm font-semibold tabular-nums text-[var(--app-fg)]">
                                                {formatCompactTokens(telemetry.usage.uncachedTokens)}
                                            </div>
                                        </div>
                                        <div className="rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)]/40 px-2.5 py-1.5">
                                            <div className="text-[10px] text-[var(--app-hint)]">{t('session.telemetry.cacheHitRate')}</div>
                                            <div className="mt-0.5 text-sm font-semibold tabular-nums text-[var(--app-fg)]">
                                                {telemetry.usage.cacheHitRate !== null
                                                    ? `${telemetry.usage.cacheHitRate.toFixed(1)}%`
                                                    : '—'}
                                            </div>
                                        </div>
                                        <div className="rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)]/40 px-2.5 py-1.5">
                                            <div className="text-[10px] text-[var(--app-hint)]">
                                                {telemetry.usage.totalCostUsd !== null
                                                    ? `${t('session.telemetry.cost')}${telemetry.usage.economicsPartial ? ' *' : ''}`
                                                    : t('session.telemetry.requests')}
                                            </div>
                                            <div className="mt-0.5 text-sm font-semibold tabular-nums text-[var(--app-fg)]">
                                                {telemetry.usage.totalCostUsd !== null
                                                    ? formatUsdAmount(telemetry.usage.totalCostUsd)
                                                    : telemetry.usage.requests.toLocaleString()}
                                            </div>
                                        </div>
                                    </div>

                                    {!telemetry.usage.isPartialWindow && telemetry.usage.economicsPartial && (
                                        telemetry.usage.totalCostUsd !== null
                                        || telemetry.usage.totalDurationMs !== null
                                        || telemetry.usage.compactCount > 0
                                    ) ? (
                                        <div className="text-[10px] text-[var(--app-hint)]">
                                            * {t('session.telemetry.partialWindow')}
                                        </div>
                                    ) : null}

                                    <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-[var(--app-hint)]">
                                        <span>{t('session.telemetry.input')}: <strong className="font-medium text-[var(--app-fg)] tabular-nums">{formatCompactTokens(telemetry.usage.inputTokens)}</strong></span>
                                        <span>{t('session.telemetry.output')}: <strong className="font-medium text-[var(--app-fg)] tabular-nums">{formatCompactTokens(telemetry.usage.outputTokens)}</strong></span>
                                        {telemetry.usage.cacheReadTokens > 0 ? (
                                            <span>{t('session.telemetry.cacheRead')}: <strong className="font-medium text-[var(--app-fg)] tabular-nums">{formatCompactTokens(telemetry.usage.cacheReadTokens)}</strong></span>
                                        ) : null}
                                        {telemetry.usage.cacheCreationTokens > 0 ? (
                                            <span>{t('session.telemetry.cacheWrite')}: <strong className="font-medium text-[var(--app-fg)] tabular-nums">{formatCompactTokens(telemetry.usage.cacheCreationTokens)}</strong></span>
                                        ) : null}
                                        {telemetry.usage.totalCostUsd !== null ? (
                                            <span>{t('session.telemetry.requests')}: <strong className="font-medium text-[var(--app-fg)] tabular-nums">{telemetry.usage.requests.toLocaleString()}</strong></span>
                                        ) : null}
                                        {telemetry.usage.totalDurationMs !== null ? (
                                            <span>
                                                {t('session.telemetry.duration')}{telemetry.usage.economicsPartial ? ' *' : ''}:{' '}
                                                <strong className="font-medium text-[var(--app-fg)] tabular-nums">{formatDuration(telemetry.usage.totalDurationMs)}</strong>
                                            </span>
                                        ) : null}
                                    </div>

                                    {/* Per-model breakdown */}
                                    {telemetry.usage.byModel.length > 0 ? (
                                        <div className="space-y-1.5 pt-1">
                                            <div className="text-[10px] font-medium text-[var(--app-hint)]">
                                                {t('session.telemetry.byModel')}
                                            </div>
                                            {telemetry.usage.byModel.slice(0, 5).map((row) => (
                                                <div key={row.modelId} className="space-y-0.5">
                                                    <div className="flex items-center justify-between gap-2 text-[11px]">
                                                        <span className="min-w-0 truncate font-medium text-[var(--app-fg)]" title={row.modelId}>
                                                            {row.label}
                                                        </span>
                                                        <span className="shrink-0 tabular-nums text-[var(--app-hint)]">
                                                            {formatCompactTokens(row.totalTokens)}
                                                            {telemetry.usage && telemetry.usage.byModel.length > 1
                                                                ? ` (${Math.round(row.sharePercent)}%)`
                                                                : ''}
                                                        </span>
                                                    </div>
                                                    <div className="h-1 overflow-hidden rounded-full bg-[var(--app-subtle-bg)]">
                                                        <div
                                                            className="h-full rounded-full bg-[var(--app-link)]"
                                                            style={{ width: `${Math.max(3, row.sharePercent)}%` }}
                                                        />
                                                    </div>
                                                    <div className="text-[10px] text-[var(--app-hint)] tabular-nums">
                                                        {t('session.telemetry.modelBreakdownDetail', {
                                                            requests: row.requests.toLocaleString(),
                                                            input: formatCompactTokens(row.inputTokens),
                                                            output: formatCompactTokens(row.outputTokens),
                                                            cache: row.cacheHitRate !== null ? ` · ${t('session.telemetry.cacheShort')} ${row.cacheHitRate.toFixed(0)}%` : ''
                                                        })}
                                                    </div>
                                                </div>
                                            ))}
                                        </div>
                                    ) : null}
                                </div>
                            ) : (
                                <div className="rounded-lg border border-dashed border-[var(--app-border)] px-2.5 py-2 text-[11px] text-[var(--app-hint)]">
                                    {t('session.telemetry.noUsageYet')}
                                </div>
                            )}
                        </section>

                        {/* Environment & Session Details */}
                        <section className="space-y-1 border-t border-[var(--app-divider)] pt-2.5">
                            <div className="text-[10px] font-semibold uppercase tracking-wide text-[var(--app-hint)]">
                                {t('session.telemetry.section.environment')}
                            </div>
                            <div className="space-y-1 text-[11px]">
                                {machineLabel ? (
                                    <div className="flex items-center justify-between gap-2">
                                        <span className="shrink-0 text-[var(--app-hint)]">{t('session.item.machine')}</span>
                                        <span className="truncate text-[var(--app-fg)]">
                                            {machineLabel}{session.metadata?.os ? ` (${session.metadata.os})` : ''}
                                        </span>
                                    </div>
                                ) : null}
                                {session.metadata?.path ? (
                                    <div className="flex items-center justify-between gap-2">
                                        <span className="shrink-0 text-[var(--app-hint)]">{t('session.telemetry.directory')}</span>
                                        <span className="truncate font-mono text-[10px] text-[var(--app-fg)]" title={session.metadata.path}>
                                            {session.metadata.path}
                                        </span>
                                    </div>
                                ) : null}
                                {telemetry.worktreeBranch ? (
                                    <div className="flex items-center justify-between gap-2">
                                        <span className="shrink-0 text-[var(--app-hint)]">{t('session.item.worktree')}</span>
                                        <span className="truncate font-mono text-[var(--app-fg)]">{telemetry.worktreeBranch}</span>
                                    </div>
                                ) : null}
                                <div className="flex items-center justify-between gap-2">
                                    <span className="shrink-0 text-[var(--app-hint)]">{t('session.telemetry.activity')}</span>
                                    <span className="truncate tabular-nums text-[var(--app-fg)]">
                                        {t('session.telemetry.activityCounts', {
                                            messages: telemetry.userMessageCount + telemetry.assistantMessageCount,
                                            tools: telemetry.toolCallCount
                                        })}
                                        {telemetry.todoTotal > 0 ? ` · ${telemetry.todoCompleted}/${telemetry.todoTotal} todo` : ''}
                                    </span>
                                </div>
                                {lastActiveAt > 0 ? (
                                    <div className="flex items-center justify-between gap-2">
                                        <span className="shrink-0 text-[var(--app-hint)]">{t('session.telemetry.lastActive')}</span>
                                        <span className="truncate text-[var(--app-fg)]" title={formatAbsoluteDateTime(lastActiveAt) ?? undefined}>
                                            {formatRelativeTime(lastActiveAt, t)}
                                        </span>
                                    </div>
                                ) : null}
                                <CopyableIdRow label={t('session.telemetry.sessionId')} value={session.id} />
                                {telemetry.nativeSessionId ? (
                                    <CopyableIdRow label={t('session.telemetry.nativeSessionId')} value={telemetry.nativeSessionId} />
                                ) : null}
                            </div>
                        </section>

                        {onOpenUsageDashboard ? (
                            <div className="border-t border-[var(--app-divider)] pt-2">
                                <button
                                    type="button"
                                    onClick={() => {
                                        setOpen(false)
                                        onOpenUsageDashboard()
                                    }}
                                    className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-xs font-medium text-[var(--app-link)] transition-colors hover:bg-[var(--app-subtle-bg)]"
                                >
                                    <span>{t('session.telemetry.openUsageDashboard')}</span>
                                    <span aria-hidden="true">→</span>
                                </button>
                            </div>
                        ) : null}
                    </div>
                </Popover.Content>
            </Popover.Portal>
        </Popover.Root>
    )
}
