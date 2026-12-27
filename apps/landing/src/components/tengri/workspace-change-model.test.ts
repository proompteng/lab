import { expect, test } from 'bun:test'
import { latestChanges, structuredChanges, unifiedChanges } from './workspace-change-model'

test('keeps workspace paths for chat patches while rejecting untrusted roots or traversal', () => {
  const patch = { diff: '+let abc=0' }
  const fileChanges = structuredChanges(
    [
      './src/two words.ts',
      '/workspace/src/one.ts',
      '../../etc/hosts',
      '/usr/app',
      '/workspace/../usr',
      '/workspace',
      '/workspace/x\nabc',
      'src//main.ts',
    ].map((path) => ({ ...patch, path })),
  )
  expect(fileChanges).toEqual([
    { ...patch, path: '/workspace/src/two words.ts' },
    { ...patch, path: '/workspace/src/one.ts' },
  ])
  expect(
    latestChanges([{ fileChanges }, {}, { fileChanges: [{ path: fileChanges[0].path, diff: '-let abc=0' }] }]).get(
      fileChanges[0].path,
    ),
  ).toBe('-let abc=0')
})

test('splits multi-file turn patches including deleted files and additions', () => {
  const a = 'diff --git a/new.ts b/new.ts\n--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1 @@\n+hello\n'
  const b = 'diff --git a/old.ts b/old.ts\n--- a/old.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-bye\n'
  expect(unifiedChanges(a + b)).toEqual([
    { path: '/workspace/new.ts', diff: a },
    { path: '/workspace/old.ts', diff: b },
  ])
  expect(unifiedChanges('--- a/bad\n+++ b/../other\n')).toEqual([])
})
