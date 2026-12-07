import { appendFileSync } from 'node:fs'
import { matchesPaths, parseTargets, selectAffectedRange } from '../ci/affected-inputs'

const workflow = '.github/workflows/bayn-build-push.yml'
const productApplicationSet = 'argocd/applicationsets/product.yaml'
const pageSize = 100
const generatorModifierKeys = new Set(['selector', 'template'])
const listAllowedKeys = new Set(['elements', 'template'])
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const isCommit = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && !/^0+$/.test(value)

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === 'number' && !Number.isFinite(item)) {
      throw new Error('Non-finite number in ApplicationSet snapshot')
    }
    return isRecord(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item
  })

const normalizeRepoPath = (value: string): string =>
  value
    .trim()
    .replace(/^\.\/+/, '')
    .replace(/\/+$/, '')

const isBaynApplicationElement = (element: Record<string, unknown>): boolean => {
  if (element.name === 'bayn') return true
  if (typeof element.path === 'string') {
    const path = normalizeRepoPath(element.path)
    if (path === 'argocd/applications/bayn' || path.startsWith('argocd/applications/bayn/')) return true
  }
  if (element.targetRevision === 'kargo/bayn') return true
  if (isRecord(element.annotations)) {
    const stage = element.annotations['kargo.akuity.io/authorized-stage']
    if (typeof stage === 'string' && (stage === 'bayn-release:bayn' || stage.startsWith('bayn-release:'))) return true
  }
  return false
}

// Keep all shared ApplicationSet configuration and only Bayn's declaration; fail closed on any ambiguous shape.
export const baynProductApplicationSetSnapshot = (raw: string): string | undefined => {
  let parsed: unknown
  try {
    parsed = Bun.YAML.parse(raw)
  } catch {
    return undefined
  }
  if (!isRecord(parsed) || parsed.kind !== 'ApplicationSet' || !isNonEmptyString(parsed.apiVersion)) return undefined
  if (!isRecord(parsed.spec) || !Array.isArray(parsed.spec.generators) || parsed.spec.generators.length !== 1)
    return undefined

  let appElementLists = 0

  const projectGenerator = (generator: unknown): Record<string, unknown> | undefined => {
    if (!isRecord(generator)) return undefined
    const activeTypes = Object.keys(generator).filter((key) => !generatorModifierKeys.has(key))
    if (activeTypes.length !== 1) return undefined
    const [kind] = activeTypes

    if (kind === 'matrix') {
      const matrix = generator.matrix
      if (!isRecord(matrix) || !Array.isArray(matrix.generators) || matrix.generators.length === 0) return undefined
      const projected: Record<string, unknown>[] = []
      for (const child of matrix.generators) {
        const next = projectGenerator(child)
        if (!next) return undefined
        projected.push(next)
      }
      return { ...generator, matrix: { ...matrix, generators: projected } }
    }

    if (kind === 'list') {
      const list = generator.list
      if (
        !isRecord(list) ||
        Object.keys(list).some((key) => !listAllowedKeys.has(key)) ||
        !Array.isArray(list.elements) ||
        !list.elements.every(isRecord)
      )
        return undefined
      const looksLikeApplications = list.elements.some(
        (element) =>
          typeof element.name === 'string' || typeof element.path === 'string' || isBaynApplicationElement(element),
      )
      if (!looksLikeApplications) return generator

      if (!list.elements.every((element) => isNonEmptyString(element.name) && isNonEmptyString(element.path)))
        return undefined
      const baynElements = list.elements.filter(isBaynApplicationElement)
      if (baynElements.length !== 1) return undefined
      appElementLists += 1
      return { ...generator, list: { ...list, elements: baynElements } }
    }

    return undefined
  }

  const generators: Record<string, unknown>[] = []
  for (const generator of parsed.spec.generators) {
    const projected = projectGenerator(generator)
    if (!projected) return undefined
    generators.push(projected)
  }
  if (appElementLists !== 1) return undefined

  try {
    return canonical({ ...parsed, spec: { ...parsed.spec, generators } })
  } catch {
    return undefined
  }
}

export type ProductApplicationSetDecision = 'unchanged' | 'changed' | 'indeterminate'

export const evaluateProductApplicationSetChange = (
  baseRaw: string | undefined,
  headRaw: string | undefined,
): ProductApplicationSetDecision => {
  if (baseRaw === undefined || headRaw === undefined) return 'indeterminate'
  const baseSnapshot = baynProductApplicationSetSnapshot(baseRaw)
  const headSnapshot = baynProductApplicationSetSnapshot(headRaw)
  if (baseSnapshot === undefined || headSnapshot === undefined) return 'indeterminate'
  return baseSnapshot === headSnapshot ? 'unchanged' : 'changed'
}

const readGitFile = (revision: string, path: string): string | undefined => {
  const result = Bun.spawnSync(['git', 'show', `${revision}:${path}`])
  if (result.exitCode !== 0) return undefined
  return result.stdout.toString()
}

const apiRows = (endpoint: string, query: string): Record<string, unknown>[] => {
  const result = Bun.spawnSync(['gh', 'api', endpoint, '--jq', query])
  if (result.exitCode !== 0) throw new Error(`Could not read ${endpoint}: ${result.stderr.toString().trim()}`)
  const rows: unknown = JSON.parse(result.stdout.toString())
  if (!Array.isArray(rows) || !rows.every(isRecord)) throw new Error(`Invalid Bayn publication history at ${endpoint}`)
  return rows
}

const commonAncestor = (head: string, source: string): string | undefined => {
  // A retained run can reference a commit no longer reachable in this checkout.
  if (Bun.spawnSync(['git', 'cat-file', '-e', `${source}^{commit}`]).exitCode !== 0) return undefined
  const result = Bun.spawnSync(['git', 'merge-base', head, source])
  if (result.exitCode === 1) return undefined
  if (result.exitCode !== 0) throw new Error(`Could not compare ${head} and ${source}: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

const planPublication = (env: NodeJS.ProcessEnv): boolean => {
  // The workflow's source guard admits explicit recovery before reaching this planner.
  if (env.GITHUB_EVENT_NAME === 'workflow_dispatch') return true
  const head = env.GITHUB_SHA
  const repository = env.GITHUB_REPOSITORY
  if (env.GITHUB_EVENT_NAME !== 'push' || !isCommit(head) || !repository)
    throw new Error('Bayn publication planning requires the exact main push revision and repository')

  const actions = `repos/${repository}/actions`
  // The Actions search endpoint serves at most 1,000 results. Stop as soon as a release is proven.
  for (let page = 1; page <= 1000 / pageSize; page++) {
    const runs = apiRows(
      `${actions}/workflows/bayn-build-push.yml/runs?branch=main&status=success&per_page=${pageSize}&page=${page}`,
      '.workflow_runs | map({id, run_attempt, head_sha, head_branch, event, conclusion})',
    )
    for (const run of runs) {
      if (
        run.head_branch !== 'main' ||
        run.conclusion !== 'success' ||
        (run.event !== 'push' && run.event !== 'workflow_dispatch')
      )
        continue
      const { id, run_attempt: attempt, head_sha: source } = run
      if (!isPositiveInteger(id) || !isPositiveInteger(attempt) || !isCommit(source))
        throw new Error('Invalid Bayn publication run ID, attempt or revision')
      const ancestor = commonAncestor(head, source)
      if (ancestor !== head && ancestor !== source) continue

      // A dependency-only skip can succeed as a workflow without publishing any images.
      const publishers = apiRows(
        `${actions}/runs/${id}/attempts/${attempt}/jobs?per_page=100`,
        '.jobs | map(select(.name == "publish-cohort") | {status, conclusion, head_sha})',
      )
      if (
        !publishers.some((job) => job.status === 'completed' && job.conclusion === 'success' && job.head_sha === source)
      )
        continue

      console.log(`Verified Bayn publication base: ${source} (run ${id}, attempt ${attempt})`)
      if (ancestor === head) return false // Already published or superseded by a published descendant.
      const targets = parseTargets("image: ['', 'services/bayn']", '', workflow, 'push')
      const imageTarget = targets.image
      if (!imageTarget) throw new Error('Missing Bayn publication target')
      const watchesProductApplicationSet = matchesPaths(productApplicationSet, imageTarget.paths)
      const nonApplicationSetTargets = watchesProductApplicationSet
        ? {
            image: {
              ...imageTarget,
              paths: [...imageTarget.paths, `!${productApplicationSet}`],
            },
          }
        : targets
      const { files, affected } = selectAffectedRange('push', source, head, nonApplicationSetTargets, true)
      if (affected.image === true) return true
      if (!watchesProductApplicationSet || !files.includes(productApplicationSet)) return false

      const decision = evaluateProductApplicationSetChange(
        readGitFile(source, productApplicationSet),
        readGitFile(head, productApplicationSet),
      )
      if (decision === 'unchanged') {
        console.log(`${productApplicationSet} changed outside Bayn scope; skipping cohort publication.`)
        return false
      }
      if (decision === 'indeterminate') {
        console.warn(
          `::warning::Could not semantically compare ${productApplicationSet} for Bayn between ${source} and ${head}; building the full cohort.`,
        )
      }
      return true
    }
    if (runs.length < pageSize) break
  }

  // Never use the previous push as a substitute: coalescing may have dropped that run.
  console.warn('::warning::No verified Bayn cohort in available main history; building the full cohort.')
  return true
}

if (import.meta.main) {
  const output = process.env.GITHUB_OUTPUT
  if (!output) throw new Error('Bayn publication planning requires GITHUB_OUTPUT')
  const image = planPublication(process.env)
  console.log(`Bayn cohort affected: ${image}`)
  appendFileSync(output, `image=${image}\n`)
}
