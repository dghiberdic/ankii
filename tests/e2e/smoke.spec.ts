import { test as withServiceWorker, type Page } from '@playwright/test'
import { expect, mockClaude, saveClaudeKey, test } from './helpers'

// Every screen at phone width: no sideways scrolling and no console errors.

function collectErrors(page: Page, browserName: string): string[] {
  const errors: string[] = []
  const ignore = (t: string) =>
    // Playwright's WebKit on Windows cannot register service workers.
    browserName === 'webkit' && /service ?worker|sw\.js|registerSW/i.test(t)
  page.on('console', (m) => {
    if (m.type() === 'error' && !ignore(m.text())) errors.push(`console: ${m.text()}`)
  })
  page.on('pageerror', (e) => {
    if (!ignore(String(e))) errors.push(`pageerror: ${e.message}`)
  })
  return errors
}

async function expectNoOverflow(page: Page, what: string) {
  const r = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    inner: window.innerWidth,
    // Deepest elements whose content spills out of them without a scroll container.
    wide: [...document.querySelectorAll<HTMLElement>('body *')]
      .filter((el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX === 'visible')
      .slice(-3)
      .map((el) => `${el.tagName.toLowerCase()}.${el.className} (${el.scrollWidth}px > ${el.clientWidth}px)`),
  }))
  expect(r.scroll, `${what}: page is ${r.scroll}px wide in a ${r.inner}px viewport; too wide: ${r.wide.join(', ')}`).toBeLessThanOrEqual(r.inner + 1)
}

test('all screens fit a phone screen without errors', async ({ page, browserName }, testInfo) => {
  test.skip(!testInfo.project.use.isMobile, 'Layout pass is for the iPhone project')
  const errors = collectErrors(page, browserName)

  await saveClaudeKey(page)

  // Content that tends to break layouts: long words, many links, a set.
  await page.goto(`./#/words/new?lang=de&lemma=${encodeURIComponent('Donaudampfschifffahrtsgesellschaftskapitän')}`)
  await page.getByTestId('tr-en').fill('Danube steamship company captain, skipper, very long translation text')
  await page.getByTestId('tr-ro').fill('căpitan')
  await page.getByTestId('save-word').click()
  await expect(page.getByTestId('word-title')).toBeVisible()
  const wordUrl = page.url().replace(/^.*#/, '#')

  await page.goto('./#/sets')
  await page.getByLabel('New set name').fill('A rather long set name that keeps going and going')
  await page.getByRole('button', { name: 'Create' }).click()
  await expect(page.getByTestId('add-to-set')).toBeVisible()
  const setUrl = page.url().replace(/^.*#/, '#')

  const screens: [string, () => Promise<void>][] = [
    ['#/', async () => void (await expect(page.getByTestId('quick-add')).toBeVisible())],
    ['#/words', async () => void (await expect(page.getByTestId('word-list')).toBeVisible())],
    [wordUrl, async () => void (await expect(page.getByTestId('word-title')).toBeVisible())],
    ['#/words/new', async () => void (await expect(page.getByTestId('save-word')).toBeVisible())],
    ['#/sets', async () => void (await expect(page.getByTestId('set-list')).toBeVisible())],
    [setUrl, async () => void (await expect(page.getByTestId('add-to-set')).toBeVisible())],
    ['#/study', async () => void (await expect(page.getByTestId('show-answer').or(page.getByTestId('session-done'))).toBeVisible())],
    ['#/ask', async () => void (await expect(page.getByTestId('chat-input')).toBeVisible())],
    ['#/settings', async () => void (await expect(page.getByTestId('sync-settings')).toBeVisible())],
    ['#/import', async () => void (await expect(page.getByTestId('import-text')).toBeVisible())],
    ['#/import?tab=export', async () => void (await expect(page.getByTestId('export-anki')).toBeVisible())],
  ]
  for (const [hash, ready] of screens) {
    await page.goto(`./${hash}`)
    await ready()
    await expectNoOverflow(page, hash)
  }

  // Import preview table and column mapping with a wide CSV.
  await page.goto('./#/import')
  await page
    .getByTestId('import-text')
    .fill('Word,Translation,Definition,Example,Tags\nSehenswürdigkeit,sight,a place worth seeing for tourists,Die Sehenswürdigkeiten der Stadt sind berühmt.,travel')
  await expect(page.getByTestId('import-preview')).toBeVisible()
  await expectNoOverflow(page, 'import preview')

  // Word edit form of the long word.
  await page.goto(`./${wordUrl}`)
  await page.getByRole('link', { name: 'Edit', exact: true }).click()
  await expect(page.getByTestId('save-word')).toBeVisible()
  await expectNoOverflow(page, 'word edit')

  // An Ask answer with a wide table, a long code line and a long link.
  await mockClaude(page, () => ({
    stream: [
      '## Forms\n\n| Case | Singular | Plural | Notes about usage in everyday speech |\n|---|---|---|---|\n',
      '| Nominativ | der Donaudampfschifffahrtsgesellschaftskapitän | die Donaudampfschifffahrtsgesellschaftskapitäne | rare |\n\n',
      '```\nconst word = "Donaudampfschifffahrtsgesellschaftskapitän"; // a very long line of code that should scroll\n```\n\n',
      'See https://en.wiktionary.org/wiki/Donaudampfschifffahrtsgesellschaftskapit%C3%A4n_and_more_text_here\n',
    ],
  }))
  await page.goto('./#/ask')
  await page.getByTestId('chat-input').fill('Decline "Donaudampfschifffahrtsgesellschaftskapitän"')
  await page.getByTestId('chat-send').click()
  await expect(page.locator('[data-testid="chat-message"][data-role="assistant"] table')).toBeVisible()
  await expect(page.getByTestId('chat-send')).toBeVisible()
  await expectNoOverflow(page, 'ask answer')

  expect(errors).toEqual([])
})

// Default context (service worker allowed, no network mocks needed): the real start-up path.
withServiceWorker('no console errors on a fresh start and while navigating tabs', async ({ page, browserName }) => {
  const errors = collectErrors(page, browserName)
  await page.goto('./')
  const nav = page.getByRole('navigation', { name: 'Main' })
  for (const tab of ['Words', 'Sets', 'Ask', 'Settings', 'Today']) {
    await nav.getByRole('link', { name: tab }).click()
    await expect(nav.getByRole('link', { name: tab })).toHaveAttribute('aria-current', 'page')
  }
  expect(errors).toEqual([])
})
