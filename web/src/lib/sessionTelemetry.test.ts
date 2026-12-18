import { describe, expect, it } from 'vitest'
import { INCLUSIVE_INPUT_TOKEN_USAGE_MARKER } from '@hapi/protocol/usage'
import type { DecryptedMessage, Session, SessionUsageResponse } from '@/types/api'
import type { NormalizedMessage } from '@/chat/types'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import { reduceChatBlocks } from '@/chat/reducer'
import { buildSessionTelemetry, computeCacheHitRate, formatCompactTokens, formatUsdAmount } from './sessionTelemetry'

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'sess-1',
        namespace: 'default',
        seq: 1,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_100_000,
        active: true,
        activeAt: 1_700_000_100_000,
        metadata: {
            path: '/workspace/hapi',
            host: 'devbox',
            os: 'linux',
            version: '1.2.3',
            flavor: 'claude',
            startingMode: 'remote',
            claudeSessionId: 'claude-native-123',
            worktree: {
                basePath: '/workspace/hapi',
                branch: 'feat/telemetry',
                name: 'telemetry'
            }
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 0,
        model: null,
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        permissionMode: 'default',
        ...overrides
    }
}

function makeRawMessage(id: string, seq: number, content: unknown, createdAt = 1_700_000_010_000 + seq * 1000): DecryptedMessage {
    return {
        id,
        seq,
        localId: null,
        content,
        createdAt
    }
}

describe('sessionTelemetry helpers', () => {
    it('formats token counts and USD amounts cleanly', () => {
        expect(formatCompactTokens(850)).toBe('850')
        expect(formatCompactTokens(4_500)).toBe('4.5K')
        expect(formatCompactTokens(142_000)).toBe('142K')
        expect(formatCompactTokens(2_400_000)).toBe('2.4M')
        expect(formatUsdAmount(0.00005)).toBe('<$0.0001')
        expect(formatUsdAmount(0.0042)).toBe('$0.0042')
        expect(formatUsdAmount(0.352)).toBe('$0.352')
        expect(formatUsdAmount(1.5)).toBe('$1.50')
        expect(computeCacheHitRate(80, 100)).toBe(80)
        expect(computeCacheHitRate(0, 100)).toBeNull()
    })

    it('falls back to observed model, prefers Hub usage, parses real Claude rate limit text, and hides expired limits', () => {
        const nowMs = 1_700_000_100_000
        const futureEndsAtSec = Math.floor((nowMs + 3_600_000) / 1000)
        const session = makeSession({
            model: null,
            todos: [
                { id: '1', content: 'A', status: 'completed', priority: 'medium' },
                { id: '2', content: 'B', status: 'in_progress', priority: 'medium' }
            ]
        })
        const messages: NormalizedMessage[] = [
            {
                id: 'u1',
                localId: null,
                createdAt: 1_700_000_010_000,
                isSidechain: false,
                role: 'user',
                content: { type: 'text', text: 'hello' }
            },
            {
                id: 'a1',
                localId: null,
                createdAt: 1_700_000_020_000,
                isSidechain: false,
                role: 'agent',
                model: 'claude-opus-4-6',
                content: [
                    {
                        type: 'tool-call',
                        id: 'tc-1',
                        name: 'Bash',
                        input: {},
                        description: null,
                        uuid: 'u-1',
                        parentUUID: null
                    },
                    {
                        type: 'text',
                        text: `Claude AI usage limit warning|${futureEndsAtSec}|85|five_hour`,
                        uuid: 'u-2',
                        parentUUID: null
                    }
                ]
            },
            {
                id: 'e1',
                localId: null,
                createdAt: 1_700_000_030_000,
                isSidechain: false,
                role: 'event',
                content: {
                    type: 'turn-summary',
                    summary: {
                        modelUsage: {},
                        totalCostUsd: 0.425,
                        durationMs: 12_500
                    }
                }
            },
            {
                id: 'e2',
                localId: null,
                createdAt: 1_700_000_040_000,
                isSidechain: false,
                role: 'event',
                content: {
                    type: 'microcompact',
                    trigger: 'auto',
                    preTokens: 120_000,
                    tokensSaved: 35_000
                }
            }
        ]
        const hubUsage: SessionUsageResponse = {
            sessionId: session.id,
            totals: {
                inputTokens: 100_000,
                outputTokens: 20_000,
                cacheReadTokens: 80_000,
                cacheCreationTokens: 5_000,
                totalTokens: 120_000,
                uncachedTokens: 40_000,
                requests: 6
            },
            byModel: [
                {
                    key: 'claude-opus-4-6',
                    inputTokens: 90_000,
                    outputTokens: 18_000,
                    cacheReadTokens: 72_000,
                    cacheCreationTokens: 4_000,
                    totalTokens: 108_000,
                    uncachedTokens: 36_000,
                    requests: 5
                },
                {
                    key: 'claude-haiku-4-5',
                    inputTokens: 10_000,
                    outputTokens: 2_000,
                    cacheReadTokens: 8_000,
                    cacheCreationTokens: 1_000,
                    totalTokens: 12_000,
                    uncachedTokens: 4_000,
                    requests: 1
                }
            ],
            latestModel: 'claude-opus-4-6',
            updatedAt: nowMs
        }

        const telemetry = buildSessionTelemetry({
            session,
            messages,
            latestUsage: {
                inputTokens: 5_000,
                outputTokens: 1_200,
                cacheCreation: 1_000,
                cacheRead: 74_000,
                contextSize: 80_000,
                contextWindow: 200_000,
                model: 'claude-opus-4-6',
                timestamp: 1_700_000_020_000
            },
            hubUsage,
            nowMs
        })

        expect(telemetry.displayModel).toBe('claude-opus-4-6')
        expect(telemetry.observedModel).toBe('claude-opus-4-6')
        expect(telemetry.cliVersion).toBe('1.2.3')
        expect(telemetry.nativeSessionId).toBe('claude-native-123')
        expect(telemetry.worktreeBranch).toBe('feat/telemetry')
        expect(telemetry.usage).toMatchObject({
            source: 'hub',
            totalTokens: 120_000,
            uncachedTokens: 40_000,
            cacheHitRate: 80,
            requests: 6,
            totalCostUsd: 0.425,
            totalDurationMs: 12_500,
            compactCount: 1,
            tokensSavedByCompact: 35_000,
            isPartialWindow: false,
            economicsPartial: false
        })
        expect(telemetry.rateLimit).toMatchObject({
            kind: 'warning',
            limitType: 'five_hour',
            utilization: 0.85,
            endsAt: futureEndsAtSec * 1000
        })

        // After reset time passes, rateLimit is cleared automatically
        const expired = buildSessionTelemetry({
            session,
            messages,
            latestUsage: null,
            hubUsage,
            nowMs: futureEndsAtSec * 1000 + 1
        })
        expect(expired.rateLimit).toBeNull()
    })

    it('matches Hub Codex cumulative dedupe, reset, and runtime model extraction on legacy Hub fallback', () => {
        const session = makeSession({
            model: null,
            metadata: { path: '/workspace/hapi', host: 'devbox', flavor: 'codex' }
        })
        const rawMessages: DecryptedMessage[] = [
            // First snapshot
            makeRawMessage('m1', 1, {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'token_count',
                        flavor: 'codex',
                        model: 'gpt-5.4',
                        thread_id: 'th-1',
                        turn_id: 'turn-1',
                        scope_role: 'parent',
                        ...INCLUSIVE_INPUT_TOKEN_USAGE_MARKER,
                        info: {
                            total: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 60 },
                            last: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 60 },
                            modelContextWindow: 258_400
                        }
                    }
                }
            }),
            // Duplicate of turn-1 snapshot (must not double-count)
            makeRawMessage('m2', 2, {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'token_count',
                        flavor: 'codex',
                        model: 'gpt-5.4',
                        thread_id: 'th-1',
                        turn_id: 'turn-1',
                        scope_role: 'parent',
                        ...INCLUSIVE_INPUT_TOKEN_USAGE_MARKER,
                        info: {
                            total: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 60 },
                            last: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 60 },
                            modelContextWindow: 258_400
                        }
                    }
                }
            }),
            // Turn-2 total-only cumulative increment (+30 in, +5 out, +20 cache)
            makeRawMessage('m3', 3, {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'token_count',
                        flavor: 'codex',
                        model: 'gpt-5.4',
                        thread_id: 'th-1',
                        turn_id: 'turn-2',
                        scope_role: 'parent',
                        ...INCLUSIVE_INPUT_TOKEN_USAGE_MARKER,
                        info: {
                            total: { inputTokens: 130, outputTokens: 25, cachedInputTokens: 80 },
                            modelContextWindow: 258_400
                        }
                    }
                }
            })
        ]
        const normalized = rawMessages
            .map((m) => normalizeDecryptedMessage(m))
            .filter((m): m is NormalizedMessage => m !== null)
        const reduced = reduceChatBlocks(normalized, null)

        expect(reduced.latestUsage?.model).toBe('gpt-5.4')

        const telemetry = buildSessionTelemetry({
            session,
            messages: normalized,
            rawMessages,
            latestUsage: reduced.latestUsage,
            hubUsage: null,
            hasMoreMessages: false
        })

        expect(telemetry.displayModel).toBe('gpt-5.4')
        expect(telemetry.observedModel).toBe('gpt-5.4')
        expect(telemetry.usage).toMatchObject({
            source: 'messages',
            inputTokens: 130,
            outputTokens: 25,
            cacheReadTokens: 80,
            totalTokens: 155,
            uncachedTokens: 75,
            requests: 2,
            isPartialWindow: false
        })
        expect(telemetry.usage?.byModel[0]?.modelId).toBe('gpt-5.4')
    })

    it('honors Pi/ACP inclusive cache semantics even when contextTokens differs from inputTokens, and counts mixed Claude turns', () => {
        const piSession = makeSession({
            model: 'anthropic/claude-sonnet-4-6',
            metadata: { path: '/workspace/hapi', host: 'devbox', flavor: 'pi' }
        })
        const piRaw: DecryptedMessage[] = [
            makeRawMessage('p1', 1, {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'token_count',
                        model: 'anthropic/claude-sonnet-4-6',
                        ...INCLUSIVE_INPUT_TOKEN_USAGE_MARKER,
                        info: {
                            total: {
                                inputTokens: 10_000,
                                outputTokens: 1_000,
                                cachedInputTokens: 8_000
                            },
                            contextTokens: 45_000,
                            modelContextWindow: 200_000
                        }
                    }
                }
            })
        ]
        const piTelemetry = buildSessionTelemetry({
            session: piSession,
            messages: [],
            rawMessages: piRaw,
            latestUsage: null,
            hubUsage: null
        })
        // Input already includes cachedInputTokens (10_000), must NOT become 18_000
        expect(piTelemetry.usage).toMatchObject({
            inputTokens: 10_000,
            outputTokens: 1_000,
            cacheReadTokens: 8_000,
            totalTokens: 11_000,
            uncachedTokens: 3_000,
            requests: 1
        })

        // Claude completed turn (with turn-summary) + in-progress turn without turn-summary
        const claudeSession = makeSession({ model: 'opus' })
        const claudeRaw: DecryptedMessage[] = [
            makeRawMessage('c1', 1, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            id: 'claude-msg-1',
                            model: 'claude-opus-4-6',
                            usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 900 }
                        }
                    }
                }
            }),
            makeRawMessage('c2', 2, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'system',
                        subtype: 'turn_duration',
                        resultSummary: {
                            modelUsage: {
                                'claude-opus-4-6': { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 900 }
                            },
                            total_cost_usd: 0.12,
                            duration_ms: 4_000
                        }
                    }
                }
            }),
            makeRawMessage('c3', 3, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            id: 'claude-msg-2',
                            model: 'claude-opus-4-6',
                            usage: { input_tokens: 200, output_tokens: 80, cache_read_input_tokens: 1_000 }
                        }
                    }
                }
            })
        ]
        const claudeNormalized = claudeRaw
            .map((m) => normalizeDecryptedMessage(m))
            .filter((m): m is NormalizedMessage => m !== null)
        const claudeTelemetry = buildSessionTelemetry({
            session: claudeSession,
            messages: claudeNormalized,
            rawMessages: claudeRaw,
            latestUsage: null,
            hubUsage: null,
            hasMoreMessages: true
        })

        expect(claudeTelemetry.usage).toMatchObject({
            inputTokens: 2_200,
            outputTokens: 130,
            cacheReadTokens: 1_900,
            totalTokens: 2_330,
            uncachedTokens: 430,
            requests: 2,
            totalCostUsd: 0.12,
            isPartialWindow: true,
            economicsPartial: true
        })
    })
})
