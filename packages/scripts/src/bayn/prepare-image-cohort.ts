#!/usr/bin/env bun

import { execFile } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { promisify } from 'node:util'

import { repoRoot } from '../shared/cli'

const members = [
  { name: 'bayn', buildResult: 'BAYN_BUILD_RESULT', output: 'bayn_digest' },
  { name: 'bayn-research', buildResult: 'RESEARCH_BUILD_RESULT', output: 'research_digest' },
  { name: 'bayn-broker-feed', buildResult: 'BROKER_FEED_BUILD_RESULT', output: 'broker_feed_digest' },
] as const
const architectures = ['amd64', 'arm64'] as const
const registry = 'registry.ide-newton.ts.net/lab'

const execute = promisify(execFile)
const readCommand = async (command: string, ...args: string[]): Promise<string> => {
  // Only the parent may append digests, after all three immutable indexes have been verified.
  const { stdout } = await execute(command, args, { cwd: repoRoot, env: { ...process.env, GITHUB_OUTPUT: '' } })
  return stdout.trim()
}

const parallel = async <T, U>(inputs: readonly T[], operation: (input: T) => Promise<U>) =>
  (await Promise.allSettled(inputs.map(operation))).map((result) => {
    if (result.status === 'rejected') throw result.reason
    return result.value
  })

const object = (value: unknown): Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an OCI object')
  return value as Record<string, unknown>
}

const digest = (value: unknown, reference: string): string => {
  if (typeof value !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value))
    throw new Error(`Missing or invalid OCI digest for ${reference}`)
  return value
}

const prepareBaynImageCohort = async (environment: NodeJS.ProcessEnv) => {
  const output = environment.GITHUB_OUTPUT
  if (!output) throw new Error('Bayn image cohort preparation requires GITHUB_OUTPUT')
  if (
    environment.GITHUB_REPOSITORY !== 'proompteng/lab' ||
    environment.GITHUB_REF !== 'refs/heads/main' ||
    !['push', 'workflow_dispatch'].includes(environment.GITHUB_EVENT_NAME ?? '')
  )
    throw new Error('Bayn image cohort preparation requires a main publication in proompteng/lab')
  const source = environment.GITHUB_SHA ?? ''
  const runId = environment.GITHUB_RUN_ID ?? ''
  if (!/^[0-9a-f]{40}$/.test(source)) throw new Error('Bayn image cohort requires the exact source commit')
  if (!/^[1-9][0-9]*$/.test(runId)) throw new Error('Bayn image cohort requires a positive workflow run ID')
  for (const member of members) {
    if (environment[member.buildResult] !== 'success')
      throw new Error(`Both platform builds must succeed for ${member.name}`)
  }
  if ((await readCommand('git', 'rev-parse', 'HEAD')) !== source)
    throw new Error('Bayn image cohort checkout does not match its source commit')
  const timestamp = await readCommand('git', 'show', '-s', '--format=%cI', 'HEAD')
  if (!timestamp) throw new Error('Bayn image cohort requires the source commit timestamp')
  const tag = `sha-${source}`

  // Verify all six platform images before writing the first preparation index.
  const prepared = await parallel(members, async (member) => {
    const image = `${registry}/${member.name}`
    const platforms = await parallel(architectures, async (architecture) => {
      const platformTag = `${image}:${tag}-${architecture}`
      const platformDigest = digest(await readCommand('crane', 'digest', platformTag), platformTag)
      const reference = `${image}@${platformDigest}`
      const parsed: unknown = JSON.parse(await readCommand('crane', 'config', reference))
      const config = object(parsed)
      const labels = object(object(config.config).Labels)
      if (config.os !== 'linux' || config.architecture !== architecture)
        throw new Error(`Unexpected platform for ${reference}`)
      if (
        labels['org.opencontainers.image.revision'] !== source ||
        labels['org.opencontainers.image.created'] !== timestamp
      ) {
        throw new Error(`Platform image does not match the source commit metadata: ${reference}`)
      }
      return { architecture, digest: platformDigest, reference }
    })
    return { member, image, platforms }
  })

  const annotations = Object.entries({
    'org.opencontainers.image.source': 'https://github.com/proompteng/lab',
    'org.opencontainers.image.revision': source,
    'ai.proompteng.github-actions-run-id': runId,
    'ai.proompteng.github-actions-build-conclusion': 'success',
  })
  const entries = await parallel(prepared, async ({ member, image, platforms }) => {
    const result = await readCommand(
      process.execPath,
      'packages/scripts/src/shared/oci.ts',
      'create-index',
      '--image',
      image,
      '--tag',
      tag,
      ...platforms.flatMap(({ architecture, reference }) => ['--arch-tag', `linux/${architecture}=${reference}`]),
      ...annotations.flatMap(([key, value]) => ['--annotation', `${key}=${value}`]),
      '--kargo-tag',
      `kargo-sha-${source}-run-${runId}`,
      '--defer-kargo-tag',
    )
    const indexDigest = digest(object(JSON.parse(result)).digest, image)
    const reference = `${image}@${indexDigest}`
    // Re-read by digest: a mutable preparation tag cannot substitute another child set between checks.
    const manifest = object(JSON.parse(await readCommand('crane', 'manifest', reference)))
    const pinned = object(manifest.annotations)
    if (annotations.some(([key, value]) => pinned[key] !== value))
      throw new Error(`Prepared index has incorrect build provenance: ${reference}`)
    const descriptors = manifest.manifests
    if (!Array.isArray(descriptors) || descriptors.length !== platforms.length)
      throw new Error(`Prepared index does not contain the verified platform digests: ${reference}`)
    // Do not use the general platform inspector here: it intentionally omits untyped descriptors.
    const observed = descriptors.map((entry) => {
      const descriptor = object(entry)
      const platform = object(descriptor.platform)
      return {
        digest: descriptor.digest,
        os: platform.os,
        architecture: platform.architecture,
        variant: platform.variant,
      }
    })
    if (
      platforms.some(
        (expected) =>
          observed.filter(
            (actual) =>
              actual.os === 'linux' &&
              actual.architecture === expected.architecture &&
              (actual.variant === undefined || actual.variant === '') &&
              actual.digest === expected.digest,
          ).length !== 1,
      )
    )
      throw new Error(`Prepared index does not contain the verified platform digests: ${reference}`)
    return `${member.output}=${indexDigest}\n`
  })
  appendFileSync(output, entries.join(''))
}

if (import.meta.main) await prepareBaynImageCohort(process.env)
