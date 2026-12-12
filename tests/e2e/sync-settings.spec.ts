import type { Page } from '@playwright/test'
import { FAKE_GH_TOKEN, FakeGitHub, expect, quickAdd, test } from './helpers'

const OWNER = 'e2e-user'
const REPO = 'ankii-data'

async function connect(page: Page, token = FAKE_GH_TOKEN) {
  await page.goto('./#/settings')
  const s = page.getByTestId('sync-settings')
  await s.getByTestId('sync-owner').fill(OWNER)
  await s.getByTestId('sync-repo').fill(REPO)
  await s.getByTestId('sync-token').fill(token)
  await s.getByTestId('sync-save').click()
  return s
}

test('connect, first sync, Sync now from Home, disconnect', async ({ page }) => {
  const gh = new FakeGitHub(OWNER, REPO)
  await gh.install(page)
  await quickAdd(page, 'DE', 'Hund')

  const s = await connect(page)
  await expect(page.locator('.toast', { hasText: `Connected to ${OWNER}/${REPO}` })).toBeVisible()
  const status = s.getByTestId('sync-status')
  await expect(status).toContainText('Last sync: today')
  await expect(status).toContainText(`${OWNER}/${REPO} · main`)
  await expect(status).toContainText('updated on GitHub')
  await expect(s.getByTestId('sync-problem')).toHaveCount(0)
  await expect(s.locator('.banner.warn')).toHaveCount(0)
  // The token field is cleared and the saved token is not echoed.
  await expect(s.getByTestId('sync-token')).toHaveValue('')
  await expect(s.getByTestId('sync-token')).toHaveAttribute('placeholder', /saved/)

  // Empty repository: bootstrapped through the Contents API, then Git Data API commits.
  expect(gh.log).toContain('PUT /contents/README.md')
  let files = gh.files()
  expect([...files.keys()]).toEqual(expect.arrayContaining(['README.md', 'ankii/entries.json', 'ankii/settings.json']))
  expect(files.get('ankii/entries.json')).toContain('Hund')
  expect([...files.keys()].some((p) => p.startsWith('vault/') && p.endsWith('.md'))).toBe(true)
  for (const content of files.values()) expect(content).not.toContain(FAKE_GH_TOKEN)

  // A new word, then "Sync now" from the status button on Home.
  await quickAdd(page, 'EN', 'serendipity')
  await page.goto('./#/')
  const home = page.getByTestId('sync-status')
  await expect(home).toBeVisible()
  await home.click()
  await expect.poll(() => gh.files().get('ankii/entries.json') ?? '').toContain('serendipity')
  await expect(home).toContainText('just now')
  await expect(home).toHaveAttribute('title', /updated on GitHub|Up to date/)

  // Nothing changed: the next sync is a no-op.
  const commits = gh.commits.size
  await home.click()
  await expect(home).toHaveAttribute('title', 'Up to date')
  expect(gh.commits.size).toBe(commits)

  // Disconnect removes the token from this device.
  page.on('dialog', (d) => d.accept())
  await page.goto('./#/settings')
  await s.getByTestId('sync-disconnect').click()
  await expect(page.locator('.toast', { hasText: 'Sync turned off on this device' })).toBeVisible()
  await expect(s.getByTestId('sync-status')).toHaveCount(0)
  await expect(s.getByTestId('sync-disconnect')).toHaveCount(0)
  await expect(s.getByTestId('sync-token')).toHaveAttribute('placeholder', 'github_pat_…')
  // Owner and repository stay filled in for an easy reconnect.
  await expect(s.getByTestId('sync-owner')).toHaveValue(OWNER)
  await expect(s.getByTestId('sync-repo')).toHaveValue(REPO)
  await page.goto('./#/')
  await expect(page.getByTestId('sync-status')).toHaveCount(0)

  // After a reload nothing syncs any more.
  const requests = gh.log.length
  await page.reload()
  await expect(page.getByTestId('stat-words')).toContainText('2')
  expect(gh.log.length).toBe(requests)
})

test('a public repository is accepted with a clear warning', async ({ page }) => {
  const gh = new FakeGitHub(OWNER, REPO)
  gh.repoInfo.private = false
  await gh.install(page)
  const s = await connect(page)
  await expect(s.locator('.banner.warn')).toContainText('is PUBLIC')
  await expect(s.getByTestId('sync-status')).toContainText('Last sync: today')
})

test('a read-only token is refused', async ({ page }) => {
  const gh = new FakeGitHub(OWNER, REPO)
  gh.repoInfo.permissions.push = false
  await gh.install(page)
  const s = await connect(page)
  await expect(s.getByTestId('sync-problem')).toContainText('not write to it')
  await expect(s.getByTestId('sync-status')).toHaveCount(0)
})

test('a bad token (401) gives a friendly message', async ({ page }) => {
  const gh = new FakeGitHub(OWNER, REPO)
  await gh.install(page)
  const s = await connect(page, 'github_pat_wrong_e2e_token')
  await expect(s.getByTestId('sync-problem')).toContainText('GitHub rejected the token')
  await expect(s.getByTestId('sync-status')).toHaveCount(0)
  await expect(s.getByTestId('sync-disconnect')).toHaveCount(0)

  // With the right token it connects; a later 401 (revoked token) shows in the status.
  await s.getByTestId('sync-token').fill(FAKE_GH_TOKEN)
  await s.getByTestId('sync-save').click()
  await expect(s.getByTestId('sync-status')).toContainText('Last sync: today')
  gh.failWith = 401
  await s.getByTestId('sync-now').click()
  await expect(s.getByTestId('sync-status')).toContainText('Sync problem')
  await expect(s.getByTestId('sync-status')).toContainText('GitHub rejected the token')
  await page.goto('./#/')
  await expect(page.getByTestId('sync-status')).toContainText('Sync error')
})

test('a missing repository explains what to check', async ({ page }) => {
  const gh = new FakeGitHub(OWNER, REPO)
  await gh.install(page)
  await page.goto('./#/settings')
  const s = page.getByTestId('sync-settings')
  // "owner/repo" pasted into the repository field is understood too.
  await s.getByTestId('sync-repo').fill(`https://github.com/${OWNER}/does-not-exist.git`)
  await s.getByTestId('sync-token').fill(FAKE_GH_TOKEN)
  await s.getByTestId('sync-save').click()
  await expect(s.getByTestId('sync-problem')).toContainText(`Repository ${OWNER}/does-not-exist not found`)
})
