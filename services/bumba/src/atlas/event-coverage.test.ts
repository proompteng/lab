import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { __test__ } from './event-coverage'

const tempDirs: string[] = []

const git = (cwd: string, args: string[]) => {
  const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
  const stdout = result.stdout.toString().trim()
  const stderr = result.stderr.toString().trim()
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${result.exitCode}): ${stderr}`)
  }
  return stdout
}

const gitConfigOrNull = (cwd: string, key: string): string | null => {
  const result = Bun.spawnSync(['git', 'config', '--get', key], { cwd, stdout: 'pipe', stderr: 'pipe' })
  return result.exitCode === 0 ? result.stdout.toString().trim() : null
}

afterEach(async () => {
  __test__.clearAncestryCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

describe('event-coverage shallow ancestry checks', () => {
  test('proves ancestry across a shallow clone without converting repoRoot into a promisor partial clone', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bumba-event-coverage-'))
    tempDirs.push(root)
    const origin = join(root, 'origin.git')
    const writer = join(root, 'writer')
    const shallow = join(root, 'shallow')

    git(root, ['init', '--bare', '--initial-branch=main', origin])
    git(root, ['clone', origin, writer])
    git(writer, ['config', 'user.email', 'atlas-test@proompteng.ai'])
    git(writer, ['config', 'user.name', 'Atlas Test'])
    git(writer, ['config', 'commit.gpgsign', 'false'])
    git(writer, ['config', 'tag.gpgsign', 'false'])

    await writeFile(join(writer, 'file.txt'), 'v1\n')
    git(writer, ['add', 'file.txt'])
    git(writer, ['commit', '-m', 'first'])
    const firstCommit = git(writer, ['rev-parse', 'HEAD'])

    await writeFile(join(writer, 'file.txt'), 'v2\n')
    git(writer, ['add', 'file.txt'])
    git(writer, ['commit', '-m', 'second'])
    const secondCommit = git(writer, ['rev-parse', 'HEAD'])

    await writeFile(join(writer, 'file.txt'), 'v3\n')
    git(writer, ['add', 'file.txt'])
    git(writer, ['commit', '-m', 'third'])
    const thirdCommit = git(writer, ['rev-parse', 'HEAD'])
    git(writer, ['push', 'origin', 'HEAD:main'])

    const tree = git(writer, ['rev-parse', 'HEAD^{tree}'])
    const unrelatedCommit = git(writer, ['commit-tree', tree, '-m', 'unrelated'])
    const newerCommit = git(writer, ['commit-tree', tree, '-p', thirdCommit, '-m', 'newer'])

    git(root, ['clone', '--depth', '1', '--single-branch', '--branch', 'main', `file://${origin}`, shallow])
    expect(git(shallow, ['rev-parse', '--is-shallow-repository'])).toBe('true')

    const shallowBefore = await readFile(join(shallow, '.git', 'shallow'), 'utf8')
    const configBefore = await readFile(join(shallow, '.git', 'config'), 'utf8')

    expect(await __test__.isCommitAncestorOfPublishedSnapshot(shallow, firstCommit, thirdCommit)).toEqual({
      isAncestor: true,
      exitCode: 0,
      stderr: '',
    })
    // Second check hits the cached ancestry set for the same (origin, indexedCommit).
    expect(await __test__.isCommitAncestorOfPublishedSnapshot(shallow, secondCommit, thirdCommit)).toEqual({
      isAncestor: true,
      exitCode: 0,
      stderr: '',
    })
    expect(await __test__.isCommitAncestorOfPublishedSnapshot(shallow, thirdCommit, thirdCommit)).toEqual({
      isAncestor: true,
      exitCode: 0,
      stderr: '',
    })
    expect(await __test__.isCommitAncestorOfPublishedSnapshot(shallow, unrelatedCommit, thirdCommit)).toEqual({
      isAncestor: false,
      exitCode: 1,
      stderr: '',
    })
    expect(await __test__.isCommitAncestorOfPublishedSnapshot(shallow, newerCommit, thirdCommit)).toEqual({
      isAncestor: false,
      exitCode: 1,
      stderr: '',
    })

    // Ensure repoRoot was never turned into a promisor partial clone or deepened.
    expect(gitConfigOrNull(shallow, 'remote.origin.promisor')).toBeNull()
    expect(gitConfigOrNull(shallow, 'remote.origin.partialclonefilter')).toBeNull()
    expect(await readFile(join(shallow, '.git', 'config'), 'utf8')).toBe(configBefore)
    expect(await readFile(join(shallow, '.git', 'shallow'), 'utf8')).toBe(shallowBefore)
    const packFiles = await readdir(join(shallow, '.git', 'objects', 'pack'))
    expect(packFiles.filter((file) => file.endsWith('.promisor'))).toEqual([])
  })
})
