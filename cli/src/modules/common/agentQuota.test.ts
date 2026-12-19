import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
    collectAgyUsageFromChild,
    parseAgyUsageJson,
    parseCodexRateLimits,
    probeCodexQuota,
    type CodexDiscoveryStats
} from './agentQuota'

function buildCodexTokenLine(timestampIso: string, rateLimits: Record<string, unknown>): string {
    return JSON.stringify({
        timestamp: timestampIso,
        type: 'event_msg',
        payload: {
            type: 'token_count',
            rate_limits: rateLimits
        }
    })
}

describe('parseAgyUsageJson', () => {
    it('parses agy usage --json groups, buckets, remaining/used percentages, and reset times', () => {
        const raw = JSON.stringify({
            command: {
                name: 'usage',
                data: {
                    description: 'Antigravity quota',
                    groups: [
                        {
                            name: 'Gemini Models',
                            description: 'Gemini 3.x models',
                            buckets: [
                                {
                                    id: 'gemini-weekly',
                                    name: 'Weekly Limit',
                                    window: 'weekly',
                                    remaining_fraction: 0.21,
                                    reset_time: '2026-12-23T08:00:00Z'
                                },
                                {
                                    id: 'gemini-5h',
                                    name: '5-Hour Limit',
                                    window: '5h',
                                    remaining_fraction: 0.97,
                                    reset_time: '2026-12-19T12:30:00Z'
                                }
                            ]
                        },
                        {
                            name: 'Claude and GPT models',
                            buckets: [
                                {
                                    id: '3p-weekly',
                                    name: 'Weekly Limit',
                                    window: 'weekly',
                                    remaining_fraction: 1,
                                    reset_time: '2026-12-25T00:00:00Z'
                                },
                                {
                                    id: '3p-5h',
                                    name: '5-Hour Limit',
                                    window: '5h',
                                    remaining_fraction: 0.5,
                                    reset_time: '2026-12-19T13:00:00Z'
                                }
                            ]
                        }
                    ]
                }
            }
        })

        const result = parseAgyUsageJson(raw)
        expect(result).not.toBeNull()
        expect(result!.success).toBe(true)
        expect(result!.flavor).toBe('agy')
        expect(result!.description).toBe('Antigravity quota')
        expect(result!.groups).toHaveLength(2)

        const geminiGroup = result!.groups![0]
        expect(geminiGroup.name).toBe('Gemini Models')
        expect(geminiGroup.families).toContain('gemini')
        expect(geminiGroup.windows).toHaveLength(2)
        expect(geminiGroup.windows[0]).toMatchObject({
            id: 'gemini-weekly',
            window: 'weekly',
            windowMinutes: 10_080,
            remainingPercent: 21,
            usedPercent: 79,
            resetAt: Date.parse('2026-12-23T08:00:00Z')
        })
        expect(geminiGroup.windows[1]).toMatchObject({
            id: 'gemini-5h',
            window: '5h',
            windowMinutes: 300,
            remainingPercent: 97,
            usedPercent: 3
        })

        const thirdPartyGroup = result!.groups![1]
        expect(thirdPartyGroup.families).toEqual(expect.arrayContaining(['claude', 'openai', 'gpt']))
        expect(thirdPartyGroup.windows[1]).toMatchObject({
            remainingPercent: 50,
            usedPercent: 50
        })
    })

    it('returns null cleanly for malformed output', () => {
        expect(parseAgyUsageJson('not json at all')).toBeNull()
    })
})

describe('collectAgyUsageFromChild', () => {
    it('parses output delivered between exit and close and preserves split UTF-8 chunks', async () => {
        const child = new EventEmitter() as EventEmitter & {
            stdout: EventEmitter
            stderr: EventEmitter
            kill: () => boolean
        }
        child.stdout = new EventEmitter()
        child.stderr = new EventEmitter()
        child.kill = () => true

        const payload = JSON.stringify({
            command: {
                name: 'usage',
                data: {
                    description: '套餐额度',
                    groups: [{
                        name: 'Gemini Models',
                        buckets: [{ id: 'g-5h', name: '5h', window: '5h', remaining_fraction: 0.8 }]
                    }]
                }
            }
        })
        const bytes = Buffer.from(payload, 'utf8')
        // Split right inside a 3-byte Chinese UTF-8 character
        const splitIdx = bytes.indexOf(Buffer.from('套', 'utf8')) + 1

        const promise = collectAgyUsageFromChild(child as never, 5_000)
        child.stdout.emit('data', bytes.subarray(0, splitIdx))
        child.emit('exit', 0)
        child.stdout.emit('data', bytes.subarray(splitIdx))
        child.emit('close', 0)

        const result = await promise
        expect(result.success).toBe(true)
        expect(result.description).toBe('套餐额度')
        expect(result.groups?.[0].windows[0].remainingPercent).toBe(80)
    })
})

describe('parseCodexRateLimits', () => {
    it('parses Codex token_count rate_limits primary/secondary windows and credits', () => {
        const result = parseCodexRateLimits({
            limit_id: 'codex',
            limit_name: 'Codex Plus',
            plan_type: 'plus',
            primary: {
                used_percent: 34.5,
                window_minutes: 300,
                resets_at: 1_766_145_600
            },
            secondary: {
                used_percent: 62,
                window_minutes: 10_080,
                resets_at: 1_766_500_000
            },
            credits: {
                has_credits: true,
                unlimited: false,
                balance: '14.50'
            }
        }, 1_766_130_000_000)

        expect(result).not.toBeNull()
        expect(result!.success).toBe(true)
        expect(result!.planType).toBe('plus')
        expect(result!.credits).toEqual({
            hasCredits: true,
            unlimited: false,
            balance: '14.50'
        })
        expect(result!.groups).toHaveLength(1)
        expect(result!.groups![0].families).toEqual(expect.arrayContaining(['openai', 'gpt', 'codex']))
        expect(result!.groups![0].windows).toHaveLength(2)
        expect(result!.groups![0].windows[0]).toMatchObject({
            window: '5h',
            usedPercent: 34.5,
            remainingPercent: 65.5,
            resetAt: 1_766_145_600_000
        })
        expect(result!.groups![0].windows[1]).toMatchObject({
            window: 'weekly',
            usedPercent: 62,
            remainingPercent: 38,
            resetAt: 1_766_500_000_000
        })
    })

    it('returns null when rate_limits has no windows or credits', () => {
        expect(parseCodexRateLimits({})).toBeNull()
    })
})

describe('probeCodexQuota', () => {
    it('reads only the authoritative CODEX_HOME and ignores other Codex homes', async () => {
        const root = await mkdtemp(join(tmpdir(), 'hapi-codex-home-'))
        try {
            const configuredHome = join(root, 'configured-codex')
            const otherHapiHome = join(root, 'other-hapi')
            await mkdir(join(configuredHome, 'sessions', '2026', '12', '19'), { recursive: true })
            await mkdir(join(otherHapiHome, 'codex-home', 'sessions', '2026', '12', '19'), { recursive: true })

            await writeFile(
                join(configuredHome, 'sessions', '2026', '12', '19', 'rollout-2026-12-19T08-00-00-a.jsonl'),
                buildCodexTokenLine('2026-12-19T08:00:00Z', {
                    primary: { used_percent: 13, window_minutes: 300, resets_at: 1_800_000_000 }
                }) + '\n'
            )
            await writeFile(
                join(otherHapiHome, 'codex-home', 'sessions', '2026', '12', '19', 'rollout-2026-12-19T09-00-00-b.jsonl'),
                buildCodexTokenLine('2026-12-19T09:00:00Z', {
                    primary: { used_percent: 87, window_minutes: 300, resets_at: 1_800_000_000 }
                }) + '\n'
            )

            const result = await probeCodexQuota({
                env: { CODEX_HOME: configuredHome, HAPI_HOME: otherHapiHome }
            })
            expect(result.success).toBe(true)
            expect(result.groups?.[0].windows[0].usedPercent).toBe(13)
        } finally {
            await rm(root, { recursive: true, force: true })
        }
    })

    it('selects the freshest event timestamp across rollouts and merges newer credits without dropping windows', async () => {
        const root = await mkdtemp(join(tmpdir(), 'hapi-codex-fresh-'))
        try {
            const dir = join(root, 'sessions', '2026', '12', '19')
            await mkdir(dir, { recursive: true })

            const olderEventFile = join(dir, 'rollout-2026-12-19T07-00-00-old.jsonl')
            const newerEventFile = join(dir, 'rollout-2026-12-19T08-00-00-new.jsonl')
            const creditsOnlyFile = join(dir, 'rollout-2026-12-19T09-00-00-credits.jsonl')

            await writeFile(
                olderEventFile,
                buildCodexTokenLine('2026-12-19T07:00:00Z', {
                    primary: { used_percent: 100, window_minutes: 300, resets_at: 1_700_000_000 }
                }) + '\n'
            )
            await writeFile(
                newerEventFile,
                buildCodexTokenLine('2026-12-19T08:00:00Z', {
                    primary: { used_percent: 13, window_minutes: 300, resets_at: 1_800_000_000 }
                }) + '\n'
            )
            await writeFile(
                creditsOnlyFile,
                buildCodexTokenLine('2026-12-19T09:00:00Z', {
                    credits: { has_credits: true, unlimited: false, balance: '42.00' },
                    plan_type: 'pro'
                }) + '\n'
            )

            // Give the older-event file the newest filesystem mtime to prove event timestamp wins
            const nowSec = Math.floor(Date.now() / 1000)
            await utimes(newerEventFile, nowSec - 120, nowSec - 120)
            await utimes(creditsOnlyFile, nowSec - 60, nowSec - 60)
            await utimes(olderEventFile, nowSec, nowSec)

            const result = await probeCodexQuota({ env: { CODEX_HOME: root } })
            expect(result.success).toBe(true)
            expect(result.groups?.[0].windows[0].usedPercent).toBe(13)
            expect(result.credits).toEqual({ hasCredits: true, unlimited: false, balance: '42.00' })
            expect(result.planType).toBe('pro')
        } finally {
            await rm(root, { recursive: true, force: true })
        }
    })

    it('keeps filesystem discovery strictly bounded even with large historical archives', async () => {
        const root = await mkdtemp(join(tmpdir(), 'hapi-codex-bounded-'))
        try {
            const newestDir = join(root, 'sessions', '2026', '12', '19')
            await mkdir(newestDir, { recursive: true })
            await writeFile(
                join(newestDir, 'rollout-2026-12-19T09-00-00.jsonl'),
                buildCodexTokenLine('2026-12-19T09:00:00Z', {
                    primary: { used_percent: 25, window_minutes: 300, resets_at: 1_800_000_000 }
                }) + '\n'
            )

            // Create 150 historical files spread across older date folders
            for (let day = 1; day <= 15; day += 1) {
                const oldDir = join(root, 'sessions', '2025', '01', String(day).padStart(2, '0'))
                await mkdir(oldDir, { recursive: true })
                for (let n = 0; n < 10; n += 1) {
                    await writeFile(join(oldDir, `rollout-2025-01-${String(day).padStart(2, '0')}-${n}.jsonl`), '{}\n')
                }
            }

            const stats: CodexDiscoveryStats = { dirVisits: 0, statCalls: 0 }
            const result = await probeCodexQuota({
                env: { CODEX_HOME: root },
                discoveryStats: stats
            })

            expect(result.success).toBe(true)
            expect(result.groups?.[0].windows[0].usedPercent).toBe(25)
            expect(stats.statCalls).toBeLessThanOrEqual(48)
            expect(stats.dirVisits).toBeLessThanOrEqual(32)
        } finally {
            await rm(root, { recursive: true, force: true })
        }
    })
})
