import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const baynRoot = fileURLToPath(new URL('../..', import.meta.url))
const roots = ['src', 'tools'] as const

const walkTests = (dir: string, out: string[]): void => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkTests(full, out)
      continue
    }
    if (!entry.name.endsWith('.test.ts') || entry.name.endsWith('.integration.test.ts')) continue
    out.push(full)
  }
}

const candidateFiles: string[] = []
for (const root of roots) walkTests(join(baynRoot, root), candidateFiles)
candidateFiles.sort()

const discovered: string[] = []
const misnamedPropertyFiles: string[] = []

for (const file of candidateFiles) {
  const source = readFileSync(file, 'utf8')
  const hasPropertyName = /['"`]property:/m.test(source)
  const rel = relative(baynRoot, file)
  if (file.endsWith('.property.test.ts') && !hasPropertyName) {
    misnamedPropertyFiles.push(rel)
    continue
  }
  if (hasPropertyName) {
    discovered.push(rel)
  }
}

if (misnamedPropertyFiles.length > 0) {
  console.error(
    `Property test files without any 'property:' test name (would be silently skipped):\n${misnamedPropertyFiles.map((f) => `  - ${f}`).join('\n')}`,
  )
  process.exit(1)
}

if (discovered.length === 0) {
  console.error('No property test files discovered under src/ or tools/')
  process.exit(1)
}

const extraArgs = process.argv.slice(2)
const proc = Bun.spawn(
  ['bun', 'test', ...discovered, '--test-name-pattern', 'property:', '--timeout', '150000', ...extraArgs],
  {
    cwd: baynRoot,
    stdout: 'inherit',
    stderr: 'inherit',
    stdin: 'inherit',
  },
)

const exitCode = await proc.exited
process.exit(exitCode)
