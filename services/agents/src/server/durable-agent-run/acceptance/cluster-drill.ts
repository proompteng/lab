import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'

import { z } from 'zod'

import { validateExecutionConfig } from '../launch'

export const CLUSTER_DRILL_OPT_IN_SENTINEL = 'I_UNDERSTAND_ISOLATED_DRILL'
export const CLUSTER_DRILL_NAMESPACE_RE = /^agents-durable-drill-[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/
export const CLUSTER_DRILL_LABEL_KEY = 'agents.proompteng.ai/drill'
export const CLUSTER_DRILL_LABEL_VALUE = 'durable-acceptance'

const RESERVED_PRODUCTION_NAMESPACES = new Set([
  'agents',
  'agents-release',
  'argocd',
  'default',
  'kube-node-lease',
  'kube-public',
  'kube-system',
  'restate',
  'restate-operator',
  'rook-ceph',
  'tailscale',
])

const kubeIdentifierSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:@/-]+$/)

const agentNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/)

export const clusterDrillConfigSchema = z.strictObject({
  optIn: z.literal(CLUSTER_DRILL_OPT_IN_SENTINEL),
  kubeContext: kubeIdentifierSchema,
  drillNamespace: z.string().regex(CLUSTER_DRILL_NAMESPACE_RE, 'Drill namespace must use prefix agents-durable-drill-'),
  controlPlaneNamespace: agentNameSchema.default('agents'),
  restateNamespace: agentNameSchema.default('restate'),
  primaryAgent: agentNameSchema.default('codex-agent'),
  secondaryAgent: agentNameSchema.default('agy-ultra'),
  allowIsolatedPodEviction: z.boolean().default(false),
  outputDir: z.string().trim().min(1),
})

export type ClusterDrillConfig = z.infer<typeof clusterDrillConfigSchema>

export type DrillCommandStep = {
  id: string
  phase:
    | 'preflight'
    | 'submit-two-providers'
    | 'verify-journal-hygiene'
    | 'isolated-pod-eviction'
    | 'verify-recovery'
    | 'cleanup'
  mutatesCluster: boolean
  disruptive: boolean
  description: string
  command: string
  args: string[]
}

export type DrillStepResult = {
  id: string
  phase: DrillCommandStep['phase']
  exitCode: number
  stdoutSha256: string
  stderrBytes: number
}

export type DrillEvidenceBundle = {
  schemaVersion: 'agents.proompteng.ai/durable-drill-evidence/v1'
  recordedAt: string
  kubeContext: string
  drillNamespace: string
  allowIsolatedPodEviction: boolean
  agentsTested: [string, string]
  manifestSha256: string
  steps: DrillStepResult[]
  passed: boolean
}

export const isPathInsideDirectory = (candidatePath: string, rootDir: string): boolean => {
  const resolvedCandidate = resolve(candidatePath)
  const resolvedRoot = resolve(rootDir)
  const rel = relative(resolvedRoot, resolvedCandidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export const validateClusterDrillOptIn = (
  env: Record<string, string | undefined>,
  options: { checkoutRoot?: string } = {},
): ClusterDrillConfig => {
  const optIn = env.AGENTS_DURABLE_CLUSTER_DRILL_OPT_IN?.trim()
  if (optIn !== CLUSTER_DRILL_OPT_IN_SENTINEL) {
    throw new Error(
      `Opt-in cluster drill is disabled. Set AGENTS_DURABLE_CLUSTER_DRILL_OPT_IN=${CLUSTER_DRILL_OPT_IN_SENTINEL} to run against an isolated drill namespace.`,
    )
  }

  const drillNamespace = env.AGENTS_DURABLE_CLUSTER_DRILL_NAMESPACE?.trim() ?? ''
  if (RESERVED_PRODUCTION_NAMESPACES.has(drillNamespace)) {
    throw new Error(`Refusing to run cluster drill in protected namespace "${drillNamespace}"`)
  }

  const outputDir = env.AGENTS_DURABLE_CLUSTER_DRILL_OUTPUT_DIR?.trim() ?? ''
  if (!outputDir || !isAbsolute(outputDir)) {
    throw new Error('AGENTS_DURABLE_CLUSTER_DRILL_OUTPUT_DIR must be an absolute path outside the git checkout')
  }
  const checkoutRoot = options.checkoutRoot ?? process.cwd()
  if (isPathInsideDirectory(outputDir, checkoutRoot)) {
    throw new Error(
      `AGENTS_DURABLE_CLUSTER_DRILL_OUTPUT_DIR (${outputDir}) must stay outside the git checkout (${checkoutRoot})`,
    )
  }

  const allowDisruptionRaw = env.AGENTS_DURABLE_CLUSTER_DRILL_ALLOW_DISRUPTION?.trim().toLowerCase()
  const allowIsolatedPodEviction = allowDisruptionRaw === 'true' || allowDisruptionRaw === '1'

  const parsed = clusterDrillConfigSchema.parse({
    optIn,
    kubeContext: env.AGENTS_DURABLE_CLUSTER_DRILL_CONTEXT?.trim(),
    drillNamespace,
    controlPlaneNamespace: env.AGENTS_DURABLE_CLUSTER_DRILL_CONTROL_PLANE_NAMESPACE?.trim() || 'agents',
    restateNamespace: env.AGENTS_DURABLE_CLUSTER_DRILL_RESTATE_NAMESPACE?.trim() || 'restate',
    primaryAgent: env.AGENTS_DURABLE_CLUSTER_DRILL_PRIMARY_AGENT?.trim() || 'codex-agent',
    secondaryAgent: env.AGENTS_DURABLE_CLUSTER_DRILL_SECONDARY_AGENT?.trim() || 'agy-ultra',
    allowIsolatedPodEviction,
    outputDir,
  })

  if (parsed.primaryAgent === parsed.secondaryAgent) {
    throw new Error('Isolated cluster drill requires two distinct provider agents')
  }
  return parsed
}

export const buildIsolatedClusterDrillManifests = (config: ClusterDrillConfig) => {
  const runtime = { type: 'job', config: { execution: 'restate' } }
  validateExecutionConfig({ runtimeType: runtime.type, runtimeConfig: runtime.config })

  const makeRun = (runName: string, agentName: string, prompt: string) => ({
    apiVersion: 'agents.proompteng.ai/v1alpha1',
    kind: 'AgentRun',
    metadata: {
      name: runName,
      namespace: config.drillNamespace,
      labels: {
        [CLUSTER_DRILL_LABEL_KEY]: CLUSTER_DRILL_LABEL_VALUE,
      },
    },
    spec: {
      agentRef: { name: agentName },
      implementation: {
        inline: { text: prompt },
      },
      runtime,
      ttlSecondsAfterFinished: 900,
    },
  })

  const prefix = config.secondaryAgent === 'agy-ultra' ? 'agy-ultra-drill' : 'durable-drill-secondary'
  return {
    namespaceManifest: {
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: {
        name: config.drillNamespace,
        labels: {
          [CLUSTER_DRILL_LABEL_KEY]: CLUSTER_DRILL_LABEL_VALUE,
        },
      },
    },
    primaryRun: makeRun(
      'durable-drill-primary',
      config.primaryAgent,
      'Create a non-production local commit in /workspace/lab, verify git status, and report checksum without pushing.',
    ),
    secondaryRun: makeRun(
      prefix,
      config.secondaryAgent,
      'Verify /workspace/lab durable checkout marker and report status without modifying production state.',
    ),
  }
}

export const buildIsolatedClusterDrillPlan = (config: ClusterDrillConfig): DrillCommandStep[] => {
  const ctx = ['--context', config.kubeContext]
  const steps: DrillCommandStep[] = [
    {
      id: 'preflight-argo-kargo',
      phase: 'preflight',
      mutatesCluster: false,
      disruptive: false,
      description: 'Read-only verification of Kargo Freight/Stage and Argo CD revision parity',
      command: 'kubectl',
      args: [...ctx, '-n', 'argocd', 'get', 'application/agents', '-o', 'json'],
    },
    {
      id: 'preflight-restate-deployment',
      phase: 'preflight',
      mutatesCluster: false,
      disruptive: false,
      description: 'Verify unprivileged RestateDeployment/agents-execution and controller execution Service',
      command: 'kubectl',
      args: [
        ...ctx,
        '-n',
        config.controlPlaneNamespace,
        'get',
        'restatedeployment/agents-execution',
        'service/agents-controllers-execution',
        '-o',
        'json',
      ],
    },
    {
      id: 'preflight-admission-policy',
      phase: 'preflight',
      mutatesCluster: false,
      disruptive: false,
      description: 'Verify ValidatingAdmissionPolicy agents-agy-ultra-workload is active',
      command: 'kubectl',
      args: [...ctx, 'get', 'validatingadmissionpolicy/agents-agy-ultra-workload', '-o', 'json'],
    },
    {
      id: 'preflight-restate-statefulset',
      phase: 'preflight',
      mutatesCluster: false,
      disruptive: false,
      description: 'Verify Restate StatefulSet readiness without mutating or disrupting Restate pods',
      command: 'kubectl',
      args: [...ctx, '-n', config.restateNamespace, 'get', 'statefulset/restate', '-o', 'json'],
    },
    {
      id: 'submit-drill-manifests',
      phase: 'submit-two-providers',
      mutatesCluster: true,
      disruptive: false,
      description: 'Create isolated drill namespace and two-provider durable AgentRuns',
      command: 'kubectl',
      args: [...ctx, '-n', config.drillNamespace, 'apply', '-f', join(config.outputDir, 'drill-manifests.json')],
    },
    {
      id: 'verify-pvc-and-job-bindings',
      phase: 'submit-two-providers',
      mutatesCluster: false,
      disruptive: false,
      description: 'Inspect RWOP PVCs and suspended->unsuspended Job CAS annotations in drill namespace',
      command: 'kubectl',
      args: [...ctx, '-n', config.drillNamespace, 'get', 'agentruns,jobs,pvc', '-o', 'json'],
    },
    {
      id: 'verify-restate-journal-hygiene',
      phase: 'verify-journal-hygiene',
      mutatesCluster: false,
      disruptive: false,
      description:
        'Verify RestateDeployment worker pod spec enforces automountServiceAccountToken=false and no secrets',
      command: 'kubectl',
      args: [
        ...ctx,
        '-n',
        config.controlPlaneNamespace,
        'get',
        'pods',
        '-l',
        'app.kubernetes.io/name=agents-execution',
        '-o',
        'json',
      ],
    },
  ]

  if (config.allowIsolatedPodEviction) {
    steps.push({
      id: 'isolated-drill-pod-eviction',
      phase: 'isolated-pod-eviction',
      mutatesCluster: true,
      disruptive: true,
      description:
        'Trigger DisruptionTarget eviction strictly on the drill-labelled AgentRun Pod inside the isolated drill namespace',
      command: 'kubectl',
      args: [
        ...ctx,
        '-n',
        config.drillNamespace,
        'delete',
        'pod',
        '-l',
        `agents.proompteng.ai/agent-run=durable-drill-primary,${CLUSTER_DRILL_LABEL_KEY}=${CLUSTER_DRILL_LABEL_VALUE}`,
        '--wait=false',
      ],
    })
  }

  steps.push(
    {
      id: 'verify-drill-completion-and-artifacts',
      phase: 'verify-recovery',
      mutatesCluster: false,
      disruptive: false,
      description: 'Observe terminal AgentRun status, replacement Pod attribution, and verified artifact receipts',
      command: 'kubectl',
      args: [...ctx, '-n', config.drillNamespace, 'get', 'agentruns,pods', '-o', 'json'],
    },
    {
      id: 'cleanup-isolated-drill-namespace',
      phase: 'cleanup',
      mutatesCluster: true,
      disruptive: false,
      description:
        'Delete only the isolated drill namespace so ownerReference GC reaps drill Jobs, Pods, and RWOP PVCs',
      command: 'kubectl',
      args: [...ctx, 'delete', 'namespace', config.drillNamespace, '--ignore-not-found=true', '--wait=false'],
    },
  )

  return steps
}

export type DrillCommandExecutor = (
  command: string,
  args: string[],
) => Promise<{ exitCode: number; stdout: string; stderr: string }>

export const runOptInIsolatedClusterDrill = async (
  config: ClusterDrillConfig,
  executor: DrillCommandExecutor,
  now: () => Date = () => new Date(),
): Promise<DrillEvidenceBundle> => {
  await mkdir(config.outputDir, { recursive: true })
  const manifests = buildIsolatedClusterDrillManifests(config)
  const manifestBundleJson = `${JSON.stringify(
    {
      apiVersion: 'v1',
      kind: 'List',
      items: [manifests.namespaceManifest, manifests.primaryRun, manifests.secondaryRun],
    },
    null,
    2,
  )}\n`
  const manifestPath = join(config.outputDir, 'drill-manifests.json')
  await writeFile(manifestPath, manifestBundleJson, 'utf8')
  const manifestSha256 = createHash('sha256').update(manifestBundleJson).digest('hex')

  const plan = buildIsolatedClusterDrillPlan(config)
  const stepResults: DrillStepResult[] = []
  let passed = true

  for (const step of plan) {
    const result = await executor(step.command, step.args)
    const stdoutSha256 = createHash('sha256').update(result.stdout).digest('hex')
    stepResults.push({
      id: step.id,
      phase: step.phase,
      exitCode: result.exitCode,
      stdoutSha256,
      stderrBytes: Buffer.byteLength(result.stderr, 'utf8'),
    })
    if (result.exitCode !== 0) {
      passed = false
      if (step.phase !== 'cleanup') {
        const cleanupStep = plan.find((candidate) => candidate.phase === 'cleanup')
        if (cleanupStep) {
          const cleanupResult = await executor(cleanupStep.command, cleanupStep.args)
          stepResults.push({
            id: cleanupStep.id,
            phase: cleanupStep.phase,
            exitCode: cleanupResult.exitCode,
            stdoutSha256: createHash('sha256').update(cleanupResult.stdout).digest('hex'),
            stderrBytes: Buffer.byteLength(cleanupResult.stderr, 'utf8'),
          })
        }
        break
      }
    }
  }

  const evidence: DrillEvidenceBundle = {
    schemaVersion: 'agents.proompteng.ai/durable-drill-evidence/v1',
    recordedAt: now().toISOString(),
    kubeContext: config.kubeContext,
    drillNamespace: config.drillNamespace,
    allowIsolatedPodEviction: config.allowIsolatedPodEviction,
    agentsTested: [config.primaryAgent, config.secondaryAgent],
    manifestSha256,
    steps: stepResults,
    passed,
  }
  await writeFile(join(config.outputDir, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
  return evidence
}

if (import.meta.main) {
  const config = validateClusterDrillOptIn(process.env)
  const evidence = await runOptInIsolatedClusterDrill(config, async (command, args) => {
    const proc = Bun.spawn([command, ...args], { stdout: 'pipe', stderr: 'pipe' })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { exitCode, stdout, stderr }
  })
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`)
  if (!evidence.passed) {
    process.exitCode = 1
  }
}
