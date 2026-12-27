#!/usr/bin/env bun

import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'

import YAML from 'yaml'

import { fatal, repoRoot } from '../shared/cli'
import { execGit } from '../shared/git'

type Options = {
  valuesPath?: string
  tag?: string
  controllerRepository?: string
  controllerDigest?: string
  controlPlaneRepository?: string
  controlPlaneDigest?: string
  agentsShellRepository?: string
  agentsShellDigest?: string
  runnerRepository?: string
  runnerTag?: string
  runnerDigest?: string
  sourceSha?: string
  runId?: string
  ciConclusion?: string
}

const digestPattern = /^sha256:[0-9a-f]{64}$/i

const parseArgs = (argv: string[]): Options => {
  const options: Options = {}

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const [flag, inlineValue] = arg.includes('=') ? arg.split(/=(.*)/s, 2) : [arg, undefined]
    const value = inlineValue ?? argv[i + 1]
    if (inlineValue === undefined) i += 1
    if (!flag.startsWith('--') || value === undefined) {
      throw new Error(`Invalid argument: ${arg}`)
    }

    switch (flag) {
      case '--values':
        options.valuesPath = value
        break
      case '--tag':
        options.tag = value
        break
      case '--controller-repository':
        options.controllerRepository = value
        break
      case '--controller-digest':
        options.controllerDigest = normalizeDigest(value)
        break
      case '--control-plane-repository':
        options.controlPlaneRepository = value
        break
      case '--control-plane-digest':
        options.controlPlaneDigest = normalizeDigest(value)
        break
      case '--agents-shell-repository':
        options.agentsShellRepository = value
        break
      case '--agents-shell-digest':
        options.agentsShellDigest = normalizeDigest(value)
        break
      case '--runner-repository':
        options.runnerRepository = value
        break
      case '--runner-tag':
        options.runnerTag = value
        break
      case '--runner-digest':
        options.runnerDigest = normalizeDigest(value)
        break
      case '--source-sha':
        options.sourceSha = value
        break
      case '--run-id':
        options.runId = value
        break
      case '--ci-conclusion':
        options.ciConclusion = value
        break
      default:
        throw new Error(`Unknown option: ${flag}`)
    }
  }

  return options
}

const normalizeDigest = (value: string): string => {
  const trimmed = value.trim()
  return trimmed.includes('@') ? trimmed.slice(trimmed.lastIndexOf('@') + 1) : trimmed
}

const requireValue = (options: Options, key: keyof Options): string => {
  const value = options[key]
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Missing required option --${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`)
  }
  return value
}

const requireDigest = (options: Options, key: keyof Options): string => {
  const digest = requireValue(options, key)
  if (!digestPattern.test(digest)) {
    throw new Error(`Invalid digest for ${key}: ${digest}`)
  }
  return digest
}

export const updateAgentsValuesFromCliOptions = (options: Options) => {
  const valuesPath = resolve(repoRoot, options.valuesPath ?? 'argocd/applications/agents/values.yaml')
  const tag = requireValue(options, 'tag')
  const sourceSha = options.sourceSha ?? execGit(['rev-parse', 'HEAD'])

  const pin = (repository: keyof Options, digest: keyof Options, imageTag = tag) => ({
    repository: requireValue(options, repository),
    tag: imageTag,
    digest: requireDigest(options, digest),
  })

  const doc = YAML.parse(readFileSync(valuesPath, 'utf8')) ?? {}
  const controller = pin('controllerRepository', 'controllerDigest')
  doc.controllers ??= {}
  doc.controlPlane ??= {}
  doc.agentsShell ??= {}
  doc.runner ??= {}
  doc.image = { ...doc.image, ...controller }
  doc.controllers.image = { ...doc.controllers.image, ...controller }
  doc.controlPlane.image = { ...doc.controlPlane.image, ...pin('controlPlaneRepository', 'controlPlaneDigest') }
  doc.agentsShell.image = { ...doc.agentsShell.image, ...pin('agentsShellRepository', 'agentsShellDigest') }
  doc.runner.image = { ...doc.runner.image, ...pin('runnerRepository', 'runnerDigest', options.runnerTag ?? tag) }

  doc.controlPlane.env ??= {}
  const runId = options.runId ?? process.env.GITHUB_RUN_ID
  doc.controlPlane.env.vars = {
    ...doc.controlPlane.env.vars,
    AGENTS_SOURCE_HEAD_SHA: sourceSha,
    AGENTS_GITOPS_REVISION: sourceSha,
    ...(runId ? { AGENTS_SOURCE_CI_RUN_ID: runId } : {}),
    AGENTS_SOURCE_CI_CONCLUSION: options.ciConclusion ?? process.env.AGENTS_SOURCE_CI_CONCLUSION ?? 'success',
    AGENTS_MANIFEST_IMAGE_DIGEST: doc.controlPlane.image.digest,
    AGENTS_SERVING_BUILD_COMMIT: sourceSha,
    AGENTS_SERVING_IMAGE_DIGEST: doc.controlPlane.image.digest,
  }
  writeFileSync(valuesPath, YAML.stringify(doc, { lineWidth: 120 }))
}

if (import.meta.main) {
  try {
    updateAgentsValuesFromCliOptions(parseArgs(process.argv.slice(2)))
  } catch (error) {
    fatal('Failed to update Agents values', error)
  }
}

export const __private = {
  normalizeDigest,
  parseArgs,
  requireDigest,
}
