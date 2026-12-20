import { createKubernetesTokenReviewer, type TokenReviewer } from '../../linear-mcp/identity'
import { createKubernetesClient, type KubernetesClient } from '../kube-types'
import { McpRunIdentityError } from '../mcp-run-identity'
import { openResearchSubject, verifyOpenResearchIdentity } from '../openresearch-identity'
import type { AuthContext } from './auth'
import { SCOPES } from './constants'

export const shellAudience = 'agents.proompteng.ai/agents-shell'

export const createOpenResearchVerifier =
  (
    kube: Pick<KubernetesClient, 'get'> = createKubernetesClient(),
    reviewToken: TokenReviewer = createKubernetesTokenReviewer(),
  ) =>
  async (token: string): Promise<AuthContext> => {
    if (!token || token.length > 16_384) throw new McpRunIdentityError(401, 'invalid_token')
    const review = await reviewToken(token, shellAudience)
    const { podUid, podName } = await verifyOpenResearchIdentity(review, shellAudience, kube)
    return {
      subject: openResearchSubject,
      username: podName,
      email: null,
      scopes: new Set([SCOPES.read, SCOPES.write, SCOPES.admin]),
      payload: { sub: openResearchSubject, aud: shellAudience, podUid },
    }
  }
