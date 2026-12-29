import { defineConfig } from '@playwright/test'
import config from './playwright.config'
import { previewBrowserOptions } from './scripts/preview-browser.mjs'
import { checkOrigin } from './src/components/tengri/workspace-check.fixture'

if (process.env.TENGRI_PLAYWRIGHT_BASE_URL !== checkOrigin || !process.env.TENGRI_CHECK_REPORT)
  throw new Error('Run bun run check:workspace to start the isolated checks.')

export default defineConfig(config, {
  grep: /@workspace-/,
  workers: 1,
  forbidOnly: true,
  quiet: true,
  webServer: undefined,
  reporter: [['list'], ['json', { outputFile: process.env.TENGRI_CHECK_REPORT }]],
  use: {
    baseURL: checkOrigin,
    serviceWorkers: 'block',
    acceptDownloads: false,
    launchOptions: previewBrowserOptions(),
  },
})
