import { describe, expect, it } from 'vitest'
import {
  buildLexicon,
  detectMentions,
  explicitQueryWord,
  findInLibrary,
  lexiconLine,
  relatedLibraryLines,
  translationIndex,
  wordContext,
} from '../../src/claude/context'
import { norm } from '../../src/core/normalize'
import type { Entry, Lang, Relation } from '../../src/core/types'

let seq = 0
function E(lang: Lang, lemma: string, extra: Partial<Entry> = {}): Entry {
  seq++
  return {
    id: extra.id ?? `e${seq}`,
    createdAt: extra.createdAt ?? seq,
    updatedAt: seq,
    lang,
    lemma,
    norm: norm(lemma, lang),
    grammar: {},
    senses: [],
    tags: [],
    alt: [],
    provenance: {},
    study: true,
    ...extra,
  }
}
function R(fromId: string, to: Entry | { lang: Lang; lemma: string }, type: Relation['type'] = 'translation'): Relation {
  seq++
  const isEntry = 'id' in to
  return {
    id: `r${seq}`,
    createdAt: seq,
    updatedAt: seq,
    type,
    fromId,
    toId: isEntry ? (to as Entry).id : null,
    toLang: to.lang,
    toLemma: to.lemma,
    toNorm: norm(to.lemma, to.lang),
  }
}

const haus = E('de', 'Haus', {
  id: 'haus',
  pos: 'noun',
  grammar: { article: 'das', gender: 'n', plural: 'Häuser' },
  senses: [{ id: 's1', def: 'house', examples: [{ text: 'Das Haus ist alt.', tr: 'The house is old.' }] }],
})
const casa = E('ro', 'casă', { id: 'casa', pos: 'noun', grammar: { gender: 'f' }, senses: [{ id: 's2', def: 'house, home', examples: [] }] })
const house = E('en', 'house', { id: 'house', pos: 'noun' })
const maedchen = E('de', 'Mädchen', { id: 'maedchen', pos: 'noun', grammar: { article: 'das', gender: 'n' } })
const lucra = E('ro', 'a lucra', { id: 'lucra', pos: 'verb' })
const giveUp = E('en', 'to give up', { id: 'giveup', pos: 'verb' })
const tiny = E('en', 'go', { id: 'go', pos: 'verb' })

describe('lexicon', () => {
  it('formats compact lines with article, pos, gender, meaning and translations', () => {
    expect(lexiconLine(haus, [{ lang: 'ro', lemma: 'casă' }, { lang: 'en', lemma: 'house' }])).toBe(
      'de das Haus (n.) — house; ro casă, en house',
    )
    expect(lexiconLine(casa)).toBe('ro casă (n., f) — house, home')
    expect(lexiconLine(house)).toBe('en house (n.)')
  })

  it('indexes translations from both ends of a relation, including stubs', () => {
    const rels = [R('haus', casa), R('house', haus), R('casa', { lang: 'en', lemma: 'home' })]
    const idx = translationIndex([haus, casa, house], rels)
    expect(idx.get('haus')).toEqual([
      { lang: 'ro', lemma: 'casă' },
      { lang: 'en', lemma: 'house' },
    ])
    expect(idx.get('casa')).toEqual([
      { lang: 'de', lemma: 'Haus' },
      { lang: 'en', lemma: 'home' },
    ])
  })

  it('orders oldest first and keeps only the newest maxWords', () => {
    const list = Array.from({ length: 10 }, (_, i) => E('en', `word${i}`, { createdAt: 100 - i * 10 }))
    // word9 is the oldest (createdAt 10), word0 the newest (100)
    const full = buildLexicon(list, [])
    const lines = full.text.split('\n').filter((l) => l.startsWith('en '))
    expect(lines[0]).toBe('en word9')
    expect(lines[9]).toBe('en word0')
    expect(full.text).toContain('It has 10 words.')

    const cut = buildLexicon(list, [], { maxWords: 3 })
    const cutLines = cut.text.split('\n').filter((l) => l.startsWith('en '))
    expect(cutLines).toEqual(['en word2', 'en word1', 'en word0'])
    expect(cut.included).toBe(3)
    expect(cut.total).toBe(10)
    expect(cut.text).toContain('only the newest 3 are listed')
  })

  it('skips deleted entries and respects maxChars', () => {
    const list = [E('en', 'alpha'), E('en', 'beta', { deleted: true }), E('en', 'gamma')]
    const lex = buildLexicon(list, [], { maxChars: 12 })
    expect(lex.total).toBe(2)
    expect(lex.text).not.toContain('beta')
    expect(lex.included).toBe(1)
    expect(lex.text).toContain('en gamma')
  })

  it('renders a word context block with grammar, examples and connections', () => {
    const ctx = wordContext(haus, [
      { relationId: 'r', type: 'translation', outgoing: true, label: 'translation', other: { entryId: 'casa', lang: 'ro', lemma: 'casă' } },
      { relationId: 'r2', type: 'synonym', outgoing: true, label: 'synonym', other: { entryId: null, lang: 'de', lemma: 'Gebäude' } },
    ])
    expect(ctx).toContain('Word: das Haus (German)')
    expect(ctx).toContain('noun, neuter, plural Häuser')
    expect(ctx).toContain('e.g. Das Haus ist alt. — The house is old.')
    expect(ctx).toContain('- translation: ro casă')
    expect(ctx).toContain('de Gebäude (not in my library yet)')
  })
})

describe('mention detection', () => {
  const lib = [haus, casa, house, maedchen, lucra, giveUp, tiny]

  it('is diacritic- and umlaut-insensitive', () => {
    expect(detectMentions('Is casa feminine?', lib).map((e) => e.id)).toEqual(['casa'])
    expect(detectMentions('Why is madchen neuter?', lib).map((e) => e.id)).toEqual(['maedchen'])
    expect(detectMentions('Why is Maedchen neuter?', lib).map((e) => e.id)).toEqual(['maedchen'])
    expect(detectMentions('MÄDCHEN!', lib).map((e) => e.id)).toEqual(['maedchen'])
  })

  it('ignores German articles, Romanian "a" and English "to" in lemmas', () => {
    expect(detectMentions('Was ist das Haus?', lib).map((e) => e.id)).toEqual(['haus'])
    expect(detectMentions('How do I conjugate lucra in the past?', lib).map((e) => e.id)).toEqual(['lucra'])
    expect(detectMentions('Never give up on it', lib).map((e) => e.id)).toEqual(['giveup'])
  })

  it('matches whole words only and skips very short lemmas', () => {
    expect(detectMentions('the household is big', lib)).toEqual([])
    expect(detectMentions('I go home', lib)).toEqual([])
  })

  it('returns several words, longest first, capped', () => {
    const ids = detectMentions('Compare Haus, house and casă', lib).map((e) => e.id)
    expect(ids.sort()).toEqual(['casa', 'haus', 'house'])
    expect(detectMentions('Haus house casă', lib, { max: 2 })).toHaveLength(2)
  })
})

describe('explicit queries', () => {
  it.each([
    ['define Fernweh', 'Fernweh'],
    ['Define "Haus" (German).', 'Haus'],
    ['What does Schadenfreude mean?', 'Schadenfreude'],
    ['what does the word "dor" mean in Romanian?', 'dor'],
    ['Tell me the history of the German word "Haus": where it comes from', 'Haus'],
    ['etymology of nice', 'nice'],
    ['Was bedeutet Fernweh?', 'Fernweh'],
    ['ce înseamnă dor?', 'dor'],
    ["What's the meaning of a se descurca?", 'a se descurca'],
  ])('%s -> %s', (text, word) => {
    expect(explicitQueryWord(text)?.word).toBe(word)
  })

  it('detects language hints', () => {
    expect(explicitQueryWord('what does "dor" mean in Romanian?')?.lang).toBe('ro')
    expect(explicitQueryWord('define Mädchen')?.lang).toBe('de')
    expect(explicitQueryWord('define știință')?.lang).toBe('ro')
  })

  it('returns null for ordinary questions', () => {
    expect(explicitQueryWord('Which of my words are false friends?')).toBeNull()
  })

  it('finds query words in the library regardless of articles and diacritics', () => {
    const lib = [haus, casa, maedchen]
    expect(findInLibrary({ word: 'das Haus' }, lib)?.id).toBe('haus')
    expect(findInLibrary({ word: 'casa' }, lib)?.id).toBe('casa')
    expect(findInLibrary({ word: 'Maedchen', lang: 'de' }, lib)?.id).toBe('maedchen')
    expect(findInLibrary({ word: 'Haus', lang: 'ro' }, lib)).toBeUndefined()
  })
})

describe('related library words for enrichment', () => {
  it('prefers linked words and look-alikes', () => {
    const hausmann = E('de', 'Hausmann', { id: 'hm' })
    const unrelated = E('en', 'tree', { id: 'tree' })
    const rels = [R('casa', { lang: 'de', lemma: 'Haus' })]
    const lines = relatedLibraryLines({ lang: 'de', lemma: 'Haus' }, [casa, hausmann, unrelated, house], rels)
    expect(lines[0]).toContain('ro casă')
    expect(lines.join('\n')).toContain('de Hausmann')
    expect(lines.join('\n')).not.toContain('tree')
  })
})
