import { spawn, type ChildProcess } from 'node:child_process'
import { open, readdir, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type {
    AgentQuotaCredits,
    AgentQuotaGroup,
    AgentQuotaResponse,
    AgentQuotaWindow
} from '@hapi/protocol/apiTypes'
import { getAgentLaunchCommand } from '@/agent/agentLaunchCommand'
import { resolveCodexHome } from '@/codex/utils/codexHome'

export type GetAgentQuotaRequest = {
    flavor?: string
    refresh?: boolean
}

const QUOTA_CACHE_TTL_MS = 60_000
const AGY_USAGE_TIMEOUT_MS = 15_000
const AGY_MAX_OUTPUT_BYTES = 256 * 1024
const CODEX_TAIL_BYTES = 128 * 1024
const CODEX_MAX_FILES_TO_SCAN = 12
const CODEX_MAX_DIR_VISITS = 32
const CODEX_MAX_STAT_BUDGET = 48

type CacheEntry = {
    expiresAt: number
    response: AgentQuotaResponse
}

const quotaCache = new Map<string, CacheEntry>()
const inFlightByFlavor = new Map<string, Promise<AgentQuotaResponse>>()

function clampPercent(value: number): number {
    if (!Number.isFinite(value)) return 0
    return Math.min(100, Math.max(0, Math.round(value * 10) / 10))
}

function normalizeEpochMs(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return value < 1_000_000_000_000 ? Math.round(value * 1000) : Math.round(value)
    }
    if (typeof value === 'string' && value.trim()) {
        const parsed = Date.parse(value.trim())
        return Number.isFinite(parsed) && parsed > 0 ? parsed : null
    }
    return null
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null
}

function inferFamiliesForAgyGroup(name: string, description: string | null): string[] {
    const combined = `${name} ${description ?? ''}`.toLowerCase()
    const families = new Set<string>()
    if (combined.includes('gemini') || combined.includes('orchestrator')) {
        families.add('gemini')
        families.add('agy')
    }
    if (combined.includes('claude')) {
        families.add('claude')
    }
    if (combined.includes('gpt') || combined.includes('openai') || combined.includes('codex')) {
        families.add('openai')
        families.add('gpt')
    }
    return Array.from(families)
}

export function parseAgyUsageJson(output: string): AgentQuotaResponse | null {
    for (const line of output.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('{')) continue
        let parsed: unknown
        try {
            parsed = JSON.parse(trimmed)
        } catch {
            continue
        }
        const root = asRecord(parsed)
        const command = asRecord(root?.command)
        const data = asRecord(command?.data)
        const rawGroups = Array.isArray(data?.groups) ? data.groups : null
        if (!rawGroups) continue

        const groups: AgentQuotaGroup[] = []
        for (let idx = 0; idx < rawGroups.length; idx += 1) {
            const groupObj = asRecord(rawGroups[idx])
            if (!groupObj) continue
            const name = typeof groupObj.name === 'string' && groupObj.name.trim()
                ? groupObj.name.trim()
                : ''
            const description = typeof groupObj.description === 'string' && groupObj.description.trim()
                ? groupObj.description.trim()
                : null
            const rawBuckets = Array.isArray(groupObj.buckets) ? groupObj.buckets : []
            const windows: AgentQuotaWindow[] = []
            for (const rawBucket of rawBuckets) {
                const bucket = asRecord(rawBucket)
                if (!bucket) continue
                const fraction = typeof bucket.remaining_fraction === 'number' && Number.isFinite(bucket.remaining_fraction)
                    ? bucket.remaining_fraction
                    : null
                if (fraction === null) continue
                const remainingPercent = clampPercent(fraction * 100)
                const usedPercent = clampPercent(100 - remainingPercent)
                const windowKind = typeof bucket.window === 'string' && bucket.window.trim()
                    ? bucket.window.trim().toLowerCase()
                    : null
                const windowMinutes = windowKind === '5h'
                    ? 300
                    : windowKind === 'weekly'
                        ? 10_080
                        : windowKind === 'daily'
                            ? 1_440
                            : null
                windows.push({
                    id: typeof bucket.id === 'string' && bucket.id.trim() ? bucket.id.trim() : `${name || `group-${idx + 1}`}:${windows.length}`,
                    label: typeof bucket.name === 'string' && bucket.name.trim() ? bucket.name.trim() : '',
                    window: windowKind,
                    windowMinutes,
                    remainingPercent,
                    usedPercent,
                    resetAt: normalizeEpochMs(bucket.reset_time ?? bucket.resetTime),
                    description: typeof bucket.description === 'string' && bucket.description.trim()
                        ? bucket.description.trim()
                        : null
                })
            }
            if (windows.length > 0) {
                groups.push({
                    id: `agy-group-${idx}`,
                    name,
                    description,
                    families: inferFamiliesForAgyGroup(name, description),
                    windows
                })
            }
        }

        if (groups.length > 0) {
            return {
                success: true,
                flavor: 'agy',
                description: typeof data?.description === 'string' && data.description.trim()
                    ? data.description.trim()
                    : null,
                groups,
                updatedAt: Date.now()
            }
        }
    }
    return null
}

function buildAgyProbeEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, GEMINI_FORCE_FILE_STORAGE: 'true' }
    for (const key of Object.keys(env)) {
        if (key.startsWith('SSH_')) delete env[key]
    }
    return env
}

export function collectAgyUsageFromChild(
    child: Pick<ChildProcess, 'stdout' | 'stderr' | 'on' | 'kill'>,
    timeoutMs: number = AGY_USAGE_TIMEOUT_MS
): Promise<AgentQuotaResponse> {
    return new Promise((resolvePromise) => {
        const stdoutDecoder = new StringDecoder('utf8')
        const stderrDecoder = new StringDecoder('utf8')
        let stdout = ''
        let stderr = ''
        let stdoutBytes = 0
        let stderrBytes = 0
        let settled = false

        const settle = (response: AgentQuotaResponse) => {
            if (settled) return
            settled = true
            clearTimeout(timeout)
            resolvePromise(response)
        }

        const timeout = setTimeout(() => {
            if (settled) return
            try {
                child.kill('SIGTERM')
            } catch {
                // Ignore kill errors if already exited
            }
            settle({
                success: false,
                flavor: 'agy',
                error: 'Timed out querying Antigravity usage quota'
            })
        }, timeoutMs)

        child.stdout?.on('data', (chunk: Buffer | string) => {
            if (settled || stdoutBytes >= AGY_MAX_OUTPUT_BYTES) return
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            const remaining = AGY_MAX_OUTPUT_BYTES - stdoutBytes
            const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf
            stdoutBytes += slice.length
            stdout += stdoutDecoder.write(slice)
        })

        child.stderr?.on('data', (chunk: Buffer | string) => {
            if (settled || stderrBytes >= AGY_MAX_OUTPUT_BYTES) return
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            const remaining = AGY_MAX_OUTPUT_BYTES - stderrBytes
            const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf
            stderrBytes += slice.length
            stderr += stderrDecoder.write(slice)
        })

        child.on('error', (error: Error) => {
            settle({
                success: false,
                flavor: 'agy',
                error: error.message || 'Antigravity CLI unavailable'
            })
        })

        // Parse on 'close' (not 'exit') so trailing stdout/stderr chunks finish flushing.
        child.on('close', () => {
            if (settled) return
            stdout += stdoutDecoder.end()
            stderr += stderrDecoder.end()
            const parsed = parseAgyUsageJson(stdout) ?? parseAgyUsageJson(stdout + '\n' + stderr)
            if (parsed) {
                settle(parsed)
                return
            }
            settle({
                success: false,
                flavor: 'agy',
                error: 'Unable to parse Antigravity quota output'
            })
        })
    })
}

function probeAgyUsage(): Promise<AgentQuotaResponse> {
    const child = spawn(getAgentLaunchCommand('agy'), ['usage', '--json'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildAgyProbeEnv(),
        windowsHide: process.platform === 'win32',
    })
    return collectAgyUsageFromChild(child, AGY_USAGE_TIMEOUT_MS)
}

function classifyWindowMinutes(windowMinutes: number | null): { window: string | null; label: string } {
    if (windowMinutes === null || !Number.isFinite(windowMinutes) || windowMinutes <= 0) {
        return { window: null, label: 'Plan Limit' }
    }
    if (windowMinutes === 300) return { window: '5h', label: '5-Hour Limit' }
    if (windowMinutes === 10_080) return { window: 'weekly', label: 'Weekly Limit' }
    if (windowMinutes === 1_440) return { window: 'daily', label: 'Daily Limit' }
    if (windowMinutes % 1_440 === 0) {
        const days = windowMinutes / 1_440
        return { window: `${days}d`, label: `${days}-Day Limit` }
    }
    if (windowMinutes % 60 === 0) {
        const hours = windowMinutes / 60
        return { window: `${hours}h`, label: `${hours}-Hour Limit` }
    }
    return { window: `${windowMinutes}m`, label: `${windowMinutes}-Min Limit` }
}

function parseCodexWindow(id: string, raw: unknown): AgentQuotaWindow | null {
    const obj = asRecord(raw)
    if (!obj) return null
    const rawUsed = typeof obj.used_percent === 'number'
        ? obj.used_percent
        : typeof obj.usedPercent === 'number'
            ? obj.usedPercent
            : null
    if (rawUsed === null || !Number.isFinite(rawUsed)) return null
    const usedPercent = clampPercent(rawUsed)
    const remainingPercent = clampPercent(100 - usedPercent)
    const windowMinutes = typeof obj.window_minutes === 'number' && Number.isFinite(obj.window_minutes) && obj.window_minutes > 0
        ? obj.window_minutes
        : typeof obj.windowMinutes === 'number' && Number.isFinite(obj.windowMinutes) && obj.windowMinutes > 0
            ? obj.windowMinutes
            : null
    const classified = classifyWindowMinutes(windowMinutes)
    return {
        id,
        label: classified.label,
        window: classified.window,
        windowMinutes,
        remainingPercent,
        usedPercent,
        resetAt: normalizeEpochMs(obj.resets_at ?? obj.resetsAt),
        description: null
    }
}

export function parseCodexRateLimits(rateLimits: unknown, timestampMs?: number): AgentQuotaResponse | null {
    const rl = asRecord(rateLimits)
    if (!rl) return null

    const windows: AgentQuotaWindow[] = []
    const primary = parseCodexWindow('codex-primary', rl.primary)
    if (primary) windows.push(primary)
    const secondary = parseCodexWindow('codex-secondary', rl.secondary)
    if (secondary) windows.push(secondary)

    const rawCredits = asRecord(rl.credits)
    const credits: AgentQuotaCredits | null = rawCredits
        ? {
            hasCredits: Boolean(rawCredits.has_credits ?? rawCredits.hasCredits),
            unlimited: Boolean(rawCredits.unlimited),
            balance: typeof rawCredits.balance === 'string'
                ? rawCredits.balance
                : typeof rawCredits.balance === 'number' && Number.isFinite(rawCredits.balance)
                    ? String(rawCredits.balance)
                    : null
        }
        : null

    if (windows.length === 0 && !credits) return null

    const limitName = typeof rl.limit_name === 'string' && rl.limit_name.trim()
        ? rl.limit_name.trim()
        : typeof rl.limit_id === 'string' && rl.limit_id.trim()
            ? rl.limit_id.trim().toUpperCase() === 'CODEX' ? 'Codex / GPT' : rl.limit_id.trim()
            : 'Codex / GPT'
    const planType = typeof rl.plan_type === 'string' && rl.plan_type.trim()
        ? rl.plan_type.trim()
        : typeof rl.planType === 'string' && rl.planType.trim()
            ? rl.planType.trim()
            : null

    return {
        success: true,
        flavor: 'codex',
        planType,
        groups: windows.length > 0
            ? [{
                id: 'codex-plan',
                name: limitName,
                families: ['openai', 'gpt', 'codex'],
                windows
            }]
            : [],
        credits,
        updatedAt: timestampMs ?? Date.now()
    }
}

export type CodexDiscoveryStats = {
    dirVisits: number
    statCalls: number
}

/**
 * Bounded async discovery for Codex rollout JSONL files.
 * Codex writes sessions under `sessions/YYYY/MM/DD/rollout-<iso>-<id>.jsonl`, so
 * sorting directories and filenames descending finds the newest rollouts first
 * without recursively stat-ing the entire history.
 */
async function collectRecentJsonlFilesBounded(
    rootDir: string,
    limit: number,
    statsOut?: CodexDiscoveryStats
): Promise<Array<{ path: string; mtimeMs: number }>> {
    const found: Array<{ path: string; mtimeMs: number }> = []
    let dirVisits = 0
    let statCalls = 0

    const visit = async (dir: string): Promise<void> => {
        if (dirVisits >= CODEX_MAX_DIR_VISITS || statCalls >= CODEX_MAX_STAT_BUDGET) {
            return
        }
        dirVisits += 1
        let entries
        try {
            entries = await readdir(dir, { withFileTypes: true })
        } catch {
            return
        }

        const subdirs: string[] = []
        const files: string[] = []
        for (const entry of entries) {
            if (entry.isDirectory()) {
                subdirs.push(entry.name)
            } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
                files.push(entry.name)
            }
        }

        // Lexicographically newest names first (matches YYYY/MM/DD and ISO rollout timestamps)
        files.sort((a, b) => b.localeCompare(a))
        subdirs.sort((a, b) => b.localeCompare(a))

        const fileBudgetInDir = Math.min(files.length, Math.max(limit * 2, 16))
        for (let i = 0; i < fileBudgetInDir; i += 1) {
            if (statCalls >= CODEX_MAX_STAT_BUDGET) break
            const fullPath = join(dir, files[i])
            statCalls += 1
            try {
                const fileStat = await stat(fullPath)
                found.push({ path: fullPath, mtimeMs: fileStat.mtimeMs })
            } catch {
                // Ignore unreadable files
            }
        }

        for (const sub of subdirs) {
            if (dirVisits >= CODEX_MAX_DIR_VISITS || statCalls >= CODEX_MAX_STAT_BUDGET) break
            // Once we already have enough recent files from newer date directories,
            // stop descending into older historical trees.
            if (found.length >= limit * 2) break
            await visit(join(dir, sub))
        }
    }

    await visit(rootDir)
    if (statsOut) {
        statsOut.dirVisits = dirVisits
        statsOut.statCalls = statCalls
    }
    // Combine the most recently modified files with the newest date-path files
    // so both resumed older rollouts and newly created rollouts are always covered.
    const byMtime = [...found].sort((a, b) => b.mtimeMs - a.mtimeMs)
    const selected = new Map<string, { path: string; mtimeMs: number }>()
    const half = Math.ceil(limit / 2)
    for (const item of byMtime.slice(0, half)) {
        selected.set(item.path, item)
    }
    for (const item of found) {
        if (selected.size >= limit) break
        selected.set(item.path, item)
    }
    for (const item of byMtime) {
        if (selected.size >= limit) break
        selected.set(item.path, item)
    }
    return Array.from(selected.values()).sort((a, b) => b.mtimeMs - a.mtimeMs)
}

async function readTailUtf8(filePath: string, maxBytes: number): Promise<string> {
    const handle = await open(filePath, 'r')
    try {
        const fileStat = await handle.stat()
        const start = Math.max(0, fileStat.size - maxBytes)
        const length = fileStat.size - start
        if (length <= 0) return ''
        const buffer = Buffer.allocUnsafe(length)
        const { bytesRead } = await handle.read(buffer, 0, length, start)
        return buffer.toString('utf8', 0, bytesRead)
    } finally {
        await handle.close()
    }
}

export async function probeCodexQuota(options?: {
    env?: NodeJS.ProcessEnv
    discoveryStats?: CodexDiscoveryStats
}): Promise<AgentQuotaResponse> {
    // Use resolveCodexHome as the single authoritative Codex root so we never
    // merge sessions or leak plan/credits across different accounts.
    const codexHome = resolve(resolveCodexHome(options?.env))
    const sessionsDir = join(codexHome, 'sessions')

    const recentFiles = await collectRecentJsonlFilesBounded(
        sessionsDir,
        CODEX_MAX_FILES_TO_SCAN,
        options?.discoveryStats
    )

    let bestWindowed: { timestamp: number; response: AgentQuotaResponse } | null = null
    let bestCreditsOnly: { timestamp: number; response: AgentQuotaResponse } | null = null

    for (const file of recentFiles) {
        let tail: string
        try {
            tail = await readTailUtf8(file.path, CODEX_TAIL_BYTES)
        } catch {
            continue
        }
        const lines = tail.split('\n')
        let foundWindowedInFile = false
        for (let i = lines.length - 1; i >= 0; i -= 1) {
            const line = lines[i].trim()
            if (!line || !line.includes('"token_count"') || !line.includes('"rate_limits"')) continue
            try {
                const record = JSON.parse(line) as Record<string, unknown>
                const payload = asRecord(record.payload)
                if (payload?.type !== 'token_count' || !payload.rate_limits) continue
                const ts = normalizeEpochMs(record.timestamp) ?? Math.round(file.mtimeMs)
                const parsed = parseCodexRateLimits(payload.rate_limits, ts)
                if (!parsed) continue
                const hasWindows = (parsed.groups ?? []).some((group) => group.windows.length > 0)
                if (hasWindows) {
                    if (!bestWindowed || ts > bestWindowed.timestamp) {
                        bestWindowed = { timestamp: ts, response: parsed }
                    }
                    foundWindowedInFile = true
                    break
                } else if (parsed.credits) {
                    if (!bestCreditsOnly || ts > bestCreditsOnly.timestamp) {
                        bestCreditsOnly = { timestamp: ts, response: parsed }
                    }
                }
            } catch {
                // Skip truncated first line or malformed json
            }
        }
        if (foundWindowedInFile && bestWindowed && bestCreditsOnly && bestCreditsOnly.timestamp > bestWindowed.timestamp) {
            // Keep scanning remaining bounded candidates in case another rollout has a newer windowed event.
        }
    }

    if (bestWindowed) {
        if (bestCreditsOnly && bestCreditsOnly.timestamp > bestWindowed.timestamp && bestCreditsOnly.response.credits) {
            return {
                ...bestWindowed.response,
                credits: bestCreditsOnly.response.credits,
                planType: bestCreditsOnly.response.planType ?? bestWindowed.response.planType
            }
        }
        return bestWindowed.response
    }

    if (bestCreditsOnly) {
        return bestCreditsOnly.response
    }

    return {
        success: false,
        flavor: 'codex',
        error: 'No recent Codex quota snapshot found'
    }
}

export async function getAgentQuota(options?: GetAgentQuotaRequest): Promise<AgentQuotaResponse> {
    const flavor = typeof options?.flavor === 'string' ? options.flavor.trim().toLowerCase() : ''
    if (!flavor) {
        return { success: false, flavor: '', error: 'flavor is required' }
    }

    const now = Date.now()
    if (!options?.refresh) {
        const cached = quotaCache.get(flavor)
        if (cached && cached.expiresAt > now) {
            return cached.response
        }
    }

    const existing = inFlightByFlavor.get(flavor)
    if (existing) {
        return await existing
    }

    const run = (async (): Promise<AgentQuotaResponse> => {
        let response: AgentQuotaResponse
        if (flavor === 'agy' || flavor === 'gemini') {
            response = await probeAgyUsage()
            if (flavor === 'gemini' && response.success) {
                response = { ...response, flavor: 'gemini' }
            }
        } else if (flavor === 'codex') {
            response = await probeCodexQuota()
        } else {
            response = {
                success: false,
                flavor,
                error: `Quota probing is not supported for flavor "${flavor}"`
            }
        }

        if (response.success) {
            quotaCache.set(flavor, {
                expiresAt: Date.now() + QUOTA_CACHE_TTL_MS,
                response
            })
        }
        return response
    })()

    inFlightByFlavor.set(flavor, run)
    try {
        return await run
    } finally {
        inFlightByFlavor.delete(flavor)
    }
}

export function _resetAgentQuotaCacheForTests(): void {
    quotaCache.clear()
    inFlightByFlavor.clear()
}
