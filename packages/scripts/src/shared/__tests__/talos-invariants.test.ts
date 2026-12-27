import { describe, expect, it } from 'bun:test'
import { resolve } from 'node:path'

import { repoRoot } from '../cli'
import { findDuplicateTalosMachineFilePaths, validateTalosClusterTemplateFile } from '../talos-invariants'

describe('Talos machine.files[].path uniqueness invariants', () => {
  it('ensures every Galactic cluster machine has unique machine.files[].path entries', () => {
    const templatePath = resolve(repoRoot, 'devices/galactic/omni/cluster-template.yaml')
    expect(validateTalosClusterTemplateFile(templatePath)).toEqual([])
  })

  it('rejects duplicate machine.files[].path across Cluster and Machine patches', () => {
    const yaml = `
kind: Cluster
name: test
patches:
  - idOverride: cluster-cri
    inline: |
      machine:
        files:
          - path: /etc/cri/containerd.toml
            op: overwrite
            content: "a"
---
kind: Machine
name: node-1
patches:
  - idOverride: machine-cri
    inline: |
      machine:
        files:
          - path: /etc/cri/containerd.toml
            op: overwrite
            content: "b"
`
    const duplicates = findDuplicateTalosMachineFilePaths(yaml, () => null)
    expect(duplicates).toEqual([
      {
        machine: 'node-1',
        path: '/etc/cri/containerd.toml',
        sources: ['Cluster/test:cluster-cri', 'Machine/node-1:machine-cri'],
      },
    ])
  })
})
