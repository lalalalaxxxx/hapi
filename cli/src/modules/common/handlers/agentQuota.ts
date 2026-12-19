import type { AgentQuotaResponse } from '@hapi/protocol/apiTypes'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import type { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager'
import { getAgentQuota, type GetAgentQuotaRequest } from '../agentQuota'

export function registerAgentQuotaHandlers(rpcHandlerManager: RpcHandlerManager): void {
    rpcHandlerManager.registerHandler<GetAgentQuotaRequest | undefined, AgentQuotaResponse>(
        RPC_METHODS.GetAgentQuota,
        async (params) => {
            const flavor = typeof params?.flavor === 'string' ? params.flavor : ''
            try {
                return await getAgentQuota(params)
            } catch (error) {
                return {
                    success: false,
                    flavor,
                    error: error instanceof Error ? error.message : 'Failed to query agent quota'
                }
            }
        }
    )
}
