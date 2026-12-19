import ClaudeColor from '@lobehub/icons/es/Claude/components/Color'
import DeepSeekColor from '@lobehub/icons/es/DeepSeek/components/Color'
import GeminiColor from '@lobehub/icons/es/Gemini/components/Color'
import GrokMono from '@lobehub/icons/es/Grok/components/Mono'
import KimiMono from '@lobehub/icons/es/Kimi/components/Mono'
import MetaColor from '@lobehub/icons/es/Meta/components/Color'
import MistralColor from '@lobehub/icons/es/Mistral/components/Color'
import OpenAIMono from '@lobehub/icons/es/OpenAI/components/Mono'
import QwenColor from '@lobehub/icons/es/Qwen/components/Color'
import type { IconType } from '@lobehub/icons/es/types'
import { AgentFlavorIcon } from '@/components/AgentFlavorIcon'

export type ModelBrandFamily =
    | 'gemini'
    | 'openai'
    | 'claude'
    | 'deepseek'
    | 'grok'
    | 'kimi'
    | 'qwen'
    | 'meta'
    | 'mistral'

const BRAND_LOGOS: Record<ModelBrandFamily, IconType> = {
    gemini: GeminiColor,
    openai: OpenAIMono,
    claude: ClaudeColor,
    deepseek: DeepSeekColor,
    grok: GrokMono,
    kimi: KimiMono,
    qwen: QwenColor,
    meta: MetaColor,
    mistral: MistralColor,
}

const MONO_BRANDS = new Set<ModelBrandFamily>(['openai', 'grok', 'kimi'])

/**
 * Resolve the model brand family from the active model identifier first, then
 * fall back to the agent flavor when the model string is unset or generic.
 */
export function resolveModelBrand(
    model?: string | null,
    agentFlavor?: string | null
): ModelBrandFamily | null {
    const raw = (model ?? '').trim().toLowerCase()
    if (raw) {
        if (/(^|[/:_-])(gemini|orchestrator)/.test(raw) || raw.startsWith('google/')) {
            return 'gemini'
        }
        if (/(^|[/:_-])(gpt|chatgpt|codex|o1|o3|o4)/.test(raw) || raw.startsWith('openai/')) {
            return 'openai'
        }
        if (/(^|[/:_-])(claude|opus|sonnet|haiku|fable)/.test(raw) || raw.startsWith('anthropic/')) {
            return 'claude'
        }
        if (raw.includes('deepseek')) return 'deepseek'
        if (/(^|[/:_-])grok/.test(raw) || raw.startsWith('x-ai/')) return 'grok'
        if (raw.includes('kimi') || raw.includes('moonshot')) return 'kimi'
        if (raw.includes('qwen')) return 'qwen'
        if (raw.includes('llama') || raw.startsWith('meta/')) return 'meta'
        if (raw.includes('mistral') || raw.includes('codestral')) return 'mistral'
    }

    const flavor = (agentFlavor ?? '').trim().toLowerCase()
    if (flavor === 'gemini' || flavor === 'agy') return 'gemini'
    if (flavor === 'codex') return 'openai'
    if (flavor === 'claude') return 'claude'
    if (flavor === 'dsh') return 'deepseek'
    if (flavor === 'grok') return 'grok'
    if (flavor === 'kimi') return 'kimi'
    return null
}

export function ModelBrandIcon(props: {
    model?: string | null
    agentFlavor?: string | null
    className?: string
}) {
    const brand = resolveModelBrand(props.model, props.agentFlavor)
    const sizeClass = props.className ?? 'h-4 w-4'

    if (brand) {
        const Logo = BRAND_LOGOS[brand]
        const colorClass = MONO_BRANDS.has(brand) ? 'text-[var(--app-fg)]' : ''
        return (
            <span
                aria-hidden="true"
                data-model-brand={brand}
                className={`inline-flex items-center justify-center leading-none ${colorClass} ${sizeClass}`}
            >
                <Logo size="100%" />
            </span>
        )
    }

    return <AgentFlavorIcon flavor={props.agentFlavor} className={sizeClass} />
}
