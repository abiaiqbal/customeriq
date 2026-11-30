import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { Page } from '@playwright/test'
import { allowConsole, expect, expectNoHorizontalOverflow, expectReady, test, useMode } from '../e2e/fixtures'

/* The multi-user journey against the real accounts server (playwright.accounts.config.ts). */
test.describe.configure({ mode: 'serial' })

const OUTBOX = path.join(process.env.CIQ_E2E_ACCOUNTS_ROOT!, 'outbox')
const SAMPLE = path.resolve(import.meta.dirname, '..', '..', 'data', 'sample', 'sample_transactions.csv')
const PASSWORD = 'e2e password 1234'
const ALICE = 'alice@example.test'
const BOB = 'bob@example.test'

/** The newest link of a kind sent to an address, read from the development outbox. */
function linkFor(to: string, page: 'verify-email' | 'reset-password'): string {
  const files = existsSync(OUTBOX) ? readdirSync(OUTBOX).sort() : []
  const mails = files.map((f) => JSON.parse(readFileSync(path.join(OUTBOX, f), 'utf8'))).filter((m) => m.to === to)
  const body: string = mails.reverse().find((m) => m.body.includes(`/${page}#token=`))?.body ?? ''
  const url = /(https?:\/\/\S+#token=[A-Za-z0-9_-]+)/.exec(body)?.[1]
  expect(url, `a ${page} link was emailed to ${to}`).toBeTruthy()
  return url!
}

async function register(page: Page, name: string, email: string) {
  await page.goto('/register')
  await expect(page.getByRole('heading', { name: 'Create your workspace' })).toBeVisible()
  await page.getByLabel('Name').fill(name)
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Create account' }).click()
  await expect(page.getByRole('heading', { name: 'Check your inbox' })).toBeVisible()
  await expect.poll(() => readdirSync(OUTBOX).length).toBeGreaterThan(0)
  await page.goto(linkFor(email, 'verify-email'))
  await expect(page.getByRole('heading', { name: 'Email confirmed' })).toBeVisible()
  expect(page.url(), 'the token is removed from the address bar').not.toContain('token=')
}

async function signIn(page: Page, email: string, password = PASSWORD) {
  await page.goto('/login')
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expectReady(page, 'Executive Overview')
}

async function importSample(page: Page, name: string) {
  await page.goto('/data#import')
  await expectReady(page, 'Data Management')
  await page.locator('input[type=file]').setInputFiles(SAMPLE)
  await expect(page.getByRole('heading', { name: '1 · sample_transactions.csv' })).toBeVisible()
  await page.getByLabel('Name', { exact: true }).fill(name)
  await page.getByLabel('Import this file as a new dataset.').check()
  await page.getByRole('button', { name: 'Import as new dataset' }).click()
  await expect(page.getByRole('heading', { name: 'Import complete' })).toBeVisible({ timeout: 60_000 })
}

test('signed out: every route shows sign-in, and an unconfirmed account cannot sign in', async ({ page, consoleErrors }) => {
  await useMode(page, 'standard', { still: true })
  for (const route of ['/', '/segments', '/data', '/account']) {
    await page.goto(route)
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  }
  await page.goto('/register')
  await page.getByLabel('Email').fill('pending@example.test')
  await page.getByLabel('Password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Create account' }).click()
  await expect(page.getByRole('heading', { name: 'Check your inbox' })).toBeVisible()
  await page.goto('/login')
  await page.getByLabel('Email').fill('pending@example.test')
  await page.getByLabel('Password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('alert')).toContainText('Confirm your email')
  await expect(page.getByRole('button', { name: 'Send the confirmation link again' })).toBeVisible()
  allowConsole(consoleErrors, /status of 403/)
})

test('new user: register, confirm, onboarding, first import, personal dashboard', async ({ page }) => {
  await useMode(page, 'standard', { still: true })
  await register(page, 'Alice', ALICE)
  await signIn(page, ALICE)
  await expect(page.getByRole('heading', { name: 'Your workspace is ready' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Upload your first dataset' })).toBeVisible()
  await importSample(page, 'Alice shop')
  await page.getByRole('link', { name: 'See the overview' }).click()
  await expectReady(page, 'Executive Overview')
  await expect(page.getByRole('heading', { name: 'Your workspace is ready' })).toHaveCount(0)
  await expect(page.getByLabel('Active dataset')).toHaveValue(/[0-9a-f]{32}/)
  await expect(page.getByLabel('Active dataset').locator('option:checked')).toHaveText('Alice shop')

  // A second dataset (the synthetic sample), then switching between them changes what every view reads.
  await page.goto('/data#demo')
  await page.getByLabel('Add a synthetic sample dataset to my workspace.').check()
  await page.getByRole('button', { name: 'Add sample dataset' }).click()
  await expect(page.getByLabel('Active dataset').locator('option:checked')).toHaveText('Sample shop (synthetic)')
  const synthetic = await page.evaluate(async () => (await (await fetch('/api/dataset')).json()).meta.is_synthetic)
  expect(synthetic).toBe(true)
  const alice = await page.getByLabel('Active dataset').locator('option', { hasText: 'Alice shop' }).getAttribute('value')
  await page.getByLabel('Active dataset').selectOption(alice!)
  await expect.poll(async () => page.evaluate(async () => (await (await fetch('/api/dataset')).json()).meta.source_name))
    .toBe('sample_transactions.csv')

  // Rename and delete from "Your datasets".
  await page.goto('/data')
  await page.getByRole('tab', { name: 'Your datasets' }).click()
  const sample = page.locator('.datasets__item', { hasText: 'Sample shop (synthetic)' })
  await sample.getByRole('button', { name: 'Delete' }).click()
  await sample.getByRole('button', { name: 'Delete permanently' }).click()
  await expect(page.locator('.datasets__item')).toHaveCount(1)
  await page.locator('.datasets__item').getByRole('button', { name: 'Rename' }).click()
  await page.getByLabel('Dataset name').fill('Alice main shop')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.locator('.datasets__name')).toHaveText('Alice main shop')
})

test('another user sees none of it, even when naming the first user’s dataset', async ({ page, consoleErrors }) => {
  await useMode(page, 'standard', { still: true })
  await signIn(page, ALICE)
  const aliceId = await page.evaluate(async () => (await (await fetch('/api/workspace')).json()).active_id)
  await page.getByRole('link', { name: /Alice/ }).click()
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()

  await register(page, 'Bob', BOB)
  await signIn(page, BOB)
  await expect(page.getByRole('heading', { name: 'Your workspace is ready' })).toBeVisible()
  await expect(page.getByLabel('Active dataset')).toHaveCount(0)
  const probe = await page.evaluate(async (id) => {
    const session = await (await fetch('/api/session')).json()
    const post = (url: string) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrf_token }, body: '{}' })
    return {
      select: (await post(`/api/workspace/datasets/${id}/select`)).status,
      kpis: (await post('/api/analytics/kpis')).status,
      datasets: (await (await fetch('/api/workspace')).json()).datasets.length,
    }
  }, aliceId)
  expect(probe).toEqual({ select: 404, kpis: 409, datasets: 0 })
  allowConsole(consoleErrors, /status of (404|409)/)
})

test('password reset by email ends the old session and the new password works', async ({ page, browser }) => {
  await useMode(page, 'standard', { still: true })
  await signIn(page, BOB)
  const other = await browser.newPage()
  await other.goto('/forgot-password')
  await other.getByLabel('Email').fill(BOB)
  await other.getByRole('button', { name: 'Send reset link' }).click()
  await expect(other.getByText('a reset link is on its way')).toBeVisible()
  await expect.poll(() => { try { return linkFor(BOB, 'reset-password') } catch { return '' } }).toContain('#token=')
  await other.goto(linkFor(BOB, 'reset-password'))
  await other.getByLabel('New password', { exact: true }).fill('a brand new password')
  await other.getByRole('button', { name: 'Save password' }).click()
  await expect(other.getByRole('heading', { name: 'Password changed' })).toBeVisible()
  await other.close()
  expect(await page.evaluate(async () => (await (await fetch('/api/session')).json()).authenticated)).toBe(false)
  await signIn(page, BOB, 'a brand new password')
})

async function deleteAccount(page: Page, password: string) {
  await page.goto('/account')
  const form = page.locator('form', { hasText: 'Delete my account and all my data' })
  await form.getByLabel('Password').fill(password)
  await form.getByLabel('Delete my account and all my data').check()
  await form.getByRole('button', { name: 'Delete account' }).click()
}

const USERS = path.join(process.env.CIQ_E2E_ACCOUNTS_ROOT!, 'data', 'users')

test('deleting an account removes all its data and says so', async ({ page }) => {
  await useMode(page, 'standard', { still: true })
  await signIn(page, ALICE)
  const before = readdirSync(USERS)
  await deleteAccount(page, PASSWORD)
  await expect(page).toHaveURL(/\/register$/)
  await expect(page.getByRole('status').filter({ hasText: 'Your account and all its data were deleted.' })).toBeVisible()
  const after = readdirSync(USERS)
  expect(after.length, 'the account folder is gone from disk').toBe(before.length - 1)
  expect(before).toEqual(expect.arrayContaining(after)) // no other account's folder was touched
})

test('when some files cannot be removed yet, the account is still gone and the user is told', async ({ page }) => {
  await useMode(page, 'standard', { still: true })
  await signIn(page, BOB, 'a brand new password')
  // The real deletion runs; only its reply is changed to the cleanup-failed outcome.
  await page.route('**/api/account/delete', async (route) => {
    const res = await route.fetch()
    await route.fulfill({ response: res, json: { ...(await res.json()), files_removed: false } })
  })
  await deleteAccount(page, 'a brand new password')
  await expect(page).toHaveURL(/\/register$/)
  const notice = page.getByRole('status').filter({ hasText: 'Your account is deleted and can no longer be signed in to.' })
  await expect(notice).toContainText('removed automatically when the server next restarts')
  await expect(page.getByText('Your account and all its data were deleted.')).toHaveCount(0)
  expect(await page.evaluate(async () => (await (await fetch('/api/session')).json()).authenticated)).toBe(false)
})

test('sign-in screen fits a phone and keeps the 3D scene behind it', async ({ page }) => {
  await useMode(page, '3d', { still: true })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/login')
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  await expect(page.locator('canvas, .stage').first()).toBeAttached()
  await expectNoHorizontalOverflow(page)
})
