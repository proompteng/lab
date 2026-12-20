import { createKubernetesTokenReviewer, type TokenReviewer } from '../linear-mcp/identity'
import type { KubernetesClient } from '../server/kube-types'
import {
  createMcpRunIdentityVerifier,
  McpRunIdentityError,
  type McpRunIdentity,
  type RunnerBindings,
} from '../server/mcp-run-identity'
import { openResearchSubject, verifyOpenResearchIdentity } from '../server/openresearch-identity'
import { COLAB_AUDIENCE } from './config'

export type ColabIdentity = McpRunIdentity | Awaited<ReturnType<typeof verifyOpenResearchIdentity>>

export const createColabIdentityVerifier = (
  runnerBindings: RunnerBindings,
  allowOpenResearch: boolean,
  kube: Pick<KubernetesClient, 'get'>,
  reviewToken: TokenReviewer = createKubernetesTokenReviewer(),
) => {
  const config = { audience: COLAB_AUDIENCE, runnerBindings }
  if (!allowOpenResearch) return createMcpRunIdentityVerifier(config, kube, reviewToken)
  return async (token: string): Promise<ColabIdentity> => {
    if (!token || token.length > 16_384) throw new McpRunIdentityError(401, 'invalid_token')
    const review = await reviewToken(token, COLAB_AUDIENCE)
    if (review.username !== openResearchSubject) {
      return createMcpRunIdentityVerifier(config, kube, async () => review)(token)
    }
    return verifyOpenResearchIdentity(review, COLAB_AUDIENCE, kube)
  }
}
