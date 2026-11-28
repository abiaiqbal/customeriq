import { defineConfig } from '@playwright/test'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

/*
 * Browser check of the multi-user app (run `npm run build` first, then
 * `npx playwright test -c playwright.accounts.config.ts`). Runs the real launcher, `python -m src.api.server`,
 * on loopback with a throwaway data root; account emails go to a file outbox (allowed on loopback only)
 * that the tests read to follow the confirmation and reset links.
 */
const PORT = Number(process.env.CIQ_E2E_ACCOUNTS_PORT || 8554)
const ROOT = (process.env.CIQ_E2E_ACCOUNTS_ROOT ||= path.join(tmpdir(), 'ciq-e2e-accounts'))
process.env.CIQ_E2E_ROOT ||= ROOT // e2e/fixtures.ts reads it
if (process.env.TEST_WORKER_INDEX === undefined) {
  // Workers evaluate this file again; only the main process may reset the folder the server is already using.
  rmSync(ROOT, { recursive: true, force: true })
  mkdirSync(ROOT, { recursive: true })
}
const here = import.meta.dirname
const venv = path.resolve(here, '..', '.venv')
const python = existsSync(path.join(venv, 'Scripts', 'python.exe')) ? path.join(venv, 'Scripts', 'python.exe') : path.join(venv, 'bin', 'python')

export default defineConfig({
  testDir: 'e2e-accounts',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  workers: 1,
  forbidOnly: true,
  retries: 0,
  reporter: [['list']],
  outputDir: path.join(tmpdir(), 'ciq-e2e-accounts-results'),
  use: { channel: 'chromium', baseURL: `http://127.0.0.1:${PORT}`, viewport: { width: 1440, height: 900 } },
  webServer: {
    command: `"${python}" -m src.api.server`,
    cwd: path.resolve(here, '..'),
    url: `http://127.0.0.1:${PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      CUSTOMERIQ_MODE: 'accounts',
      CUSTOMERIQ_DATA_ROOT: path.join(ROOT, 'data'),
      CUSTOMERIQ_PUBLIC_URL: `http://127.0.0.1:${PORT}`,
      CUSTOMERIQ_MAIL_OUTBOX: path.join(ROOT, 'outbox'),
      PORT: String(PORT),
    },
  },
})
