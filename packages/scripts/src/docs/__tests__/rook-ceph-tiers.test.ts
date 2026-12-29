import { expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import YAML from 'yaml'

import { repoRoot } from '../../shared/cli'

const read = (file: string) => readFileSync(join(repoRoot, 'argocd/applications/rook-ceph', file), 'utf8')
const resources = YAML.parseAllDocuments(read('storageclasses.yaml')).map((doc) => doc.toJS())
const classes = resources.filter((resource) => resource.kind === 'StorageClass')
const values = YAML.parse(read('cluster-values.yaml'))
const defaultKey = 'storageclass.kubernetes.io/is-default-class'

it('keeps the default HDD and existing RBD claims on identical KRBD settings', () => {
  const hdd = classes.find((sc) => sc.metadata.name === 'hdd')
  const original = classes.find((sc) => sc.metadata.name === 'rook-ceph-block')
  expect(classes.filter((sc) => sc.metadata.annotations?.[defaultKey] === 'true')).toEqual([hdd])
  expect(original.metadata.annotations[defaultKey]).toBe('false')
  expect(original.metadata.annotations['argocd.argoproj.io/sync-options']).toBeUndefined()
  expect(hdd.parameters.pool).toBe('replicapool')
  expect(hdd.parameters.mounter).toBeUndefined()
  expect(hdd).toEqual({ ...original, metadata: hdd.metadata })
  const schedule = 'reclaimspace.csiaddons.openshift.io/schedule'
  expect(hdd.metadata.annotations[schedule]).toBe(original.metadata.annotations[schedule])
})

it('restricts all existing RBD, CephFS and RGW pools to HDDs', () => {
  const rbd = resources.find((r) => r.kind === 'CephBlockPool' && r.metadata.name === 'replicapool').spec
  const fs = resources.find((r) => r.kind === 'CephFilesystem').spec
  const rgw = values.cephObjectStores[0].spec
  expect(fs.dataPools.map((pool: { name: string }) => pool.name)).toEqual(['data0', 'data-ec'])
  for (const pool of [rbd, fs.metadataPool, ...fs.dataPools, rgw.metadataPool, rgw.dataPool]) {
    expect(pool.deviceClass).toBe('hdd')
    expect(pool.enableCrushUpdates).not.toBe(true)
  }
})

it('limits new OSDs to the verified SAS WWNs and keeps DB devices scoped to HDDs', () => {
  const { storage, cephConfig, resources } = values.cephClusterSpec
  const expected: Record<string, string[]> = {
    'talos-192-168-1-85': ['50000f0b00503950', '50000f0b01775e20', '50000f0b00573bc0', '50000f0b0056d5b0'],
    turin: ['50000f0b002475c0', '50000f0b00247aa0', '50000f0b005640d0', '50000f0b006258e0'],
  }
  expect(storage.useAllNodes).toBe(false)
  expect(storage.useAllDevices).toBe(false)
  expect(storage.devices).toBeUndefined()
  expect(storage.nodes.map((node: { name: string }) => node.name).sort()).toEqual(Object.keys(expected).sort())
  for (const scope of [storage, ...storage.nodes]) {
    expect(scope.config?.metadataDevice).toBeUndefined()
    expect(scope.deviceFilter).toBeFalsy()
    expect(scope.devicePathFilter).toBeFalsy()
  }
  for (const node of storage.nodes) {
    const ssds = []
    for (const { name, config } of node.devices) {
      if (config.deviceClass === 'ssd') {
        expect(config).toEqual({ deviceClass: 'ssd' })
        ssds.push(name)
      } else {
        expect(name).toStartWith('/dev/disk/by-id/ata-ST24000NM000C-')
        expect(config.metadataDevice).toBeTruthy()
      }
    }
    expect(node.devices).toHaveLength(7)
    expect(ssds.sort()).toEqual(expected[node.name].map((wwn) => `/dev/disk/by-id/wwn-0x${wwn}`).sort())
  }
  expect(cephConfig['osd/class:ssd'].osd_memory_target).toBe('8589934592')
  expect(resources['osd-ssd'].requests.memory).toBe('8Gi')
  expect(resources['osd-ssd'].limits.memory).toBe('10Gi')
})

it('routes opt-in KRBD claims to a dedicated host-replicated SSD pool', () => {
  const ssd = classes.find((sc) => sc.metadata.name === 'ssd')
  const hdd = classes.find((sc) => sc.metadata.name === 'hdd')
  const pool = resources.find((r) => r.kind === 'CephBlockPool' && r.metadata.name === 'ssd')
  expect(pool.spec).toMatchObject({ deviceClass: 'ssd', failureDomain: 'host', replicated: { size: 2 } })
  expect(ssd.metadata.annotations[defaultKey]).toBe('false')
  expect(ssd).toEqual({ ...hdd, metadata: ssd.metadata, parameters: { ...hdd.parameters, pool: pool.metadata.name } })
  const wave = 'argocd.argoproj.io/sync-wave'
  expect(Number(ssd.metadata.annotations[wave])).toBeGreaterThan(Number(pool.metadata.annotations?.[wave] ?? 0))
})
