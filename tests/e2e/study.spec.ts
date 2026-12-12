import { expect, test, type Page } from '@playwright/test'

/** Create a word through the edit form with a translation (so both card directions are promptable). */
async function createWord(page: Page, lang: 'en' | 'ro' | 'de', lemma: string, translation: string, trLang: 'en' | 'ro' | 'de') {
  await page.goto(`./#/words/new?lang=${lang}&lemma=${encodeURIComponent(lemma)}`)
  await page.getByTestId(`tr-${trLang}`).fill(translation)
  await page.getByTestId('save-word').click()
  await expect(page.getByTestId('word-title')).toBeVisible()
}

test('spaced repetition session with flip cards, undo and finish', async ({ page }) => {
  await createWord(page, 'de', 'Katze', 'cat', 'en')
  await createWord(page, 'ro', 'câine', 'dog', 'en')
  await page.goto('./#/')
  await expect(page.getByTestId('stat-new')).toContainText('4')
  await page.getByTestId('study-now').click()

  const flash = page.getByTestId('flash')
  await expect(flash).toBeVisible()
  await page.getByTestId('show-answer').click()
  await expect(page.getByTestId('answer')).toBeVisible()
  await page.getByTestId('grade-3').click()
  await expect(page.getByTestId('undo')).toBeVisible()
  await page.getByTestId('undo').click()
  await expect(page.getByTestId('show-answer')).toBeVisible()

  // Answer everything "Easy" until the session ends.
  for (let i = 0; i < 12; i++) {
    const done = page.getByTestId('session-done')
    await expect(done.or(page.getByTestId('show-answer'))).toBeVisible()
    if (await done.isVisible()) break
    await page.getByTestId('show-answer').click()
    await page.getByTestId('grade-4').click()
  }
  await expect(page.getByTestId('session-done')).toBeVisible()
  await page.goto('./#/')
  await expect(page.getByTestId('stat-new')).toContainText('0')
})

test('typed answers forgive missing diacritics', async ({ page }) => {
  await createWord(page, 'ro', 'pâine', 'bread', 'en')
  await page.goto('./#/study?mode=linear&dirs=prod&style=type')
  await expect(page.getByTestId('prompt')).toContainText('bread')
  await page.getByTestId('answer-input').fill('paine')
  await page.getByTestId('check-answer').click()
  await expect(page.getByTestId('verdict')).toContainText(/diacritic/i)
})

test('set study in order, cram and multiple choice', async ({ page }) => {
  await createWord(page, 'en', 'big', 'mare', 'ro')
  await createWord(page, 'en', 'small', 'mic', 'ro')
  await createWord(page, 'en', 'fast', 'repede', 'ro')
  await createWord(page, 'en', 'slow', 'încet', 'ro')
  await page.goto('./#/sets')
  await page.getByLabel('New set name').fill('Adjectives')
  await page.getByRole('button', { name: 'Create' }).click()
  await page.getByTestId('add-to-set').click()
  for (const w of ['big', 'small', 'fast', 'slow']) {
    await page.getByLabel('Search words to add').fill(w)
    await page.getByRole('button', { name: new RegExp(`^EN\\s*${w}`) }).click()
  }
  const setUrl = page.url()

  // In order, flip, practice buttons.
  await page.getByRole('radio', { name: 'In order' }).click()
  await page.getByRole('radio', { name: 'Flip card' }).click()
  await page.getByTestId('start-set-study').click()
  await expect(page.getByTestId('prompt')).toContainText('big')
  await page.getByTestId('show-answer').click()
  await page.getByTestId('knew').click()
  await expect(page.getByTestId('prompt')).toContainText('small')

  // Cram with multiple choice: answer correctly until done.
  await page.goto(setUrl)
  await page.getByRole('radio', { name: 'Cram' }).click()
  await page.getByRole('radio', { name: 'Multiple choice' }).click()
  await page.getByTestId('start-set-study').click()
  for (let i = 0; i < 20; i++) {
    const done = page.getByTestId('session-done')
    const correct = page.locator('[data-testid="choice-option"][data-correct="true"]')
    await expect(done.or(correct)).toBeVisible()
    if (await done.isVisible()) break
    await correct.click()
    const next = page.getByTestId('knew')
    if (await next.isVisible()) await next.click()
    else if (await page.getByTestId('grade-3').isVisible()) await page.getByTestId('grade-3').click()
  }
  await expect(page.getByTestId('session-done')).toBeVisible()
})
