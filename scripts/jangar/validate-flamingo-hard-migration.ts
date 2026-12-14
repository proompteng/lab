import { readFile } from 'node:fs/promises'

export const requiredTerms = [
  'local-inference-lab/Qwen3.8-Flash-Next-NVFP4',
  'qwen38-flash-next-flamingo',
  '6c01ac378d22f6652c9f392c87700496eca8e5dc',
  'qwen3',
  'qwen3_coder',
  '262144',
  '229376',
  '32768',
  'fp8',
  'speculativeAcceptanceLength',
  'candidate-id',
  'baseline-result',
  'fail-on-gate',
  'mtp-al',
  'flamingo-pd-shadow',
]

export const forbiddenTerms = [
  'nvidia/Qwen3.8-Flash-Next-NVFP4',
  'fc694b54fb0174e0913e6adf86691ef85a4ead47',
  'nvidia/Qwen3.8-27B-NVFP4',
  'qwen38-flamingo',
  '482ca0f3832238542f8f5295dde86b5f22711d80',
  'Qwen/Qwen3.8-27B-FP8',
  '017b9c7af6b5689d5dd426a76e0bc077eb5ca20a',
  'unsloth/Qwen3.6-35B-A3B-NVFP4',
  'qwen36-flamingo',
  '739af1e7aac320af1682ed1e0cce369af4c5265d',
  'Qwen/Qwen3-Coder-Next-FP8',
  'Qwen/Qwen3-Coder-30B-A3B-Instruct',
  'qwen3-coder-flamingo',
  '--tool-call-parser hermes',
  'qwen3_xml',
]

export const targetFiles = [
  'argocd/applications/flamingo/deployment.yaml',
  'argocd/applications/flamingo/README.md',
  'argocd/applications/flamingo/docs/large-model-multigpu.md',
  'argocd/applications/agents/anypi-agentprovider.yaml',
  'argocd/applications/auto-ontology/sealedsecret.yaml',
  'argocd/applications/auto-ontology/README.md',
  'argocd/applications/jangar/openwebui-values.yaml',
  'argocd/applications/jangar/deployment.yaml',
  'argocd/applications/bumba/deployment.yaml',
  'argocd/applications/bayn/research-worker.yaml',
  'argocd/applications/opencode/opencode.json',
  'argocd/applications/paperless/paperless.yaml',
  'argocd/applications/paperless/README.md',
  'argocd/applications/paperless/validate.py',
  'argocd/applications/hermes/config.yaml',
  'argocd/applications/hermes/bootstrap/TOOLS.md',
  'docs/agents/anypi.md',
  'docs/jangar/pi-agent-flamingo-host-configuration.md',
  'docs/jangar/saigak-to-flamingo-gpu-pod-migration.md',
  'scripts/jangar/benchmark-flamingo-vllm.ts',
  'scripts/jangar/validate-pi-flamingo-compaction.ts',
  'services/anypi/src/config.ts',
  'services/anypi/src/config.test.ts',
  'services/bumba/src/activities/index.ts',
  'services/bumba/src/event-consumer.ts',
]

export const activeSaigakMigrationFiles = [
  'argocd/applications/agents/values.yaml',
  'argocd/applications/bumba/deployment.yaml',
  'argocd/applications/jangar/deployment.yaml',
  'argocd/applications/jangar/openwebui-values.yaml',
  'argocd/applications/kubevirt/kustomization.yaml',
  'argocd/applicationsets/platform.yaml',
  'argocd/applications/saigak/kustomization.yaml',
  'argocd/applications/saigak/service.yaml',
  'argocd/applications/saigak/statefulset.yaml',
  'services/bumba/src/activities/index.ts',
]

export type FileContent = {
  path: string
  content: string
}

export async function validateFiles(paths: string[], required: string[], forbidden: string[]): Promise<string[]> {
  const contents = await Promise.all(paths.map((f) => readFile(f, 'utf8')))
  const combined = contents.join('\n')
  const failures: string[] = []

  for (let i = 0; i < paths.length; i++) {
    const file = paths[i]
    const content = contents[i]
    for (const term of forbidden) {
      if (content.includes(term)) {
        failures.push(`${file}: still contains forbidden Flamingo migration term "${term}"`)
      }
    }
  }

  for (const term of required) {
    if (!combined.includes(term)) {
      failures.push(`active Flamingo surfaces do not contain required term "${term}"`)
    }
  }

  return failures
}

function hasSaigakCompletionUrl(content: string): boolean {
  return (
    /\bOPENAI_API_BASE_URL:\s*http:\/\/saigak\.saigak\.svc\.cluster\.local:11434\/v1\b/.test(content) ||
    /name:\s*OPENAI_API_BASE_URL\s*\n\s*value:\s*http:\/\/saigak\.saigak\.svc\.cluster\.local:11434\/v1\b/.test(content)
  )
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function hasYamlEnvVarValue(content: string, name: string, value: string): boolean {
  const escapedName = escapeRegExp(name)
  const escapedValue = escapeRegExp(value)
  const valuePattern = `(?:"${escapedValue}"|'${escapedValue}'|${escapedValue})`
  return new RegExp(`^\\s*-\\s*name:\\s*${escapedName}\\s*\\n\\s*value:\\s*${valuePattern}\\s*$`, 'm').test(content)
}

function getYamlSectionBlock(content: string, sectionName: string): string | null {
  const sectionPattern = new RegExp(`^(?<indent>\\s*)${escapeRegExp(sectionName)}:\\s*$`)
  const lines = content.split('\n')

  for (let index = 0; index < lines.length; index++) {
    const match = sectionPattern.exec(lines[index])
    const sectionIndent = match?.groups?.indent.length
    if (sectionIndent === undefined) continue

    let endIndex = lines.length
    for (let nextIndex = index + 1; nextIndex < lines.length; nextIndex++) {
      if (lines[nextIndex].trim() === '') continue

      const nextIndent = lines[nextIndex].match(/^(\s*)\S/)?.[1].length ?? 0
      if (nextIndent <= sectionIndent) {
        endIndex = nextIndex
        break
      }
    }

    return lines.slice(index, endIndex).join('\n')
  }

  return null
}

function getYamlListItemBlock(content: string, name: string): string | null {
  const itemPattern = new RegExp(`^(?<indent>\\s*)-\\s*name:\\s*${escapeRegExp(name)}\\s*$`)
  const lines = content.split('\n')

  for (let index = 0; index < lines.length; index++) {
    const match = itemPattern.exec(lines[index])
    const itemIndent = match?.groups?.indent.length
    if (itemIndent === undefined) continue

    let endIndex = lines.length
    for (let nextIndex = index + 1; nextIndex < lines.length; nextIndex++) {
      if (lines[nextIndex].trim() === '') continue

      const nextIndent = lines[nextIndex].match(/^(\s*)\S/)?.[1].length ?? 0
      if (nextIndent <= itemIndent) {
        endIndex = nextIndex
        break
      }
    }

    return lines.slice(index, endIndex).join('\n')
  }

  return null
}

function hasContainerEnvVarValue(content: string, containerName: string, name: string, value: string): boolean {
  const containers = getYamlSectionBlock(content, 'containers')
  const container = containers ? getYamlListItemBlock(containers, containerName) : null
  return container ? hasYamlEnvVarValue(container, name, value) : false
}

function hasPvcBoundFieldDiffIgnore(content: string, name: string): boolean {
  const match = new RegExp(
    `kind:\\s*PersistentVolumeClaim\\s*\\n\\s*name:\\s*${escapeRegExp(name)}\\s*\\n\\s*jsonPointers:\\s*\\n(?<pointers>(?:\\s*-\\s*/[^\\n]+\\n?)+)`,
    'm',
  ).exec(content)
  const pointers = match?.groups?.pointers ?? ''
  return ['/metadata/annotations', '/spec/volumeMode', '/spec/volumeName'].every((pointer) =>
    pointers.includes(`- ${pointer}`),
  )
}

export function validateActiveSaigakMigrationContent(files: FileContent[]): string[] {
  const failures: string[] = []
  const byPath = new Map(files.map((file) => [file.path, file.content]))

  for (const file of files) {
    if (hasSaigakCompletionUrl(file.content)) {
      failures.push(`${file.path}: active completion base URL must point to Flamingo, not Saigak`)
    }
  }

  for (const path of [
    'argocd/applications/agents/values.yaml',
    'argocd/applications/bumba/deployment.yaml',
    'argocd/applications/jangar/deployment.yaml',
    'services/bumba/src/activities/index.ts',
  ]) {
    const content = byPath.get(path)
    if (!content) continue
    for (const model of ['qwen3-main-saigak:30b-a3b', 'qwen3:30b-a3b']) {
      if (content.includes(model)) {
        failures.push(`${path}: active completion surface still references disabled Saigak model "${model}"`)
      }
    }
  }

  const openWebui = byPath.get('argocd/applications/jangar/openwebui-values.yaml')
  if (openWebui) {
    for (const term of ['OLLAMA_BASE_URLS', 'ollamaUrls', 'ENABLE_OLLAMA_API: "true"', 'ENABLE_OLLAMA_API: true']) {
      if (openWebui.includes(term)) {
        failures.push(
          `argocd/applications/jangar/openwebui-values.yaml: OpenWebUI must not expose Saigak as a chat backend via "${term}"`,
        )
      }
    }
  }

  const saigakKustomization = byPath.get('argocd/applications/saigak/kustomization.yaml')
  if (saigakKustomization) {
    for (const resource of ['virtualmachine.yaml', 'cloud-init-secret.yaml', 'cloud-init-network-secret.yaml']) {
      if (saigakKustomization.includes(resource)) {
        failures.push(
          `argocd/applications/saigak/kustomization.yaml: Saigak must not render retired KubeVirt resource "${resource}"`,
        )
      }
    }
  }

  const kubevirt = byPath.get('argocd/applications/kubevirt/kustomization.yaml')
  if (kubevirt) {
    for (const term of ['nvidia.com/GA102_GEFORCE_RTX_3090', 'permittedHostDevices']) {
      if (kubevirt.includes(term)) {
        failures.push(
          `argocd/applications/kubevirt/kustomization.yaml: 3090 passthrough must not remain active via "${term}"`,
        )
      }
    }
  }

  const platform = byPath.get('argocd/applicationsets/platform.yaml')
  if (platform?.includes('namespace: saigak\n          name: saigak')) {
    failures.push('argocd/applicationsets/platform.yaml: Saigak must not keep VirtualMachine diff-ignore desired state')
  }
  if (platform && !hasPvcBoundFieldDiffIgnore(platform, 'saigak-ryzen-data')) {
    failures.push(
      'argocd/applicationsets/platform.yaml: Saigak must ignore bound local-path PVC drift for saigak-ryzen-data',
    )
  }

  const saigakService = byPath.get('argocd/applications/saigak/service.yaml')
  if (saigakService?.includes('kubevirt.io/domain')) {
    failures.push(
      'argocd/applications/saigak/service.yaml: Saigak service must select the embeddings StatefulSet, not KubeVirt',
    )
  }

  const saigakStatefulSet = byPath.get('argocd/applications/saigak/statefulset.yaml')
  if (saigakStatefulSet) {
    for (const term of ['kubernetes.io/hostname: turin', 'RTX PRO 6000', 'Blackwell']) {
      if (saigakStatefulSet.includes(term)) {
        failures.push(
          `argocd/applications/saigak/statefulset.yaml: Saigak must not consume Turin Blackwell GPU resources, found "${term}"`,
        )
      }
    }
    for (const term of [
      'replicas: 1',
      'kubernetes.io/arch: amd64',
      'kubernetes.io/hostname: talos-192-168-1-194',
      'amd.com/gpu: "1"',
      'claimName: saigak-ryzen-data',
    ]) {
      if (!saigakStatefulSet.includes(term)) {
        failures.push(
          `argocd/applications/saigak/statefulset.yaml: Saigak must run embeddings on the Ryzen Radeon 8060S, missing "${term}"`,
        )
      }
    }
    if (!hasContainerEnvVarValue(saigakStatefulSet, 'embedding-proxy', 'SAIGAK_REQUIRE_GPU_RESIDENCY', 'true')) {
      failures.push(
        'argocd/applications/saigak/statefulset.yaml: Saigak must set SAIGAK_REQUIRE_GPU_RESIDENCY=true on the embedding proxy',
      )
    }
    for (const term of ['ollama pull qwen3:30b-a3b', 'ollama create qwen3-main-saigak']) {
      if (saigakStatefulSet.includes(term)) {
        failures.push(
          `argocd/applications/saigak/statefulset.yaml: Saigak must not provision completion model via "${term}"`,
        )
      }
    }
  }

  return failures
}

export async function validateActiveSaigakMigration(paths: string[]): Promise<string[]> {
  const contents = await Promise.all(paths.map(async (path) => ({ path, content: await readFile(path, 'utf8') })))
  return validateActiveSaigakMigrationContent(contents)
}

async function main(): Promise<void> {
  const failures = [
    ...(await validateFiles(targetFiles, requiredTerms, forbiddenTerms)),
    ...(await validateActiveSaigakMigration(activeSaigakMigrationFiles)),
  ]
  if (failures.length > 0) {
    console.error(failures.join('\n'))
    process.exit(1)
  }
  console.log(`validated ${targetFiles.length} Flamingo hard-migration surfaces`)
}

if (import.meta.main) {
  await main()
}
