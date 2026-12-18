import type { SessionUsageResponse, UsageSummaryResponse } from '@hapi/protocol/apiTypes'
import {
    aggregateUsageEvents,
    getUsageSessionModel,
    parseUsageEventFromMessage,
    sortUsageBuckets
} from '@hapi/protocol/usage'
import type { StoredSession } from '../store'
import type { UsageEvent } from '../store/usage'
import type { Store } from '../store'

function collectUsageEvents(store: Store, sessions: StoredSession[]): void {
    const scanStates = store.usage.getScanStates(sessions.map((session) => session.id))
    for (const session of sessions) {
        const messageEpoch = store.messages.getMessageEpoch(session.id)
        const scanState = scanStates.get(session.id)
        const replaceEvents = !scanState || scanState.messageEpoch !== messageEpoch
        const afterSeq = replaceEvents ? 0 : scanState.lastSeq
        const messages = store.messages.getMessagesAfterSeq(session.id, afterSeq)
        const events = new Map<string, UsageEvent>()
        let indexedModels: Map<string, string> | null = null
        const getIndexedModel = (sourceKey: string): string | null => {
            if (indexedModels === null) {
                indexedModels = new Map(
                    store.usage.getEvents([session.id])
                        .filter((event): event is UsageEvent & { model: string } => event.model !== null)
                        .map((event) => [event.sourceKey, event.model])
                )
            }
            return indexedModels.get(sourceKey) ?? null
        }
        const fallbackModel = getUsageSessionModel(session)
        for (const message of messages) {
            const event = parseUsageEventFromMessage(session, message)
            if (!event) continue
            const existingEvent = events.get(event.sourceKey)
            const explicitModel = event.model
            event.model = explicitModel
                ?? existingEvent?.model
                ?? getIndexedModel(event.sourceKey)
                ?? fallbackModel
            if (event.kind === 'delta' || !existingEvent) {
                events.set(event.sourceKey, event)
            } else if (explicitModel !== null) {
                // A replay may add model metadata missing from the original snapshot.
                existingEvent.model = explicitModel
            }
        }
        const lastSeq = messages.at(-1)?.seq ?? afterSeq
        if (messages.length > 0 || replaceEvents) {
            store.usage.recordScan(
                session.id,
                messageEpoch,
                lastSeq,
                Array.from(events.values()),
                replaceEvents
            )
        }
    }
}

function createDayFormatter(timeZone: string): Intl.DateTimeFormat {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone,
        calendar: 'iso8601',
        numberingSystem: 'latn',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    })
}

export function getUsageSummary(
    store: Store,
    namespace: string,
    range: string | undefined,
    timeZone: string = 'UTC'
): UsageSummaryResponse {
    const sessions = store.sessions.getSessionsByNamespace(namespace)
    // This is intentionally lazy. Existing HAPI databases have no usage table;
    // the first dashboard request backfills history, while later requests only
    // update the idempotent event rows.
    collectUsageEvents(store, sessions)

    const now = Date.now()
    const days = range === '24h' ? 1 : range === '30d' ? 30 : range === 'all' ? null : 7
    const from = days === null ? null : now - days * 24 * 60 * 60 * 1000
    const sessionIds = new Set(sessions.map((session) => session.id))
    const events = store.usage.getEvents(Array.from(sessionIds))
    const aggregated = aggregateUsageEvents(events, {
        from,
        to: now,
        dayFormatter: createDayFormatter(timeZone)
    })

    return {
        range: { from, to: now },
        totals: { ...aggregated.totals, sessions: aggregated.sessionsWithUsage.size },
        daily: Array.from(aggregated.daily.entries())
            .map(([key, value]) => ({ key, ...value }))
            .sort((a, b) => a.key.localeCompare(b.key)),
        byAgent: sortUsageBuckets(aggregated.byAgent),
        byModel: sortUsageBuckets(aggregated.byModel),
        updatedAt: now
    }
}

export function getSessionUsage(
    store: Store,
    sessionId: string,
    namespace: string
): SessionUsageResponse | null {
    const session = store.sessions.getSessionByNamespace(sessionId, namespace)
    if (!session) return null

    collectUsageEvents(store, [session])
    const now = Date.now()
    const events = store.usage.getEvents([session.id])
    const aggregated = aggregateUsageEvents(events, {
        from: null,
        to: now
    })

    return {
        sessionId: session.id,
        totals: aggregated.totals,
        byModel: sortUsageBuckets(aggregated.byModel),
        latestModel: aggregated.latestModel ?? getUsageSessionModel(session),
        updatedAt: now
    }
}
