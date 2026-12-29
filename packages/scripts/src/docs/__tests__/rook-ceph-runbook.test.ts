import { expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import YAML from 'yaml'

import { repoRoot } from '../../shared/cli'

it('selects RBD CSI nodeplugin pods by label without silently skipping mapped KRBD checks', () => {
  const runbook = readFileSync(join(repoRoot, 'docs/runbooks/rook-ceph-client-ops-performance.md'), 'utf8')

  expect(runbook).toContain("RBD_NODEPLUGIN_SELECTOR='app in (rook-ceph.rbd.csi.ceph.com-nodeplugin,csi-rbdplugin)'")
  expect(runbook).toContain('select(any(.spec.containers[]?; .name=="csi-rbdplugin"))')
  expect(runbook).toContain('No RBD CSI nodeplugin pods found with selector')
  expect(runbook).toContain('-c csi-rbdplugin -- rbd showmapped --format json')
  expect(runbook).not.toContain("rg 'rook-ceph\\.rbd\\.csi\\.ceph\\.com-nodeplugin'")
})

it('runs the packages scripts regression suite when the protected runbook changes', () => {
  const workflow = readFileSync(join(repoRoot, '.github/workflows/scripts-ci.yml'), 'utf8')
  const runbookPath = "'docs/runbooks/rook-ceph-client-ops-performance.md'"

  expect(workflow.split(runbookPath)).toHaveLength(3)
})

it('waits for the NBD writer before starting remount readback', () => {
  const runbook = readFileSync(join(repoRoot, 'docs/runbooks/rook-ceph-client-ops-performance.md'), 'utf8')
  const writerWait = 'wait --for=condition=complete --timeout=30m \\\n  job/rook-ceph-block-nbd-canary-benchmark'
  const remountApply = 'kubectl apply -f kubernetes/rook-ceph-rbd-canary/job-rook-ceph-block-nbd-canary-remount.yaml'

  expect(runbook).toContain(writerWait)
  expect(runbook.indexOf(writerWait)).toBeLessThan(runbook.indexOf(remountApply))
})

it('overrides and restores daemon-scoped mClock capacity during recovery surge', () => {
  const runbook = readFileSync(join(repoRoot, 'docs/runbooks/rook-ceph-client-ops-performance.md'), 'utf8')

  expect(runbook).toContain('ceph config set "osd.${osd_id}" osd_mclock_max_capacity_iops_hdd 750')
  expect(runbook).toContain('for osd_value in 0:210 1:250 2:260 3:200 4:220 5:240; do')
  expect(runbook).toContain('ceph config set "osd.${osd_id}" osd_mclock_max_capacity_iops_hdd "${capacity}"')
})

it('targets Galactic consistently throughout the recovery rollback', () => {
  const runbook = readFileSync(join(repoRoot, 'docs/runbooks/rook-ceph-client-ops-performance.md'), 'utf8')
  const rollback = runbook.split('Rollback the surge immediately')[1]?.split('```bash\n')[1]?.split('\n```')[0]
  const commands = rollback?.split('\n').filter((line) => line.trimStart().startsWith('kubectl ')) ?? []

  expect(commands.length).toBeGreaterThan(0)
  for (const command of commands) {
    expect(command).toContain('--context galactic-tailscale -n rook-ceph')
    expect(command).toContain('-c rook-ceph-tools --')
  }
})

it('retains the OSD memory and scrub profile rollout annotation', () => {
  const values = readFileSync(join(repoRoot, 'argocd/applications/rook-ceph/cluster-values.yaml'), 'utf8')
  const kustomization = readFileSync(join(repoRoot, 'argocd/applications/rook-ceph/kustomization.yaml'), 'utf8')
  const rolloutPatch = readFileSync(
    join(repoRoot, 'argocd/applications/rook-ceph/cephcluster-osd-config-rollout.yaml'),
    'utf8',
  )

  expect(values).toContain('osd_scrub_auto_repair: "true"')
  expect(values).toContain('osd_scrub_auto_repair_num_errors: "5"')
  expect(values).toContain('osd_max_scrubs: "2"')
  expect(values).toContain('osd_memory_target: "51539607552"')
  expect(kustomization).toContain('path: cephcluster-osd-config-rollout.yaml')
  expect(kustomization).toContain('kind: CephCluster')
  expect(kustomization).toContain('name: rook-ceph')
  expect(rolloutPatch).toContain('spec:\n  annotations:\n    osd:')
  expect(rolloutPatch).toContain('ops.proompteng.ai/osd-config-revision: osd-discard-bg2-shards3-v1')
  expect(YAML.parse(rolloutPatch)).not.toHaveProperty([
    'metadata',
    'annotations',
    'ops.proompteng.ai/osd-config-revision',
  ])
})

it('protects clients while allowing all-day scrub progress without overcommitting mClock', () => {
  const values = YAML.parse(readFileSync(join(repoRoot, 'argocd/applications/rook-ceph/cluster-values.yaml'), 'utf8'))
  const csiAddonsConfig = YAML.parse(
    readFileSync(join(repoRoot, 'argocd/applications/rook-ceph/csi-addons/csi-addons-config.yaml'), 'utf8'),
  )
  const osd: Record<string, string> = values.cephClusterSpec.cephConfig.osd
  const rgw: Record<string, string> = values.cephClusterSpec.cephConfig.rgw

  expect(osd.osd_mclock_profile).toBe('high_client_ops')
  expect(osd.osd_scrub_begin_hour).toBe('0')
  expect(osd.osd_scrub_end_hour).toBe('0')
  expect(osd.osd_max_scrubs).toBe('2')
  expect(osd.osd_memory_target).toBeUndefined()
  expect(values.cephClusterSpec.cephConfig['osd/class:hdd'].osd_memory_target).toBe('51539607552')
  expect(values.cephClusterSpec.cephConfig['osd/class:ssd'].osd_memory_target).toBe('8589934592')
  expect(osd.bdev_enable_discard).toBe('true')
  expect(osd.bdev_async_discard_threads).toBe('1')
  expect(osd.bluestore_rocksdb_options_annex).toBe('max_background_jobs=2')
  expect(osd.bluestore_cache_kv_onode_ratio).toBe('0.10')
  expect(osd.osd_op_num_shards_hdd).toBe('3')
  expect(osd.osd_op_num_threads_per_shard_hdd).toBe('2')
  expect(osd.ms_async_op_threads).toBe('5')
  expect(osd.rocksdb_pin_l0_filter_and_index_blocks_in_cache).toBe('true')
  expect(osd.rocksdb_cache_index_and_filter_blocks_with_high_priority).toBe('true')
  expect(osd.osd_scrub_chunk_min).toBe('5')
  expect(osd.osd_scrub_chunk_max).toBe('5')
  expect(osd.osd_deep_scrub_stride).toBe('4194304')
  expect(osd).not.toHaveProperty('osd_scrub_sleep')
  expect(csiAddonsConfig.data).toMatchObject({
    'reclaim-space-timeout': '20m',
    'max-concurrent-reconciles': '4',
    'cronjob-stagger-window': '12',
  })
  expect(rgw.rgw_cache_lru_size).toBe('200000')
  expect(rgw.rgw_thread_pool_size).toBe('256')
  expect(rgw.rgw_log_nonexistent_bucket).toBe('false')
  expect(rgw.rgw_override_bucket_index_max_shards).toBe('32')
  expect(values.cephObjectStores[0].spec.metadataPool.parameters).toMatchObject({ pg_num_min: '16' })
  expect(values.cephObjectStores[0].spec.dataPool.parameters).toMatchObject({
    bulk: 'true',
    pg_num_min: '128',
    compression_mode: 'aggressive',
    compression_algorithm: 'lz4',
  })
  expect(values.cephObjectStores[0].spec.gateway.rgwConfig.rgw_override_bucket_index_max_shards).toBe('32')
  // The built-in profile owns all scheduler shares; retained custom overrides prevent the migration.
  expect(Object.keys(osd).filter((key) => key.startsWith('osd_mclock_scheduler_'))).toEqual([])
})
