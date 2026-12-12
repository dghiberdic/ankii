import { expect, test, type Page } from '@playwright/test'

async function addWord(page: Page, lang: 'EN' | 'RO' | 'DE', word: string) {
  await page.goto('./#/')
  const form = page.getByTestId('quick-add')
  await form.getByRole('radio', { name: lang }).click()
  await form.getByLabel('New word').fill(word)
  await form.getByRole('button', { name: 'Add word' }).click()
  await expect(page.getByTestId('word-title')).toBeVisible()
}

test('adds a word, edits it, and links translations', async ({ page }) => {
  await addWord(page, 'DE', 'Haus')
  await expect(page.getByTestId('word-title')).toHaveText('Haus')

  await page.getByRole('link', { name: 'Edit', exact: true }).click()
  await page.getByRole('combobox').first().selectOption('noun')
  await page.getByLabel('Article').selectOption('das')
  await page.getByLabel('Plural').fill('Häuser')
  await page.getByTestId('add-meaning').click()
  await page.getByLabel('Meaning 1').fill('a building people live in')
  await page.getByTestId('tr-en').fill('house, home')
  await page.getByTestId('tr-ro').fill('casă')
  await page.getByTestId('save-word').click()

  await expect(page.getByTestId('word-title')).toHaveText('das Haus')
  await expect(page.getByText('a building people live in')).toBeVisible()
  const rel = page.getByTestId('relations')
  await expect(rel.getByText('house', { exact: true })).toBeVisible()
  await expect(rel.getByText('casă')).toBeVisible()

  // The Romanian word is only a placeholder link; tapping it creates the entry and resolves the link.
  await rel.getByText('casă').click()
  await expect(page.getByTestId('lemma')).toHaveValue('casă')
  await page.getByTestId('save-word').click()
  await expect(page.getByTestId('word-title')).toHaveText('casă')
  await expect(page.getByTestId('relations').getByText('Haus')).toBeVisible()
})

test('finds words with and without diacritics and survives a reload', async ({ page }) => {
  await addWord(page, 'RO', 'ţară')
  await expect(page.getByTestId('word-title')).toHaveText('țară') // cedilla fixed to comma-below
  await page.goto('./#/words')
  await page.getByLabel('Search').fill('tara')
  await expect(page.getByTestId('word-list').getByText('țară')).toBeVisible()
  await page.reload()
  await page.getByLabel('Search').fill('țară')
  await expect(page.getByTestId('word-list').getByText('țară')).toBeVisible()
})

test('quick add detects duplicates', async ({ page }) => {
  await addWord(page, 'EN', 'serendipity')
  await page.goto('./#/')
  const form = page.getByTestId('quick-add')
  await form.getByRole('radio', { name: 'EN' }).click()
  await form.getByLabel('New word').fill('Serendipity')
  await form.getByRole('button', { name: 'Add word' }).click()
  await expect(page.getByText('already in your words')).toBeVisible()
})

test('creates a set, adds words and keeps their order', async ({ page }) => {
  await addWord(page, 'EN', 'alpha')
  await addWord(page, 'EN', 'beta')
  await page.goto('./#/sets')
  await page.getByLabel('New set name').fill('Greek letters')
  await page.getByRole('button', { name: 'Create' }).click()
  await page.getByTestId('add-to-set').click()
  const search = page.getByLabel('Search words to add')
  await search.fill('beta')
  await page.getByRole('button', { name: /beta/ }).click()
  await search.fill('alpha')
  await page.getByRole('button', { name: /alpha/ }).click()
  const members = page.getByTestId('set-members')
  await expect(members.locator('.list-item').nth(0)).toContainText('beta')
  await expect(members.locator('.list-item').nth(1)).toContainText('alpha')
  await expect(page.getByTestId('start-set-study')).toContainText('2 words')
})

test('settings persist across reloads and theme switches', async ({ page }) => {
  await page.goto('./#/settings')
  await page.getByLabel('New cards per day').fill('7')
  await page.getByLabel('New cards per day').blur()
  await page.getByRole('radio', { name: 'Dark' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.reload()
  await expect(page.getByLabel('New cards per day')).toHaveValue('7')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
})

test('the app installs a service worker and works offline', async ({ page, context, browserName }) => {
  test.skip(browserName === 'webkit', 'Playwright WebKit on Windows has no service worker support')
  await page.goto('./')
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready
  })
  await page.reload()
  await context.setOffline(true)
  await page.goto('./#/words')
  await expect(page.getByRole('heading', { name: 'Words' })).toBeVisible()
  await context.setOffline(false)
})
