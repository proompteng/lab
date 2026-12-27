import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

import { describe, expect, it } from 'bun:test'
import YAML from 'yaml'

const repoRoot = new URL('../../../../../', import.meta.url)

type Manifest = {
  apiVersion?: string
  kind?: string
  metadata?: {
    name?: string
    namespace?: string
  }
  spec?: Record<string, any>
}

const readRepoFile = (path: string): string => readFileSync(new URL(path, repoRoot), 'utf8')

const readManifests = (path: string): Manifest[] =>
  YAML.parseAllDocuments(readRepoFile(path)).map((document) => {
    expect(document.errors, `${path} must contain valid YAML`).toEqual([])
    return document.toJSON() as Manifest
  })

const parseHmsDurationSeconds = (duration: string): number => {
  const match = duration.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/)
  if (!match || match.slice(1).every((value) => value === undefined)) {
    throw new Error(`Unsupported duration: ${duration}`)
  }

  const [, hours = '0', minutes = '0', seconds = '0'] = match
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)
}

const warehouses = readManifests('argocd/applications/kargo/warehouses.yaml')
const stages = readManifests('argocd/applications/kargo/stages.yaml')
const projects = readManifests('argocd/applications/kargo/project.yaml')
const projectConfigs = readManifests('argocd/applications/kargo/project-config.yaml')
const projectOwners = new Map([
  ['proompteng', 'ofz'],
  ['tengri', 'ofz'],
  ['arc-runner', 'arc'],
  ['hermes-toolchain', 'hermes'],
  ['temporal-worker', 'temporal'],
  ['torghut-webull-feed', 'torghut'],
])
const projectForStage = (stage: string): string => `${projectOwners.get(stage) ?? stage}-release`
const kustomization = YAML.parse(readRepoFile('argocd/applications/kargo/kustomization.yaml')) as {
  resources?: string[]
}
const stagesSource = readRepoFile('argocd/applications/kargo/stages.yaml')
const torghutVerifierWorkflow = readRepoFile('.github/workflows/torghut-post-deploy-verify.yml')
const agentsBuildWorkflow = YAML.parse(readRepoFile('.github/workflows/agents-build-push.yml')) as Record<string, any>
const productNixWorkflow = YAML.parse(readRepoFile('.github/workflows/product-nix-images.yml')) as Record<string, any>
const analysisKustomization = readRepoFile('argocd/applications/analysis/kustomization.yaml')
const pullRequestWorkflow = readRepoFile('.github/workflows/pull-request.yml')
const helmApplicationSet = YAML.parse(readRepoFile('argocd/applicationsets/helm-apps.yaml')) as any
const helmApplicationElements = helmApplicationSet.spec.generators[0].matrix.generators[1].list.elements as Array<
  Record<string, any>
>
const kargoHelmElement = helmApplicationElements.find((element) => element.name === 'kargo')
const kargoHelmValues = kargoHelmElement?.valuesObject as Record<string, any>
const argoCDConfigMap = YAML.parse(readRepoFile('argocd/applications/argocd/overlays/argocd-cm.yaml')) as Manifest & {
  data?: Record<string, string>
}
const argoCDCommandParameters = YAML.parse(
  readRepoFile('argocd/applications/argocd/overlays/argocd-cmd-params-cm.yaml'),
) as Manifest & { data?: Record<string, string> }
const argoCDControllerStatefulSetPatch = YAML.parse(
  readRepoFile('argocd/applications/argocd/overlays/argocd-application-controller-statefulset.yaml'),
) as Manifest
const dexConfig = YAML.parse(argoCDConfigMap.data?.['dex.config'] ?? '') as Record<string, any>
const argoCDIngressRoute = YAML.parse(readRepoFile('argocd/applications/argocd/base/ingressroute.yaml')) as Manifest
const kargoDexCORSMiddleware = YAML.parse(
  readRepoFile('argocd/applications/argocd/base/kargo-dex-cors-middleware.yaml'),
) as Manifest
const applicationSetElements = ['argocd/applicationsets/product.yaml', 'argocd/applicationsets/platform.yaml'].flatMap(
  (path) =>
    (YAML.parse(readRepoFile(path)) as any).spec.generators[0].matrix.generators[1].list.elements as Array<
      Record<string, any>
    >,
)

const imageRepo = (name: string): string => `registry.ide-newton.ts.net/lab/${name}`
const gitRepo = 'git@github.com:proompteng/lab.git'
const imageSourceRepo = 'https://github.com/proompteng/lab'
const buildRunIdAnnotation = 'ai.proompteng.github-actions-run-id'
const buildConclusionAnnotation = 'ai.proompteng.github-actions-build-conclusion'
const runQualifiedTagRegex = '^kargo-sha-[0-9a-f]{40}-run-[1-9][0-9]*$'

type FreightCriteria = 'single' | 'all' | 'external' | 'image-revision'

const criteriaExpression = (mode: FreightCriteria, images: readonly string[], freightGitRepo = gitRepo): string => {
  if (mode === 'image-revision') {
    const primary = `imageFrom('${images[0]}')`
    return images
      .flatMap((repo, index) => {
        const image = `imageFrom('${repo}')`
        return [
          ...(index === 0 ? [] : [`${image}.Tag == ${primary}.Tag`]),
          `${image}.Tag == 'kargo-sha-' + ${image}.Annotations['org.opencontainers.image.revision']`,
          `${image}.Annotations['org.opencontainers.image.source'] == '${imageSourceRepo}'`,
        ]
      })
      .join(' && ')
  }
  const clauses = images.map(
    (image) => `imageFrom('${image}').Tag == 'kargo-sha-' + commitFrom('${freightGitRepo}').ID`,
  )
  if (mode === 'all') return clauses.join(' && ')
  return clauses[0] ?? ''
}

const receiptCriteriaExpression = (
  images: readonly string[],
  freightGitRepo: string,
  sourceFromImage: boolean,
  verifyCohortSource = false,
): string => {
  const receiptImage = images.length === 1 ? images[0] : images[1]
  if (!receiptImage) return ''

  const receipt = `imageFrom('${receiptImage}')`
  const clauses = [
    `${receipt}.Annotations['${buildRunIdAnnotation}'] != nil`,
    `${receipt}.Annotations['${buildRunIdAnnotation}'] != ''`,
    `${receipt}.Annotations['${buildConclusionAnnotation}'] == 'success'`,
  ]
  const source = sourceFromImage
    ? `${receipt}.Annotations['org.opencontainers.image.revision']`
    : `commitFrom('${freightGitRepo}').ID`
  if (sourceFromImage) {
    clauses.push(`${source} != nil`, `${source} != ''`)
    clauses.push(`${receipt}.Annotations['org.opencontainers.image.source'] == '${imageSourceRepo}'`)
  }
  for (const image of images.filter((candidate) => candidate !== receiptImage)) {
    const candidate = `imageFrom('${image}')`
    clauses.push(
      `${candidate}.Annotations['${buildRunIdAnnotation}'] == ${receipt}.Annotations['${buildRunIdAnnotation}']`,
    )
    clauses.push(`${candidate}.Annotations['${buildConclusionAnnotation}'] == 'success'`)
  }
  clauses.push(
    `${receipt}.Tag == 'kargo-sha-' + ${source} + '-run-' + ${receipt}.Annotations['${buildRunIdAnnotation}']`,
  )
  for (const image of images.filter((candidate) => candidate !== receiptImage)) {
    clauses.push(`imageFrom('${image}').Tag == ${receipt}.Tag`)
  }
  if (verifyCohortSource) {
    for (const image of images.filter((candidate) => candidate !== receiptImage)) {
      const candidate = `imageFrom('${image}')`
      clauses.push(
        `${candidate}.Annotations['org.opencontainers.image.revision'] == ${receipt}.Annotations['org.opencontainers.image.revision']`,
      )
      clauses.push(
        `${candidate}.Annotations['org.opencontainers.image.source'] == ${receipt}.Annotations['org.opencontainers.image.source']`,
      )
    }
  }
  return clauses.join(' && ')
}

const expected = {
  'torghut-webull-feed': {
    creationCriteria: 'image-revision',
    requiresBuildReceipt: true,
    tagRegex: runQualifiedTagRegex,
    images: [imageRepo('torghut-webull-feed')],
    apps: ['torghut-webull-feed'],
    includePaths: [],
  },
  ofz: {
    creationCriteria: 'image-revision',
    requiresBuildReceipt: true,
    tagRegex: runQualifiedTagRegex,
    images: [imageRepo('ofz')],
    apps: ['ofz'],
    includePaths: [],
  },
  devbox: {
    creationCriteria: 'single',
    requiresBuildReceipt: true,
    tagRegex: runQualifiedTagRegex,
    images: [imageRepo('codex-devbox')],
    apps: ['devbox'],
    includePaths: [
      'services/devbox',
      'packages/scripts/src/shared/cli.ts',
      'packages/scripts/src/shared/docker.ts',
      'argocd/applications/devbox',
      '.github/workflows/codex-devbox.yml',
      'flake.nix',
      'flake.lock',
      'nix/packages.nix',
      'nix/toolchain-doctor.sh',
    ],
  },
  'temporal-worker': {
    creationCriteria: 'single',
    requiresBuildReceipt: true,
    tagRegex: runQualifiedTagRegex,
    images: [imageRepo('temporal-worker')],
    apps: ['temporal'],
    includePaths: ['services/temporal-worker', 'argocd/applications/temporal', 'argocd/applicationsets/platform.yaml'],
  },
  restate: {
    creationCriteria: 'single',
    requiresBuildReceipt: true,
    tagRegex: runQualifiedTagRegex,
    images: [imageRepo('restate')],
    apps: ['restate'],
    includePaths: [
      '.github/workflows/restate-images.yml',
      'packages/scripts/src/restate',
      'services/restate',
      'argocd/applications/restate',
    ],
  },
  aranzal: {
    creationCriteria: 'image-revision',
    images: [imageRepo('aranzal')],
    apps: ['aranzal'],
    includePaths: [],
  },
  opencode: {
    creationCriteria: 'image-revision',
    images: [imageRepo('opencode')],
    apps: ['opencode'],
    includePaths: [],
  },
  relay: {
    creationCriteria: 'image-revision',
    images: [imageRepo('relay')],
    apps: ['relay'],
    includePaths: [],
  },
  bayn: {
    creationCriteria: 'image-revision',
    requiresBuildReceipt: true,
    verifyCohortSource: true,
    tagRegex: runQualifiedTagRegex,
    images: [imageRepo('bayn'), imageRepo('bayn-research'), imageRepo('bayn-broker-feed')],
    apps: ['bayn'],
    includePaths: [],
  },
  proompteng: {
    creationCriteria: 'image-revision',
    images: [imageRepo('proompteng')],
    apps: ['proompteng'],
    includePaths: [],
  },
  app: {
    creationCriteria: 'single',
    images: [imageRepo('app')],
    apps: ['app'],
    includePaths: [
      'apps/app',
      'packages/design',
      'nix/images/app.nix',
      'nix/images/bun-workspace-service.nix',
      'nix/packages.nix',
      'flake.nix',
      'flake.lock',
      'bun.lock',
      'argocd/applications/app',
      'package.json',
      'bunfig.toml',
      '.npmrc',
      'patches',
      'nix/images/relativize-bun-cache.sh',
      'nix/images/prune-bun-dependency-metadata.sh',
      'tsconfig.base.json',
    ],
  },
  synthesis: {
    creationCriteria: 'single',
    images: [imageRepo('synthesis')],
    apps: ['synthesis'],
    includePaths: [
      'apps/synthesis',
      'packages/design',
      'nix/images/synthesis.nix',
      'nix/images/bun-workspace-service.nix',
      'nix/packages.nix',
      'flake.nix',
      'flake.lock',
      'bun.lock',
      'argocd/applications/synthesis',
      'package.json',
      'bunfig.toml',
      '.npmrc',
      'patches',
      'tsconfig.base.json',
      'nix/images/relativize-bun-cache.sh',
      'nix/images/prune-bun-dependency-metadata.sh',
    ],
  },
  docs: {
    creationCriteria: 'single',
    images: [imageRepo('docs')],
    apps: ['docs'],
    includePaths: [
      'apps/docs',
      'packages/design',
      'nix/images/docs.nix',
      'nix/images/bun-workspace-service.nix',
      'nix/packages.nix',
      'flake.nix',
      'flake.lock',
      'bun.lock',
      'argocd/applications/docs',
      'package.json',
      'bunfig.toml',
      '.npmrc',
      'patches',
      'tsconfig.base.json',
      'nix/images/relativize-bun-cache.sh',
      'nix/images/prune-bun-dependency-metadata.sh',
    ],
  },
  bumba: {
    creationCriteria: 'single',
    images: [imageRepo('bumba')],
    apps: ['bumba'],
    includePaths: [
      'services/bumba',
      'packages/temporal-bun-sdk',
      'nix/images/bumba.nix',
      'nix/images/bun-workspace-service.nix',
      'nix/images/bun-workspace-deps-source.nix',
      'nix/images/bun-workspace-deps-source.test.sh',
      'nix/images/prune-bun-dependency-metadata.sh',
      'bun.lock',
      'glob:**/package.json',
      'bunfig.toml',
      '.npmrc',
      'patches',
      'argocd/applications/bumba',
    ],
  },
  oirat: {
    creationCriteria: 'single',
    images: [imageRepo('oirat')],
    apps: ['oirat'],
    includePaths: [
      'services/oirat',
      'packages/discord',
      'nix/images/oirat.nix',
      'nix/images/bun-workspace-service.nix',
      'nix/images/bun-workspace-deps-source.nix',
      'nix/images/bun-workspace-deps-source.test.sh',
      'nix/images/prune-bun-dependency-metadata.sh',
      'bun.lock',
      'glob:**/package.json',
      'bunfig.toml',
      '.npmrc',
      'patches',
      'argocd/applications/oirat',
    ],
  },
  froussard: {
    creationCriteria: 'single',
    images: [imageRepo('froussard')],
    apps: ['froussard'],
    includePaths: [
      'apps/froussard',
      'packages/agent-contracts',
      'packages/otel',
      'nix/images/froussard.nix',
      'nix/images/bun-workspace-service.nix',
      'nix/images/bun-workspace-deps-source.nix',
      'nix/images/bun-workspace-deps-source.test.sh',
      'nix/images/prune-bun-dependency-metadata.sh',
      'bun.lock',
      'glob:**/package.json',
      'bunfig.toml',
      '.npmrc',
      'patches',
      'argocd/applications/froussard',
    ],
  },
  'arc-runner': {
    creationCriteria: 'single',
    images: [imageRepo('arc-runner')],
    externalImages: [
      {
        repoURL: 'ghcr.io/actions/actions-runner',
        imageSelectionStrategy: 'SemVer',
        allowTagsRegexes: ['^2\\.[0-9]+\\.[0-9]+$'],
        platform: 'linux/amd64',
        cacheByTag: true,
      },
    ],
    apps: ['arc'],
    includePaths: [
      'nix/images/arc-runner.nix',
      'nix/cache-doctor.sh',
      'nix/oci-doctor.sh',
      'nix/oci-push.sh',
      'nix/toolchain-doctor.sh',
      'argocd/applications/arc',
      'flake.nix',
      'flake.lock',
      'nix/packages.nix',
      'nix/cache-push.sh',
      'nix/oci-inspect-archive.sh',
      'nix/oci-release-contract.sh',
    ],
  },
  attic: {
    creationCriteria: 'single',
    images: [imageRepo('attic')],
    apps: ['attic'],
    includePaths: [
      'nix/images/attic.nix',
      'nix/images/attic-stream-nars.patch',
      'docs/nix-cache.md',
      'docs/nix-oci-real-image-build-adoption-plan.md',
      'argocd/applications/attic',
    ],
  },
  headlamp: {
    creationCriteria: 'single',
    images: [imageRepo('headlamp')],
    apps: ['headlamp'],
    includePaths: [
      'nix/verify-headlamp-image-assets.sh',
      'services/headlamp',
      'nix/images/headlamp.nix',
      'argocd/applications/headlamp',
    ],
  },
  'hermes-toolchain': {
    creationCriteria: 'single',
    images: [imageRepo('hermes-toolchain')],
    apps: ['hermes'],
    includePaths: [
      'flake.lock',
      'flake.nix',
      'nix/images/hermes-toolchain.nix',
      'nix/images/openresearch-cli.nix',
      'nix/images/openresearch.json',
      'nix/packages.nix',
      'argocd/applications/hermes',
    ],
  },
  forgejo: {
    creationCriteria: 'single',
    images: [imageRepo('forgejo')],
    apps: ['forgejo'],
    includePaths: ['.github/workflows/forgejo-image-publish.yml', 'scripts/forgejo', 'argocd/applications/forgejo'],
  },
  jangar: {
    creationCriteria: 'single',
    requiresBuildReceipt: true,
    tagRegex: runQualifiedTagRegex,
    images: [imageRepo('jangar')],
    apps: ['jangar'],
    includePaths: [
      'services/jangar',
      'services/bumba',
      'packages/temporal-bun-sdk/src',
      'packages/temporal-bun-sdk/package.json',
      'packages/temporal-bun-sdk/tsconfig.json',
      'patches/effect@4.1.4.patch',
      'nix/images/jangar.nix',
      'nix/images/openai-codex-cli.nix',
      'argocd/applications/jangar',
    ],
  },
  torghut: {
    creationCriteria: 'image-revision',
    images: [
      imageRepo('torghut'),
      imageRepo('torghut-notebook'),
      imageRepo('torghut-ta'),
      imageRepo('torghut-ws'),
      imageRepo('signal-publisher'),
    ],
    apps: ['torghut'],
  },
  bilig: {
    creationCriteria: 'external',
    images: [imageRepo('bilig-app')],
    apps: ['bilig'],
    includePaths: ['argocd/applications/bilig'],
    platform: 'linux/arm64/v8',
    tagRegex: '^[0-9a-f]{40}$',
  },
  analysis: {
    creationCriteria: 'external',
    images: [imageRepo('analysis')],
    apps: ['analysis'],
    includePaths: ['argocd/applications/analysis'],
    platform: 'linux/arm64',
    imageStrategy: 'Digest',
  },
  agents: {
    creationCriteria: 'all',
    requiresBuildReceipt: true,
    tagRegex: runQualifiedTagRegex,
    images: [
      imageRepo('agents-controller'),
      imageRepo('agents-control-plane'),
      imageRepo('agents-shell'),
      imageRepo('agents-codex-runner'),
      imageRepo('anypi'),
    ],
    apps: ['agents', 'atuin', 'openresearch'],
    includePaths: [
      'packages/agent-contracts',
      'packages/codex',
      'packages/cx-tools',
      'packages/otel',
      'packages/scripts/src/agents/ontology-bundle-sql.ts',
      'packages/scripts/src/agents/update-values.ts',
      'packages/scripts/src/agents/sync-auto-ontology-bundle.ts',
      'packages/scripts/src/agents/sync-auto-ontology-bundle-core.ts',
      'packages/temporal-bun-sdk',
      'services/agents',
      'services/anypi',
      'charts/agents/crds',
      'nix/images/agents.nix',
      'patches/effect@4.1.4.patch',
      'nix/images/antigravity-cli.nix',
      'nix/images/openresearch-cli.nix',
      'nix/images/openresearch.json',
      'nix/images/openai-codex-cli.nix',
      'nix/images/agentrun-tools.nix',
      'nix/images/agentrun-bayn-uv.sh',
      'services/bayn/research/pyproject.toml',
      'services/bayn/research/uv.lock',
      'argocd/applications/agents',
      'docs/agents/ontology',
      'charts/agents',
    ],
    excludePaths: [
      'services/agents/agentctl',
      'glob:services/agents/Dockerfile*',
      'glob:**/__tests__/**',
      'glob:**/__snapshots__/**',
      'glob:**/tests/**',
      'glob:**/*.test.ts',
      'glob:**/*.test.tsx',
      'glob:**/*.spec.ts',
      'glob:**/*.spec.tsx',
      'glob:**/*.md',
      'glob:**/*.mdx',
    ],
  },
  tengri: {
    creationCriteria: 'image-revision',
    images: [imageRepo('tengri'), imageRepo('nanoagent')],
    apps: ['tengri'],
    includePaths: [
      'apps/landing',
      'services/tengri',
      'services/nanoagent',
      '.github/workflows/tengri-images.yml',
      'packages/scripts/src/tengri',
      'packages/scripts/src/shared/cli.ts',
      'argocd/applications/tengri',
    ],
  },
  buzz: {
    creationCriteria: 'single',
    images: [imageRepo('buzz')],
    apps: ['buzz'],
    includePaths: ['third_party/buzz', '.github/workflows/buzz-relay-build-push.yml', 'argocd/applications/buzz'],
  },
} as const

const expectedStageNames = Object.keys(expected).sort()
const cohortStages = new Set(['ofz', 'tengri', 'proompteng'])

const byName = (manifests: Manifest[]): Map<string, Manifest> =>
  new Map(manifests.map((manifest) => [manifest.metadata?.name ?? '', manifest]))

describe('Kargo direct-push GitOps contract', () => {
  it('promotes one immutable Torghut source after a stack ends beyond the last path-filtered commit', () => {
    const source = '21c7541cea499b753c4003bab998ac1e2818239b'
    const filteredAncestor = '31ee20b0b6e90b534dec72e7e420cee3d1c1ce68'
    const warehouse = byName(warehouses).get('torghut')
    const expression = warehouse?.spec?.freightCreationCriteria?.expression
    expect(typeof expression).toBe('string')
    const images = Object.fromEntries(
      expected.torghut.images.map((repo) => [
        repo,
        {
          Tag: `kargo-sha-${source}`,
          Annotations: {
            'org.opencontainers.image.revision': source,
            'org.opencontainers.image.source': imageSourceRepo,
          },
        },
      ]),
    )
    const evaluate = (input: typeof images) =>
      runInNewContext(
        expression,
        {
          imageFrom: (repo: string) => input[repo],
          commitFrom: () => ({ ID: filteredAncestor }),
        },
        { timeout: 100 },
      )
    expect(evaluate(images)).toBe(true)
    for (const repo of expected.torghut.images) {
      const image = images[repo]
      if (image === undefined) throw new Error('Missing release fixture')
      expect(evaluate({ ...images, [repo]: { ...image, Tag: `kargo-sha-${filteredAncestor}` } })).toBe(false)
      expect(
        evaluate({
          ...images,
          [repo]: {
            ...image,
            Annotations: { ...image.Annotations, 'org.opencontainers.image.revision': filteredAncestor },
          },
        }),
      ).toBe(false)
      expect(
        evaluate({
          ...images,
          [repo]: {
            ...image,
            Annotations: {
              ...image.Annotations,
              'org.opencontainers.image.source': 'https://github.com/other/repository',
            },
          },
        }),
      ).toBe(false)
    }
    const stage = byName(stages).get('torghut')
    const clone = stage?.spec?.promotionTemplate?.spec?.steps.find(
      (step: Record<string, any>) => step.uses === 'git-clone',
    )
    const sourceExpression = clone.config.checkout[0].commit.slice(3, -2).trim()
    expect(
      runInNewContext(
        sourceExpression,
        {
          vars: { imageRepo: imageRepo('torghut'), gitRepo },
          imageFrom: (repo: string) => images[repo],
          commitFrom: () => ({ ID: filteredAncestor }),
        },
        { timeout: 100 },
      ),
    ).toBe(source)
  })

  it('uses the current Kargo patch and persists Argo resource health for Stage checks', () => {
    expect(kargoHelmElement?.version).toBe('1.12.9')
    expect(kargoHelmValues.global.systemResources).toEqual({ namespace: 'kargo', createNamespace: false })
    expect(kargoHelmValues.global.sharedResources).toEqual({ namespace: 'kargo', createNamespace: false })
    expect(kargoHelmValues.global).not.toHaveProperty('clusterSecretsNamespace')
    expect(kargoHelmValues.global).not.toHaveProperty('createClusterSecretsNamespace')
    expect(argoCDCommandParameters.data?.['controller.resource.health.persist']).toBe('true')
    expect(argoCDControllerStatefulSetPatch.spec?.template).toMatchObject({
      metadata: {
        annotations: {
          'gitops.proompteng.ai/config-revision': 'controller-resource-health-persist-v1',
        },
      },
    })
  })

  it('exposes the Kargo UI over Tailscale with Dex SSO and no built-in admin', () => {
    expect(kargoHelmValues.api).toMatchObject({
      enabled: true,
      host: 'kargo.ide-newton.ts.net',
      secretManagementEnabled: false,
      adminAccount: { enabled: false },
      oidc: {
        enabled: true,
        issuerURL: 'https://argocd.proompteng.ai/api/dex',
        clientID: 'kargo-ui',
        cliClientID: 'kargo-cli',
        usernameClaim: 'email',
        admins: { claims: { email: ['admin@proompteng.ai'] } },
      },
      tls: { enabled: false, terminatedUpstream: true },
      rollouts: { integrationEnabled: true },
    })
    expect(kargoHelmValues.externalWebhooksServer).toEqual({ enabled: false })

    const ingress = (kargoHelmValues.extraObjects as Array<Record<string, any>>).find(
      (object) => object.kind === 'Ingress' && object.metadata?.name === 'kargo-tailscale',
    )
    expect(ingress).toMatchObject({
      metadata: {
        namespace: 'kargo',
        annotations: { 'tailscale.com/tags': 'tag:k8s' },
      },
      spec: {
        ingressClassName: 'tailscale',
        tls: [{ hosts: ['kargo.ide-newton.ts.net'] }],
        rules: [
          {
            host: 'kargo.ide-newton.ts.net',
            http: {
              paths: [
                {
                  path: '/',
                  pathType: 'Prefix',
                  backend: { service: { name: 'kargo-api', port: { number: 80 } } },
                },
              ],
            },
          },
        ],
      },
    })

    expect(dexConfig.web.allowedOrigins).toBeUndefined()
    expect(kargoDexCORSMiddleware).toMatchObject({
      apiVersion: 'traefik.io/v1alpha1',
      kind: 'Middleware',
      metadata: { name: 'kargo-dex-cors', namespace: 'argocd' },
      spec: {
        headers: {
          accessControlAllowHeaders: ['Content-Type'],
          accessControlAllowMethods: ['GET', 'POST', 'OPTIONS'],
          accessControlAllowOriginList: ['https://kargo.ide-newton.ts.net'],
          accessControlMaxAge: 3600,
          addVaryHeader: true,
        },
      },
    })
    const dexRoute = ((argoCDIngressRoute.spec?.routes ?? []) as Array<Record<string, any>>).find((route) =>
      route.match?.includes('PathPrefix(`/api/dex`)'),
    )
    expect(dexRoute?.middlewares).toEqual([{ name: 'kargo-dex-cors' }])
    expect(dexConfig.staticClients).toEqual(
      expect.arrayContaining([
        {
          id: 'kargo-ui',
          name: 'Kargo UI',
          public: true,
          redirectURIs: ['https://kargo.ide-newton.ts.net/login'],
        },
        { id: 'kargo-cli', name: 'Kargo CLI', public: true },
      ]),
    )
  })

  it('points every enrolled Argo Application at its exact authorized Kargo branch', () => {
    const applications = new Map(applicationSetElements.map((element) => [element.name as string, element]))
    const expectedApplications = Object.values(expected)
      .flatMap((contract) => contract.apps)
      .sort()
    const kargoApplications = applicationSetElements
      .filter((element) => element.enabled === 'true' && String(element.targetRevision ?? '').startsWith('kargo/'))
      .map((element) => element.name as string)
      .sort()
    expect(kargoApplications).toEqual(expectedApplications)

    for (const [stageName, contract] of Object.entries(expected)) {
      for (const applicationName of contract.apps) {
        expect(applications.get(applicationName)?.targetRevision).toBe(`kargo/${stageName}`)
        expect(applications.get(applicationName)?.annotations?.['kargo.akuity.io/authorized-stage']).toBe(
          `${projectForStage(stageName)}:${stageName}`,
        )
      }
    }
  })

  it('disables ServerSideDiff on agents while keeping Kargo stage authorization for atomic CRD + CR upgrades', () => {
    const agentsApplication = applicationSetElements.find((element) => element.name === 'agents')
    expect(agentsApplication?.targetRevision).toBe('kargo/agents')
    expect(agentsApplication?.annotations?.['argocd.argoproj.io/compare-options']).toBe('ServerSideDiff=false')
    expect(agentsApplication?.annotations?.['kargo.akuity.io/authorized-stage']).toBe('agents-release:agents')
  })

  it('defines automatic Warehouses with a shared Ofz release cohort', () => {
    expect(projects.map((project) => project.metadata?.name).sort()).toEqual(
      [...new Set(expectedStageNames.map(projectForStage))].sort(),
    )
    for (const project of projects) {
      expect(project.apiVersion).toBe('kargo.akuity.io/v1alpha1')
      expect(project.kind).toBe('Project')
      expect(project.metadata?.namespace).toBeUndefined()
    }

    const warehouseMap = byName(warehouses)
    expect([...warehouseMap.keys()].sort()).toEqual(
      expectedStageNames.filter((name) => !['tengri', 'proompteng'].includes(name)),
    )

    for (const stageName of expectedStageNames.filter((name) => !cohortStages.has(name))) {
      const contract = expected[stageName as keyof typeof expected]
      const freightGitRepo = 'freightGitRepo' in contract ? contract.freightGitRepo : gitRepo
      const warehouse = warehouseMap.get(stageName)
      const sourceFromImage = contract.creationCriteria === 'image-revision'
      expect(warehouse?.kind).toBe('Warehouse')
      expect(warehouse?.metadata?.namespace).toBe(projectForStage(stageName))
      expect(warehouse?.spec?.interval).toBe('1m0s')
      expect(warehouse?.spec?.freightCreationPolicy).toBe('Automatic')
      const criteria = warehouse?.spec?.freightCreationCriteria as { expression?: string } | undefined
      if (contract.creationCriteria === 'external') {
        expect(criteria).toBeUndefined()
      } else {
        const baseCriteria = criteriaExpression(contract.creationCriteria, contract.images, freightGitRepo)
        if ('requiresBuildReceipt' in contract && contract.requiresBuildReceipt) {
          expect(criteria?.expression).toBe(
            receiptCriteriaExpression(
              contract.images,
              freightGitRepo,
              sourceFromImage,
              'verifyCohortSource' in contract && contract.verifyCohortSource,
            ),
          )
        } else {
          expect(criteria?.expression).toBe(baseCriteria)
        }
      }

      const externalImages = 'externalImages' in contract ? contract.externalImages : []
      const subscriptions = warehouse?.spec?.subscriptions as Array<Record<string, any>>
      expect(subscriptions).toHaveLength(contract.images.length + externalImages.length + (sourceFromImage ? 0 : 1))
      const git = subscriptions.find((subscription) => subscription.git)?.git
      if (sourceFromImage) {
        expect(git).toBeUndefined()
      } else {
        expect(git).toMatchObject({
          repoURL: freightGitRepo,
          branch: 'main',
          commitSelectionStrategy: 'NewestFromBranch',
          discoveryLimit: 20,
          strictSemvers: true,
        })
        expect(git?.blobless).toBe(stageName === 'proompteng' ? true : undefined)
        expect(git?.includePaths).toEqual(contract.includePaths)
        if (contract.excludePaths) expect(git?.excludePaths).toEqual(contract.excludePaths)
        else expect(git?.excludePaths).toBeUndefined()
      }

      const imageSubscriptions = subscriptions
        .filter((subscription) => subscription.image)
        .map((subscription) => subscription.image)
      expect(imageSubscriptions.map((image) => image.repoURL)).toEqual([
        ...contract.images,
        ...externalImages.map((image) => image.repoURL),
      ])
      for (const image of imageSubscriptions.slice(0, contract.images.length)) {
        expect(image.imageSelectionStrategy).toBe(contract.imageStrategy ?? 'NewestBuild')
        expect(image.discoveryLimit).toBe(stageName === 'proompteng' ? 1 : 20)
        expect(image.strictSemvers).toBe(true)
        if (contract.imageStrategy === 'Digest') {
          expect(image.constraint).toBe('latest')
          expect(image.cacheByTag).toBeUndefined()
        } else {
          expect(image.cacheByTag).toBe(true)
        }
        expect(image.platform).toBe(contract.platform ?? 'linux/amd64')
        if (contract.imageStrategy === 'Digest') {
          expect(image.allowTagsRegexes).toBeUndefined()
        } else {
          expect(image.allowTagsRegexes).toEqual([contract.tagRegex ?? '^kargo-sha-[0-9a-f]{40}$'])
        }
      }
      for (const [index, expectedExternal] of externalImages.entries()) {
        expect(imageSubscriptions[contract.images.length + index]).toMatchObject({
          ...expectedExternal,
          discoveryLimit: 20,
          strictSemvers: true,
        })
      }
    }
  })

  it('aligns each product Warehouse source paths with its exact image build filter', () => {
    expect(productNixWorkflow.concurrency).toEqual({
      group:
        "product-nix-images-${{ github.event.pull_request.number || github.run_id }}-${{ github.event.action == 'edited' && !github.event.changes.base && github.run_id || 'source' }}",
      'cancel-in-progress': "${{ github.event_name == 'pull_request' }}",
    })

    const filtersSource = productNixWorkflow.jobs?.changes?.steps?.find(
      (step: Record<string, any>) => step.id === 'filter',
    )?.with?.filters
    expect(typeof filtersSource).toBe('string')
    const buildFilters = YAML.parse(filtersSource) as Record<string, string[]>
    const warehouseMap = byName(warehouses)

    for (const product of ['app', 'synthesis', 'docs']) {
      const warehouse = warehouseMap.get(product)
      const subscriptions = warehouse?.spec?.subscriptions as Array<Record<string, any>>
      const warehousePaths = subscriptions.find((subscription) => subscription.git)?.git?.includePaths
      const buildPaths = buildFilters[product]?.map((path) => path.replace(/\/\*\*$/, ''))
      expect(warehousePaths).toEqual(buildPaths)
    }
  })

  it('aligns Temporal worker publication with source discovery and limits PR builds to worker changes', () => {
    const warehouse = byName(warehouses).get('temporal-worker')
    const sourcePaths = warehouse.spec.subscriptions.find((subscription: { git?: unknown }) => subscription.git).git
      .includePaths
    const workflow = YAML.parse(readRepoFile('.github/workflows/temporal-worker-images.yml'))
    const buildPaths = workflow.on.push.paths.map((path: string) => path.replace(/\/\*\*$/, ''))
    expect(sourcePaths).toEqual(buildPaths)
    expect(buildPaths).not.toContain('.github/workflows/temporal-worker-images.yml')
    expect(workflow.on.pull_request.paths).toEqual(['services/temporal-worker/**'])
  })

  it('aligns the Agents Warehouse source paths with its exact image build trigger', () => {
    const warehouse = byName(warehouses).get('agents')
    const subscriptions = warehouse?.spec?.subscriptions as Array<Record<string, any>>
    const git = subscriptions.find((subscription) => subscription.git)?.git
    const buildPaths = agentsBuildWorkflow.on?.push?.paths as string[]
    const includePaths = buildPaths.filter((path) => !path.startsWith('!')).map((path) => path.replace(/\/\*\*$/, ''))
    const excludePaths = buildPaths
      .filter((path) => path.startsWith('!'))
      .map((path) => path.slice(1))
      .map((path) => (path.endsWith('/**') && !path.slice(0, -3).includes('*') ? path.slice(0, -3) : path))
      .map((path) => (path.includes('*') ? `glob:${path}` : path))

    expect(git?.includePaths).toEqual(includePaths)
    expect(git?.excludePaths).toEqual(excludePaths)
  })

  it('withholds all five Agents aliases until the Nix receipts, rendered values and Anypi succeed', () => {
    const values = agentsBuildWorkflow.jobs['write-values']
    const publish = agentsBuildWorkflow.jobs['publish-kargo-receipts']
    expect(values.needs).toEqual(['controller-image', 'control-plane-image', 'agents-shell-image', 'runner-image'])
    expect(publish.needs).toEqual(['write-values', 'anypi-image'])
    for (const job of [values, publish]) {
      expect(job.if).toBe(
        "(github.event_name == 'push' || github.event_name == 'workflow_dispatch') && github.ref == 'refs/heads/main'",
      )
      expect(job['continue-on-error']).toBeUndefined()
    }
    expect(values.steps.at(-1)).toMatchObject({
      uses: 'actions/upload-artifact@v6',
      with: { name: 'agents-values', 'if-no-files-found': 'error' },
    })
    expect(values.steps.at(-1).if).toBeUndefined()
    expect(values.steps.at(-1)['continue-on-error']).toBeUndefined()
    expect(publish.steps.at(-2)).toMatchObject({
      id: 'anypi-receipt',
      run: expect.stringContaining('--defer-kargo-tag'),
    })
    expect(
      publish.steps.at(-1).run.match(/^\s*publish_receipt "\$\{[A-Z_]+_IMAGE\}" "\$\{[A-Z_]+_REFERENCE\}"$/gm),
    ).toHaveLength(5)
    expect(publish.steps.at(-1).if).toBeUndefined()
    expect(publish.steps.at(-1)['continue-on-error']).toBeUndefined()
  })

  it('pairs Buzz and Jangar publishers with their Warehouses after Redis 8 bootstrap retirement', () => {
    for (const [name, workflowPath] of [
      ['buzz', '.github/workflows/buzz-relay-build-push.yml'],
      ['jangar', '.github/workflows/jangar-build-push.yaml'],
    ]) {
      const workflow = YAML.parse(readFileSync(workflowPath, 'utf8'))
      const paths = workflow.on.push.paths.map((path: string) => path.replace(/\/\*\*$/, ''))
      const subscriptions = byName(warehouses).get(name)?.spec?.subscriptions as Array<Record<string, any>>
      const sourcePaths = subscriptions.find((subscription) => subscription.git)?.git?.includePaths
      expect(sourcePaths).toEqual(paths)
      expect(sourcePaths).not.toContain(`argocd/bootstrap/${name}`)
      expect(sourcePaths).toContain(`argocd/applications/${name}`)
      expect(applicationSetElements.find((element) => element.name === name)?.path).toBe(`argocd/applications/${name}`)
    }
  })

  it('keeps stages automatic and branch-backed with consumers gated by verified upstream Freight', () => {
    const stageMap = byName(stages)
    expect([...stageMap.keys()].sort()).toEqual(expectedStageNames)

    const projectPolicies = projectConfigs.flatMap((project) => project.spec?.promotionPolicies ?? [])
    expect(projectPolicies.map((policy) => policy.stageSelector?.name).sort()).toEqual(expectedStageNames)
    expect(projectPolicies.every((policy) => policy.autoPromotionEnabled === true)).toBe(true)

    for (const stageName of expectedStageNames) {
      const contract = expected[stageName as keyof typeof expected]
      const freightRepoVariable = 'freightGitRepo' in contract ? 'freightGitRepo' : 'gitRepo'
      const pushRepoVariable = 'pushGitRepo' in contract ? 'pushGitRepo' : 'gitRepo'
      const freightGitRepo = 'freightGitRepo' in contract ? contract.freightGitRepo : gitRepo
      const pushGitRepo = 'pushGitRepo' in contract ? contract.pushGitRepo : gitRepo
      const stage = stageMap.get(stageName)
      expect(stage?.metadata?.namespace).toBe(projectForStage(stageName))
      const policy = projectConfigs.find((project) => project.metadata?.namespace === projectForStage(stageName))
      expect(policy?.spec?.promotionPolicies).toContainEqual({
        stageSelector: { name: stageName },
        autoPromotionEnabled: true,
      })

      const vars = Object.fromEntries(
        ((stage?.spec?.vars ?? []) as Array<{ name: string; value: string }>).map((variable) => [
          variable.name,
          variable.value,
        ]),
      )
      expect(vars[freightRepoVariable]).toBe(freightGitRepo)
      expect(vars[pushRepoVariable]).toBe(pushGitRepo)
      if (freightRepoVariable !== 'gitRepo' || pushRepoVariable !== 'gitRepo') expect(vars.gitRepo).toBeUndefined()
      expect(vars.targetBranch).toBe(`kargo/${stageName}`)
      expect(vars.srcPath).toBe('./src')
      expect(vars.outPath).toBe('./out')
      for (const image of contract.images) expect(JSON.stringify(vars)).toContain(image)
      if ('externalImages' in contract) {
        for (const image of contract.externalImages) expect(JSON.stringify(vars)).toContain(image.repoURL)
      }

      const requestedFreight = stage?.spec?.requestedFreight as Array<Record<string, any>>
      expect(requestedFreight).toHaveLength(1)
      expect(requestedFreight[0].origin).toEqual({
        kind: 'Warehouse',
        name: cohortStages.has(stageName) ? 'ofz' : stageName,
      })
      expect(requestedFreight[0].sources).toEqual(
        stageName === 'tengri' || stageName === 'proompteng'
          ? {
              stages: [stageName === 'tengri' ? 'ofz' : 'tengri'],
              autoPromotionOptions: { selectionPolicy: 'MatchUpstream' },
            }
          : { direct: true, autoPromotionOptions: { selectionPolicy: 'NewestFreight' } },
      )

      const steps = stage?.spec?.promotionTemplate?.spec?.steps as Array<Record<string, any>>
      expect(steps.map((step) => step.uses)).not.toContain('git-open-pr')
      expect(steps.map((step) => step.uses)).not.toContain('git-wait-for-pr')
      expect(steps.map((step) => step.uses)).not.toContain('github-push')
      expect(steps.map((step) => step.uses)).toContain('git-clone')
      expect(steps.map((step) => step.uses)).toContain('git-clear')
      expect(steps.map((step) => step.uses)).toContain('copy')
      expect(steps.map((step) => step.uses)).toContain('git-commit')
      expect(steps.map((step) => step.uses)).toContain('git-push')
      expect(steps.at(-1)?.uses).toBe('argocd-update')

      const push = steps.find((step) => step.uses === 'git-push')
      expect(push?.config).toMatchObject({
        path: '${{ vars.outPath }}',
        targetBranch: '${{ vars.targetBranch }}',
      })
      expect(push?.config?.force).toBeUndefined()

      if (['jangar', 'torghut'].includes(stageName)) {
        const commit = steps.find((step) => step.uses === 'git-commit')
        expect(commit?.config?.message).toContain(
          contract.creationCriteria === 'image-revision'
            ? "Source commit: ${{ imageFrom(vars.imageRepo).Annotations['org.opencontainers.image.revision'] }}"
            : 'Source commit: ${{ commitFrom(vars.gitRepo).ID }}',
        )
      }

      const clone = steps.find((step) => step.uses === 'git-clone')
      expect(clone?.config).toMatchObject({
        repoURL: `\${{ vars.${pushRepoVariable} }}`,
        author: { name: 'Kargo', email: 'kargo@proompteng.ai' },
      })
      expect(clone?.config?.checkout).toEqual([
        {
          commit:
            contract.creationCriteria === 'image-revision'
              ? "${{ imageFrom(vars.imageRepo).Annotations['org.opencontainers.image.revision'] }}"
              : `\${{ commitFrom(vars.${freightRepoVariable}).ID }}`,
          path: '${{ vars.srcPath }}',
        },
        { branch: '${{ vars.targetBranch }}', create: true, path: '${{ vars.outPath }}' },
      ])

      const argocdUpdate = steps.at(-1)
      expect(argocdUpdate?.retry).toEqual({
        timeout:
          stageName === 'torghut'
            ? '1h45m0s'
            : stageName === 'bilig'
              ? '1h15m0s'
              : ['forgejo', 'devbox'].includes(stageName)
                ? '45m0s'
                : stageName === 'bayn'
                  ? '30m0s'
                  : '20m0s',
        errorThreshold: 3,
      })
      const apps = argocdUpdate?.config?.apps as Array<Record<string, any>>
      expect(apps.map((app) => app.name)).toEqual(contract.apps)
      for (const app of apps) {
        expect(app.namespace).toBe('argocd')
        expect(app.sources).toEqual([
          {
            repoURL: 'https://github.com/proompteng/lab.git',
            desiredRevision: '${{ outputs.commit.commit }}',
          },
        ])
      }

      if (stageName === 'agents') {
        expect(steps[0].uses).toBe('fail')
        expect(steps[0].if).toContain('imageFrom(vars.agentsControllerImage).Tag')
        expect(steps[0].if).toContain('imageFrom(vars.agentsControlPlaneImage).Tag')
        expect(steps[0].if).toContain('imageFrom(vars.agentsShellImage).Tag')
        expect(steps[0].if).toContain('imageFrom(vars.agentsCodexRunnerImage).Tag')
        expect(steps[0].if).toContain('imageFrom(vars.anypiImage).Tag')
      } else if (stageName === 'tengri') {
        expect(steps[0].uses).toBe('fail')
        expect(steps[0].if).toContain('imageFrom(vars.tengriImage).Tag')
        expect(steps[0].if).toContain('imageFrom(vars.nanoagentImage).Tag')
      } else {
        expect(steps[0].uses).toBe('git-clone')
      }
    }
  })

  it('lets the Torghut Kargo sync outlast the verifier window', () => {
    const torghut = byName(stages).get('torghut')
    const steps = torghut?.spec?.promotionTemplate?.spec?.steps as Array<Record<string, any>>
    const timeout = String(steps.find((step) => step.uses === 'argocd-update')?.retry?.timeout ?? '')
    const timeoutSeconds = parseHmsDurationSeconds(timeout)
    const verifierTimeoutSeconds = Number(torghutVerifierWorkflow.match(/ARGO_SYNC_TIMEOUT_SECONDS=(\d+)/)?.[1])

    expect(timeoutSeconds).toBeGreaterThanOrEqual(verifierTimeoutSeconds + 600)
  })

  it('retains post-deploy verification for the core Torghut application', () => {
    expect(torghutVerifierWorkflow).toContain('for app in torghut; do')
    expect(torghutVerifierWorkflow).toContain('torghut-ta \\')
    expect(torghutVerifierWorkflow).toContain('kubectl rollout status deployment/torghut-ws -n bayn --timeout=10m')
    expect(torghutVerifierWorkflow).not.toContain('torghut-options')
    expect(torghutVerifierWorkflow).not.toContain('torghut-hyperliquid-runtime')
  })

  it('predeclares and preserves string types for every Ofz provenance annotation', () => {
    const source = YAML.parse(readRepoFile('argocd/applications/ofz/kustomization.yaml')) as {
      commonAnnotations?: Record<string, unknown>
    }
    const ofz = byName(stages).get('ofz')
    const steps = ofz?.spec?.promotionTemplate?.spec?.steps as Array<Record<string, any>>
    const update = steps.find((step) => step.uses === 'yaml-update')
    expect(update?.config?.path).toBe('./out/argocd/applications/ofz/kustomization.yaml')
    expect(update?.config?.updates).toHaveLength(3)
    for (const change of update?.config?.updates ?? []) {
      expect(change.key).toStartWith('commonAnnotations.')
      const key = String(change.key).slice('commonAnnotations.'.length).replaceAll('\\.', '.')
      expect(typeof source.commonAnnotations?.[key]).toBe('string')
      expect(source.commonAnnotations?.[key]).not.toBe('')
      expect(change.value).toMatch(/^\$\{\{ quote\(.+\) \}\}$/)
    }
  })

  it('uses Kargo to write image and provenance data, never live Argo image overrides', () => {
    const stageMap = byName(stages)
    for (const stageName of expectedStageNames) {
      const contract = expected[stageName as keyof typeof expected]
      const freightRepoVariable = 'freightGitRepo' in contract ? 'freightGitRepo' : 'gitRepo'
      const stage = stageMap.get(stageName)
      const steps = stage?.spec?.promotionTemplate?.spec?.steps as Array<Record<string, any>>
      const serialized = JSON.stringify(stage)
      expect(serialized).toContain(
        contract.creationCriteria === 'image-revision'
          ? "imageFrom(vars.imageRepo).Annotations['org.opencontainers.image.revision']"
          : `commitFrom(vars.${freightRepoVariable}).ID`,
      )
      expect(serialized).toContain('outputs.commit.commit')
      expect(serialized).not.toContain('updateTargetRevision')

      const imageUpdateSteps = steps.filter((step) => ['kustomize-set-image', 'yaml-update'].includes(step.uses))
      expect(imageUpdateSteps.length).toBeGreaterThan(0)
      for (const step of imageUpdateSteps) expect(step.config?.path).toMatch(/^\.\/out\//)
      for (const step of steps.filter((candidate) => candidate.uses === 'kustomize-set-image')) {
        for (const image of step.config?.images ?? []) {
          expect(image.digest).toContain('imageFrom(')
          expect(image.tag).toBeUndefined()
        }
      }

      const argocdStep = steps.find((step) => step.uses === 'argocd-update')
      for (const source of (argocdStep?.config?.apps ?? []).flatMap((app: Record<string, any>) => app.sources ?? [])) {
        expect(source.kustomize).toBeUndefined()
        expect(source.helm).toBeUndefined()
      }
    }

    expect(kustomization.resources).toContain('git-credentials.yaml')
    for (const manifest of [...warehouses, ...stages, ...projects, ...projectConfigs]) {
      expect(manifest.kind).not.toBe('Namespace')
    }
    expect(expectedStageNames).not.toContain('sag')
    expect(expectedStageNames).not.toContain('torghut-notebook')
    expect(expectedStageNames).not.toContain('torghut-ta')
    expect(expectedStageNames).not.toContain('torghut-ws')
    expect(expectedStageNames).not.toContain('signal-publisher')
    expect(expectedStageNames).not.toContain('bilig-app')
    expect(stagesSource).not.toContain('#(')
    const expectYamlUpdate = (stageName: string, path: string, keys: string[]) => {
      const steps = stageMap.get(stageName)?.spec?.promotionTemplate?.spec?.steps as Array<Record<string, any>>
      const step = steps.find((candidate) => candidate.uses === 'yaml-update' && candidate.config?.path === path)
      expect(step).toBeDefined()
      expect(step?.config?.updates?.map((update: Record<string, any>) => update.key)).toEqual(
        expect.arrayContaining(keys),
      )
    }
    expectYamlUpdate(
      'arc-runner',
      './out/argocd/applications/arc/application.yaml',
      [1, 2, 3, 4, 5, 6].flatMap((index) =>
        ['initContainers', 'containers'].map(
          (container) => `spec.sources.${index}.helm.valuesObject.template.spec.${container}.0.image`,
        ),
      ),
    )
    const arcRunnerSteps = (stageMap.get('arc-runner')?.spec?.promotionTemplate?.spec?.steps ?? []) as Array<
      Record<string, any>
    >
    const arcRunnerUpdate = arcRunnerSteps.find(
      (candidate) =>
        candidate.uses === 'yaml-update' && candidate.config?.path === './out/argocd/applications/arc/application.yaml',
    )
    for (const index of [1, 2, 3, 4, 5, 6]) {
      expect(arcRunnerUpdate?.config?.updates).toContainEqual({
        key: `spec.sources.${index}.helm.valuesObject.template.spec.initContainers.0.image`,
        value: '${{ vars.imageRepo }}@${{ imageFrom(vars.imageRepo).Digest }}',
      })
      expect(arcRunnerUpdate?.config?.updates).toContainEqual({
        key: `spec.sources.${index}.helm.valuesObject.template.spec.containers.0.image`,
        value: '${{ vars.runnerImageRepo }}@${{ imageFrom(vars.runnerImageRepo).Digest }}',
      })
    }
    expectYamlUpdate('bumba', './out/argocd/applications/bumba/deployment.yaml', [
      'spec.template.spec.containers.0.env.6.value',
    ])
    const jangarSteps = stageMap.get('jangar')?.spec?.promotionTemplate?.spec?.steps as Array<Record<string, any>>
    const readEnv = jangarSteps.find((step) => step.uses === 'yaml-parse' && step.as === 'jangarDeployment')
    const writeEnv = jangarSteps.find(
      (step) => step.uses === 'yaml-update' && step.config?.path === './out/argocd/applications/jangar/deployment.yaml',
    )
    expect(readEnv?.config?.path).toBe('./src/argocd/applications/jangar/deployment.yaml')
    expect(jangarSteps.indexOf(readEnv!)).toBeLessThan(jangarSteps.indexOf(writeEnv!))
    const jangar = YAML.parse(readRepoFile('argocd/applications/jangar/deployment.yaml')) as Manifest
    const env = jangar.spec?.template.spec.containers[0].env as Array<{ name: string }>
    const commit = '${{ commitFrom(vars.gitRepo).ID }}'
    const digest = '${{ imageFrom(vars.imageRepo).Digest }}'
    const proof = [
      ['sourceHead', 'JANGAR_SOURCE_HEAD_SHA', commit],
      ['gitopsRevision', 'JANGAR_GITOPS_REVISION', commit],
      [
        'sourceRun',
        'JANGAR_SOURCE_CI_RUN_ID',
        "${{ quote(imageFrom(vars.imageRepo).Annotations['ai.proompteng.github-actions-run-id']) }}",
      ],
      [
        'sourceConclusion',
        'JANGAR_SOURCE_CI_CONCLUSION',
        "${{ quote(imageFrom(vars.imageRepo).Annotations['ai.proompteng.github-actions-build-conclusion']) }}",
      ],
      ['manifestDigest', 'JANGAR_MANIFEST_IMAGE_DIGEST', digest],
      ['servingCommit', 'JANGAR_SERVING_BUILD_COMMIT', commit],
      ['servingDigest', 'JANGAR_SERVING_IMAGE_DIGEST', digest],
    ] as const
    for (const [index, name, value] of proof) {
      expect(env.filter((entry) => entry.name === name)).toHaveLength(1)
      expect(readEnv?.config.outputs).toContainEqual({
        name: index,
        fromExpression: `string(findIndex(spec.template.spec.containers[0].env, .name == '${name}'))`,
      })
      expect(writeEnv?.config.updates).toContainEqual({
        key: `\${{ 'spec.template.spec.containers.0.env.' + string(outputs.jangarDeployment.${index}) + '.value' }}`,
        value,
      })
    }
    expect(writeEnv?.config.updates).toHaveLength(proof.length)
    expectYamlUpdate('agents', './out/argocd/applications/agents/values.yaml', [
      'controllers.image.repository',
      'controllers.image.tag',
      'controllers.image.digest',
      'controlPlane.env.vars.AGENTS_SOURCE_CI_RUN_ID',
      'controlPlane.env.vars.AGENTS_SOURCE_CI_CONCLUSION',
    ])
    const agentsSteps = stageMap.get('agents')?.spec?.promotionTemplate?.spec?.steps as Array<Record<string, any>>
    const agentsProofUpdate = agentsSteps.find(
      (step) => step.uses === 'yaml-update' && step.config?.path === './out/argocd/applications/agents/values.yaml',
    )
    const agentsProofValues = Object.fromEntries(
      (agentsProofUpdate?.config?.updates ?? []).map((update: Record<string, any>) => [update.key, update.value]),
    )
    expect(agentsProofValues['controlPlane.env.vars.AGENTS_SOURCE_CI_RUN_ID']).toBe(
      "${{ quote(imageFrom(vars.agentsControlPlaneImage).Annotations['ai.proompteng.github-actions-run-id']) }}",
    )
    expect(agentsProofValues['controlPlane.env.vars.AGENTS_SOURCE_CI_CONCLUSION']).toBe(
      "${{ quote(imageFrom(vars.agentsControlPlaneImage).Annotations['ai.proompteng.github-actions-build-conclusion']) }}",
    )
    for (const key of [
      'controlPlane.env.vars.AGENTS_SOURCE_HEAD_SHA',
      'controlPlane.env.vars.AGENTS_GITOPS_REVISION',
      'controlPlane.env.vars.AGENTS_SERVING_BUILD_COMMIT',
    ]) {
      expect(agentsProofValues[key]).toBe('${{ commitFrom(vars.gitRepo).ID }}')
    }
    expectYamlUpdate('agents', './out/argocd/applications/agents/anypi-agentprovider.yaml', ['spec.workload.image'])
    const anypiUpdate = agentsSteps.find(
      (step) =>
        step.uses === 'yaml-update' &&
        step.config?.path === './out/argocd/applications/agents/anypi-agentprovider.yaml',
    )
    expect(anypiUpdate?.config?.updates).toEqual([
      {
        key: 'spec.workload.image',
        value: '${{ vars.anypiImage }}:${{ imageFrom(vars.anypiImage).Tag }}@${{ imageFrom(vars.anypiImage).Digest }}',
      },
    ])
    const torghutSteps = stageMap.get('torghut')?.spec?.promotionTemplate?.spec?.steps as Array<Record<string, any>>
    const targets = torghutSteps.filter((step) => step.uses === 'yaml-update').map((step) => step.config.path)
    const root = './out/argocd/applications/torghut/'
    expect(targets).toEqual(
      [
        'notebooks/values.yaml',
        'clickhouse/kustomization.yaml',
        'clickhouse/signal-publisher-cronjob.yaml',
        'ta/flinkdeployment.yaml',
        'market-data-archive/flinkdeployment.yaml',
        'ws/deployment.yaml',
      ].map((path) => root + path),
    )
    const active = YAML.parse(readRepoFile('argocd/applications/torghut/kustomization.yaml')).resources
    for (const target of targets) expect(active).toContain(target.slice(root.length).split('/')[0])
    const torghutApp = applicationSetElements.find((app) => app.name === 'torghut')
    expect(torghutApp).toBeDefined()
    expect(torghutApp).not.toHaveProperty('ignoreDifferences')
    expect(stagesSource).not.toContain('restartNonce')
    expect(stagesSource).not.toContain('restartedAt')
    expect(stagesSource).not.toContain('updateTimestamp')
    expect(analysisKustomization).toMatch(/digest: sha256:[0-9a-f]{64}/)
    expect(analysisKustomization).not.toContain('newTag:')
    expect(pullRequestWorkflow).toContain('analysis@sha256:[0-9a-f]{64}')
  })
})
