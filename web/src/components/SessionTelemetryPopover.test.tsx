import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { buildSessionTelemetry } from '@/lib/sessionTelemetry'
import { SessionTelemetryPopover } from './SessionTelemetryPopover'

afterEach(() => cleanup())

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'sess-telemetry-1',
        namespace: 'default',
        seq: 1,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_100_000,
        active: true,
        activeAt: 1_700_000_100_000,
        metadata: {
            path: '/repo/hapi',
            host: 'workstation',
            os: 'win32',
            version: '2.0.0',
            flavor: 'claude',
            startingMode: 'remote',
            claudeSessionId: 'claude-id-xyz'
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 0,
        model: 'opus',
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        permissionMode: 'acceptEdits',
        ...overrides
    }
}

describe('SessionTelemetryPopover', () => {
    beforeEach(() => {
        localStorage.clear()
        localStorage.setItem('hapi-lang', 'zh-CN')
    })

    it('opens telemetry details showing model, context, usage breakdown, and dashboard link', async () => {
        const session = makeSession()
        const onRefresh = vi.fn()
        const onOpenUsageDashboard = vi.fn()
        const telemetry = buildSessionTelemetry({
            session,
            messages: [],
            latestUsage: {
                inputTokens: 4_000,
                outputTokens: 1_000,
                cacheCreation: 0,
                cacheRead: 76_000,
                contextSize: 80_000,
                contextWindow: 200_000,
                model: 'claude-opus-4-6',
                timestamp: 1_700_000_100_000
            },
            hubUsage: {
                sessionId: session.id,
                totals: {
                    inputTokens: 150_000,
                    outputTokens: 25_000,
                    cacheReadTokens: 120_000,
                    cacheCreationTokens: 10_000,
                    totalTokens: 175_000,
                    uncachedTokens: 55_000,
                    requests: 9
                },
                byModel: [
                    {
                        key: 'claude-opus-4-6',
                        inputTokens: 150_000,
                        outputTokens: 25_000,
                        cacheReadTokens: 120_000,
                        cacheCreationTokens: 10_000,
                        totalTokens: 175_000,
                        uncachedTokens: 55_000,
                        requests: 9
                    }
                ],
                latestModel: 'claude-opus-4-6',
                updatedAt: 1_700_000_100_000
            }
        })

        render(
            <I18nProvider>
                <SessionTelemetryPopover
                    session={session}
                    telemetry={telemetry}
                    machineLabel="Workstation"
                    onRefresh={onRefresh}
                    onOpenUsageDashboard={onOpenUsageDashboard}
                />
            </I18nProvider>
        )

        fireEvent.click(screen.getByTestId('session-telemetry-trigger'))

        const popover = await screen.findByTestId('session-telemetry-popover')
        expect(onRefresh).toHaveBeenCalledTimes(1)
        expect(popover).toHaveTextContent('Opus')
        expect(popover).toHaveTextContent('claude-opus-4-6')
        expect(popover).toHaveTextContent('40% · 80K / 200K')
        expect(popover).toHaveTextContent('175K')
        expect(popover).toHaveTextContent('80.0%')
        expect(popover).toHaveTextContent('Workstation (win32)')
        expect(popover).toHaveTextContent('sess-telemetry-1')

        fireEvent.click(screen.getByText('查看全局 Token 用量看板'))
        expect(onOpenUsageDashboard).toHaveBeenCalledTimes(1)
    })
})
