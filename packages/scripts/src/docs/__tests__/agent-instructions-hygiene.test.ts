import { describe, expect, it } from 'bun:test'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { parseAllDocuments } from 'yaml'

import { repoRoot } from '../../shared/cli'

const MAX_ROOT_AGENTS_BYTES = 2500

const PRUNED_AGENT_PATHS = [
  'CLAUDE.md',
  'services/bayn/AGENTS.md',
  'services/bayn/research/AGENTS.md',
  'services/torghut/AGENTS.md',
  'services/tuslagch/AGENTS.md',
  'skills',
  '.agents/skills',
  'docs/tooling.md',
  'docs/codex-mcp-bridge.md',
  'docs/codex-workflow.md',
  'docs/jangar/jangar-application-dependency-tree.md',
  'docs/nats-agent-communications-plan.md',
  'docs/agents/anypi-prompt-eval.md',
  'docs/repo-cleanup-audit-2026-11-27.md',
] as const

const RETIRED_STALE_DOCS = [
  'docs/bayn/signal-adjusted-daily-publications.md',
  'docs/bayn/history/milestone-1-evidence.md',
  'docs/bayn/alpha-r1-research-plan.md',
  'docs/bayn/stop-floor-reward-risk-cutover.md',
  'docs/ci/build-push-latency-audit-2026-11-27.md',
  'docs/ci/tmpfs-nix-oci-matrix.md',
  'docs/cleanup/cluster-workload-pruning-plan-2026-11-27.md',
  'docs/cleanup/packages-dependency-audit-2026-11-27.md',
  'docs/platform/connection-experience-plan.md',
  'docs/tengri/relay-staged-rollout.md',
  'docs/jangar/github-pr-review-in-app.md',
  'docs/nats-agent-communications-workstreams.md',
  'docs/shirya/shirya-library-selection-research.md',
  'docs/shirya/shirya-local-first-spreadsheet-design.md',
  'docs/shirya/shirya-near-excel-ux-parity-design.md',
  'docs/bilig-deployment-contract.md',
  'docs/bilig-observability-contract.md',
  'docs/bilig-rollout-gates.md',
  'docs/torghut/feature-flags-rollout.md',
  'docs/torghut/jangar-quant-write-pressure-remediation.md',
  'docs/bayn/archive/system-audit-2026-11-08.md',
  'docs/bayn/archive/session-investigation-2026-11-16.md',
  'docs/bayn/archive/jev-typesafe-usage-2026-10-18.md',
  'docs/bayn/archive/feed-research-2026-10-13.md',
  'docs/bayn/archive/performance-stalls-2026-11-09.md',
  'docs/bayn/archive/entry-evidence-replay-2026-10-29.md',
] as const

const RETIRED_ROOT_SCRIPTS = ['app:deploy', 'ansible', 'harvester:apply', 'k:install', 'k:bootstrap'] as const

const DRIFTED_VERSION_PATTERNS = [/\bNode\.js\s+\d+\.\d+/i, /\bBun\s+\d+\.\d+/i, /\bGo\s+\d+\.\d+/i] as const

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.air',
  'dist',
  'build',
  '.next',
  '.turbo',
  '.nitro',
  '.output',
  'target',
  '.venv',
  '.cache',
])

const walkFiles = (directory: string, predicate: (name: string) => boolean): string[] => {
  const results: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      results.push(...walkFiles(join(directory, entry.name), predicate))
      continue
    }
    if (entry.isFile() && predicate(entry.name)) {
      results.push(join(directory, entry.name))
    }
  }
  return results
}

const countOccurrences = (haystack: string, needle: string): number => haystack.split(needle).length - 1

describe('Agent instruction hygiene and executable contract boundaries', () => {
  it('keeps root AGENTS.md concise and free of drifted toolchain version prose', () => {
    const agentsPath = join(repoRoot, 'AGENTS.md')
    const bytes = statSync(agentsPath).size
    const content = readFileSync(agentsPath, 'utf8')

    expect(bytes).toBeLessThanOrEqual(MAX_ROOT_AGENTS_BYTES)
    for (const pattern of DRIFTED_VERSION_PATTERNS) {
      expect(content).not.toMatch(pattern)
    }
  })

  it('keeps pruned unstructured agent instructions, skills, and stale docs deleted', () => {
    for (const rel of PRUNED_AGENT_PATHS) {
      expect(existsSync(join(repoRoot, rel)), `${rel} failed ablation/hygiene pruning and must stay deleted`).toBe(
        false,
      )
    }
  })

  it('keeps retired Wave 2 stale docs deleted and unreferenced across docs/', () => {
    const docsContent = walkFiles(join(repoRoot, 'docs'), (name) => name.endsWith('.md'))
      .map((path) => readFileSync(path, 'utf8'))
      .join('\n')

    for (const rel of RETIRED_STALE_DOCS) {
      expect(existsSync(join(repoRoot, rel)), `${rel} is retired and must stay deleted`).toBe(false)
      expect(docsContent, `${rel} must not be referenced in docs/`).not.toContain(rel)
      const basename = rel.split('/').at(-1)!
      expect(docsContent, `${basename} must not be referenced in docs/`).not.toContain(basename)
    }

    expect(existsSync(join(repoRoot, 'docs/bayn/history'))).toBe(false)
    expect(existsSync(join(repoRoot, 'docs/shirya'))).toBe(false)
  })

  it('retains shipped runtime agent assets that are product payloads rather than coding-agent prose', () => {
    expect(existsSync(join(repoRoot, 'argocd/applications/hermes/bootstrap/AGENTS.md'))).toBe(true)
    expect(existsSync(join(repoRoot, 'packages/temporal-bun-sdk/skills/temporal/SKILL.md'))).toBe(true)
  })

  it('forbids false-green exit masking in verification scripts across workspace package.json files', () => {
    const packageFiles = walkFiles(repoRoot, (name) => name === 'package.json')
    expect(packageFiles.length).toBeGreaterThanOrEqual(30)

    const violations: string[] = []
    for (const file of packageFiles) {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { scripts?: Record<string, unknown> }
      const scripts = parsed.scripts ?? {}
      for (const [name, command] of Object.entries(scripts)) {
        if (typeof command !== 'string') continue
        const rel = relative(repoRoot, file)
        if (/^(lint|test|typecheck|check)(:|$)/.test(name) && /(\|\||;)\s*true\b/.test(command)) {
          violations.push(`${rel} scripts.${name}: ${command}`)
        } else if (/^tsc(:|$)/.test(name) && /(\|\||;)\s*true\s*$/.test(command)) {
          violations.push(`${rel} scripts.${name}: ${command}`)
        }
      }
    }

    expect(violations).toEqual([])
  })

  it('prevents duplicated cdk8s synth checks and nonexistent proto script filters in CI workflows', () => {
    const cdk8sWorkflow = readFileSync(join(repoRoot, '.github/workflows/cdk8s-manifests.yml'), 'utf8')
    const prWorkflow = readFileSync(join(repoRoot, '.github/workflows/pull-request.yml'), 'utf8')
    const bufWorkflow = readFileSync(join(repoRoot, '.github/workflows/buf-ci.yml'), 'utf8')

    expect(countOccurrences(cdk8sWorkflow, 'synth:check -- --all')).toBe(1)
    expect(countOccurrences(prWorkflow, 'synth:check -- --all')).toBe(1)
    expect(bufWorkflow).not.toContain('scripts/generate-proto.sh')
  })

  it('blocks retired direct-cluster deployment and legacy root infrastructure commands', () => {
    const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      scripts?: Record<string, unknown>
    }
    const scriptNames = Object.keys(rootPkg.scripts ?? {})

    for (const forbidden of RETIRED_ROOT_SCRIPTS) {
      expect(scriptNames, `root package.json must not reintroduce ${forbidden}`).not.toContain(forbidden)
    }
    expect(scriptNames.filter((name) => name.startsWith('tf:'))).toEqual([])
    expect(existsSync(join(repoRoot, 'packages/scripts/src/app/deploy-service.ts'))).toBe(false)

    const schematicDocker = readFileSync(join(repoRoot, 'packages/schematic/src/docker/index.ts'), 'utf8')
    expect(schematicDocker).not.toContain('kubectl')
  })

  it('keeps the top-level archive deleted and unreferenced from Talos/KubeVirt docs', () => {
    expect(existsSync(join(repoRoot, 'archive'))).toBe(false)
    const talosDoc = readFileSync(join(repoRoot, 'docs/jangar/self-hosted-model-kubevirt-talos.md'), 'utf8')
    expect(talosDoc).not.toMatch(/\barchive\//)
  })

  it('pins Kargo external image exceptions in warehouses.yaml to exact registry repos', () => {
    const raw = readFileSync(join(repoRoot, 'argocd/applications/kargo/warehouses.yaml'), 'utf8')
    const warehouses = parseAllDocuments(raw)
      .map((doc) => doc.toJSON() as Record<string, unknown> | null)
      .filter((doc): doc is Record<string, unknown> => doc !== null && doc['kind'] === 'Warehouse')

    const findImageSub = (name: string): Record<string, unknown> | undefined => {
      const wh = warehouses.find(
        (entry) => (entry['metadata'] as Record<string, unknown> | undefined)?.['name'] === name,
      )
      const subs = (wh?.['spec'] as Record<string, unknown> | undefined)?.['subscriptions']
      if (!Array.isArray(subs)) return undefined
      const imageEntry = subs.find(
        (sub): sub is { image: Record<string, unknown> } =>
          typeof sub === 'object' && sub !== null && 'image' in sub && typeof sub.image === 'object',
      )
      return imageEntry?.image
    }

    const analysis = findImageSub('analysis')
    expect(analysis?.['repoURL']).toBe('registry.ide-newton.ts.net/lab/analysis')
    expect(analysis?.['imageSelectionStrategy']).toBe('Digest')
    expect(analysis?.['constraint']).toBe('latest')

    const bilig = findImageSub('bilig')
    expect(bilig?.['repoURL']).toBe('registry.ide-newton.ts.net/lab/bilig-app')
    expect(bilig?.['imageSelectionStrategy']).toBe('NewestBuild')
    expect(bilig?.['allowTagsRegexes']).toEqual(['^[0-9a-f]{40}$'])
  })
})
