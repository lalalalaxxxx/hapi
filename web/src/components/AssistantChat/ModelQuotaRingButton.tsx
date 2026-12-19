import type { Session } from '@/types/api'
import { ModelBrandIcon } from '@/components/ModelBrandIcon'
import { SessionTelemetryPopover } from '@/components/SessionTelemetryPopover'
import type { ResolvedPlanQuota } from '@/lib/planQuota'
import { resolveEffectiveModelId } from '@/lib/sessionModelLabel'
import type { SessionTelemetry } from '@/lib/sessionTelemetry'
import { useTranslation } from '@/lib/use-translation'

const RING_SIZE = 28
const RING_CENTER = RING_SIZE / 2
const RING_RADIUS = 11.5
const RING_STROKE_WIDTH = 2.4
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

function getRingVisualState(args: {
    planQuota?: ResolvedPlanQuota | null
    contextUsedPercent?: number | null
}): {
    percent: number | null
    source: 'quota' | 'context' | 'none'
    colorClass: string
} {
    if (args.planQuota) {
        const used = Math.min(100, Math.max(0, args.planQuota.usedPercent))
        const colorClass = used >= 90
            ? 'text-red-500'
            : used >= 70
                ? 'text-amber-500'
                : 'text-emerald-500'
        return { percent: used, source: 'quota', colorClass }
    }
    if (typeof args.contextUsedPercent === 'number' && Number.isFinite(args.contextUsedPercent)) {
        const used = Math.min(100, Math.max(0, args.contextUsedPercent))
        const colorClass = used >= 90
            ? 'text-red-500'
            : used >= 70
                ? 'text-amber-500'
                : 'text-[var(--app-link)]'
        return { percent: used, source: 'context', colorClass }
    }
    return { percent: null, source: 'none', colorClass: 'text-[var(--app-hint)]' }
}

export function ModelQuotaRingButton(props: {
    session: Session
    telemetry: SessionTelemetry
    planQuota?: ResolvedPlanQuota | null
    machineLabel?: string | null
    onRefresh?: () => void
    isRefreshing?: boolean
    onOpenUsageDashboard?: () => void
}) {
    const { session, telemetry, planQuota } = props
    const { t } = useTranslation()

    const ring = getRingVisualState({
        planQuota,
        contextUsedPercent: telemetry.context?.usedPercentage ?? null
    })
    const dashOffset = ring.percent !== null
        ? RING_CIRCUMFERENCE * (1 - ring.percent / 100)
        : RING_CIRCUMFERENCE

    const effectiveModelId = resolveEffectiveModelId({
        configuredModel: telemetry.configuredModel,
        observedModel: telemetry.observedModel,
        displayModel: telemetry.displayModel
    })
    const modelName = telemetry.displayModel ?? telemetry.agentFlavor ?? t('session.telemetry.modelUnknown')
    const tooltip = planQuota
        ? t('session.quota.ringTooltipQuota', {
            model: modelName,
            remaining: `${Math.round(planQuota.remainingPercent)}%`,
            used: `${Math.round(planQuota.usedPercent)}%`
        })
        : ring.source === 'context' && ring.percent !== null
            ? t('session.quota.ringTooltipContext', {
                model: modelName,
                percent: `${Math.round(ring.percent)}%`
            })
            : t('session.quota.ringTooltipDefault', { model: modelName })

    return (
        <SessionTelemetryPopover
            session={session}
            telemetry={telemetry}
            planQuota={planQuota}
            machineLabel={props.machineLabel}
            onRefresh={props.onRefresh}
            isRefreshing={props.isRefreshing}
            onOpenUsageDashboard={props.onOpenUsageDashboard}
            side="top"
            align="start"
            trigger={
                <button
                    type="button"
                    data-testid="composer-model-quota-ring"
                    data-ring-source={ring.source}
                    data-ring-percent={ring.percent !== null ? String(Math.round(ring.percent)) : ''}
                    title={tooltip}
                    aria-label={tooltip}
                    className="relative flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center self-center rounded-full bg-transparent p-0 outline-none transition-transform hover:scale-105 hover:bg-[var(--app-subtle-bg)] focus-visible:ring-1 focus-visible:ring-[var(--app-link)]"
                >
                    <svg
                        width={RING_SIZE}
                        height={RING_SIZE}
                        viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
                        aria-hidden="true"
                        className={`absolute inset-0 ${ring.colorClass}`}
                    >
                        <circle
                            cx={RING_CENTER}
                            cy={RING_CENTER}
                            r={RING_RADIUS}
                            fill="none"
                            stroke="currentColor"
                            strokeOpacity={ring.source === 'none' ? 0.28 : 0.18}
                            strokeWidth={RING_STROKE_WIDTH}
                            strokeDasharray={ring.source === 'none' ? '3 2.5' : undefined}
                        />
                        {ring.percent !== null ? (
                            <circle
                                data-testid="composer-model-quota-arc"
                                cx={RING_CENTER}
                                cy={RING_CENTER}
                                r={RING_RADIUS}
                                fill="none"
                                stroke="currentColor"
                                strokeWidth={RING_STROKE_WIDTH}
                                strokeLinecap="round"
                                strokeDasharray={RING_CIRCUMFERENCE}
                                strokeDashoffset={dashOffset}
                                transform={`rotate(-90 ${RING_CENTER} ${RING_CENTER})`}
                            />
                        ) : null}
                    </svg>
                    <ModelBrandIcon
                        model={effectiveModelId}
                        agentFlavor={telemetry.agentFlavor}
                        className="relative z-10 h-3.5 w-3.5"
                    />
                </button>
            }
        />
    )
}
