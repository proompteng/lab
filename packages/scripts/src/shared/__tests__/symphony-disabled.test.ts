import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'bun:test'
import YAML from 'yaml'

const root = resolve(import.meta.dir, '../../../../..')
const readRepoFile = (relativePath: string) => readFileSync(resolve(root, relativePath), 'utf8')

describe('complete production retirement of Symphony and Symphony-Jangar', () => {
  it('removes all Symphony Argo CD overlays, ApplicationSet entries, Kargo resources, observability rules, and operational docs while preserving source code', () => {
    for (const removedDir of [
      'argocd/applications/symphony',
      'argocd/applications/symphony-jangar',
      'argocd/applications/symphony-base',
      'argocd/applications/symphony-torghut',
      'docs/symphony',
    ]) {
      expect(existsSync(resolve(root, removedDir))).toBe(false)
    }

    const product = YAML.parse(readRepoFile('argocd/applicationsets/product.yaml')) as Record<string, any>
    expect(product.spec.syncPolicy.preserveResourcesOnDeletion).toBe(true)

    const elements = product.spec.generators[0].matrix.generators[1].list.elements as Array<Record<string, any>>
    for (const appName of ['symphony', 'symphony-jangar', 'symphony-torghut']) {
      expect(elements.some((element) => element.name === appName)).toBe(false)
    }

    for (const kargoFile of [
      'argocd/applications/kargo/project.yaml',
      'argocd/applications/kargo/project-config.yaml',
      'argocd/applications/kargo/git-credentials.yaml',
      'argocd/applications/kargo/warehouses.yaml',
      'argocd/applications/kargo/stages.yaml',
      'argocd/applications/kargo/smoke-verification.yaml',
    ]) {
      expect(readRepoFile(kargoFile).toLowerCase()).not.toContain('symphony')
      expect(readRepoFile(kargoFile)).not.toContain('kargo-http-inactive-smoke')
    }

    expect(readRepoFile('argocd/applications/observability/graf-mimir-rules.yaml').toLowerCase()).not.toContain(
      'symphony',
    )
    expect(existsSync(resolve(root, 'argocd/applications/observability/tests/symphony-fleet-alerts.yaml'))).toBe(false)
    expect(readRepoFile('argocd/applications/jangar/alloy-configmap.yaml').toLowerCase()).not.toContain('symphony')
    expect(readRepoFile('argocd/applications/torghut/alloy-configmap.yaml').toLowerCase()).not.toContain('symphony')

    expect(existsSync(resolve(root, '.github/workflows/symphony-build-push.yaml'))).toBe(false)
    expect(existsSync(resolve(root, '.github/workflows/symphony-ci.yml'))).toBe(false)
    expect(existsSync(resolve(root, '.github/workflows/symphony-post-deploy-verify.yml'))).toBe(false)
    expect(existsSync(resolve(root, 'packages/scripts/src/symphony'))).toBe(false)
    expect(existsSync(resolve(root, 'nix/images/symphony.nix'))).toBe(false)

    // Preserve the service source code and tests in-repo.
    expect(existsSync(resolve(root, 'services/symphony/src/index.ts'))).toBe(true)
    expect(existsSync(resolve(root, 'services/symphony/package.json'))).toBe(true)
  })
})
