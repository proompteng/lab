import { existsSync, globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

export function previewBrowserOptions() {
  const localChrome = join(homedir(), '.local', 'bin', 'chromium')
  const home = mkdtempSync(join(tmpdir(), 'ui-home-'))
  process.once('exit', () => rmSync(home, { recursive: true, force: true }))
  const env = { HOME: home, TMPDIR: home, LANG: 'C.UTF-8', PATH: process.env.PATH || '' }
  const runtime = join(homedir(), '.tengri', 'browser')
  if (existsSync(join(runtime, 'runtime-path')) && !process.env.PLATFORM_UI_CHROMIUM) {
    const root = readFileSync(join(runtime, 'runtime-path'), 'utf8').trim()
    if (!root.startsWith(runtime + '/libraries-') || !existsSync(join(root, '.verified'))) {
      throw new Error('Invalid Tengri browser installation')
    }
    env.FONTCONFIG_FILE = join(runtime, 'fonts.conf')
    env.LD_LIBRARY_PATH = [
      join(root, 'usr/lib'),
      join(root, 'lib'),
      ...globSync(join(root, '{usr/lib,lib}/*-linux-gnu')),
    ].join(':')
    env.PATH = join(root, 'usr/bin') + ':' + env.PATH
  }
  return {
    env,
    headless: true,
    chromiumSandbox: true,
    executablePath: process.env.PLATFORM_UI_CHROMIUM || (existsSync(localChrome) ? localChrome : undefined),
    args: [
      '--no-proxy-server',
      '--disable-background-networking',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ],
  }
}
