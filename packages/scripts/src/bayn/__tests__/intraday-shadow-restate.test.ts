import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parse } from 'yaml'

type Container = {
  name: string
  env: { name: string; value?: string }[]
}
type RestateDeployment = {
  spec: {
    template: {
      spec: {
        containers: Container[]
      }
    }
  }
}

const baynDir = resolve(import.meta.dir, '../../../../../argocd/applications/bayn')
const clickhouseDir = resolve(baynDir, '../torghut/clickhouse')
const readManifest = (filename: string) => readFileSync(resolve(baynDir, filename), 'utf8')
const read = (filename: string) => parse(readManifest(filename))
const research = read('research-worker.yaml') as RestateDeployment
const kustomization = read('kustomization.yaml') as { resources: string[] }

test('retired legacy PVC manifests are removed after verified cold archival', () => {
  const manifest = readFileSync(
    resolve(baynDir, '../../../services/bayn/tools/operations/legacy-db-and-pvc-archive-2026-12-22.sha256'),
    'utf8',
  )
  expect(manifest).toContain('1296f3363664ecaaaac3299624d0bc744f4a79b63fc6a7a5bc5890c8e7db296f')
  for (const retired of ['retained-daily-sleeve-receipts.yaml', 'opencode-retained-state.yaml']) {
    expect(kustomization.resources).not.toContain(retired)
    expect(existsSync(resolve(baynDir, retired))).toBe(false)
  }
  for (const resource of kustomization.resources) {
    if (resource.endsWith('.yaml')) {
      const content = readManifest(resource)
      expect(content).not.toContain('bayn-macro-daily-sleeves-receipts')
      expect(content).not.toContain('bayn-opencode-state')
    }
  }
})

test('the research worker alone owns the weekday Jev rehearsal', () => {
  const flag = 'BAYN_JEV_REHEARSAL_ENABLED'
  expect(research.spec.template.spec.containers[0].env.filter(({ name }) => name === flag)).toEqual([
    { name: flag, value: 'true' },
  ])
  expect(kustomization.resources.filter((file) => readManifest(file).includes(flag))).toEqual(['research-worker.yaml'])
  expect(kustomization.resources).not.toContain('jev-rehearsal.yaml')
})

test('retired bayn-intraday-shadow worker and network policy manifests stay removed', () => {
  for (const removed of [
    'intraday-shadow-worker.yaml',
    'intraday-shadow-networkpolicy.yaml',
    'daily-sleeves-worker.yaml',
    'daily-sleeves-networkpolicy.yaml',
    'macro-daily-sleeves-cronjob.yaml',
    'daily-scorecard-cronjob.yaml',
    'daily-jobs-networkpolicy.yaml',
    'macro-daily-sleeves-receipts.yaml',
    'alpaca-macro-core-sealedsecret.yaml',
    'alpaca-macro-canary-sealedsecret.yaml',
  ]) {
    expect(kustomization.resources).not.toContain(removed)
    expect(existsSync(resolve(baynDir, removed))).toBe(false)
  }

  for (const resource of kustomization.resources) {
    if (resource.endsWith('.yaml')) {
      const content = readManifest(resource)
      expect(content).not.toContain('bayn-intraday-shadow')
      expect(content).not.toContain('restate-daily-sleeves-server.js')
    }
  }

  const clickhouseKustomization = parse(readFileSync(resolve(clickhouseDir, 'kustomization.yaml'), 'utf8')) as {
    resources: string[]
  }
  expect(clickhouseKustomization.resources).not.toContain('bayn-intraday-shadow-networkpolicy.yaml')
  expect(existsSync(resolve(clickhouseDir, 'bayn-intraday-shadow-networkpolicy.yaml'))).toBe(false)
  for (const resource of clickhouseKustomization.resources) {
    if (resource.endsWith('.yaml')) {
      expect(readFileSync(resolve(clickhouseDir, resource), 'utf8')).not.toContain('bayn-intraday-shadow')
    }
  }
})
