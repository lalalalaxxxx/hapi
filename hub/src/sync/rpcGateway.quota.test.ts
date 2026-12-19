import { describe, expect, it } from 'bun:test'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { RpcRegistry } from '../socket/rpcRegistry'
import { RpcGateway, RpcTargetMissingError } from './rpcGateway'

function createFakeGateway(args: {
    socketId: string
    namespace: string
    authMachineId?: string
    rooms?: string[]
    rpcResponse: unknown
}) {
    const rpcRegistry = new RpcRegistry()
    const emitted: Array<{ event: string; payload: unknown }> = []
    const fakeSocket = {
        id: args.socketId,
        data: { namespace: args.namespace },
        handshake: { auth: args.authMachineId ? { machineId: args.authMachineId } : {} },
        rooms: new Set(args.rooms ?? []),
        timeout: () => ({
            emitWithAck: async (event: string, payload: unknown) => {
                emitted.push({ event, payload })
                return JSON.stringify(args.rpcResponse)
            }
        })
    }
    const sockets = new Map<string, typeof fakeSocket>([[args.socketId, fakeSocket]])
    const fakeIo = {
        of: () => ({ sockets })
    }
    const gateway = new RpcGateway(fakeIo as never, rpcRegistry)
    return { gateway, rpcRegistry, fakeSocket, emitted }
}

describe('RpcGateway.getAgentQuotaForMachine', () => {
    it('rejects dispatch when the registered socket belongs to a different namespace', async () => {
        const { gateway, rpcRegistry, fakeSocket, emitted } = createFakeGateway({
            socketId: 'sock-foreign',
            namespace: 'tenant-b',
            authMachineId: 'machine-1',
            rpcResponse: { success: true, flavor: 'agy', groups: [] }
        })
        rpcRegistry.register(fakeSocket as never, `machine-1:${RPC_METHODS.GetAgentQuota}`)

        await expect(
            gateway.getAgentQuotaForMachine('machine-1', { flavor: 'agy', namespace: 'tenant-a' })
        ).rejects.toBeInstanceOf(RpcTargetMissingError)
        expect(emitted).toHaveLength(0)
    })

    it('rejects dispatch when the registered socket belongs to a different machine', async () => {
        const { gateway, rpcRegistry, fakeSocket, emitted } = createFakeGateway({
            socketId: 'sock-other-machine',
            namespace: 'default',
            authMachineId: 'machine-2',
            rooms: ['machine:machine-2'],
            rpcResponse: { success: true, flavor: 'agy', groups: [] }
        })
        rpcRegistry.register(fakeSocket as never, `machine-1:${RPC_METHODS.GetAgentQuota}`)

        await expect(
            gateway.getAgentQuotaForMachine('machine-1', { flavor: 'agy', namespace: 'default' })
        ).rejects.toBeInstanceOf(RpcTargetMissingError)
        expect(emitted).toHaveLength(0)
    })

    it('validates runner quota payloads and rejects malformed groups or out-of-range percentages', async () => {
        const { gateway, rpcRegistry, fakeSocket } = createFakeGateway({
            socketId: 'sock-ok',
            namespace: 'default',
            authMachineId: 'machine-1',
            rpcResponse: {
                success: true,
                flavor: 'agy',
                groups: [{ id: 'g1', name: 'Broken Group' }] // missing windows array
            }
        })
        rpcRegistry.register(fakeSocket as never, `machine-1:${RPC_METHODS.GetAgentQuota}`)

        const malformedResult = await gateway.getAgentQuotaForMachine('machine-1', {
            flavor: 'agy',
            namespace: 'default'
        })
        expect(malformedResult.success).toBe(false)
        expect(malformedResult.error).toContain('Invalid quota response')

        const badPercent = createFakeGateway({
            socketId: 'sock-bad-pct',
            namespace: 'default',
            authMachineId: 'machine-1',
            rpcResponse: {
                success: true,
                flavor: 'agy',
                groups: [{
                    id: 'g1',
                    name: 'Bad Pct',
                    windows: [{
                        id: 'w1',
                        label: '5h',
                        remainingPercent: 150,
                        usedPercent: -50,
                        resetAt: null
                    }]
                }]
            }
        })
        badPercent.rpcRegistry.register(badPercent.fakeSocket as never, `machine-1:${RPC_METHODS.GetAgentQuota}`)
        const badPctResult = await badPercent.gateway.getAgentQuotaForMachine('machine-1', {
            flavor: 'agy',
            namespace: 'default'
        })
        expect(badPctResult.success).toBe(false)
    })

    it('returns validated quota data when namespace, machine identity, and payload schema match', async () => {
        const { gateway, rpcRegistry, fakeSocket } = createFakeGateway({
            socketId: 'sock-ok',
            namespace: 'default',
            authMachineId: 'machine-1',
            rpcResponse: {
                success: true,
                flavor: 'agy',
                groups: [{
                    id: 'gemini',
                    name: 'Gemini Models',
                    families: ['gemini'],
                    windows: [{
                        id: 'gemini-5h',
                        label: '5h',
                        window: '5h',
                        windowMinutes: 300,
                        remainingPercent: 75,
                        usedPercent: 25,
                        resetAt: 1_800_000_000_000
                    }]
                }]
            }
        })
        rpcRegistry.register(fakeSocket as never, `machine-1:${RPC_METHODS.GetAgentQuota}`)

        const result = await gateway.getAgentQuotaForMachine('machine-1', {
            flavor: 'agy',
            namespace: 'default'
        })
        expect(result.success).toBe(true)
        expect(result.groups?.[0].windows[0].remainingPercent).toBe(75)
    })
})
