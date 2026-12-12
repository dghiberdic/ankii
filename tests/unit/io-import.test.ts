import { beforeEach, describe, expect, it } from 'vitest'
import type { DraftEntry } from '../../src/claude/extract'
import { db, useDatabase } from '../../src/core/db'
import { findEntry, relationsOf, saveEntry, saveSet } from '../../src/core/repo'
import { findExisting, importDrafts } from '../../src/io/importer'
import { parseText } from '../../src/io/parse'

let n = 0
beforeEach(() => {
  useDatabase(`io-import-${Date.now()}-${n++}`)
})

const d = (x: Partial<DraftEntry> & Pick<DraftEntry, 'lang' | 'lemma'>): DraftEntry => ({ translations: [], ...x })

describe('importDrafts', () => {
  it('creates entries with senses, grammar, tags and translation stubs', async () => {
    const s = await importDrafts(
      [
        d({
          lang: 'de',
          lemma: 'Haus',
          pos: 'noun',
          grammar: { article: 'das', gender: 'n', plural: 'Häuser' },
          definition: 'a building',
          example: 'Das Haus ist groß.',
          tags: ['B1'],
          translations: [
            { lang: 'en', lemma: 'house' },
            { lang: 'ro', lemma: 'casă' },
          ],
          synonyms: ['Gebäude'],
        }),
      ],
      { onExisting: 'skip' },
    )
    expect(s).toMatchObject({ created: 1, merged: 0, skipped: 0, links: 3, errors: [] })
    const e = (await findEntry('de', 'Haus'))!
    expect(e.grammar).toEqual({ article: 'das', gender: 'n', plural: 'Häuser' })
    expect(e.senses).toHaveLength(1)
    expect(e.senses[0]).toMatchObject({ def: 'a building', src: 'import', examples: [{ text: 'Das Haus ist groß.' }] })
    expect(e.tags).toEqual(['b1'])
    const rels = await relationsOf(e.id)
    expect(rels.map((r) => [r.type, r.other.lang, r.other.lemma, r.other.entryId]).sort()).toEqual(
      [
        ['translation', 'en', 'house', null],
        ['translation', 'ro', 'casă', null],
        ['synonym', 'de', 'Gebäude', null],
      ].sort(),
    )
    // Cards are created for study.
    expect(await db.cards.where('entryId').equals(e.id).count()).toBe(2)
  })

  it('links to words that already exist and stubs resolve later', async () => {
    const house = await saveEntry({ lang: 'en', lemma: 'house' })
    await importDrafts([d({ lang: 'de', lemma: 'Haus', translations: [{ lang: 'en', lemma: 'House' }, { lang: 'ro', lemma: 'casă' }] })], {
      onExisting: 'skip',
    })
    const haus = (await findEntry('de', 'Haus'))!
    const rels = await relationsOf(haus.id)
    expect(rels.find((r) => r.other.lang === 'en')?.other.entryId).toBe(house.id)
    expect(rels.find((r) => r.other.lang === 'ro')?.other.entryId).toBeNull()
    // Importing the Romanian word fills the stub in.
    await importDrafts([d({ lang: 'ro', lemma: 'casa' })], { onExisting: 'skip' })
    const casa = (await findEntry('ro', 'casă'))!
    expect(casa).toBeDefined()
    expect((await relationsOf(haus.id)).find((r) => r.other.lang === 'ro')?.other.entryId).toBe(casa.id)
  })

  it('skips or merges duplicates', async () => {
    await saveEntry({ lang: 'de', lemma: 'Hund', grammar: { article: 'der' }, tags: ['a1'] })
    const draft = d({
      lang: 'de',
      lemma: 'hund',
      grammar: { article: 'die', plural: 'Hunde' },
      definition: 'a dog',
      example: 'Der Hund bellt.',
      tags: ['animals'],
      translations: [{ lang: 'en', lemma: 'dog' }],
    })
    const skipped = await importDrafts([draft], { onExisting: 'skip' })
    expect(skipped).toMatchObject({ created: 0, merged: 0, skipped: 1, links: 0 })
    let e = (await findEntry('de', 'Hund'))!
    expect(e.senses).toHaveLength(0)

    const merged = await importDrafts([draft], { onExisting: 'merge' })
    expect(merged).toMatchObject({ created: 0, merged: 1, skipped: 0, links: 1 })
    e = (await findEntry('de', 'Hund'))!
    expect(e.lemma).toBe('Hund')
    expect(e.grammar).toEqual({ article: 'der', plural: 'Hunde' }) // existing article wins
    expect(e.tags).toEqual(['a1', 'animals'])
    expect(e.senses[0]).toMatchObject({ def: 'a dog', examples: [{ text: 'Der Hund bellt.' }] })

    // Merging the same thing again changes nothing and adds no duplicate link.
    const again = await importDrafts([draft], { onExisting: 'merge' })
    expect(again).toMatchObject({ merged: 1, links: 0 })
    e = (await findEntry('de', 'Hund'))!
    expect(e.senses).toHaveLength(1)
  })

  it('adds imported and matched words to a new or existing set', async () => {
    const existing = await saveEntry({ lang: 'en', lemma: 'cat' })
    const s = await importDrafts([d({ lang: 'en', lemma: 'dog' }), d({ lang: 'en', lemma: 'cat' })], {
      onExisting: 'skip',
      newSetName: 'Animals',
    })
    expect(s.setId).toBeTruthy()
    const set = (await db.sets.get(s.setId!))!
    expect(set.name).toBe('Animals')
    expect(set.entryIds).toHaveLength(2)
    expect(set.entryIds[1]).toBe(existing.id)

    const other = await saveSet({ name: 'Mine', entryIds: [existing.id] })
    await importDrafts([d({ lang: 'en', lemma: 'bird' })], { onExisting: 'skip', setId: other.id })
    expect((await db.sets.get(other.id))!.entryIds).toHaveLength(2)
  })

  it('findExisting marks drafts that are already in the library', async () => {
    await saveEntry({ lang: 'de', lemma: 'Straße' })
    expect(await findExisting([d({ lang: 'de', lemma: 'Strasse' }), d({ lang: 'en', lemma: 'street' })])).toEqual([
      expect.any(String),
      null,
    ])
  })

  it('imports a pasted list end to end with Romanian cedillas fixed', async () => {
    const { drafts } = parseText('şcoală - school\nţară - country', { wordLang: 'ro', transLang: 'en' })
    await importDrafts(drafts, { onExisting: 'skip' })
    expect((await findEntry('ro', 'școală'))?.lemma).toBe('școală')
    expect((await findEntry('ro', 'țară'))?.lemma).toBe('țară')
  })

  it('is fast enough for 2,000 rows', async () => {
    const drafts = Array.from({ length: 2000 }, (_, i) =>
      d({ lang: 'de', lemma: `Wort${i}`, definition: `meaning ${i}`, translations: [{ lang: 'en', lemma: `word${i}` }] }),
    )
    let last = 0
    const t0 = Date.now()
    const s = await importDrafts(drafts, { onExisting: 'skip', onProgress: (done) => (last = done) })
    const ms = Date.now() - t0
    expect(s.created).toBe(2000)
    expect(s.links).toBe(2000)
    expect(last).toBe(2000)
    console.log(`imported 2000 rows in ${ms} ms`)
    expect(ms).toBeLessThan(10_000)
  }, 60_000)
})
