import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

import { describe, expect, it } from 'bun:test'
import { parseDocument } from 'yaml'

const workflowDir = new URL('../../../../../.github/workflows/', import.meta.url)
const buildWorkflow = 'nix-oci-build-common.yml'
const readWorkflow = (filename: string) => parseDocument(readFileSync(new URL(filename, workflowDir), 'utf8'))

const callerTmpfs = (filename: string, job: string) => {
  const workflow = readWorkflow(filename)
  expect(workflow.getIn(['jobs', job, 'uses'])).toBe(`./.github/workflows/${buildWorkflow}`)
  return workflow.getIn(['jobs', job, 'with', 'tmpfs'])
}

describe('Nix OCI build runner storage', () => {
  it('defaults to warm runners and supports an amd64-only large tmpfs opt-in', () => {
    const workflow = readWorkflow(buildWorkflow)
    const inputs = ['on', 'workflow_call', 'inputs']
    const platform = ['jobs', 'build-platform']
    const platforms = [...platform, 'strategy', 'matrix', 'include']
    const matrix = [0, 1].map((index) => ({
      arch: workflow.getIn([...platforms, index, 'arch']),
      runner: workflow.getIn([...platforms, index, 'runner']),
    }))

    for (const name of ['tmpfs', 'amd64_tmpfs_large']) {
      expect(workflow.getIn([...inputs, name, 'type'])).toBe('boolean')
      expect(workflow.getIn([...inputs, name, 'default'])).toBe(false)
    }

    const expression = String(workflow.getIn([...platform, 'runs-on'])).replace(/^\$\{\{\s*|\s*\}\}$/g, '')
    for (const [tmpfs, large, expected] of [
      [false, false, ['arc-amd64', 'arc-arm64']],
      [false, true, ['arc-amd64-tmpfs-large', 'arc-arm64']],
      [true, false, ['arc-amd64-tmpfs', 'arc-arm64-tmpfs']],
      [true, true, ['arc-amd64-tmpfs-large', 'arc-arm64-tmpfs']],
    ] as const) {
      const labels = matrix.map((entry) =>
        runInNewContext(expression, {
          format: (_pattern: string, runner: string, suffix: string) => runner + suffix,
          inputs: { tmpfs, amd64_tmpfs_large: large },
          matrix: entry,
        }),
      )
      expect(labels).toEqual(expected)
    }
  })

  it('publishes OpenCode on large amd64 and warm arm64 runners', () => {
    const publication = readWorkflow('opencode-build-push.yml')
    expect(callerTmpfs('opencode-build-push.yml', 'image')).toBe(false)
    const client = 'argocd/applications/agents/openresearch/research.py'
    expect(publication.toJS().on.push.paths).toContain(client)
    expect(readWorkflow('opencode-ci.yml').toJS().on.pull_request.paths).toContain(client)
    expect(publication.getIn(['jobs', 'image', 'with', 'amd64_tmpfs_large'])).toBe(true)
    expect(readWorkflow('opencode-ci.yml').getIn(['jobs', 'image', 'with', 'amd64_tmpfs_large'])).toBeUndefined()
  })

  it.each([
    ['bumba-ci.yml', 'nix-image'],
    ['froussard-ci.yml', 'nix-image'],
    ['headlamp-ci.yml', 'nix-image'],
    ['headlamp-ci.yml', 'nix-image-pr'],
    ['hermes-toolchain-build-push.yml', 'nix-image'],
    ['oirat-ci.yml', 'nix-image'],
    ['product-nix-images.yml', 'build-docs'],
    ['product-nix-images.yml', 'build-synthesis'],
    ['sag-build-push.yaml', 'nix-image'],
    ['torghut-build-push.yaml', 'nix-image'],
    ['torghut-hyperliquid-feed-build-push.yaml', 'nix-image'],
    ['torghut-notebook-build-push.yaml', 'nix-image'],
    ['torghut-ta-build-push.yaml', 'nix-image'],
    ['torghut-webull-feed-build-push.yaml', 'nix-image'],
  ])('%s / %s opts into standard tmpfs', (filename, job) => {
    expect(callerTmpfs(filename, job)).toBe(true)
  })

  it.each([
    ['agents-build-push.yml', 'runner-image'],
    ['arc-runner-build-push.yml', 'nix-image'],
    ['attic-build-push.yaml', 'build-and-push'],
    ['attic-build-push.yaml', 'validate'],
    ['jangar-build-push.yaml', 'nix-image'],
    ['ofz.yaml', 'build-ofz'],
    ['opencode-ci.yml', 'image'],
    ['product-nix-images.yml', 'build-app'],
    ['product-nix-images.yml', 'build-proompteng'],
    ['relay.yml', 'image'],
  ])('%s / %s stays on Ceph RBD', (filename, job) => {
    expect([false, undefined]).toContain(callerTmpfs(filename, job))
  })
})
