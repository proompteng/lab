import { appendFileSync } from 'node:fs'
import { matchesPaths, parseTargets, selectAffectedRange } from '../ci/affected-inputs'

const workflow = '.github/workflows/bayn-build-push.yml'
const productApplicationSet = 'argocd/applicationsets/product.yaml'
const pageSize = 100

const brokerFeedPaths = [
  'services/dorvud/gradle/**',
  'services/dorvud/gradlew',
  'services/dorvud/gradle.properties',
  'services/dorvud/settings.gradle.kts',
  'services/dorvud/build.gradle.kts',
  'services/dorvud/platform/**',
  '!services/dorvud/platform/src/test/**',
  '!services/dorvud/platform/README.md',
  'services/dorvud/websockets/**',
  '!services/dorvud/websockets/src/test/**',
  '!services/dorvud/websockets/README.md',
  'nix/images/bayn-broker-feed.nix',
  'nix/images/dorvud-jvm-service.nix',
  'nix/packages.nix',
  'flake.nix',
  'flake.lock',
  '.github/workflows/bayn-broker-feed-validation.yml',
]

type PublicationPlan = {
  readonly image: boolean
  readonly baseSha: string
  readonly brokerFeed: boolean
}

const matrixGeneratorKeys = new Set(['matrix', 'selector', 'template'])
const listGeneratorKeys = new Set(['list', 'selector', 'template'])
const matrixAllowedKeys = new Set(['generators', 'template'])
const listAllowedKeys = new Set(['elements', 'template'])
const ordinaryAppRowKeys = new Set([
  'name',
  'path',
  'namespace',
  'project',
  'targetRevision',
  'renderWithLovely',
  'cascadeResourcesOnDeletion',
  'annotations',
  'managedNamespaceMetadata',
  'syncOptions',
  'ignoreDifferences',
  'automation',
  'enabled',
])

// Reject tabs, non-LF YAML 1.1 line breaks, BOM, directives, multi-document markers, and aliases.
const unsafeRawPattern = /[\r\t\u0085\u2028\u2029\uFEFF]/
const documentBoundaryPattern = /^(?:%|(?:---|\.\.\.)(?=[ ]|$))/m
const elementsHeaderPattern = /^( *)elements:(?: &[A-Za-z0-9_-]+)?\n$/
const rowNameStartPattern = /^( *)- name: /
const ordinaryAppNamePattern = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
const ordinaryTopLevelKeyPattern = /^([A-Za-z][A-Za-z0-9]*):(?: |\n|$)/
const unsafeDroppedRowPattern = /[&*!{}]/

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const isCommit = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && !/^0+$/.test(value)
const hasOnlyKeys = (record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean =>
  Object.keys(record).every((key) => allowed.has(key))

const parseYaml = (text: string): unknown => {
  try {
    return Bun.YAML.parse(text)
  } catch {
    return undefined
  }
}

const canonical = (value: unknown): string | undefined => {
  try {
    return JSON.stringify(value, (_key, item: unknown) => {
      if (
        typeof item === 'number' &&
        (!Number.isFinite(item) || Object.is(item, -0) || Math.abs(item) > Number.MAX_SAFE_INTEGER)
      )
        throw new Error('Unsupported number')
      return isRecord(item)
        ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : item
    })
  } catch {
    return undefined
  }
}

const sameCanonical = (left: unknown, right: unknown): boolean => {
  const leftJson = canonical(left)
  return leftJson !== undefined && leftJson === canonical(right)
}

const isBaynCoreElement = (element: Record<string, unknown>): boolean => {
  if (element.name === 'bayn' || element.targetRevision === 'kargo/bayn') return true
  if (typeof element.path === 'string') {
    const path = element.path
      .trim()
      .replace(/^\.\/+/, '')
      .replace(/\/+$/, '')
    if (path === 'argocd/applications/bayn' || path.startsWith('argocd/applications/bayn/')) return true
  }
  if (isRecord(element.annotations)) {
    const stage = element.annotations['kargo.akuity.io/authorized-stage']
    if (typeof stage === 'string' && (stage === 'bayn-release:bayn' || stage.startsWith('bayn-release:'))) return true
  }
  return false
}

const isBaynScopedRow = (element: Record<string, unknown>, rawRow: string): boolean =>
  isBaynCoreElement(element) ||
  element.namespace === 'bayn' ||
  (typeof element.name === 'string' && element.name.startsWith('bayn-')) ||
  /bayn/i.test(rawRow)

const extractList = (
  generator: unknown,
): { list: Record<string, unknown>; elements: Record<string, unknown>[] } | undefined => {
  if (!isRecord(generator) || !hasOnlyKeys(generator, listGeneratorKeys) || !isRecord(generator.list)) return undefined
  const list = generator.list
  if (!hasOnlyKeys(list, listAllowedKeys) || !Array.isArray(list.elements) || !list.elements.every(isRecord))
    return undefined
  return { list, elements: list.elements }
}

const extractProductList = (parsed: unknown) => {
  if (!isRecord(parsed) || parsed.kind !== 'ApplicationSet' || !isNonEmptyString(parsed.apiVersion)) return undefined
  if (!isRecord(parsed.spec) || !Array.isArray(parsed.spec.generators) || parsed.spec.generators.length !== 1)
    return undefined
  const top = parsed.spec.generators[0]
  if (!isRecord(top) || !hasOnlyKeys(top, matrixGeneratorKeys) || !isRecord(top.matrix)) return undefined
  const matrix = top.matrix
  if (!hasOnlyKeys(matrix, matrixAllowedKeys) || !Array.isArray(matrix.generators) || matrix.generators.length !== 2)
    return undefined

  const cluster = extractList(matrix.generators[0])
  const product = extractList(matrix.generators[1])
  if (!cluster || !product) return undefined
  if (
    cluster.elements.some(
      (el) =>
        typeof el.name === 'string' || typeof el.path === 'string' || el.namespace === 'bayn' || isBaynCoreElement(el),
    )
  )
    return undefined
  if (!product.elements.every((el) => isNonEmptyString(el.name) && isNonEmptyString(el.path))) return undefined
  return product
}

const sliceConventionalProductList = (raw: string) => {
  const lines = raw.split(/(?<=\n)/)
  let match: { headerIndex: number; rowIndent: number } | undefined
  for (let i = 0; i < lines.length - 1; i++) {
    const header = elementsHeaderPattern.exec(lines[i] ?? '')
    const firstRow = header ? rowNameStartPattern.exec(lines[i + 1] ?? '') : null
    if (!header || !firstRow) continue
    const rowIndent = (firstRow[1] ?? '').length
    if (rowIndent < (header[1] ?? '').length || match !== undefined) return undefined
    match = { headerIndex: i, rowIndent }
  }
  if (!match) return undefined

  const itemPrefix = `${' '.repeat(match.rowIndent)}- `
  const bodyPrefix = ' '.repeat(match.rowIndent + 2)
  const rows: string[] = []
  let cursor = match.headerIndex + 1
  while (cursor < lines.length && (lines[cursor] ?? '').startsWith(itemPrefix)) {
    const rowStart = cursor
    cursor += 1
    while (cursor < lines.length && (lines[cursor] ?? '').startsWith(bodyPrefix)) cursor += 1
    rows.push(lines.slice(rowStart, cursor).join(''))
  }
  if (rows.length === 0) return undefined
  return {
    prefix: lines.slice(0, match.headerIndex + 1).join(''),
    rows,
    suffix: lines.slice(cursor).join(''),
    rowIndent: match.rowIndent,
  }
}

const isProvenUnrelatedOrdinaryRow = (
  rawRow: string,
  parsedElement: Record<string, unknown>,
  rowIndent: number,
): boolean => {
  if (unsafeDroppedRowPattern.test(rawRow)) return false
  const lines = rawRow.split(/(?<=\n)/)
  const firstLinePrefix = `${' '.repeat(rowIndent)}- name: `
  const firstLine = lines[0]
  if (!firstLine?.startsWith(firstLinePrefix) || !firstLine.endsWith('\n')) return false
  const rawName = firstLine.slice(firstLinePrefix.length, -1)
  if (!ordinaryAppNamePattern.test(rawName)) return false

  const seenKeys = new Set<string>(['name'])
  const keyIndent = rowIndent + 2
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (!line) return false
    if (line[keyIndent] === ' ' || line[keyIndent] === '#') continue
    const key = ordinaryTopLevelKeyPattern.exec(line.slice(keyIndent))?.[1]
    if (!key || !ordinaryAppRowKeys.has(key) || seenKeys.has(key)) return false
    seenKeys.add(key)
  }

  const standalone = parseYaml(rawRow)
  if (!Array.isArray(standalone) || standalone.length !== 1 || !isRecord(standalone[0])) return false
  const rowObj = standalone[0]
  const rowKeys = Object.keys(rowObj)
  if (rowKeys.length !== seenKeys.size || rowKeys.some((key) => !seenKeys.has(key))) return false
  if (rowObj.name !== rawName || (rowObj.namespace !== undefined && !isNonEmptyString(rowObj.namespace))) return false
  return sameCanonical(rowObj, parsedElement)
}

// Preserve exact raw bytes of the shared ApplicationSet header/template and Bayn row(s),
// omitting only proven unrelated ordinary application rows from the conventional product list.
export const baynProductApplicationSetSnapshot = (raw: string): string | undefined => {
  if (
    raw.length === 0 ||
    raw.includes('\0') ||
    unsafeRawPattern.test(raw) ||
    documentBoundaryPattern.test(raw) ||
    raw.includes('*')
  )
    return undefined

  const sliced = sliceConventionalProductList(raw)
  if (!sliced) return undefined

  const fullDoc = parseYaml(raw)
  const full = extractProductList(fullDoc)
  if (!full || full.elements.length !== sliced.rows.length) return undefined

  let coreBaynCount = 0
  const keptRows: string[] = []
  const keptElements: Record<string, unknown>[] = []
  for (let i = 0; i < sliced.rows.length; i++) {
    const rawRow = sliced.rows[i]
    const element = full.elements[i]
    if (!rawRow || !element) return undefined
    if (isBaynCoreElement(element)) coreBaynCount += 1
    if (isBaynScopedRow(element, rawRow)) {
      keptRows.push(rawRow)
      keptElements.push(element)
      continue
    }
    if (!isProvenUnrelatedOrdinaryRow(rawRow, element, sliced.rowIndent)) return undefined
  }
  if (coreBaynCount !== 1) return undefined

  const projectedRaw = `${sliced.prefix}${keptRows.join('')}${sliced.suffix}`
  const projectedDoc = parseYaml(projectedRaw)
  const projected = extractProductList(projectedDoc)
  if (!projected || !sameCanonical(projected.elements, keptElements)) return undefined
  full.list.elements = keptElements
  return sameCanonical(fullDoc, projectedDoc) ? projectedRaw : undefined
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

const planPublication = (env: NodeJS.ProcessEnv): PublicationPlan => {
  const fullCohort: PublicationPlan = { image: true, baseSha: '', brokerFeed: true }
  const skipCohort: PublicationPlan = { image: false, baseSha: '', brokerFeed: false }
  // The workflow's source guard admits explicit recovery before reaching this planner.
  if (env.GITHUB_EVENT_NAME === 'workflow_dispatch') return fullCohort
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
      if (ancestor === head) return skipCohort // Already published or superseded by a published descendant.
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
      if (affected.image === true) {
        const brokerFeed = files.some((file) => matchesPaths(file, brokerFeedPaths))
        return { image: true, baseSha: source, brokerFeed }
      }
      if (!watchesProductApplicationSet || !files.includes(productApplicationSet)) return skipCohort

      const decision = evaluateProductApplicationSetChange(
        readGitFile(source, productApplicationSet),
        readGitFile(head, productApplicationSet),
      )
      if (decision === 'unchanged') {
        console.log(`${productApplicationSet} changed outside Bayn scope; skipping cohort publication.`)
        return skipCohort
      }
      if (decision === 'indeterminate') {
        console.warn(
          `::warning::Could not prove ${productApplicationSet} unchanged for Bayn between ${source} and ${head}; building the full cohort.`,
        )
        return fullCohort
      }
      return { image: true, baseSha: source, brokerFeed: false }
    }
    if (runs.length < pageSize) break
  }

  // Never use the previous push as a substitute: coalescing may have dropped that run.
  console.warn('::warning::No verified Bayn cohort in available main history; building the full cohort.')
  return fullCohort
}

if (import.meta.main) {
  const output = process.env.GITHUB_OUTPUT
  if (!output) throw new Error('Bayn publication planning requires GITHUB_OUTPUT')
  const plan = planPublication(process.env)
  console.log(
    `Bayn cohort affected: ${plan.image} (base_sha=${plan.baseSha || 'none'}, broker_feed=${plan.brokerFeed})`,
  )
  appendFileSync(output, `image=${plan.image}\nbase_sha=${plan.baseSha}\nbroker_feed=${plan.brokerFeed}\n`)
}
