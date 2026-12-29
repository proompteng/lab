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
