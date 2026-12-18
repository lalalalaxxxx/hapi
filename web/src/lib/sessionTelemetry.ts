import type { DecryptedMessage, Session, SessionUsageResponse, UsageSummaryBucket } from '@/types/api'
import type { LatestUsage } from '@/chat/reducer'
import type { AgentEvent, NormalizedMessage, RoundSummary } from '@/chat/types'
import { isObject } from '@hapi/protocol'
import { aggregateUsageEvents, extractSessionUsageEvents, sortUsageBuckets } from '@hapi/protocol/usage'
import { getContextBudgetTokens } from '@/chat/modelConfig'
import { parseMessageAsEvent } from '@/chat/reducerEvents'
import { formatFriendlyModelName, getSessionModelLabel } from '@/lib/sessionModelLabel'
import { getReasoningEffortForFlavor } from '@/lib/codexStatusLabels'
import { isFastServiceTier } from '@/components/AssistantChat/codexFastMode'

export type SessionRateLimitStatus = {
    kind: 'warning' | 'reached'
    limitType: string
    utilization: number | null
    /** Normalized epoch milliseconds (0 when absent). */
    endsAt: number
    timestamp: number
}

export type SessionTelemetryModelBreakdown = {
    modelId: string
    label: string
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheCreationTokens: number
    totalTokens: number
    uncachedTokens: number
    requests: number
    cacheHitRate: number | null
    sharePercent: number
}

export type SessionTelemetryUsage = {
    source: 'hub' | 'messages'
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheCreationTokens: number
    totalTokens: number
    uncachedTokens: number
    requests: number
    cacheHitRate: number | null
    byModel: SessionTelemetryModelBreakdown[]
    totalCostUsd: number | null
    totalDurationMs: number | null
    compactCount: number
    tokensSavedByCompact: number
    /** True when token totals only cover the currently loaded message window. */
    isPartialWindow: boolean
    /** True when cost/duration/compaction counts only cover the currently loaded message window. */
    economicsPartial: boolean
}

export type SessionTelemetryContext = {
    usedTokens: number
    maxTokens: number | null
    usedPercentage: number | null
    remainingTokens: number | null
    remainingPercentage: number | null
    cacheReadTokens: number
    cacheCreationTokens: number
    cacheHitRate: number | null
    outputTokens: number
    inputTokens: number
}

export type SessionTelemetry = {
    agentFlavor: string | null
    cliVersion: string | null
    displayModel: string | null
    configuredModel: string | null
    observedModel: string | null
    provider: string | null
    reasoningEffort: string | null
    serviceTier: string | null
    isFastMode: boolean
    permissionMode: string | null
    collaborationMode: string | null
    copilotAgentMode: string | null
    startingMode: 'local' | 'remote' | 'pty' | null
    lifecycleState: string | null
    controlledByUser: boolean
    nativeSessionId: string | null
    worktreeBranch: string | null
    context: SessionTelemetryContext | null
    usage: SessionTelemetryUsage | null
    rateLimit: SessionRateLimitStatus | null
    messageCount: number
    userMessageCount: number
    assistantMessageCount: number
    toolCallCount: number
    todoCompleted: number
    todoTotal: number
}

export function formatCompactTokens(value: number): string {
    if (!Number.isFinite(value) || value < 0) return '0'
    if (value < 1_000) return Math.round(value).toLocaleString()
    if (value < 1_000_000) return `${(value / 1_000).toFixed(value < 10_000 ? 1 : 0)}K`
    if (value < 1_000_000_000) return `${(value / 1_000_000).toFixed(value < 10_000_000 ? 1 : 0)}M`
    return `${(value / 1_000_000_000).toFixed(1)}B`
}

export function formatUsdAmount(value: number): string {
    if (!Number.isFinite(value) || value <= 0) return '$0.00'
    if (value < 0.0001) return '<$0.0001'
    if (value < 0.01) return `$${value.toFixed(4)}`
    if (value < 1) return `$${value.toFixed(3)}`
    return `$${value.toFixed(2)}`
}

export function computeCacheHitRate(cacheReadTokens: number, inputTokens: number): number | null {
    if (!Number.isFinite(cacheReadTokens) || !Number.isFinite(inputTokens) || inputTokens <= 0 || cacheReadTokens <= 0) {
        return null
    }
    return Math.min(100, Math.max(0, (cacheReadTokens / inputTokens) * 100))
}

export function normalizeEpochMs(value: number): number {
    if (!Number.isFinite(value) || value <= 0) return 0
    return value < 1_000_000_000_000 ? value * 1000 : value
}

export function isRateLimitActive(rateLimit: SessionRateLimitStatus | null | undefined, nowMs: number = Date.now()): boolean {
    if (!rateLimit) return false
    if (rateLimit.endsAt > 0 && rateLimit.endsAt <= nowMs) return false
    return true
}

function getNativeSessionId(session: Session): string | null {
    const m = session.metadata
    if (!m) return null
    const candidates = [
        m.claudeSessionId,
        m.codexSessionId,
        m.geminiSessionId,
        m.opencodeSessionId,
        m.grokSessionId,
        m.agySessionId,
        m.cursorSessionId,
        m.kimiSessionId,
        m.copilotSessionId,
        m.piSessionId
    ]
    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim()) {
            return candidate.trim()
        }
    }
    return null
}

function resolveProvider(session: Session, observedModel: string | null): string | null {
    const piProvider = session.metadata?.piSelectedModel?.provider?.trim()
    if (piProvider) return piProvider

    const modelId = observedModel ?? session.model?.trim() ?? ''
    const slashIndex = modelId.indexOf('/')
    if (slashIndex > 0 && slashIndex < modelId.length - 1) {
        return modelId.slice(0, slashIndex)
    }
    return null
}

function toBreakdownRows(buckets: readonly UsageSummaryBucket[], grandTotal: number): SessionTelemetryModelBreakdown[] {
    return buckets
        .filter((bucket) => bucket.totalTokens > 0 || bucket.requests > 0)
        .map((bucket) => ({
            modelId: bucket.key,
            label: formatFriendlyModelName(bucket.key) || bucket.key,
            inputTokens: bucket.inputTokens,
            outputTokens: bucket.outputTokens,
            cacheReadTokens: bucket.cacheReadTokens,
            cacheCreationTokens: bucket.cacheCreationTokens,
            totalTokens: bucket.totalTokens,
            uncachedTokens: bucket.uncachedTokens,
            requests: bucket.requests,
            cacheHitRate: computeCacheHitRate(bucket.cacheReadTokens, bucket.inputTokens),
            sharePercent: grandTotal > 0 ? Math.min(100, Math.max(0, (bucket.totalTokens / grandTotal) * 100)) : 0
        }))
        .sort((a, b) => b.totalTokens - a.totalTokens)
}

function isParentContextMessage(msg: NormalizedMessage): boolean {
    if (msg.isSidechain) return false
    return msg.usage?.scope_role !== 'child'
}

function extractMessageModel(msg: NormalizedMessage): string | null {
    if (typeof msg.model === 'string' && msg.model.trim()) {
        return msg.model.trim()
    }
    if (
        msg.role === 'event'
        && msg.content.type === 'token-count'
        && typeof msg.content.model === 'string'
        && msg.content.model.trim()
    ) {
        return msg.content.model.trim()
    }
    return null
}

function extractRateLimitFromEvent(event: AgentEvent, createdAt: number): SessionRateLimitStatus | null {
    if (event.type === 'limit-warning') {
        const limitType = typeof event.limitType === 'string' ? event.limitType : ''
        const endsAt = typeof event.endsAt === 'number' ? normalizeEpochMs(event.endsAt) : 0
        return {
            kind: 'warning',
            limitType,
            utilization: typeof event.utilization === 'number' && Number.isFinite(event.utilization) ? event.utilization : null,
            endsAt,
            timestamp: createdAt
        }
    }
    if (event.type === 'limit-reached') {
        const limitType = typeof event.limitType === 'string' ? event.limitType : ''
        const endsAt = typeof event.endsAt === 'number' ? normalizeEpochMs(event.endsAt) : 0
        return {
            kind: 'reached',
            limitType,
            utilization: 1,
            endsAt,
            timestamp: createdAt
        }
    }
    return null
}

function extractMessageTelemetry(
    messages: readonly NormalizedMessage[],
    nowMs: number
): {
    observedModel: string | null
    observedServiceTier: string | null
    totalCostUsd: number
    totalDurationMs: number
    compactCount: number
    tokensSavedByCompact: number
    latestRateLimit: SessionRateLimitStatus | null
    userMessageCount: number
    assistantMessageCount: number
    toolCallCount: number
} {
    let observedModel: string | null = null
    let observedServiceTier: string | null = null
    let totalCostUsd = 0
    let totalDurationMs = 0
    let compactCount = 0
    let tokensSavedByCompact = 0
    let latestRateLimit: SessionRateLimitStatus | null = null
    let userMessageCount = 0
    let assistantMessageCount = 0
    let toolCallCount = 0

    for (const msg of messages) {
        const isParent = isParentContextMessage(msg)
        if (isParent) {
            const model = extractMessageModel(msg)
            if (model) {
                observedModel = model
            }
            if (msg.usage?.service_tier && msg.usage.service_tier.trim()) {
                observedServiceTier = msg.usage.service_tier.trim()
            }
        }

        if (msg.role === 'user') {
            userMessageCount += 1
            continue
        }

        if (msg.role === 'agent') {
            assistantMessageCount += 1
            const parsedEvent = parseMessageAsEvent(msg)
            if (parsedEvent) {
                const parsedLimit = extractRateLimitFromEvent(parsedEvent, msg.createdAt)
                if (parsedLimit) {
                    latestRateLimit = parsedLimit
                }
            }
            for (const part of msg.content) {
                if (part.type === 'tool-call') {
                    toolCallCount += 1
                }
            }
            continue
        }

        if (msg.role === 'event') {
            const event = msg.content
            if (event.type === 'turn-summary' && isObject(event.summary)) {
                const summary = event.summary as RoundSummary
                if (typeof summary.totalCostUsd === 'number' && Number.isFinite(summary.totalCostUsd) && summary.totalCostUsd > 0) {
                    totalCostUsd += summary.totalCostUsd
                }
                if (typeof summary.durationMs === 'number' && Number.isFinite(summary.durationMs) && summary.durationMs >= 0) {
                    totalDurationMs += summary.durationMs
                }
            } else if (event.type === 'turn-duration') {
                if (typeof event.durationMs === 'number' && Number.isFinite(event.durationMs) && event.durationMs >= 0) {
                    totalDurationMs += event.durationMs
                }
            } else if (event.type === 'compact' || event.type === 'compact-summary') {
                compactCount += 1
            } else if (event.type === 'microcompact') {
                compactCount += 1
                if (typeof event.tokensSaved === 'number' && Number.isFinite(event.tokensSaved) && event.tokensSaved > 0) {
                    tokensSavedByCompact += event.tokensSaved
                }
            } else {
                const directLimit = extractRateLimitFromEvent(event, msg.createdAt)
                if (directLimit) {
                    latestRateLimit = directLimit
                }
            }
        }
    }

    if (!isRateLimitActive(latestRateLimit, nowMs)) {
        latestRateLimit = null
    }

    return {
        observedModel,
        observedServiceTier,
        totalCostUsd,
        totalDurationMs,
        compactCount,
        tokensSavedByCompact,
        latestRateLimit,
        userMessageCount,
        assistantMessageCount,
        toolCallCount
    }
}

export function buildSessionTelemetry(args: {
    session: Session
    messages: readonly NormalizedMessage[]
    rawMessages?: readonly DecryptedMessage[]
    latestUsage: LatestUsage | null
    hubUsage?: SessionUsageResponse | null
    contextWindowOverride?: number | null
    effectiveServiceTier?: string | null
    hasMoreMessages?: boolean
    nowMs?: number
}): SessionTelemetry {
    const { session, messages, rawMessages, latestUsage, hubUsage } = args
    const nowMs = args.nowMs ?? Date.now()
    const agentFlavor = session.metadata?.flavor?.trim() || null
    const configuredModel = typeof session.model === 'string' && session.model.trim() ? session.model.trim() : null

    const msgStats = extractMessageTelemetry(messages, nowMs)

    const hasHubTotals = Boolean(hubUsage && (hubUsage.totals.totalTokens > 0 || hubUsage.totals.requests > 0))
    const rawFallbackAggregated = !hasHubTotals && rawMessages && rawMessages.length > 0
        ? (() => {
            const events = extractSessionUsageEvents(session, rawMessages)
            if (events.length === 0) return null
            const aggregated = aggregateUsageEvents(events, {
                from: null,
                to: Number.MAX_SAFE_INTEGER
            })
            if (aggregated.totals.totalTokens <= 0 && aggregated.totals.requests <= 0) return null
            return {
                totals: aggregated.totals,
                byModel: sortUsageBuckets(aggregated.byModel),
                latestModel: aggregated.latestModel
            }
        })()
        : null

    const observedModel = latestUsage?.model?.trim()
        || msgStats.observedModel
        || hubUsage?.latestModel?.trim()
        || rawFallbackAggregated?.latestModel?.trim()
        || null

    const resolvedModelLabel = getSessionModelLabel(session, observedModel)
    const displayModel = resolvedModelLabel?.value ?? null
    const provider = resolveProvider(session, observedModel)

    const reasoningEffort = getReasoningEffortForFlavor(
        agentFlavor,
        session.modelReasoningEffort,
        session.effort
    )
    const serviceTier = args.effectiveServiceTier ?? session.serviceTier ?? msgStats.observedServiceTier ?? null
    const isFastMode = agentFlavor === 'codex' && isFastServiceTier(serviceTier)

    const context: SessionTelemetryContext | null = latestUsage
        ? (() => {
            const maxTokens = latestUsage.contextWindow
                ?? args.contextWindowOverride
                ?? getContextBudgetTokens(observedModel ?? configuredModel, agentFlavor)
            const usedPercentage = maxTokens
                ? Math.min(100, Math.max(0, Math.round((latestUsage.contextSize / maxTokens) * 100)))
                : null
            const remainingTokens = maxTokens ? Math.max(0, maxTokens - latestUsage.contextSize) : null
            const remainingPercentage = usedPercentage !== null ? 100 - usedPercentage : null
            return {
                usedTokens: latestUsage.contextSize,
                maxTokens,
                usedPercentage,
                remainingTokens,
                remainingPercentage,
                cacheReadTokens: latestUsage.cacheRead,
                cacheCreationTokens: latestUsage.cacheCreation,
                cacheHitRate: computeCacheHitRate(latestUsage.cacheRead, latestUsage.contextSize),
                outputTokens: latestUsage.outputTokens,
                inputTokens: latestUsage.inputTokens
            }
        })()
        : null

    const economicsPartial = Boolean(args.hasMoreMessages)
    const usage: SessionTelemetryUsage | null = hasHubTotals && hubUsage
        ? {
            source: 'hub',
            inputTokens: hubUsage.totals.inputTokens,
            outputTokens: hubUsage.totals.outputTokens,
            cacheReadTokens: hubUsage.totals.cacheReadTokens,
            cacheCreationTokens: hubUsage.totals.cacheCreationTokens,
            totalTokens: hubUsage.totals.totalTokens,
            uncachedTokens: hubUsage.totals.uncachedTokens,
            requests: hubUsage.totals.requests,
            cacheHitRate: computeCacheHitRate(hubUsage.totals.cacheReadTokens, hubUsage.totals.inputTokens),
            byModel: toBreakdownRows(hubUsage.byModel, hubUsage.totals.totalTokens),
            totalCostUsd: msgStats.totalCostUsd > 0 ? msgStats.totalCostUsd : null,
            totalDurationMs: msgStats.totalDurationMs > 0 ? msgStats.totalDurationMs : null,
            compactCount: msgStats.compactCount,
            tokensSavedByCompact: msgStats.tokensSavedByCompact,
            isPartialWindow: false,
            economicsPartial
        }
        : rawFallbackAggregated
            ? {
                source: 'messages',
                inputTokens: rawFallbackAggregated.totals.inputTokens,
                outputTokens: rawFallbackAggregated.totals.outputTokens,
                cacheReadTokens: rawFallbackAggregated.totals.cacheReadTokens,
                cacheCreationTokens: rawFallbackAggregated.totals.cacheCreationTokens,
                totalTokens: rawFallbackAggregated.totals.totalTokens,
                uncachedTokens: rawFallbackAggregated.totals.uncachedTokens,
                requests: rawFallbackAggregated.totals.requests,
                cacheHitRate: computeCacheHitRate(
                    rawFallbackAggregated.totals.cacheReadTokens,
                    rawFallbackAggregated.totals.inputTokens
                ),
                byModel: toBreakdownRows(rawFallbackAggregated.byModel, rawFallbackAggregated.totals.totalTokens),
                totalCostUsd: msgStats.totalCostUsd > 0 ? msgStats.totalCostUsd : null,
                totalDurationMs: msgStats.totalDurationMs > 0 ? msgStats.totalDurationMs : null,
                compactCount: msgStats.compactCount,
                tokensSavedByCompact: msgStats.tokensSavedByCompact,
                isPartialWindow: economicsPartial,
                economicsPartial
            }
            : null

    const todos = session.todos ?? []
    const todoCompleted = todos.filter((item) => item.status === 'completed').length

    return {
        agentFlavor,
        cliVersion: session.metadata?.version?.trim() || null,
        displayModel,
        configuredModel,
        observedModel,
        provider,
        reasoningEffort,
        serviceTier,
        isFastMode,
        permissionMode: session.permissionMode ?? null,
        collaborationMode: agentFlavor === 'codex' ? (session.collaborationMode ?? null) : null,
        copilotAgentMode: agentFlavor === 'copilot' ? (session.copilotAgentMode ?? null) : null,
        startingMode: session.metadata?.startingMode ?? session.agentState?.startingMode ?? null,
        lifecycleState: session.metadata?.lifecycleState?.trim() || null,
        controlledByUser: session.agentState?.controlledByUser === true,
        nativeSessionId: getNativeSessionId(session),
        worktreeBranch: session.metadata?.worktree?.branch?.trim() || null,
        context,
        usage,
        rateLimit: msgStats.latestRateLimit,
        messageCount: messages.length,
        userMessageCount: msgStats.userMessageCount,
        assistantMessageCount: msgStats.assistantMessageCount,
        toolCallCount: msgStats.toolCallCount,
        todoCompleted,
        todoTotal: todos.length
    }
}
