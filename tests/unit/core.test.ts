import { beforeEach, describe, expect, it } from 'vitest'
import { useDatabase } from '../../src/core/db'
import { checkAnswer, clean, displayForm, norm, splitList } from '../../src/core/normalize'
import {
  addRelation,
  addToSet,
  deleteEntry,
  findEntry,
  relationsOf,
  removeFromSet,
  saveEntry,
  saveSet,
} from '../../src/core/repo'
import { setSetting } from '../../src/core/settings'
import { applyEnrichment } from '../../src/core/enrichApply'

let db: ReturnType<typeof useDatabase>
beforeEach(() => {
  db = useDatabase('core-' + Math.random())
})

describe('normalize', () => {
  it('fixes Romanian cedilla letters and whitespace', () => {
    expect(clean('  ţară   şi  ')).toBe('țară și')
  })

  it('folds German umlauts so both spellings match', () => {
    expect(norm('Häuser', 'de')).toBe(norm('Haeuser', 'de'))
    expect(norm('Straße', 'de')).toBe('strasse')
  })

  it('drops Romanian diacritics in the lookup key', () => {
    expect(norm('casă', 'ro')).toBe('casa')
    expect(norm('ţară', 'ro')).toBe(norm('țară', 'ro'))
  })

  it('shows German nouns with their article', () => {
    expect(displayForm({ lang: 'de', lemma: 'Haus', pos: 'noun', grammar: { article: 'das' } })).toBe('das Haus')
    expect(displayForm({ lang: 'de', lemma: 'laufen', pos: 'verb', grammar: {} })).toBe('laufen')
  })

  it('splits comma/semicolon lists', () => {
    expect(splitList('house, home; dwelling')).toEqual(['house', 'home', 'dwelling'])
  })
})

describe('checkAnswer', () => {
  const haus = { lang: 'de' as const, lemma: 'Haus', pos: 'noun' as const, grammar: { article: 'das' }, alt: [] }

  it('accepts the full German form and transliterations', () => {
    expect(checkAnswer('das Haus', haus, { requireArticle: true }).verdict).toBe('exact')
    const tuer = { lang: 'de' as const, lemma: 'Tür', pos: 'noun' as const, grammar: { article: 'die' }, alt: [] }
    expect(checkAnswer('die Tuer', tuer, { requireArticle: true }).verdict).toBe('exact')
  })

  it('flags a wrong or missing article as close', () => {
    const wrong = checkAnswer('der Haus', haus, { requireArticle: true })
    expect(wrong.verdict).toBe('close')
    expect(wrong.note).toMatch(/das/)
    expect(checkAnswer('Haus', haus, { requireArticle: true }).verdict).toBe('close')
    expect(checkAnswer('Haus', haus, { requireArticle: false }).verdict).toBe('exact')
  })

  it('treats missing Romanian diacritics as close and cedillas as exact', () => {
    const tara = { lang: 'ro' as const, lemma: 'țară', pos: 'noun' as const, grammar: {}, alt: [] }
    expect(checkAnswer('ţară', tara).verdict).toBe('exact')
    expect(checkAnswer('tara', tara).verdict).toBe('close')
  })

  it('accepts infinitive markers and alternative spellings', () => {
    const lucra = { lang: 'ro' as const, lemma: 'a lucra', pos: 'verb' as const, grammar: {}, alt: [] }
    expect(checkAnswer('lucra', lucra).verdict).toBe('exact')
    const colour = { lang: 'en' as const, lemma: 'colour', pos: 'noun' as const, grammar: {}, alt: ['color'] }
    expect(checkAnswer('color', colour).verdict).toBe('exact')
  })

  it('allows one typo on longer words and rejects wrong words', () => {
    const w = { lang: 'en' as const, lemma: 'serendipity', grammar: {}, alt: [] }
    expect(checkAnswer('serendipty', w).verdict).toBe('close')
    expect(checkAnswer('luck', w).verdict).toBe('wrong')
    expect(checkAnswer('', w).verdict).toBe('wrong')
  })
})

describe('repo', () => {
  it('saves entries with a normalised key and creates review cards', async () => {
    const e = await saveEntry({ lang: 'ro', lemma: 'ţară' })
    expect(e.lemma).toBe('țară')
    expect(e.norm).toBe('tara')
    expect((await findEntry('ro', 'tara'))?.id).toBe(e.id)
    const cards = await db.cards.where('entryId').equals(e.id).toArray()
    expect(cards.map((c) => c.dir).sort()).toEqual(['prod', 'recog'])
    expect(cards[0].fsrs.state).toBe(0)
  })

  it('respects the study directions setting and the study flag', async () => {
    await setSetting('studyDirs', ['recog'])
    const e = await saveEntry({ lang: 'en', lemma: 'tree' })
    expect((await db.cards.where('entryId').equals(e.id).toArray()).map((c) => c.dir)).toEqual(['recog'])
    await saveEntry({ ...e, study: false })
    const card = await db.cards.get(`${e.id}:recog`)
    expect(card?.suspended).toBe(true)
  })

  it('links to words that do not exist yet and resolves the stub later', async () => {
    const haus = await saveEntry({ lang: 'de', lemma: 'Haus', pos: 'noun', grammar: { article: 'das' } })
    const rel = await addRelation(haus.id, 'translation', 'ro', 'casă')
    expect(rel?.toId).toBeNull()
    expect(await addRelation(haus.id, 'translation', 'ro', 'casa')).toBeNull() // duplicate ignoring diacritics

    const casa = await saveEntry({ lang: 'ro', lemma: 'casă' })
    const fromHaus = await relationsOf(haus.id)
    expect(fromHaus).toHaveLength(1)
    expect(fromHaus[0].other.entryId).toBe(casa.id)

    // Symmetric: visible from the other side too, and not addable twice from there.
    const fromCasa = await relationsOf(casa.id)
    expect(fromCasa.map((r) => r.other.lemma)).toEqual(['Haus'])
    expect(await addRelation(casa.id, 'translation', 'de', 'Haus')).toBeNull()
  })

  it('shows directed derivation from both ends with different labels', async () => {
    const happiness = await saveEntry({ lang: 'en', lemma: 'happiness' })
    const happy = await saveEntry({ lang: 'en', lemma: 'happy' })
    await addRelation(happiness.id, 'derived', 'en', 'happy')
    expect((await relationsOf(happiness.id))[0].label).toBe('derived')
    expect((await relationsOf(happy.id))[0].label).toBe('derivatives')
  })

  it('deleting a word tombstones it, its cards and links, and frees incoming links', async () => {
    const a = await saveEntry({ lang: 'en', lemma: 'big' })
    const b = await saveEntry({ lang: 'en', lemma: 'large' })
    await addRelation(a.id, 'synonym', 'en', 'large')
    await addRelation(b.id, 'antonym', 'en', 'small')
    const set = await saveSet({ name: 'size', entryIds: [a.id, b.id] })

    await deleteEntry(b.id)
    expect((await db.entries.get(b.id))?.deleted).toBe(true)
    expect((await db.cards.where('entryId').equals(b.id).toArray()).every((c) => c.deleted)).toBe(true)
    const fromA = await relationsOf(a.id)
    expect(fromA[0].other.entryId).toBeNull()
    expect(fromA[0].other.lemma).toBe('large')
    expect((await db.sets.get(set.id))?.entryIds).toEqual([a.id])
    expect(await findEntry('en', 'large')).toBeUndefined()
  })

  it('renaming updates incoming link text', async () => {
    const a = await saveEntry({ lang: 'en', lemma: 'home' })
    const b = await saveEntry({ lang: 'de', lemma: 'Heim' })
    await addRelation(a.id, 'translation', 'de', 'Heim')
    await saveEntry({ ...b, lemma: 'Zuhause' })
    const r = (await db.relations.toArray())[0]
    expect(r.toLemma).toBe('Zuhause')
    expect((await relationsOf(a.id))[0].other.lemma).toBe('Zuhause')
  })

  it('keeps set order and dedupes members', async () => {
    const a = await saveEntry({ lang: 'en', lemma: 'one' })
    const b = await saveEntry({ lang: 'en', lemma: 'two' })
    const s = await saveSet({ name: 'nums' })
    await addToSet(s.id, [b.id, a.id, b.id])
    expect((await db.sets.get(s.id))?.entryIds).toEqual([b.id, a.id])
    await removeFromSet(s.id, [b.id])
    expect((await db.sets.get(s.id))?.entryIds).toEqual([a.id])
  })
})

describe('applyEnrichment', () => {
  it('fills only empty fields, marks them as AI, and adds links', async () => {
    const e = await saveEntry({
      lang: 'de',
      lemma: 'Haus',
      pos: 'noun',
      grammar: { article: 'das' },
      etymology: 'my own note',
      provenance: { etymology: 'user' },
    })
    const saved = await applyEnrichment(e.id, {
      pos: 'verb',
      grammar: { article: 'der', gender: 'n', plural: 'Häuser' },
      ipa: 'haʊ̯s',
      etymology: 'From Old High German hūs.',
      senses: [{ def: 'house, building', defLang: 'en', examples: [{ text: 'Das Haus ist alt.', tr: 'The house is old.' }] }],
      relations: [
        { type: 'translation', lang: 'en', lemma: 'house' },
        { type: 'translation', lang: 'ro', lemma: 'casă' },
      ],
    })
    expect(saved.pos).toBe('noun')
    expect(saved.grammar.article).toBe('das')
    expect(saved.grammar.plural).toBe('Häuser')
    expect(saved.etymology).toBe('my own note')
    expect(saved.ipa).toBe('haʊ̯s')
    expect(saved.provenance.ipa).toBe('llm')
    expect(saved.senses[0].src).toBe('llm')
    const rels = await relationsOf(e.id)
    expect(rels.map((r) => r.other.lemma).sort()).toEqual(['casă', 'house'])
    expect(rels.every((r) => r.src === 'llm')).toBe(true)
  })
})
