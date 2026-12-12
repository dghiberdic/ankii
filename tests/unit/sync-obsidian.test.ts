import { describe, expect, it } from 'vitest'
import { GENERATED_LINE, noteBase, renderVault, buildVaultFiles } from '../../src/sync/obsidian'
import { norm } from '../../src/core/normalize'
import { useDatabase } from '../../src/core/db'
import type { Entry, Lang, Relation, RelationType, WordSet } from '../../src/core/types'

const T = Date.UTC(2026, 10, 5, 12)

function entry(id: string, lang: Lang, lemma: string, extra: Partial<Entry> = {}): Entry {
  return {
    id,
    lang,
    lemma,
    norm: norm(lemma, lang),
    grammar: {},
    senses: [],
    tags: [],
    alt: [],
    provenance: {},
    study: true,
    createdAt: T,
    updatedAt: T,
    ...extra,
  }
}

function rel(id: string, type: RelationType, from: Entry, to: Entry | { lang: Lang; lemma: string }): Relation {
  const isEntry = 'id' in to
  return {
    id,
    type,
    fromId: from.id,
    toId: isEntry ? to.id : null,
    toLang: to.lang,
    toLemma: to.lemma,
    toNorm: norm(to.lemma, to.lang),
    createdAt: T,
    updatedAt: T,
  }
}

const haus = entry('e1', 'de', 'Haus', {
  pos: 'noun',
  grammar: { gender: 'n', article: 'das', plural: 'Häuser', genitive: 'des Hauses' },
  ipa: 'haʊs',
  tags: ['b1', 'wohnen zimmer'],
  alt: ['Hauß'],
  senses: [{ id: 's1', def: 'building to live in', examples: [{ text: 'Das Haus ist alt.', tr: 'The house is old.' }] }],
  etymology: 'From Old High German hūs.',
  notes: 'Compare *Heim*.',
})
const house = entry('e2', 'en', 'house', { pos: 'noun', createdAt: T + 1 })
const bankDe = entry('e3', 'de', 'Bank', { pos: 'noun', grammar: { article: 'die' }, createdAt: T + 2 })
const bankEn = entry('e4', 'en', 'bank', { createdAt: T + 3 })
const gone = entry('e5', 'en', 'gone', { deleted: true })
const casa = entry('e6', 'ro', 'casă', { createdAt: T + 4 })

const relations: Relation[] = [
  rel('r1', 'translation', haus, house),
  rel('r2', 'translation', haus, { lang: 'ro', lemma: 'casă' }), // stub that now resolves by lang+norm
  rel('r3', 'cognate', house, { lang: 'de', lemma: 'Heim' }), // unresolved stub
  rel('r4', 'derived', haus, { lang: 'de', lemma: 'hausen' }),
  { ...rel('r5', 'synonym', haus, gone), deleted: true },
  rel('r6', 'related', bankDe, { lang: 'ro', lemma: 'bancă' }),
]
const sets: WordSet[] = [
  { id: 'set1', name: 'B1 Wohnen', description: 'Home words', entryIds: ['e1', 'e5', 'e2'], createdAt: T, updatedAt: T },
  { id: 'set2', name: 'b1 wohnen', entryIds: [], createdAt: T + 1, updatedAt: T + 1 },
  { id: 'set3', name: 'old', entryIds: [], createdAt: T, updatedAt: T, deleted: true },
]

const files = renderVault({ entries: [haus, house, bankDe, bankEn, gone, casa], relations, sets })
const file = (p: string) => files.find((f) => f.path === p)?.content

describe('Obsidian vault', () => {
  it('writes one note per live word and per live set', () => {
    expect(files.map((f) => f.path)).toEqual([
      'English/bank (en).md',
      'English/house.md',
      'German/Bank (de).md',
      'German/Haus.md',
      'Romanian/casă.md',
      'Sets/B1 Wohnen.md',
      'Sets/b1 wohnen 2.md',
    ])
  })

  it('writes typed frontmatter Obsidian can use', () => {
    const c = file('German/Haus.md')!
    const fm = c.split('---')[1]
    expect(c.startsWith('---\n')).toBe(true)
    expect(fm).toContain('ankii_id: e1')
    expect(fm).toContain('lang: de')
    expect(fm).toContain('pos: noun')
    expect(fm).toContain('gender: "n"') // bare n is YAML 1.1 false
    expect(fm).toContain('article: das')
    expect(fm).toContain('plural: Häuser')
    expect(fm).toContain('tags:\n  - b1\n  - wohnen-zimmer')
    expect(fm).toContain('aliases:\n  - das Haus\n  - Hauß')
    expect(fm).toContain('created: 2026-11-05')
    expect(fm).toContain('translations:\n  - "[[casă]]"\n  - "[[house]]"')
    expect(fm).toContain('derived_from:\n  - "[[hausen]]"')
    expect(fm).toContain('sets:\n  - "[[Sets/B1 Wohnen|B1 Wohnen]]"')
    expect(fm).not.toContain('gone')
  })

  it('writes a body with header, meanings, grammar, etymology, notes and connections', () => {
    const c = file('German/Haus.md')!
    expect(c).toContain(GENERATED_LINE)
    expect(c).toContain('# das Haus')
    expect(c).toContain('1. building to live in\n    - *Das Haus ist alt.* — The house is old.')
    expect(c).toContain('- **Genitive:** des Hauses')
    expect(c).toContain('## Etymology\n\nFrom Old High German hūs.')
    expect(c).toContain('## Notes\n\nCompare *Heim*.')
    expect(c).toContain('## Connections\n\n**Translations**\n\n- [[casă]]\n- [[house]]')
  })

  it('shows symmetric links from both ends and derived links as derivatives', () => {
    const c = file('English/house.md')!
    expect(c).toContain('translations:\n  - "[[Haus]]"')
    expect(c).toContain('cognates:\n  - "[[Heim]]"')
    // Romanian casă got the incoming translation via lang+norm even though toId was null
    expect(file('Romanian/casă.md')).toContain('translations:\n  - "[[Haus]]"')
  })

  it('suffixes the language when a lemma exists in more than one language, also for stubs', () => {
    expect(file('German/Bank (de).md')).toContain('aliases:\n  - die Bank\n  - Bank\n')
    expect(file('German/Bank (de).md')).toContain('related:\n  - "[[bancă]]"')
  })

  it('writes set notes listing members in order, skipping deleted words', () => {
    const c = file('Sets/B1 Wohnen.md')!
    expect(c).toContain('ankii_set_id: set1')
    expect(c).toContain('count: 2')
    expect(c).toContain('Home words')
    expect(c).toContain('1. [[Haus]] — building to live in\n2. [[house]]')
  })

  it('is deterministic regardless of input order', () => {
    const again = renderVault({
      entries: [casa, gone, bankEn, bankDe, house, haus],
      relations: [...relations].reverse(),
      sets: [...sets].reverse(),
    })
    expect(again).toEqual(files)
  })

  it('makes safe file names', () => {
    expect(noteBase('a/b: c?')).toBe('a-b- c-')
    expect(noteBase('con')).toBe('con_')
    expect(noteBase('...')).toBe('untitled')
    expect(noteBase('.hidden')).toBe('hidden')
  })

  it('numbers duplicates of the same word', () => {
    const v = renderVault({
      entries: [entry('x1', 'en', 'run'), entry('x2', 'en', 'Run', { createdAt: T + 5 })],
      relations: [],
      sets: [],
    })
    expect(v.map((f) => f.path)).toEqual(['English/Run 2.md', 'English/run.md'])
  })

  it('buildVaultFiles reads the current database', async () => {
    const db = useDatabase('vault-test')
    await db.entries.bulkPut([haus, house])
    await db.relations.bulkPut([relations[0]])
    const v = await buildVaultFiles()
    expect(v.map((f) => f.path)).toEqual(['English/house.md', 'German/Haus.md'])
  })
})
