import { getAgyModelLabel, getClaudeModelLabel } from '@hapi/protocol'

type SessionModelSource = {
    model?: string | null
}

export type SessionModelLabel = {
    key: 'session.item.model'
    value: string
}

const GENERIC_MODEL_SENTINELS = new Set(['default', 'auto'])

export function formatFriendlyModelName(model: string): string {
    const trimmed = model.trim()
    if (!trimmed) return ''
    return getAgyModelLabel(trimmed) ?? getClaudeModelLabel(trimmed) ?? trimmed
}

export function getSessionModelLabel(
    session: SessionModelSource,
    observedModel?: string | null
): SessionModelLabel | null {
    const explicitModel = typeof session.model === 'string' ? session.model.trim() : ''
    const observed = typeof observedModel === 'string' ? observedModel.trim() : ''

    if (explicitModel) {
        if (observed && GENERIC_MODEL_SENTINELS.has(explicitModel.toLowerCase())) {
            return {
                key: 'session.item.model',
                value: formatFriendlyModelName(observed)
            }
        }
        return {
            key: 'session.item.model',
            value: formatFriendlyModelName(explicitModel)
        }
    }

    if (observed) {
        return {
            key: 'session.item.model',
            value: formatFriendlyModelName(observed)
        }
    }

    return null
}
