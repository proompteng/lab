import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, test } from 'bun:test'

import { extractSecrets, renderTemplate } from './render-template'

const template = `
TS_AUTHKEY=__GALACTIC_TAILSCALE_AUTH_KEY__
jointoken=__GALACTIC_OMNI_JOIN_TOKEN__
TS_AUTHKEY=__GALACTIC_TAILSCALE_AUTH_KEY__
jointoken=__GALACTIC_OMNI_JOIN_TOKEN__
TS_AUTHKEY=__GALACTIC_TAILSCALE_AUTH_KEY__
jointoken=__GALACTIC_OMNI_JOIN_TOKEN__
`

describe('Omni cluster template secret rendering', () => {
  test('extracts one shared credential of each type from a live export', () => {
    const raw = `TS_AUTHKEY=tskey-test\njointoken=join-test\nTS_AUTHKEY=tskey-test\njointoken=join-test`

    expect(extractSecrets(raw)).toEqual({
      tailscaleAuthKey: 'tskey-test',
      omniJoinToken: 'join-test',
    })
  })

  test('rejects inconsistent credentials across machines', () => {
    expect(() => extractSecrets('TS_AUTHKEY=one\nTS_AUTHKEY=two\njointoken=join')).toThrow(
      'expected exactly one unique Tailscale auth key',
    )
  })

  test('renders every machine without leaving placeholders', () => {
    const rendered = renderTemplate(template, {
      tailscaleAuthKey: 'tskey-test',
      omniJoinToken: 'join-test',
    })

    expect(rendered).not.toContain('__GALACTIC_')
    expect(rendered.match(/TS_AUTHKEY=tskey-test/g)).toHaveLength(3)
    expect(rendered.match(/jointoken=join-test/g)).toHaveLength(3)
  })

  test('copies all referenced machine patches beside the protected rendered template', () => {
    const directory = mkdtempSync(join(tmpdir(), 'tengri-omni-render-'))
    const output = join(directory, 'cluster-template.yaml')
    try {
      const result = Bun.spawnSync(
        [process.execPath, join(import.meta.dir, 'render-template.ts'), '--output', output],
        {
          env: {
            ...process.env,
            GALACTIC_TAILSCALE_AUTH_KEY: 'tskey-test',
            GALACTIC_OMNI_JOIN_TOKEN: 'join-test',
          },
        },
      )
      expect(result.exitCode).toBe(0)
      expect(statSync(output).mode & 0o777).toBe(0o600)
      for (const name of ['image-factory-registry.yaml', 'tengri-runner-amd64.json', 'tengri-runner-arm64.json']) {
        expect(readFileSync(join(directory, name), 'utf8')).toBe(readFileSync(join(import.meta.dir, name), 'utf8'))
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('pulls Firecracker images into blockfile on every machine', () => {
    const clusterTemplate = readFileSync(new URL('./cluster-template.yaml', import.meta.url), 'utf8')

    expect(
      clusterTemplate.match(
        /\[plugins\."io\.containerd\.cri\.v1\.images"\.runtime_platforms\.kata-fc\]\n\s+snapshotter = "blockfile"/g,
      ),
    ).toHaveLength(3)
    expect(clusterTemplate.match(/RuntimeClassInImageCriApi: true/g)).toHaveLength(3)
    expect(clusterTemplate.match(/op: create\n\s+path: "\/etc\/cri\/conf\.d\/20-customization\.part"/g)).toHaveLength(3)
  })

  test.each([
    { machine: '12345678-9abc-deff-1234-56789abcdeff', serial: '2441E98EAAFB', option: 'wipe: false' },
    { machine: '8bf7ec00-171c-11f1-8000-7cc255f16774', serial: '13CBMEK6HEW8CN2X9AKW', option: 'wipe: false' },
    { machine: 'ff115a00-c307-11f0-a28f-648eab3e4100', serial: '50026B73844BB6D7', option: 'grubUseUKICmdline: false' },
  ])('pins $machine to its stable system disk and preserves install options', ({ machine, serial, option }) => {
    const clusterTemplate = readFileSync(new URL('./cluster-template.yaml', import.meta.url), 'utf8')
    const machineDocument = clusterTemplate
      .split('\n---\n')
      .find((document) => document.startsWith(`kind: Machine\nname: ${machine}\n`))

    expect(machineDocument).toContain(`install:\n  diskSelector: disk.serial == "${serial}"`)
    expect(machineDocument).toContain(`install:\n          ${option}`)
    expect(machineDocument).not.toMatch(/\n\s+disk: /)
  })

  test('allows 500 pods after Turin receives its /23 PodCIDR', () => {
    const clusterTemplate = readFileSync(new URL('./cluster-template.yaml', import.meta.url), 'utf8')
    const turinMachine = clusterTemplate.split('\n---\n').find((document) => document.includes('TS_HOSTNAME=turin'))

    expect(turinMachine).toContain('maxPods: 500')
    expect(turinMachine).not.toContain('maxPods: 250')
    expect(clusterTemplate).not.toContain('maxPods: 250')
  })

  test('allows 500 pods after Altra receives its /23 PodCIDR and retains the allocation mask', () => {
    const clusterTemplate = readFileSync(new URL('./cluster-template.yaml', import.meta.url), 'utf8')
    const documents = clusterTemplate.split('\n---\n')
    const altraMachine = documents.find((document) =>
      document.startsWith('kind: Machine\nname: 12345678-9abc-deff-1234-56789abcdeff'),
    )

    expect(altraMachine).toContain('maxPods: 500')
    expect(altraMachine).not.toContain('maxPods: 250')
    expect(documents[0]).toContain('node-cidr-mask-size-ipv4: "23"')
    expect(clusterTemplate).not.toMatch(/node-cidr-mask-size:/)
  })

  test('tunes 100G Ethernet rings/channels, network/VM sysctls, and Ceph HDD/KRBD udev rules on Altra and Turin', () => {
    const clusterTemplate = readFileSync(new URL('./cluster-template.yaml', import.meta.url), 'utf8')
    const udevRules = readFileSync(new URL('./ceph-hdd-write-deadline.yaml', import.meta.url), 'utf8')
    const documents = clusterTemplate.split('\n---\n')

    for (const [machine, iface] of [
      ['12345678-9abc-deff-1234-56789abcdeff', 'enp1s0f1np1'],
      ['8bf7ec00-171c-11f1-8000-7cc255f16774', 'ens1f1np1'],
    ] as const) {
      const doc = documents.find((entry) => entry.startsWith(`kind: Machine\nname: ${machine}`))
      expect(doc).toContain(`kind: EthernetConfig\n      name: ${iface}`)
      expect(doc).toContain('rx: 8192')
      expect(doc).toContain('tx: 8192')
      expect(doc).toContain('combined: 16')
      expect(doc).toContain('net.core.rmem_max: "67108864"')
      expect(doc).toContain('net.core.netdev_max_backlog: "65536"')
      expect(doc).toContain('net.core.default_qdisc: "fq"')
      expect(doc).toContain('net.ipv4.tcp_congestion_control: "bbr"')
      expect(doc).toContain('vm.dirty_background_bytes: "67108864"')
      expect(doc).toContain('vm.dirty_bytes: "536870912"')
    }

    const ryzenDoc = documents.find((entry) =>
      entry.startsWith('kind: Machine\nname: ff115a00-c307-11f0-a28f-648eab3e4100'),
    )
    expect(ryzenDoc).not.toContain('kind: EthernetConfig')
    expect(ryzenDoc).toContain('vm.dirty_background_bytes: "67108864"')
    expect(ryzenDoc).toContain('vm.dirty_bytes: "268435456"')
    expect(ryzenDoc).toContain('vm.swappiness: "1"')
    expect(ryzenDoc).toContain('- file: cpu-performance-governor.yaml')
    expect(ryzenDoc).toContain('imageMaximumGCAge: 168h')

    const altraDoc = documents.find((entry) =>
      entry.startsWith('kind: Machine\nname: 12345678-9abc-deff-1234-56789abcdeff'),
    )
    expect(altraDoc).toContain('- file: cpu-performance-governor.yaml')
    expect(altraDoc).toContain('imageMaximumGCAge: 168h')

    const turinDoc = documents.find((entry) =>
      entry.startsWith('kind: Machine\nname: 8bf7ec00-171c-11f1-8000-7cc255f16774'),
    )
    expect(turinDoc).toContain('imageGCHighThresholdPercent: 60')
    expect(turinDoc).toContain('imageGCLowThresholdPercent: 45')
    expect(turinDoc).toContain('imageMaximumGCAge: 168h')

    const govRules = readFileSync(new URL('./cpu-performance-governor.yaml', import.meta.url), 'utf8')
    expect(govRules).toContain('ATTR{cpufreq/scaling_governor}="performance"')

    expect(udevRules.match(/ATTR\{queue\/read_ahead_kb\}="256"/g)).toHaveLength(7)
    expect(udevRules.match(/ATTR\{queue\/nr_requests\}="256"/g)).toHaveLength(6)
    expect(udevRules).toContain('KERNEL=="rbd[0-9]*", ATTR{queue/read_ahead_kb}="256"')
  })

  test('configures Keycloak OIDC kube-apiserver flags on every control-plane machine', () => {
    const clusterTemplate = readFileSync(new URL('./cluster-template.yaml', import.meta.url), 'utf8')
    const documents = clusterTemplate.split('\n---\n')

    for (const machine of [
      '12345678-9abc-deff-1234-56789abcdeff',
      '8bf7ec00-171c-11f1-8000-7cc255f16774',
      'ff115a00-c307-11f0-a28f-648eab3e4100',
    ]) {
      const doc = documents.find((entry) => entry.startsWith(`kind: Machine\nname: ${machine}\n`))
      expect(doc).toContain('oidc-client-id: kubernetes')
      expect(doc).toContain('oidc-groups-claim: groups')
      expect(doc).toContain("oidc-groups-prefix: 'oidc:'")
      expect(doc).toContain('oidc-issuer-url: https://auth.proompteng.ai/realms/master')
      expect(doc).toContain('oidc-username-claim: preferred_username')
      expect(doc).toContain("oidc-username-prefix: 'oidc:'")
    }
  })

  test('keeps every machine.files[].path entry unique within each machine patch stack', () => {
    const clusterTemplate = readFileSync(new URL('./cluster-template.yaml', import.meta.url), 'utf8')
    const documents = clusterTemplate.split('\n---\n')
    const extractFilePaths = (doc: string): string[] =>
      [...doc.matchAll(/^\s+path:\s*"?([^"\n]+)"?\s*$/gm)]
        .map((match) => match[1]?.trim() ?? '')
        .filter((path) => path.startsWith('/'))

    const sharedPaths = documents
      .filter((doc) => doc.startsWith('kind: Cluster\n') || doc.startsWith('kind: ControlPlane\n'))
      .flatMap(extractFilePaths)
    const machineDocs = documents.filter((doc) => doc.startsWith('kind: Machine\n'))
    expect(machineDocs.length).toBeGreaterThan(0)

    for (const machineDoc of machineDocs) {
      const name = machineDoc.match(/^name:\s*(.+)$/m)?.[1]?.trim() ?? 'unknown'
      const paths = [...sharedPaths, ...extractFilePaths(machineDoc)]
      const duplicates = paths.filter((path, index) => paths.indexOf(path) !== index)
      expect(duplicates, `duplicate Talos machine.files[].path on ${name}`).toEqual([])
    }
  })
})
