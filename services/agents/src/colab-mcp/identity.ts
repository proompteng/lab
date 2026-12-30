import { createKubernetesTokenReviewer, type TokenReviewer } from '../linear-mcp/identity'
import type { KubernetesClient } from '../server/kube-types'
import {
  createMcpRunIdentityVerifier,
  McpRunIdentityError,
  type McpRunIdentity,
  type RunnerBindings,
} from '../server/mcp-run-identity'
import { verifyDeploymentIdentity, type DeploymentBindings } from '../server/mcp-deployment-identity'
import { COLAB_AUDIENCE } from './config'

export type ColabIdentity = McpRunIdentity | Awaited<ReturnType<typeof verifyDeploymentIdentity>>

export const createColabIdentityVerifier = (
  runnerBindings: RunnerBindings,
  deployments: DeploymentBindings,
  kube: Pick<KubernetesClient, 'get'>,
  reviewToken: TokenReviewer = createKubernetesTokenReviewer(),
) => {
  const config = { audience: COLAB_AUDIENCE, runnerBindings }
  if (!deployments.size) return createMcpRunIdentityVerifier(config, kube, reviewToken)
  return async (token: string): Promise<ColabIdentity> => {
    if (!token || token.length > 16_384) throw new McpRunIdentityError(401, 'invalid_token')
    const review = await reviewToken(token, COLAB_AUDIENCE)
    if (!deployments.has(review.username ?? '')) {
      return createMcpRunIdentityVerifier(config, kube, async () => review)(token)
    }
    return verifyDeploymentIdentity(deployments, review, COLAB_AUDIENCE, kube)
  }
}
