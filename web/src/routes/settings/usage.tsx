import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { UsageSummaryBucket, UsageSummaryResponse } from '@hapi/protocol/apiTypes'
import { SettingsPageContent, SettingsRow, SettingsSection } from '@/components/settings/SettingsPrimitives'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { formatFriendlyModelName } from '@/lib/sessionModelLabel'
import { computeCacheHitRate, formatCompactTokens } from '@/lib/sessionTelemetry'
import { useTranslation } from '@/lib/use-translation'

type UsageRange = '24h' | '7d' | '30d' | 'all'

const MAX_24H_RESPONSE_SPAN_MS = 36 * 60 * 60 * 1000

export function isLegacy24hFallbackResponse(
    requestedRange: UsageRange,
    data: UsageSummaryResponse | undefined
): boolean {
    if (requestedRange !== '24h' || !data) return false
    const { from, to } = data.range
    if (typeof from !== 'number' || typeof to !== 'number') return true
    return (to - from) > MAX_24H_RESPONSE_SPAN_MS
}

function UsageBarList(props: {
    rows: UsageSummaryBucket[]
    grandTotal: number
    empty: string
    formatName?: (key: string) => { primary: string; secondary?: string }
}) {
    const { t } = useTranslation()
    const max = props.rows[0]?.totalTokens ?? 0
    if (props.rows.length === 0) return <div className="px-3 py-4 text-sm text-[var(--app-hint)]">{props.empty}</div>
    return (
        <div className="divide-y divide-[var(--app-divider)]">
            {props.rows.slice(0, 12).map((row) => {
                const name = props.formatName ? props.formatName(row.key) : { primary: row.key }
                const cacheHit = computeCacheHitRate(row.cacheReadTokens, row.inputTokens)
                const share = props.grandTotal > 0 ? Math.round((row.totalTokens / props.grandTotal) * 100) : 0
                return (
                    <div key={row.key} className="px-3 py-3">
                        <div className="flex items-baseline justify-between gap-3 text-sm">
                            <div className="min-w-0">
                                <span className="block truncate font-medium text-[var(--app-fg)]" title={row.key}>
                                    {name.primary}
                                </span>
                                {name.secondary ? (
                                    <span className="block truncate font-mono text-[11px] text-[var(--app-hint)]">
                                        {name.secondary}
                                    </span>
                                ) : null}
                            </div>
                            <span className="shrink-0 tabular-nums text-[var(--app-hint)]">
                                <strong className="font-medium text-[var(--app-fg)]">{formatCompactTokens(row.totalTokens)}</strong>
                                {props.grandTotal > 0 ? ` (${share}%)` : ''}
                            </span>
                        </div>
                        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-[var(--app-subtle-bg)]">
                            <div
                                className="h-full rounded-full bg-[var(--app-link)]"
                                style={{ width: `${max > 0 ? Math.max(2, (row.totalTokens / max) * 100) : 0}%` }}
                            />
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[var(--app-hint)] tabular-nums">
                            <span>
                                {t('settings.usage.bucketDetails', {
                                    requests: row.requests.toLocaleString(),
                                    input: formatCompactTokens(row.inputTokens),
                                    output: formatCompactTokens(row.outputTokens)
                                })}
                            </span>
                            {row.uncachedTokens > 0 ? (
                                <span>· {t('settings.usage.uncachedShort', { value: formatCompactTokens(row.uncachedTokens) })}</span>
                            ) : null}
                            {cacheHit !== null ? (
                                <span>· {t('settings.usage.cacheHitShort', { rate: `${cacheHit.toFixed(1)}%` })}</span>
                            ) : null}
                        </div>
                    </div>
                )
            })}
        </div>
    )
}

export default function SettingsUsagePage() {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const [range, setRange] = useState<UsageRange>('7d')
    const [supports24h, setSupports24h] = useState(true)
    const [timeZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
    const query = useQuery({
        queryKey: queryKeys.usageSummary(range, timeZone),
        queryFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.getUsageSummary(range, timeZone)
        },
        enabled: Boolean(api),
        staleTime: 30_000,
        refetchOnWindowFocus: false,
        retry: false
    })
    const legacy24hFallback = isLegacy24hFallbackResponse(range, query.data)
    useEffect(() => {
        if (!legacy24hFallback) return
        setSupports24h(false)
        setRange('7d')
    }, [legacy24hFallback])
    const rangeOptions: readonly UsageRange[] = supports24h
        ? (['24h', '7d', '30d', 'all'] as const)
        : (['7d', '30d', 'all'] as const)
    const visibleData = legacy24hFallback ? undefined : query.data
    const maxDaily = useMemo(() => Math.max(...(visibleData?.daily.map((row) => row.totalTokens) ?? [0]), 1), [visibleData?.daily])
    const cacheHitRate = visibleData && visibleData.totals.inputTokens > 0
        ? `${((visibleData.totals.cacheReadTokens / visibleData.totals.inputTokens) * 100).toFixed(1)}%`
        : '0%'

    return (
        <SettingsPageContent description={t('settings.usage.description')}>
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex overflow-hidden rounded-lg border border-[var(--app-border)]" role="radiogroup" aria-label={t('settings.usage.range.label')}>
                    {rangeOptions.map((option) => (
                        <button
                            key={option}
                            type="button"
                            role="radio"
                            aria-checked={range === option}
                            onClick={() => setRange(option)}
                            className={`border-r border-[var(--app-border)] px-3 py-2 text-sm font-medium transition-colors last:border-r-0 ${range === option ? 'bg-[var(--app-subtle-bg)] text-[var(--app-link)]' : 'text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)]'}`}
                        >
                            {t(`settings.usage.range.${option}`)}
                        </button>
                    ))}
                </div>
                <button
                    type="button"
                    onClick={() => { void query.refetch() }}
                    disabled={query.isFetching}
                    className="rounded-lg border border-[var(--app-border)] px-3 py-2 text-sm font-medium text-[var(--app-fg)] transition-colors hover:bg-[var(--app-subtle-bg)] disabled:opacity-50"
                >
                    {query.isFetching ? t('settings.usage.refreshing') : t('session.telemetry.refresh')}
                </button>
            </div>

            {query.isLoading ? <SettingsSection><SettingsRow label={t('settings.usage.loading')} /></SettingsSection> : null}
            {query.error ? <SettingsSection><SettingsRow label={t('settings.usage.error')} description={query.error instanceof Error ? query.error.message : undefined} /></SettingsSection> : null}
            {visibleData ? (
                <>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                        {[
                            ['settings.usage.total', visibleData.totals.totalTokens],
                            ['settings.usage.uncached', visibleData.totals.uncachedTokens],
                            ['settings.usage.input', visibleData.totals.inputTokens],
                            ['settings.usage.output', visibleData.totals.outputTokens],
                            ['settings.usage.cacheRead', visibleData.totals.cacheReadTokens],
                            ['settings.usage.cacheCreation', visibleData.totals.cacheCreationTokens],
                            ['settings.usage.cacheHitRate', cacheHitRate],
                            ['settings.usage.requests', visibleData.totals.requests]
                        ].map(([label, value]) => (
                            <div key={label} className="rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-3 shadow-sm">
                                <div className="text-xs text-[var(--app-hint)]">{t(label as string)}</div>
                                <div className="mt-1 text-xl font-semibold tabular-nums text-[var(--app-fg)]">
                                    {typeof value === 'number' ? formatCompactTokens(value) : value}
                                </div>
                            </div>
                        ))}
                    </div>
                    <SettingsSection title={t('settings.usage.daily.title')}>
                        {visibleData.daily.length === 0 ? <div className="px-3 py-4 text-sm text-[var(--app-hint)]">{t('settings.usage.empty')}</div> : (
                            <div className="space-y-3 px-3 py-4">
                                {visibleData.daily.map((row) => {
                                    const dayCacheHit = computeCacheHitRate(row.cacheReadTokens, row.inputTokens)
                                    const titleText = [
                                        t('settings.usage.bucketDetails', {
                                            requests: row.requests.toLocaleString(),
                                            input: formatCompactTokens(row.inputTokens),
                                            output: formatCompactTokens(row.outputTokens)
                                        }),
                                        dayCacheHit !== null ? t('settings.usage.cacheHitShort', { rate: `${dayCacheHit.toFixed(1)}%` }) : null
                                    ].filter(Boolean).join(' · ')
                                    return (
                                        <div key={row.key} className="grid grid-cols-[5.5rem_1fr_auto] items-center gap-2 text-xs" title={titleText}>
                                            <span className="tabular-nums text-[var(--app-hint)]">{row.key}</span>
                                            <div className="h-2 overflow-hidden rounded-full bg-[var(--app-subtle-bg)]">
                                                <div className="h-full rounded-full bg-[var(--app-link)]" style={{ width: `${Math.max(2, (row.totalTokens / maxDaily) * 100)}%` }} />
                                            </div>
                                            <span className="text-right font-medium tabular-nums text-[var(--app-fg)]">
                                                {formatCompactTokens(row.totalTokens)}
                                                <span className="ml-1.5 font-normal text-[var(--app-hint)]">({row.requests})</span>
                                            </span>
                                        </div>
                                    )
                                })}
                            </div>
                        )}
                    </SettingsSection>
                    <div className="grid gap-5 md:grid-cols-2">
                        <SettingsSection title={t('settings.usage.agent.title')}>
                            <UsageBarList
                                rows={visibleData.byAgent}
                                grandTotal={visibleData.totals.totalTokens}
                                empty={t('settings.usage.empty')}
                            />
                        </SettingsSection>
                        <SettingsSection title={t('settings.usage.model.title')}>
                            <UsageBarList
                                rows={visibleData.byModel}
                                grandTotal={visibleData.totals.totalTokens}
                                empty={t('settings.usage.empty')}
                                formatName={(key) => {
                                    const friendly = formatFriendlyModelName(key)
                                    return friendly && friendly !== key
                                        ? { primary: friendly, secondary: key }
                                        : { primary: key }
                                }}
                            />
                        </SettingsSection>
                    </div>
                    <div className="text-xs text-[var(--app-hint)]">
                        {t('settings.usage.sessions', { count: visibleData.totals.sessions })}
                    </div>
                </>
            ) : null}
        </SettingsPageContent>
    )
}
