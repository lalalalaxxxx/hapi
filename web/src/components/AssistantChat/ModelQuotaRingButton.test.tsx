import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { ModelQuotaRingButton } from './ModelQuotaRingButton'
import { resolvePlanQuota } from '@/lib/planQuota'
import type { Session } from '@/types/api'
import type { SessionTelemetry } from '@/lib/sessionTelemetry'

const baseSession: Session = {
    id: 'session-ring-1',
    namespace: 'default',
    seq: 1,
    createdAt: 1_766_100_000_000,
    updatedAt: 1_766_130_000_000,
    active: true,
    activeAt: 1_766_130_000_000,
    metadata: {
        path: '/repo',
        host: 'devbox',
        flavor: 'agy'
    },
    metadataVersion: 1,
    agentState: null,
    agentStateVersion: 1,
    thinking: false,
    thinkingAt: 0,
    todos: [],
    permissionMode: 'default',
    model: 'gemini-3.1-pro',
    modelReasoningEffort: null,
    effort: null,
    serviceTier: null
}

const baseTelemetry: SessionTelemetry = {
    agentFlavor: 'agy',
    cliVersion: '1.0.0',
    displayModel: 'Gemini 3.1 Pro',
    configuredModel: 'gemini-3.1-pro',
    observedModel: 'gemini-3.1-pro',
    provider: null,
    reasoningEffort: null,
    serviceTier: null,
    isFastMode: false,
    permissionMode: 'default',
    collaborationMode: null,
    copilotAgentMode: null,
    startingMode: 'remote',
    lifecycleState: 'running',
    controlledByUser: false,
    nativeSessionId: null,
    worktreeBranch: null,
    context: {
        usedTokens: 50_000,
        maxTokens: 200_000,
        remainingTokens: 150_000,
        usedPercentage: 25,
        remainingPercentage: 75,
        cacheReadTokens: 20_000,
        cacheCreationTokens: 0,
        cacheHitRate: 40,
        outputTokens: 5_000,
        inputTokens: 25_000
    },
    usage: null,
    rateLimit: null,
    messageCount: 4,
    userMessageCount: 2,
    assistantMessageCount: 2,
    toolCallCount: 1,
    todoCompleted: 0,
    todoTotal: 0
}

describe('ModelQuotaRingButton', () => {
    beforeEach(() => {
        localStorage.clear()
        localStorage.setItem('hapi-lang', 'zh-CN')
    })

    it('renders Gemini brand icon with circular plan quota ring and opens quota details popover on click', () => {
        const now = Date.now()
        const planQuota = resolvePlanQuota({
            model: 'gemini-3.1-pro',
            agentFlavor: 'agy',
            machineQuota: {
                success: true,
                flavor: 'agy',
                groups: [
                    {
                        id: 'gemini',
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
                                resetAt: now + 26 * 3_600_000
                            }
                        ]
                    }
                ]
            },
            nowMs: now
        })

        render(
            <I18nProvider>
                <ModelQuotaRingButton
                    session={baseSession}
                    telemetry={baseTelemetry}
                    planQuota={planQuota}
                />
            </I18nProvider>
        )

        const trigger = screen.getByTestId('composer-model-quota-ring')
        expect(trigger).toHaveAttribute('data-ring-source', 'quota')
        expect(trigger).toHaveAttribute('data-ring-percent', '79')
        expect(trigger.querySelector('[data-model-brand]')).toHaveAttribute('data-model-brand', 'gemini')
        expect(screen.getByTestId('composer-model-quota-arc')).toBeInTheDocument()

        fireEvent.click(trigger)
        expect(screen.getByTestId('session-plan-quota-section')).toBeInTheDocument()
        expect(screen.getByText('套餐额度与重置')).toBeInTheDocument()
        expect(screen.getByText('剩余 21%')).toBeInTheDocument()
        expect(screen.getByText('已用 79%')).toBeInTheDocument()
        expect(screen.getByText('下次重置')).toBeInTheDocument()
    })

    it('renders OpenAI brand icon for GPT models and falls back to context ring when plan quota is absent', () => {
        render(
            <I18nProvider>
                <ModelQuotaRingButton
                    session={{
                        ...baseSession,
                        model: 'gpt-5.4',
                        metadata: {
                            path: '/repo',
                            host: 'devbox',
                            flavor: 'codex'
                        }
                    }}
                    telemetry={{
                        ...baseTelemetry,
                        configuredModel: 'gpt-5.4',
                        displayModel: 'gpt-5.4',
                        observedModel: 'gpt-5.4',
                        agentFlavor: 'codex'
                    }}
                    planQuota={null}
                />
            </I18nProvider>
        )

        const trigger = screen.getByTestId('composer-model-quota-ring')
        expect(trigger).toHaveAttribute('data-ring-source', 'context')
        expect(trigger).toHaveAttribute('data-ring-percent', '25')
        expect(trigger.querySelector('[data-model-brand]')).toHaveAttribute('data-model-brand', 'openai')
    })

    it('uses explicit configuredModel over stale observedModel on cross-brand switch and localizes fallback group names', () => {
        const now = Date.now()
        const planQuota = resolvePlanQuota({
            model: 'claude-sonnet-4-6',
            agentFlavor: 'claude',
            machineQuota: null,
            rateLimit: {
                kind: 'warning',
                limitType: 'five_hour',
                utilization: 0.75,
                endsAt: now + 3_600_000,
                timestamp: now
            },
            nowMs: now
        })

        render(
            <I18nProvider>
                <ModelQuotaRingButton
                    session={{ ...baseSession, model: 'claude-sonnet-4-6' }}
                    telemetry={{
                        ...baseTelemetry,
                        configuredModel: 'claude-sonnet-4-6',
                        observedModel: 'gemini-3.1-pro',
                        displayModel: 'Claude Sonnet 4.6',
                        agentFlavor: 'agy'
                    }}
                    planQuota={planQuota}
                />
            </I18nProvider>
        )

        const trigger = screen.getByTestId('composer-model-quota-ring')
        expect(trigger.querySelector('[data-model-brand]')).toHaveAttribute('data-model-brand', 'claude')

        fireEvent.click(trigger)
        expect(screen.getByText('Claude 套餐')).toBeInTheDocument()
    })

    it('localizes unnamed Antigravity quota group and window labels', () => {
        const now = Date.now()
        const planQuota = resolvePlanQuota({
            model: 'gemini-3.1-pro',
            agentFlavor: 'agy',
            machineQuota: {
                success: true,
                flavor: 'agy',
                groups: [{
                    id: 'agy-group-0',
                    name: '',
                    windows: [{
                        id: 'group-1:0',
                        label: '',
                        window: null,
                        windowMinutes: null,
                        remainingPercent: 55,
                        usedPercent: 45,
                        resetAt: now + 3_600_000
                    }]
                }]
            },
            nowMs: now
        })

        render(
            <I18nProvider>
                <ModelQuotaRingButton
                    session={baseSession}
                    telemetry={baseTelemetry}
                    planQuota={planQuota}
                />
            </I18nProvider>
        )

        fireEvent.click(screen.getByTestId('composer-model-quota-ring'))
        expect(screen.getAllByText('套餐限额').length).toBeGreaterThanOrEqual(2)
    })
})
