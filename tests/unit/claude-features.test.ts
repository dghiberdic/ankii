import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ stream: vi.fn(), create: vi.fn() }))
vi.mock('@anthropic-ai/sdk', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@anthropic-ai/sdk')>()
  class FakeAnthropic {
    beta = { messages: { stream: h.stream, create: h.create } }
  }
  return { ...orig, default: FakeAnthropic }
})

import { historyToMessages, newMsg, prepareUserTurn, saveToNotes, streamChatReply, type ChatMsg } from '../../src/claude/chat'
import { saveApiKey } from '../../src/claude/client'
import { enrichEntry, toEnrichResult, type EnrichRaw } from '../../src/claude/enrich'
import { chunkLines, extractEntries, harmonizeInfinitives, normalizeDraft } from '../../src/claude/extract'
import { useDatabase } from '../../src/core/db'
import { applyEnrichment } from '../../src/core/enrichApply'
import { addRelation, blankEntry, getEntry, relationsOf, saveEntry } from '../../src/core/repo'
import { setSetting } from '../../src/core/settings'

type Ev = Record<string, unknown>
function jsonStream(obj: unknown, stop = 'end_turn') {
  const text = typeof obj === 'string' ? obj : JSON.stringify(obj)
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } as Ev
    },
    finalMessage: async () => ({ model: 'claude-opus-5-5', content: [{ type: 'text', text }], stop_reason: stop, stop_details: null }),
  }
}

let dbn = 0
beforeEach(async () => {
  useDatabase(`claude-features-${++dbn}`)
  h.stream.mockReset()
  vi.unstubAllGlobals()
  await saveApiKey('sk-test')
})

// ---------------------------------------------------------------------------

const RAW: EnrichRaw = {
  pos: 'noun',
  ipa: '/haʊ̯s/',
  grammar: { gender: 'n', article: '', plural: 'Häuser', genitive: 'des Hauses', definite: '', verbForms: '', separable: false, governs: '', note: '' },
  senses: [
    { def: 'house, building', examples: [{ text: 'Das Haus ist alt.', tr: 'The house is old.' }, { text: 'x', tr: '' }, { text: 'y', tr: '' }] },
    { def: ' ', examples: [] },
  ],
  etymology: 'From Middle High German hūs.',
  etymologySource: 'wiktionary',
  alt: ['Haus', 'Hauß'],
  relations: [
    { type: 'translation', lang: 'en', lemma: 'house', note: '' },
    { type: 'translation', lang: 'en', lemma: 'home', note: '' },
    { type: 'translation', lang: 'en', lemma: 'building', note: '' },
    { type: 'translation', lang: 'en', lemma: 'dwelling', note: '' },
    { type: 'translation', lang: 'ro', lemma: 'casă', note: '' },
    { type: 'translation', lang: 'de', lemma: 'Gebäude', note: '' },
    { type: 'synonym', lang: 'de', lemma: 'Gebäude', note: 'more formal' },
    { type: 'synonym', lang: 'de', lemma: 'Haus', note: '' },
    { type: 'cognate', lang: 'en', lemma: 'house', note: '' },
    { type: 'confusable', lang: 'de', lemma: 'Hose', note: 'trousers' },
  ],
  notes: '',
}

describe('enrichment', () => {
  it('maps the structured answer onto EnrichResult', () => {
    const r = toEnrichResult(RAW, { lang: 'de', lemma: 'Haus' }, 'en', true)
    expect(r.pos).toBe('noun')
    expect(r.ipa).toBe('haʊ̯s')
    expect(r.grammar).toEqual({ gender: 'n', article: 'das', plural: 'Häuser', genitive: 'des Hauses' })
    expect(r.senses).toHaveLength(1)
    expect(r.senses[0]).toMatchObject({ def: 'house, building', defLang: 'en' })
    expect(r.senses[0].examples).toEqual([{ text: 'Das Haus ist alt.', tr: 'The house is old.' }, { text: 'x' }])
    expect(r.etymology).toContain('Middle High German')
    expect(r.etymology).toContain('Wiktionary')
    expect(r.alt).toEqual(['Hauß'])
    const rel = r.relations.map((x) => `${x.type}:${x.lang}:${x.lemma}`)
    expect(rel).toEqual([
      'translation:en:house',
      'translation:en:home',
      'translation:en:building',
      'translation:ro:casă',
      'synonym:de:Gebäude',
      'cognate:en:house',
      'confusable:de:Hose',
    ])
    expect(r.notes).toBeUndefined()
  })

  it('drops unsupported etymologies and flags uncertain ones', () => {
    expect(toEnrichResult({ ...RAW, etymologySource: 'none' }, { lang: 'de', lemma: 'Haus' }, 'en', false).etymology).toBeUndefined()
    expect(toEnrichResult({ ...RAW, etymology: 'Maybe from Latin.', etymologySource: 'uncertain' }, { lang: 'ro', lemma: 'casă' }, 'en', false).etymology).toBe(
      'Uncertain: Maybe from Latin.',
    )
  })

  it('grounds the request in Wiktionary and the library, then fits applyEnrichment', async () => {
    await setSetting('nativeLang', 'ro')
    const casa = await saveEntry({ ...blankEntry('ro', 'casă') })
    await addRelation(casa.id, 'translation', 'de', 'Haus')
    const haus = await saveEntry({ ...blankEntry('de', 'Haus') })
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        url.includes('rest_v1')
          ? { de: [{ partOfSpeech: 'Noun', definitions: [{ definition: '<a>house</a>' }] }] }
          : { parse: { wikitext: '==German==\n===Etymology===\nFrom {{inh|de|gmh|hūs}}.\n' } },
    }))
    vi.stubGlobal('fetch', fetchMock)
    h.stream.mockReturnValue(jsonStream(RAW))

    const r = await enrichEntry({ lang: 'de', lemma: 'Haus' })
    const p = h.stream.mock.calls[0][0]
    const user = p.messages[0].content as string
    expect(user).toContain('<wiktionary_extract>')
    expect(user).toContain('Middle High German hūs')
    expect(user).toContain('Romanian (the learner')
    expect(user).toContain('<my_related_library_words>')
    expect(user).toContain('ro casă')
    expect(p.system[0].cache_control).toEqual({ type: 'ephemeral' })
    expect(p.output_config.format.type).toBe('json_schema')
    expect(r.senses[0].defLang).toBe('ro')

    const saved = await applyEnrichment(haus.id, r)
    expect(saved.grammar.article).toBe('das')
    expect(saved.provenance.etymology).toBe('llm')
    const rels = await relationsOf(haus.id)
    expect(rels.some((x) => x.type === 'translation' && x.other.lemma === 'casă')).toBe(true)
  })

  it('still works when Wiktionary is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('offline'))))
    h.stream.mockReturnValue(jsonStream({ ...RAW, etymologySource: 'none', etymology: '' }))
    const r = await enrichEntry({ lang: 'de', lemma: 'Haus' })
    expect(h.stream.mock.calls[0][0].messages[0].content).toContain('No Wiktionary extract')
    expect(r.etymology).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------

const draft = (over: Record<string, unknown>) => ({
  lang: 'de',
  lemma: '',
  pos: '',
  gender: '',
  article: '',
  plural: '',
  verbForms: '',
  definition: '',
  translations: [],
  synonyms: [],
  antonyms: [],
  example: '',
  tags: [],
  raw: '',
  needsReview: false,
  ...over,
})

describe('extraction', () => {
  it('chunks lines and repeats a detected header', () => {
    const lines = Array.from({ length: 250 }, (_, i) => `wort${i},word${i}`)
    const { header, chunks } = chunkLines(['Front,Back,Tags', '', ...lines].join('\r\n'))
    expect(header).toBe('Front,Back,Tags')
    expect(chunks).toHaveLength(3)
    expect(chunks[0].split('\n')).toHaveLength(120)
    expect(chunks[2].split('\n')).toHaveLength(10)
    expect(chunks[0].startsWith('wort0,')).toBe(true)
  })

  it('does not mistake data for a header and keeps Anki directives as context', () => {
    expect(chunkLines('Haus,house\nBaum,tree').header).toBeNull()
    const r = chunkLines('#separator:tab\n#html:false\nHaus\thouse')
    expect(r.header).toBe('#separator:tab\n#html:false')
    expect(r.chunks).toEqual(['Haus\thouse'])
  })

  it('normalises German articles, capitalisation and Romanian letters', () => {
    expect(normalizeDraft(draft({ lemma: 'das haus', pos: 'noun', translations: [{ lang: 'en', lemma: ' house ' }] }) as never)).toEqual({
      lang: 'de',
      lemma: 'Haus',
      pos: 'noun',
      grammar: { article: 'das', gender: 'n' },
      translations: [{ lang: 'en', lemma: 'house' }],
    })
    const ro = normalizeDraft(draft({ lang: 'ro', lemma: 'şcoală', gender: 'f', translations: [{ lang: 'en', lemma: 'school' }], needsReview: true }) as never)!
    expect(ro.lemma).toBe('școală')
    expect(ro.grammar).toEqual({ gender: 'f' })
    expect(ro.needsReview).toBe(true)
    expect(normalizeDraft(draft({ lemma: '  ' }) as never)).toBeNull()
  })

  it('strips "to"/"a" unless the list uses them consistently', () => {
    const mixed = harmonizeInfinitives([
      { lang: 'en', lemma: 'to go', pos: 'verb', translations: [] },
      { lang: 'en', lemma: 'eat', pos: 'verb', translations: [] },
      { lang: 'ro', lemma: 'a merge', pos: 'verb', translations: [] },
    ])
    expect(mixed.map((d) => d.lemma)).toEqual(['go', 'eat', 'merge'])
    const consistent = harmonizeInfinitives(['to go', 'to eat', 'to sleep'].map((l) => ({ lang: 'en' as const, lemma: l, pos: 'verb' as const, translations: [] })))
    expect(consistent.map((d) => d.lemma)).toEqual(['to go', 'to eat', 'to sleep'])
  })

  it('sends one request per chunk with progress, and merges results', async () => {
    const lines = Array.from({ length: 250 }, (_, i) => `wort${i} - word${i}`)
    h.stream.mockImplementation((p: { messages: { content: string }[] }) => {
      const first = p.messages[0].content.match(/wort(\d+)/)![1]
      return jsonStream({ entries: [draft({ lemma: `wort${first}`, raw: `wort${first} - word${first}` })] })
    })
    const progress: [number, number][] = []
    const out = await extractEntries(lines.join('\n'), { defaultLang: 'de', onProgress: (d, t) => progress.push([d, t]) })
    expect(h.stream).toHaveBeenCalledTimes(3)
    expect(progress).toEqual([
      [0, 3],
      [1, 3],
      [2, 3],
      [3, 3],
    ])
    expect(out.map((d) => d.lemma)).toEqual(['wort0', 'wort120', 'wort240'])
    const p = h.stream.mock.calls[0][0]
    expect(p.max_tokens).toBeGreaterThanOrEqual(8000)
    expect(p.messages[0].content).toContain('part 1 of 3')
    expect(p.messages[0].content).toContain('German (de)')
  })

  it('splits a chunk in half when the answer is cut off', async () => {
    const lines = Array.from({ length: 40 }, (_, i) => `w${i}`)
    h.stream
      .mockReturnValueOnce(jsonStream('{"entries":[', 'max_tokens'))
      .mockReturnValueOnce(jsonStream({ entries: [draft({ lemma: 'a' })] }))
      .mockReturnValueOnce(jsonStream({ entries: [draft({ lemma: 'b' })] }))
    const out = await extractEntries(lines.join('\n'))
    expect(out.map((d) => d.lemma)).toEqual(['a', 'b'])
    expect(h.stream).toHaveBeenCalledTimes(3)
  })

  it('returns nothing for empty input without calling Claude', async () => {
    expect(await extractEntries('  \n \n')).toEqual([])
    expect(h.stream).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------

describe('chat', () => {
  it('turns history into API messages: skips empty turns, starts with user, trims', () => {
    const msgs: ChatMsg[] = [
      newMsg('assistant', 'orphan'),
      newMsg('user', 'q1', { context: '<ctx/>' }),
      newMsg('assistant', ''),
      newMsg('user', 'q2'),
      newMsg('assistant', 'a2'),
      newMsg('user', 'q3'),
    ]
    expect(historyToMessages(msgs)).toEqual([
      { role: 'user', content: [{ type: 'text', text: '<ctx/>' }, { type: 'text', text: 'q1' }] },
      { role: 'user', content: 'q2' },
      { role: 'assistant', content: 'a2' },
      { role: 'user', content: 'q3' },
    ])
    expect(historyToMessages(msgs, { maxMessages: 2 })).toEqual([{ role: 'user', content: 'q3' }])
  })

  it('attaches word context once, follows mentions and spots unknown query words', async () => {
    const haus = await saveEntry({ ...blankEntry('de', 'Haus'), pos: 'noun', grammar: { article: 'das', gender: 'n' } })
    const casa = await saveEntry({ ...blankEntry('ro', 'casă') })
    await addRelation(haus.id, 'translation', 'ro', 'casă')

    const t1 = await prepareUserTurn('Is it irregular?', { msgs: [], wordId: haus.id })
    expect(t1.wordIds).toEqual([haus.id])
    expect(t1.context).toContain('Word: das Haus (German)')
    expect(t1.context).toContain('translation: ro casă')

    const history = [newMsg('user', 'Is it irregular?', { context: t1.context, wordIds: t1.wordIds }), newMsg('assistant', 'No.')]
    const t2 = await prepareUserTurn('And how does it relate to casa?', { msgs: history, wordId: haus.id })
    expect(t2.wordIds).toEqual([haus.id, casa.id])
    expect(t2.context).not.toContain('das Haus')
    expect(t2.context).toContain('Word: casă (Romanian)')

    const t3 = await prepareUserTurn('What does "Fernweh" mean?', { msgs: history, wordId: haus.id })
    expect(t3.query).toEqual({ word: 'Fernweh', lang: undefined })
    expect(t3.wordIds).toBeUndefined()

    const t4 = await prepareUserTurn('define casă', { msgs: [] })
    expect(t4.focusId).toBe(casa.id)
    expect(t4.query).toBeUndefined()
  })

  it('sends the system prompt, a cached collection block and a cached conversation prefix', async () => {
    await setSetting('systemPrompt', 'Be brief.')
    await setSetting('claudeModel', 'claude-haiku-5-5')
    await saveEntry({ ...blankEntry('de', 'Haus'), pos: 'noun', grammar: { article: 'das' } })
    h.stream.mockReturnValue(jsonStream('Hallo!'))
    const chunks: string[] = []
    const text = await streamChatReply([newMsg('user', 'hi')], { onText: (t) => chunks.push(t) })
    expect(text).toBe('Hallo!')
    expect(chunks).toEqual(['Hallo!'])
    const p = h.stream.mock.calls[0][0]
    expect(p.model).toBe('claude-haiku-5-5')
    expect(p.fallbacks).toBeUndefined()
    expect(p.max_tokens).toBe(16000)
    expect(p.system).toHaveLength(2)
    expect(p.system[0].text).toContain('Be brief.')
    expect(p.system[0].cache_control).toBeUndefined()
    expect(p.system[1].text).toContain('de das Haus (n.)')
    expect(p.system[1].cache_control).toEqual({ type: 'ephemeral' })
    expect(p.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] }])
  })

  it('saves answers into notes, marking AI provenance only for empty notes', async () => {
    const e = await saveEntry({ ...blankEntry('en', 'nice') })
    await saveToNotes(e.id, '## History\nFrom Latin nescius.')
    let got = await getEntry(e.id)
    expect(got?.notes).toBe('## History\nFrom Latin nescius.')
    expect(got?.provenance.notes).toBe('llm')
    const mine = await saveEntry({ ...blankEntry('en', 'kind'), notes: 'my note' })
    await saveToNotes(mine.id, 'More.')
    got = await getEntry(mine.id)
    expect(got?.notes).toBe('my note\n\n---\n\nMore.')
    expect(got?.provenance.notes).toBeUndefined()
  })
})
