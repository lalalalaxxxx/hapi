import { describe, expect, it } from 'vitest'
import { resolveModelBrand } from '@/components/ModelBrandIcon'
import { resolveEffectiveModelId } from '@/lib/sessionModelLabel'
import { formatQuotaResetCountdown, getEarliestPlanQuotaResetAt, resolvePlanQuota } from './planQuota'
import type { AgentQuotaResponse } from '@/types/api'

const sampleAgyQuota: AgentQuotaResponse = {
    success: true,
    flavor: 'agy',
    updatedAt: 1_766_130_000_000,
    groups: [
        {
            id: 'gemini-models',
            name: 'Gemini Models',
            families: ['gemini'],
            windows: [
                {
                    id: 'gemini-weekly',
                    label: 'Weekly Limit',
                    window: 'weekly',
                    windowMinutes: 10_080,
                    remainingPercent: 21,
                    usedPercent: 79,
                    resetAt: 1_766_476_800_000
                },
                {
                    id: 'gemini-5h',
                    label: '5-Hour Limit',
                    window: '5h',
                    windowMinutes: 300,
                    remainingPercent: 97,
                    usedPercent: 3,
                    resetAt: 1_766_140_800_000
                }
            ]
        },
        {
            id: 'claude-and-gpt',
            name: 'Claude and GPT models',
            families: ['claude', 'openai', 'gpt'],
            windows: [
                {
                    id: '3p-weekly',
                    label: 'Weekly Limit',
                    window: 'weekly',
                    windowMinutes: 10_080,
                    remainingPercent: 85,
                    usedPercent: 15,
                    resetAt: 1_766_563_200_000
                },
                {
                    id: '3p-5h',
                    label: '5-Hour Limit',
                    window: '5h',
                    windowMinutes: 300,
                    remainingPercent: 60,
                    usedPercent: 40,
                    resetAt: 1_766_144_400_000
                }
            ]
        }
    ]
}

describe('resolveModelBrand', () => {
    it('identifies Gemini, OpenAI/GPT, Claude, DeepSeek, Kimi, Qwen, and Grok models', () => {
        expect(resolveModelBrand('gemini-3.1-pro', 'agy')).toBe('gemini')
        expect(resolveModelBrand('gpt-5.4-codex', 'codex')).toBe('openai')
        expect(resolveModelBrand('o3-mini', 'opencode')).toBe('openai')
        expect(resolveModelBrand('claude-opus-4-6', 'agy')).toBe('claude')
        expect(resolveModelBrand('deepseek-r1', 'opencode')).toBe('deepseek')
        expect(resolveModelBrand('kimi-k2', 'kimi')).toBe('kimi')
        expect(resolveModelBrand('qwen3-coder', 'opencode')).toBe('qwen')
        expect(resolveModelBrand('grok-4', 'grok')).toBe('grok')
    })

    it('falls back to agent flavor when model is unset', () => {
        expect(resolveModelBrand(null, 'gemini')).toBe('gemini')
        expect(resolveModelBrand(null, 'codex')).toBe('openai')
        expect(resolveModelBrand(null, 'claude')).toBe('claude')
    })
})

describe('resolvePlanQuota', () => {
    it('matches Gemini model to Gemini Models group and picks the most constrained headline window', () => {
        const resolved = resolvePlanQuota({
            model: 'gemini-3.1-pro',
            agentFlavor: 'agy',
            machineQuota: sampleAgyQuota,
            nowMs: 1_766_130_000_000
        })

        expect(resolved).not.toBeNull()
        expect(resolved!.activeGroup.name).toBe('Gemini Models')
        expect(resolved!.otherGroups).toHaveLength(1)
        expect(resolved!.headlineWindow.id).toBe('gemini-weekly')
        expect(resolved!.usedPercent).toBe(79)
        expect(resolved!.remainingPercent).toBe(21)
        expect(resolved!.nextResetAt).toBe(1_766_476_800_000)
    })

    it('matches GPT model in agy to Claude and GPT models group', () => {
        const resolved = resolvePlanQuota({
            model: 'gpt-5.4',
            agentFlavor: 'agy',
            machineQuota: sampleAgyQuota,
            nowMs: 1_766_130_000_000
        })

        expect(resolved).not.toBeNull()
        expect(resolved!.activeGroup.name).toBe('Claude and GPT models')
        expect(resolved!.headlineWindow.id).toBe('3p-5h')
        expect(resolved!.usedPercent).toBe(40)
        expect(resolved!.remainingPercent).toBe(60)
    })

    it('falls back to active session rateLimit when machine quota is absent', () => {
        const now = 1_766_130_000_000
        const resolved = resolvePlanQuota({
            model: 'claude-sonnet-4-6',
            agentFlavor: 'claude',
            machineQuota: null,
            rateLimit: {
                kind: 'warning',
                limitType: 'five_hour',
                utilization: 0.82,
                endsAt: now + 3_600_000,
                timestamp: now
            },
            nowMs: now
        })

        expect(resolved).not.toBeNull()
        expect(resolved!.source).toBe('rate-limit')
        expect(resolved!.activeGroupNameKey).toBe('session.quota.group.claudePlan')
        expect(resolved!.usedPercent).toBe(82)
        expect(resolved!.remainingPercent).toBe(18)
        expect(resolved!.nextResetAt).toBe(now + 3_600_000)
    })

    it('excludes expired windows so stale 100% windows cannot drive the ring or nextResetAt', () => {
        const now = 1_766_145_000_000
        const quotaWithExpired5h: AgentQuotaResponse = {
            success: true,
            flavor: 'agy',
            groups: [{
                id: 'gemini',
                name: 'Gemini Models',
                families: ['gemini'],
                windows: [
                    {
                        id: 'gemini-5h',
                        label: '5-Hour Limit',
                        window: '5h',
                        windowMinutes: 300,
                        remainingPercent: 0,
                        usedPercent: 100,
                        resetAt: now - 60_000 // expired
                    },
                    {
                        id: 'gemini-weekly',
                        label: 'Weekly Limit',
                        window: 'weekly',
                        windowMinutes: 10_080,
                        remainingPercent: 70,
                        usedPercent: 30,
                        resetAt: now + 86_400_000
                    }
                ]
            }]
        }

        const resolved = resolvePlanQuota({
            model: 'gemini-3.1-pro',
            agentFlavor: 'agy',
            machineQuota: quotaWithExpired5h,
            nowMs: now
        })
        expect(resolved).not.toBeNull()
        expect(resolved!.headlineWindow.id).toBe('gemini-weekly')
        expect(resolved!.usedPercent).toBe(30)
        expect(resolved!.nextResetAt).toBe(now + 86_400_000)
        expect(getEarliestPlanQuotaResetAt({ machineQuota: quotaWithExpired5h, nowMs: now })).toBe(now + 86_400_000)

        // When every machine window is expired, returns null (falls back to context ring)
        expect(resolvePlanQuota({
            model: 'gemini-3.1-pro',
            agentFlavor: 'agy',
            machineQuota: quotaWithExpired5h,
            nowMs: now + 100_000_000
        })).toBeNull()
    })

    it('prefers explicit configured model over stale observedModel on cross-brand switch', () => {
        const effective = resolveEffectiveModelId({
            configuredModel: 'claude-sonnet-4-6',
            observedModel: 'gemini-3.1-pro',
            displayModel: 'Claude Sonnet 4.6'
        })
        expect(effective).toBe('claude-sonnet-4-6')
        expect(resolveModelBrand(effective, 'agy')).toBe('claude')

        const resolved = resolvePlanQuota({
            model: effective,
            agentFlavor: 'agy',
            machineQuota: sampleAgyQuota,
            nowMs: 1_766_130_000_000
        })
        expect(resolved?.activeGroup.name).toBe('Claude and GPT models')
    })

    it('does not fall back to an unrelated model brand group when the active brand group has expired', () => {
        const now = 1_766_200_000_000
        const mixedQuota: AgentQuotaResponse = {
            success: true,
            flavor: 'agy',
            groups: [
                {
                    id: 'gemini',
                    name: 'Gemini Models',
                    families: ['gemini'],
                    windows: [{
                        id: 'g-weekly',
                        label: 'Weekly Limit',
                        window: 'weekly',
                        windowMinutes: 10_080,
                        remainingPercent: 16,
                        usedPercent: 84,
                        resetAt: now + 86_400_000
                    }]
                },
                {
                    id: 'claude-and-gpt',
                    name: 'Claude and GPT models',
                    families: ['claude', 'openai', 'gpt'],
                    windows: [{
                        id: '3p-5h',
                        label: '5-Hour Limit',
                        window: '5h',
                        windowMinutes: 300,
                        remainingPercent: 0,
                        usedPercent: 100,
                        resetAt: now - 10_000 // expired
                    }]
                }
            ]
        }

        // Claude model must NOT display Gemini's 84% usage after its own group expires
        expect(resolvePlanQuota({
            model: 'claude-sonnet-4-6',
            agentFlavor: 'agy',
            machineQuota: mixedQuota,
            nowMs: now
        })).toBeNull()
    })
})

describe('formatQuotaResetCountdown', () => {
    const t = (key: string, params?: Record<string, string | number>) =>
        params ? `${key}:${JSON.stringify(params)}` : key

    it('formats days+hours, hours+minutes, minutes, and past timestamps', () => {
        const now = 1_000_000_000
        expect(formatQuotaResetCountdown(now - 1000, now, t)).toBe('session.quota.resettingSoon')
        expect(formatQuotaResetCountdown(now + 25 * 60_000, now, t)).toBe('session.quota.resetInMinutes:{"minutes":25}')
        expect(formatQuotaResetCountdown(now + (2 * 60 + 15) * 60_000, now, t)).toBe('session.quota.resetInHoursMinutes:{"hours":2,"minutes":15}')
        expect(formatQuotaResetCountdown(now + (26 * 60) * 60_000, now, t)).toBe('session.quota.resetInDaysHours:{"days":1,"hours":2}')
    })
})
