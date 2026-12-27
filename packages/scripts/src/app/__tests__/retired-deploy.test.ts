import { expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { repoRoot } from '../../shared/cli'

test('ships no direct service deployment entry points', () => {
  const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
  expect(Object.keys(manifest.scripts).filter((key) => key.endsWith(':deploy'))).toEqual([])
  const source = join(repoRoot, 'packages/scripts/src')
  expect(readdirSync(source).filter((app) => existsSync(join(source, app, 'deploy-service.ts')))).toEqual([])
})
