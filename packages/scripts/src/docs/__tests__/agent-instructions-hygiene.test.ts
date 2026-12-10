import { describe, expect, it } from 'bun:test'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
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

const DRIFTED_VERSION_PATTERNS = [/\bNode\.js\s+\d+\.\d+/i, /\bBun\s+\d+\.\d+/i, /\bGo\s+\d+\.\d+/i] as const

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

  it('retains shipped runtime agent assets that are product payloads rather than coding-agent prose', () => {
    expect(existsSync(join(repoRoot, 'argocd/applications/hermes/bootstrap/AGENTS.md'))).toBe(true)
    expect(existsSync(join(repoRoot, 'packages/temporal-bun-sdk/skills/temporal/SKILL.md'))).toBe(true)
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
