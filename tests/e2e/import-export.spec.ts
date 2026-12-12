import { readFile } from 'node:fs/promises'
import type { Page } from '@playwright/test'
import { expect, expectClaudeRequestBasics, mockClaude, saveClaudeKey, test } from './helpers'

// On the iPhone project, exports go through the Web Share sheet when it is available.
// Playwright's WebKit has no share sheet, so stub it and capture the shared file.
test.beforeEach(async ({ page }, testInfo) => {
  if (!testInfo.project.use.isMobile) return
  await page.addInitScript(() => {
    const w = window as unknown as { __shared: { name: string; type: string; b64: string }[] }
    w.__shared = []
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: (d?: { files?: File[] }) => !!d?.files?.length })
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: async (d: { files?: File[] }) => {
        for (const f of d.files ?? []) {
          const bytes = new Uint8Array(await f.arrayBuffer())
          let bin = ''
          for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
          w.__shared.push({ name: f.name, type: f.type, b64: btoa(bin) })
        }
      },
    })
  })
})

async function openImport(page: Page) {
  await page.goto('./#/import')
  await expect(page.getByTestId('import-text')).toBeVisible()
}

async function paste(page: Page, text: string) {
  await page.getByTestId('import-text').fill(text)
  await expect(page.getByTestId('import-format')).toBeVisible()
}

/** Choose the target set and duplicate handling, import, and return the summary panel. */
async function commitImport(page: Page, opts: { newSet?: string; onExisting?: 'skip' | 'merge' } = {}) {
  if (opts.newSet !== undefined) {
    await page.getByRole('radiogroup', { name: 'Target set' }).getByRole('radio', { name: 'New set' }).click()
    await page.getByTestId('import-new-set').fill(opts.newSet)
  }
  if (opts.onExisting === 'merge') {
    await page.getByRole('radiogroup', { name: 'Duplicates' }).getByRole('radio', { name: 'Add new info' }).click()
  }
  await page.getByTestId('import-commit').click()
  const summary = page.getByTestId('import-summary')
  await expect(summary).toBeVisible()
  return summary
}

function stat(summary: ReturnType<Page['getByTestId']>, label: string) {
  return summary.locator('.stat', { hasText: label }).locator('b')
}

async function openWord(page: Page, title: string) {
  await page.goto('./#/words')
  await page.getByLabel('Search').fill(title.replace(/^(der|die|das) /, ''))
  await page.getByTestId('word-list').locator('.list-item', { hasText: title }).first().click()
  await expect(page.getByTestId('word-title')).toHaveText(title)
}

/** Click an export row and return the produced file, whether it was downloaded or shared. */
async function exportFile(page: Page, testid: string): Promise<{ name: string; buf: Buffer }> {
  const before = await page.evaluate(() => (window as unknown as { __shared?: unknown[] }).__shared?.length ?? 0)
  const viaDownload = page.waitForEvent('download', { timeout: 15_000 }).then(async (d) => ({
    name: d.suggestedFilename(),
    buf: await readFile((await d.path())!),
  }))
  const viaShare = page
    .waitForFunction((n) => ((window as unknown as { __shared?: unknown[] }).__shared?.length ?? 0) > n, before, { timeout: 15_000 })
    .then(() =>
      page.evaluate((n) => (window as unknown as { __shared: { name: string; b64: string }[] }).__shared[n], before),
    )
    .then((f) => ({ name: f.name, buf: Buffer.from(f.b64, 'base64') }))
  viaDownload.catch(() => {})
  viaShare.catch(() => {})
  await page.getByTestId(testid).click()
  return Promise.any([viaDownload, viaShare])
}

test('Anki text export with headers imports into a new set with links', async ({ page }) => {
  await openImport(page)
  await paste(
    page,
    [
      '#separator:tab',
      '#html:true',
      '#deck:German Animals',
      '#tags column:3',
      'der Hund\tdog<br>hound\tanimals',
      'die Katze\t<b>cat</b>\tanimals pets',
      '"das Pferd"\thorse&nbsp;/ steed\t',
    ].join('\n'),
  )
  await expect(page.getByTestId('import-format')).toContainText('Anki notes')
  await expect(page.getByTestId('import-format')).toContainText('German Animals')
  await expect(page.getByTestId('import-word-lang')).toHaveValue('de')
  await expect(page.getByTestId('import-trans-lang')).toHaveValue('en')
  const preview = page.getByTestId('import-preview')
  await expect(preview.locator('tbody tr')).toHaveCount(3)
  await expect(preview.getByRole('textbox', { name: 'Word' }).first()).toHaveValue('Hund')
  await expect(preview.getByRole('textbox', { name: 'Translation' }).first()).toHaveValue('dog')

  // The deck name is offered as the new set's name.
  await page.getByRole('radiogroup', { name: 'Target set' }).getByRole('radio', { name: 'New set' }).click()
  await expect(page.getByTestId('import-new-set')).toHaveValue('German Animals')
  const summary = await commitImport(page)
  await expect(stat(summary, 'new')).toHaveText('3')
  await expect(stat(summary, 'links')).toHaveText(/^[3-9]$/)

  await summary.getByRole('link', { name: 'Open the set' }).click()
  const members = page.getByTestId('set-members')
  await expect(members.locator('.list-item')).toHaveCount(3)
  await expect(members).toContainText('der Hund')
  await expect(members).toContainText('die Katze')
  await expect(members).toContainText('das Pferd')

  await members.getByRole('link', { name: 'die Katze' }).click()
  await expect(page.getByTestId('word-title')).toHaveText('die Katze')
  await expect(page.getByTestId('relations').getByText('cat', { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: '#animals' })).toBeVisible()
  await expect(page.getByRole('link', { name: '#pets' })).toBeVisible()
})

test('Quizlet term<TAB>definition list, then duplicates: skip vs merge', async ({ page }) => {
  await openImport(page)
  await paste(page, 'casă\thouse\nmasă\ttable\nscaun\tchair\n')
  await expect(page.getByTestId('import-format')).toContainText('translation pairs')
  await expect(page.getByTestId('import-word-lang')).toHaveValue('ro')
  let summary = await commitImport(page)
  await expect(stat(summary, 'new')).toHaveText('3')
  await expect(stat(summary, 'links')).toHaveText('3')

  // Again with one known word: "skip" leaves it alone.
  await summary.getByRole('button', { name: 'Import more' }).click()
  await paste(page, 'casă\thome\nfereastră\twindow')
  await expect(page.getByTestId('import-preview').locator('.ie-exists')).toHaveCount(1)
  await expect(page.getByText('1 new · 1 already in library')).toBeVisible()
  summary = await commitImport(page)
  await expect(stat(summary, 'new')).toHaveText('1')
  await expect(stat(summary, 'skipped')).toHaveText('1')
  await openWord(page, 'casă')
  const rel = page.getByTestId('relations')
  await expect(rel.getByText('house', { exact: true })).toBeVisible()
  await expect(rel.getByText('home', { exact: true })).toHaveCount(0)

  // "Add new info" merges the new translation in.
  await openImport(page)
  await paste(page, 'casă\thome\n')
  summary = await commitImport(page, { onExisting: 'merge' })
  await expect(stat(summary, 'merged')).toHaveText('1')
  await openWord(page, 'casă')
  await expect(rel.getByText('house', { exact: true })).toBeVisible()
  await expect(rel.getByText('home', { exact: true })).toBeVisible()
})

test('CSV with a header row and column mapping', async ({ page }) => {
  await openImport(page)
  await paste(page, 'Word,Meaning,Example,Tags\nbig,mare,The house is big.,adjectives\nsmall,mic,A small dog.,adjectives\n')
  await expect(page.getByTestId('import-format')).toContainText('header row')
  const mapping = page.getByTestId('import-mapping')
  await expect(mapping.getByRole('combobox', { name: 'Column Word' })).toHaveValue('word')
  await mapping.getByRole('combobox', { name: 'Column Meaning' }).selectOption('translation_ro')
  await mapping.getByRole('combobox', { name: 'Column Example' }).selectOption('example')
  await mapping.getByRole('combobox', { name: 'Column Tags' }).selectOption('tags')
  await page.getByTestId('import-word-lang').selectOption('en')
  await expect(page.getByTestId('import-preview').getByRole('textbox', { name: 'Translation' }).first()).toHaveValue(/mare/)
  const summary = await commitImport(page, { newSet: 'CSV adjectives' })
  await expect(stat(summary, 'new')).toHaveText('2')

  await openWord(page, 'big')
  await expect(page.getByTestId('relations').getByText('mare', { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: '#adjectives' })).toBeVisible()
  await page.goto('./#/sets')
  await expect(page.getByTestId('set-list')).toContainText('CSV adjectives')
})

test('German list with articles and plural notation', async ({ page }) => {
  await openImport(page)
  await paste(page, 'der Hund, -e\ndie Katze, -n\ndas Haus, ¨-er\n')
  await expect(page.getByTestId('import-format')).toContainText('List of words')
  await expect(page.getByTestId('import-word-lang')).toHaveValue('de')
  const preview = page.getByTestId('import-preview')
  await expect(preview.locator('tbody tr')).toHaveCount(3)
  await expect(preview.getByText('der · pl. Hunde')).toBeVisible()
  await expect(preview.getByText('das · pl. Häuser')).toBeVisible()
  await commitImport(page)
  await openWord(page, 'das Haus')
  await expect(page.locator('.word-sub')).toContainText('pl. Häuser')
})

test('Interpret with Claude (mocked extract)', async ({ page }) => {
  const calls = await mockClaude(page, (c) =>
    c.kind === 'extract'
      ? {
          stream: [
            JSON.stringify({
              entries: [
                {
                  lang: 'de',
                  lemma: 'Hund',
                  pos: 'noun',
                  gender: 'm',
                  article: 'der',
                  plural: 'Hunde',
                  verbForms: '',
                  definition: '',
                  translations: [{ lang: 'en', lemma: 'dog' }],
                  synonyms: [],
                  antonyms: [],
                  example: '',
                  tags: [],
                  raw: 'Hund (m) - dog, pl. Hunde',
                  needsReview: false,
                },
                {
                  lang: 'de',
                  lemma: 'laufen',
                  pos: 'verb',
                  gender: '',
                  article: '',
                  plural: '',
                  verbForms: 'lief, ist gelaufen',
                  definition: '',
                  translations: [{ lang: 'en', lemma: 'run' }],
                  synonyms: [],
                  antonyms: [],
                  example: '',
                  tags: [],
                  raw: 'laufen = to run (lief?)',
                  needsReview: true,
                },
              ],
            }),
          ],
        }
      : { hang: true },
  )
  await saveClaudeKey(page)
  await openImport(page)
  await paste(page, 'Chapter 3 — Tiere\nHund (m) - dog, pl. Hunde\nlaufen = to run (lief?)\np. 12')
  await page.getByTestId('import-claude').click()
  await expect(page.getByText('Showing Claude’s reading: 2 words')).toBeVisible()
  const preview = page.getByTestId('import-preview')
  await expect(preview.locator('tbody tr')).toHaveCount(2)
  await expect(preview.locator('tr.review')).toHaveCount(1)
  await expect(preview.getByRole('textbox', { name: 'Word' }).nth(1)).toHaveValue('laufen')

  expect(calls).toHaveLength(1)
  expectClaudeRequestBasics(calls[0])
  expect(calls[0].body.output_config.format.type).toBe('json_schema')
  expect(JSON.stringify(calls[0].body.messages)).toContain('Hund (m) - dog, pl. Hunde')

  const summary = await commitImport(page)
  await expect(stat(summary, 'new')).toHaveText('2')
  await openWord(page, 'der Hund')
  await expect(page.getByTestId('relations').getByText('dog', { exact: true })).toBeVisible()
  await expect(page.locator('.word-sub')).toContainText('pl. Hunde')
})

test('exports: Anki, CSV, JSON backup and Obsidian zip', async ({ page }) => {
  await openImport(page)
  await paste(page, 'der Hund\tdog\ndie Katze\tcat\n')
  await commitImport(page, { newSet: 'Pets' })

  await page.goto('./#/import?tab=export')
  await expect(page.getByText('2 words match.')).toBeVisible()

  const anki = await exportFile(page, 'export-anki')
  expect(anki.name).toMatch(/^ankii-anki-all-\d{4}-\d{2}-\d{2}\.txt$/)
  const ankiText = anki.buf.toString('utf8')
  expect(ankiText.startsWith('#separator:tab')).toBe(true)
  expect(ankiText).toContain('#deck:ankii')
  expect(ankiText).toContain('der Hund')
  expect(ankiText).toContain('dog')
  expect(ankiText.trim().split('\n').filter((l) => !l.startsWith('#'))).toHaveLength(2)

  const csv = await exportFile(page, 'export-csv')
  expect(csv.name).toMatch(/\.csv$/)
  const csvText = csv.buf.toString('utf8').replace(/^﻿/, '')
  expect(csvText.split(/\r?\n/)[0]).toContain('lang,word')
  expect(csvText).toContain('Katze')
  expect(csvText).toContain('cat')

  const json = await exportFile(page, 'export-json')
  expect(json.name).toMatch(/^ankii-backup-.*\.json$/)
  const backup = JSON.parse(json.buf.toString('utf8'))
  expect(backup.format).toBe('ankii-backup')
  expect(backup.entries.map((e: { lemma: string }) => e.lemma).sort()).toEqual(['Hund', 'Katze'])
  expect(backup.sets.map((s: { name: string }) => s.name)).toEqual(['Pets'])
  expect(JSON.stringify(backup)).not.toContain('anthropicKey')

  const zip = await exportFile(page, 'export-obsidian')
  expect(zip.name).toMatch(/\.zip$/)
  expect(zip.buf.length).toBeGreaterThan(100)
  expect(zip.buf.subarray(0, 2).toString('latin1')).toBe('PK')
  expect(zip.buf.toString('latin1')).toContain('Hund')

  // Filter by set: the Anki deck takes the set's name.
  await page.getByTestId('export-set').selectOption({ label: 'Set: Pets' })
  const setAnki = await exportFile(page, 'export-anki')
  expect(setAnki.name).toContain('Pets')
  expect(setAnki.buf.toString('utf8')).toContain('#deck:Pets')
})

test('restore a JSON backup into a fresh browser profile', async ({ page, browser }, testInfo) => {
  await openImport(page)
  await paste(page, 'casă\thouse\nmasă\ttable\n')
  await commitImport(page, { newSet: 'Romanian basics' })
  await page.goto('./#/import?tab=export')
  const backup = await exportFile(page, 'export-json')

  const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, baseURL } = testInfo.project.use
  const fresh = await browser.newContext({ viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, baseURL, serviceWorkers: 'block' })
  try {
    const p2 = await fresh.newPage()
    await p2.goto('./#/words')
    await expect(p2.getByTestId('word-list')).toHaveCount(0)
    await p2.goto('./#/import?tab=export')
    await p2.getByTestId('restore-file').setInputFiles({ name: backup.name, mimeType: 'application/json', buffer: backup.buf })
    await expect(p2.getByText('2 words · 1 sets')).toBeVisible()
    await p2.getByTestId('restore-merge').click()
    await expect(p2.getByTestId('restore-summary')).toContainText('Merged: 2 words, 1 sets')
    await p2.goto('./#/words')
    await expect(p2.getByTestId('word-list')).toContainText('casă')
    await expect(p2.getByTestId('word-list')).toContainText('masă')
    await p2.goto('./#/sets')
    await expect(p2.getByTestId('set-list')).toContainText('Romanian basics')
  } finally {
    await fresh.close()
  }
})
