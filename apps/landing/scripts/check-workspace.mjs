import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  checkDesktop,
  checkOrigin,
  desktopTarget,
  requireWorkspaceChecks,
} from '../src/components/tengri/workspace-check.fixture.ts'

const { values } = parseArgs({
  options: { port: { type: 'string' }, release: { type: 'string' }, help: { type: 'boolean' } },
})
if (values.help) {
  console.log('bun run check:workspace [--port 4173 | --release <full merge commit>]')
  console.log(
    'Uses the local dev:preview desktop by default. Release checks read the public desktop with simulated workspace services.',
  )
  process.exit(0)
}
const target = desktopTarget(values.port, values.release)
console.log('Checking ' + (target.release ?? target.origin) + ' with a disposable test identity.')
await checkDesktop(target)

const output = mkdtempSync(join(tmpdir(), 'tengri-workspace-check-'))
const report = join(output, 'results.json')
const cli = fileURLToPath(import.meta.resolve('@playwright/test/cli'))
const result = spawnSync(
  'node',
  [cli, 'test', '-c', 'playwright.workspace.config.ts', '--output', join(output, 'browser')],
  {
    cwd: new URL('../', import.meta.url),
    stdio: 'inherit',
    env: {
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      PLATFORM_UI_CHROMIUM: process.env.PLATFORM_UI_CHROMIUM,
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
      TENGRI_PLAYWRIGHT_SKIP_WEBSERVER: '1',
      TENGRI_PLAYWRIGHT_BASE_URL: checkOrigin,
      TENGRI_CHECK_PORT: values.port,
      TENGRI_CHECK_RELEASE: target.release,
      TENGRI_CHECK_REPORT: report,
    },
  },
)

try {
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error('The workspace check did not complete successfully.')
  requireWorkspaceChecks(JSON.parse(readFileSync(report, 'utf8')))
  if (target.release) await checkDesktop(target)
  rmSync(output, { recursive: true, force: true })
  console.log(
    'Verified desktop interactions against ' +
      (target.release ?? target.origin) +
      '. Workspace services were simulated.',
  )
} catch (error) {
  console.error('Local diagnostic files are in ' + output)
  throw error
}
