import { getAgyModelLabel, getClaudeModelLabel } from '@hapi/protocol'

type SessionModelSource = {
    model?: string | null
}

export type SessionModelLabel = {
    key: 'session.item.model'
    value: string
}

const GENERIC_MODEL_SENTINELS = new Set(['default', 'auto', 'default[]'])

/**
 * Resolves the single authoritative model identifier for icons, quota group
 * selection, and telemetry using the exact same explicit-over-observed
 * precedence as `getSessionModelLabel`: an explicit configured model wins,
 * while `auto`/`default`/unset falls back to the runtime `observedModel`.
 */
export function resolveEffectiveModelId(args: {
    configuredModel?: string | null
    observedModel?: string | null
    displayModel?: string | null
}): string | null {
    const configured = typeof args.configuredModel === 'string' ? args.configuredModel.trim() : ''
    const observed = typeof args.observedModel === 'string' ? args.observedModel.trim() : ''
    const display = typeof args.displayModel === 'string' ? args.displayModel.trim() : ''
    if (configured && !GENERIC_MODEL_SENTINELS.has(configured.toLowerCase())) {
        return configured
    }
    if (observed) return observed
    if (display) return display
    return configured || null
}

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
