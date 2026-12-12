import {
  FAKE_KEY,
  expectClaudeRequestBasics,
  jsonMessage,
  mockClaude,
  quickAdd,
  saveClaudeKey,
  sseEvents,
  test,
  expect,
} from './helpers'

const ENRICH_HUND = {
  pos: 'noun',
  ipa: 'hʊnt',
  grammar: {
    gender: 'm',
    article: 'der',
    plural: 'Hunde',
    genitive: 'des Hundes',
    definite: '',
    verbForms: '',
    separable: false,
    governs: '',
    note: '',
  },
  senses: [{ def: 'a domesticated animal kept as a pet or for guarding', examples: [{ text: 'Der Hund bellt laut.', tr: 'The dog barks loudly.' }] }],
  etymology: 'From Middle High German hunt, from Old High German hunt.',
  etymologySource: 'established',
  alt: [],
  relations: [
    { type: 'translation', lang: 'en', lemma: 'dog', note: '' },
    { type: 'translation', lang: 'ro', lemma: 'câine', note: '' },
    { type: 'synonym', lang: 'de', lemma: 'Köter', note: 'pejorative' },
  ],
  notes: 'Everyday word; *Köter* is pejorative.',
}

test('API key test in Settings → Claude (mocked success)', async ({ page }) => {
  const calls = await mockClaude(page, () => ({ json: jsonMessage('ok', 'claude-opus-5-5') }))
  await page.goto('./#/settings')
  const s = page.getByTestId('claude-settings')
  await s.getByTestId('claude-key').fill(FAKE_KEY)
  await s.getByTestId('claude-key-test').click()
  await expect(s.getByTestId('claude-test-result')).toContainText('It works')
  await expect(s.getByTestId('claude-test-result')).toContainText('claude-opus-5-5')
  // A successful test also stores the key.
  await expect(s.getByText('Key saved on this device.')).toBeVisible()

  expect(calls).toHaveLength(1)
  expect(calls[0].kind).toBe('test')
  expectClaudeRequestBasics(calls[0], { effort: 'low' })
  expect(calls[0].body.stream).toBeFalsy()

  await page.reload()
  await expect(page.getByTestId('claude-key')).toHaveValue(FAKE_KEY)
})

test('a rejected key (401) shows a friendly message', async ({ page }) => {
  await mockClaude(page, () => ({ status: 401, errorType: 'authentication_error', message: 'invalid x-api-key' }))
  await page.goto('./#/settings')
  const s = page.getByTestId('claude-settings')
  await s.getByTestId('claude-key').fill(FAKE_KEY)
  await s.getByTestId('claude-key-test').click()
  const result = s.getByTestId('claude-test-result')
  await expect(result).toContainText('Claude rejected the API key')
  await expect(result).toHaveAttribute('role', 'alert')
  await expect(s.getByText('Key saved on this device.')).toHaveCount(0)
})

test('Fill in with Claude: definition, grammar, AI badges and links', async ({ page }) => {
  const calls = await mockClaude(page, (c) =>
    c.kind === 'enrich' ? { stream: [JSON.stringify(ENRICH_HUND).slice(0, 40), JSON.stringify(ENRICH_HUND).slice(40)] } : { hang: true },
  )
  await saveClaudeKey(page)
  await quickAdd(page, 'DE', 'Hund')
  await page.getByTestId('enrich').click()

  await expect(page.getByTestId('word-title')).toHaveText('der Hund')
  const senses = page.getByTestId('senses')
  await expect(senses).toContainText('a domesticated animal kept as a pet')
  await expect(senses).toContainText('Der Hund bellt laut.')
  await expect(senses.locator('.badge-ai')).toHaveCount(1)
  await expect(page.locator('.word-sub')).toContainText('noun · masculine · pl. Hunde · gen. des Hundes')
  await expect(page.locator('.word-sub .badge-ai')).toBeVisible()
  const rel = page.getByTestId('relations')
  await expect(rel.getByText('dog', { exact: true })).toBeVisible()
  await expect(rel.getByText('câine', { exact: true })).toBeVisible()
  await expect(rel.getByText('Köter', { exact: true })).toBeVisible()
  await expect(rel.locator('.badge-ai')).toHaveCount(3)
  await expect(page.getByText('From Middle High German hunt')).toBeVisible()
  // The "fill in" banner goes away once the word has content.
  await expect(page.getByTestId('enrich')).toHaveCount(0)

  expect(calls).toHaveLength(1)
  const c = calls[0]
  expectClaudeRequestBasics(c)
  expect(c.body.stream).toBe(true)
  expect(c.body.output_config.format.type).toBe('json_schema')
  expect(c.body.system.some((b: { cache_control?: { type: string } }) => b.cache_control?.type === 'ephemeral')).toBe(true)
  expect(JSON.stringify(c.body.messages)).toContain('Word: Hund')
})

test('Ask: streamed markdown answer and Save to notes', async ({ page }) => {
  const calls = await mockClaude(page, () => ({
    stream: ['## Hund\n\n', 'A **dog**. Plural: *Hunde*.\n\n', '- der Hund bellt\n- Hundefutter'],
  }))
  await saveClaudeKey(page)
  await quickAdd(page, 'DE', 'Hund')
  await page.getByRole('link', { name: 'Ask Claude' }).click()
  await expect(page.getByTestId('chat-input')).toBeVisible()

  await page.getByTestId('chat-input').fill('How do I use this word?')
  await page.getByTestId('chat-send').click()
  const answer = page.locator('[data-testid="chat-message"][data-role="assistant"]')
  await expect(answer.getByRole('heading', { name: 'Hund' })).toBeVisible()
  await expect(answer.locator('strong', { hasText: 'dog' })).toBeVisible()
  await expect(answer.locator('li')).toHaveCount(2)

  const save = page.getByTestId('save-to-notes')
  await expect(save).toHaveText('Save to notes of Hund')
  await save.click()
  await expect(save).toContainText('Saved to notes of Hund')

  expect(calls).toHaveLength(1)
  const c = calls[0]
  expect(c.kind).toBe('chat')
  expectClaudeRequestBasics(c)
  expect(c.body.stream).toBe(true)
  expect(c.body.output_config.format).toBeUndefined()
  expect(c.body.system.some((b: { cache_control?: { type: string } }) => b.cache_control?.type === 'ephemeral')).toBe(true)
  const last = c.body.messages.at(-1)
  expect(last.role).toBe('user')
  expect(JSON.stringify(last.content)).toContain('How do I use this word?')
  expect(JSON.stringify(last.content)).toContain('word_in_my_collection')

  // The answer is now in the word's notes, marked as AI-written.
  await page.locator('.ask-focus a').click()
  await expect(page.getByTestId('word-title')).toHaveText('Hund')
  const notes = page.locator('section', { has: page.locator('.section-title', { hasText: 'Notes' }) })
  await expect(notes.getByRole('heading', { name: 'Hund' })).toBeVisible()
  await expect(notes).toContainText('Plural: Hunde')
  await expect(notes.locator('.badge-ai')).toBeVisible()
})

test('Ask: Stop works mid-stream and keeps the partial answer', async ({ page }) => {
  // page.route can only fulfil whole bodies, so a never-ending stream is faked at the fetch level.
  const partial = sseEvents(['Partial answer about ', 'Fernweh']).split('event: content_block_stop')[0]
  await page.addInitScript((head: string) => {
    const orig = window.fetch.bind(window)
    ;(window as unknown as { __claudeCalls: number }).__claudeCalls = 0
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (!url.startsWith('https://api.anthropic.com/v1/messages')) return orig(input, init)
      ;(window as unknown as { __claudeCalls: number }).__claudeCalls++
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(head))
          signal?.addEventListener('abort', () => ctrl.error(new DOMException('The operation was aborted.', 'AbortError')))
        },
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
  }, partial)
  await saveClaudeKey(page)
  await page.goto('./#/ask')
  await page.getByTestId('chat-input').fill('What does "Fernweh" mean?')
  await page.getByTestId('chat-send').click()
  const answer = page.locator('[data-testid="chat-message"][data-role="assistant"]')
  await expect(answer).toContainText('Partial answer about Fernweh')
  await expect(answer).toHaveAttribute('aria-busy', 'true')
  await page.getByTestId('chat-stop').click()
  await expect(answer.getByText('Stopped.')).toBeVisible()
  await expect(answer).toContainText('Partial answer about Fernweh')
  await expect(answer).toHaveAttribute('aria-busy', 'false')
  await expect(page.getByTestId('chat-retry')).toBeVisible()
  await expect(page.getByTestId('chat-send')).toBeVisible()
  expect(await page.evaluate(() => (window as unknown as { __claudeCalls: number }).__claudeCalls)).toBe(1)
})

test('Ask: Stop before the first byte arrives', async ({ page }) => {
  const calls = await mockClaude(page, () => ({ hang: true }))
  await saveClaudeKey(page)
  await page.goto('./#/ask')
  await page.getByTestId('chat-input').fill('Tell me about "Fernweh"')
  await page.getByTestId('chat-send').click()
  await expect(page.getByTestId('chat-stop')).toBeVisible()
  await expect.poll(() => calls.length).toBe(1)
  await page.getByTestId('chat-stop').click()
  const answer = page.locator('[data-testid="chat-message"][data-role="assistant"]')
  await expect(answer.getByText('Stopped.')).toBeVisible()
  await expect(page.getByTestId('chat-retry')).toBeVisible()
})

test('Ask: a refusal is shown gracefully with a retry', async ({ page }) => {
  let n = 0
  await mockClaude(page, () => {
    n++
    return n === 1
      ? { stream: [], stopReason: 'refusal', stopDetails: { type: 'refusal', category: null, explanation: null } }
      : { stream: ['Fernweh is a longing for faraway places.'] }
  })
  await saveClaudeKey(page)
  await page.goto('./#/ask')
  await page.getByTestId('chat-input').fill('What does "Fernweh" mean?')
  await page.getByTestId('chat-send').click()
  const answer = page.locator('[data-testid="chat-message"][data-role="assistant"]')
  await expect(answer.getByRole('alert')).toContainText('Claude declined to answer this')
  await page.getByTestId('chat-retry').click()
  await expect(answer).toContainText('longing for faraway places')
  await expect(answer.getByRole('alert')).toHaveCount(0)
  // The unknown word can be added from the answer.
  await expect(page.getByTestId('add-word')).toContainText('Fernweh')
})

test('Ask: a rejected key (401) explains what to do', async ({ page }) => {
  await mockClaude(page, () => ({ status: 401, errorType: 'authentication_error', message: 'invalid x-api-key' }))
  await saveClaudeKey(page)
  await page.goto('./#/ask')
  await page.getByTestId('chat-input').fill('Hello')
  await page.getByTestId('chat-send').click()
  const alert = page.locator('[data-testid="chat-message"][data-role="assistant"]').getByRole('alert')
  await expect(alert).toContainText('Claude rejected the API key')
  await expect(alert.getByRole('link', { name: 'Settings' })).toBeVisible()
  await expect(page.getByTestId('chat-retry')).toHaveCount(0)
})

test('offline: Claude features give a friendly message', async ({ page, context }) => {
  const calls = await mockClaude(page, () => ({ stream: ['should not be asked'] }))
  await saveClaudeKey(page)
  await quickAdd(page, 'EN', 'wanderlust')
  await context.setOffline(true)
  try {
    await page.getByTestId('enrich').click()
    await expect(page.locator('.toast.error')).toContainText("You're offline")

    // In-app navigation only: nothing may be loaded from the (offline) network.
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Ask' }).click()
    await page.getByTestId('chat-input').fill('Define "wanderlust"')
    await page.getByTestId('chat-send').click()
    const alert = page.locator('[data-testid="chat-message"][data-role="assistant"]').getByRole('alert')
    await expect(alert).toContainText("You're offline")
    await expect(page.getByTestId('chat-retry')).toBeVisible()

    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Settings' }).click()
    await expect(page.getByTestId('claude-key')).toHaveValue(FAKE_KEY)
    await page.getByTestId('claude-key-test').click()
    await expect(page.getByTestId('claude-test-result')).toContainText("You're offline")
  } finally {
    await context.setOffline(false)
  }
  expect(calls).toHaveLength(0)
})
