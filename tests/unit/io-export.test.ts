import { unzipSync, strFromU8 } from 'fflate'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/sync/obsidian', () => ({
  buildVaultFiles: async () => [
    { path: 'German/Haus.md', content: '# das Haus\n' },
    { path: 'Sets/B1.md', content: '- [[Haus]]\n' },
  ],
}))

import { db, setLocal, useDatabase } from '../../src/core/db'
import { addRelation, addToSet, newSense, saveEntry, saveSet } from '../../src/core/repo'
import { setSetting } from '../../src/core/settings'
import { exportBackup, parseBackup, restoreBackup } from '../../src/io/backup'
import { exportAnki, exportBackupJson, exportCsv, exportObsidianZip, writeFilesToDirectory } from '../../src/io/export'
import { importDrafts } from '../../src/io/importer'
import { sniff, toDrafts } from '../../src/io/parse'

let n = 0
const fresh = (tag: string) => useDatabase(`io-export-${tag}-${Date.now()}-${n++}`)

async function seed() {
  const sense = newSense('building to live in', 'en')
  sense.examples.push({ text: 'Das Haus ist "alt" & groß.' })
  const haus = await saveEntry({
    lang: 'de',
    lemma: 'Haus',
    pos: 'noun',
    grammar: { article: 'das', gender: 'n', plural: 'Häuser' },
    senses: [sense],
    tags: ['b1 wohnen', 'home'],
  })
  const house = await saveEntry({ lang: 'en', lemma: 'house', pos: 'noun' })
  await addRelation(haus.id, 'translation', 'en', 'house')
  await addRelation(haus.id, 'translation', 'ro', 'casă')
  await addRelation(haus.id, 'synonym', 'de', 'Gebäude')
  const set = await saveSet({ name: 'B1 Wohnen' })
  await addToSet(set.id, [haus.id])
  return { haus, house, set }
}

beforeEach(() => {
  fresh('t')
})

describe('Anki export', () => {
  it('writes headers, guid and HTML fields', async () => {
    const { haus, set } = await seed()
    const { text, count, deck } = await exportAnki({ setId: set.id })
    expect(count).toBe(1)
    expect(deck).toBe('B1 Wohnen')
    const lines = text.trim().split('\n')
    expect(lines.slice(0, 6)).toEqual([
      '#separator:tab',
      '#html:true',
      '#notetype:Basic (and reversed card)',
      '#deck:B1 Wohnen',
      '#tags column:3',
      '#guid column:4',
    ])
    const cols = lines[6].split('\t')
    expect(cols).toHaveLength(4)
    expect(cols[0]).toBe('das Haus<br><small>noun · neuter · pl. Häuser</small>')
    expect(cols[1]).toBe(
      '<small>EN</small> house<br><small>RO</small> casă<br><br>building to live in<br><br><i>Das Haus ist &quot;alt&quot; &amp; groß.</i>',
    )
    expect(cols[2]).toBe('b1_wohnen home ankii::de')
    expect(cols[3]).toBe(haus.id)
  })

  it('filters by language and shows translations from both ends', async () => {
    await seed()
    const { text, count } = await exportAnki({ langs: ['en'] })
    expect(count).toBe(1)
    const row = text.trim().split('\n')[6].split('\t')
    expect(row[0]).toBe('house<br><small>noun</small>')
    expect(row[1]).toBe('das Haus')
  })

  it('re-imports as Anki notes', async () => {
    await seed()
    const { text } = await exportAnki({ langs: ['de'] })
    const d = sniff(text)
    expect(d.kind).toBe('anki')
    const [draft] = toDrafts(d, { wordLang: 'de', transLang: 'en' })
    expect(draft.lemma).toBe('Haus')
    expect(draft.grammar?.article).toBe('das')
  })
})

describe('CSV export', () => {
  it('one row per word with the documented columns, re-importable', async () => {
    await seed()
    const { text, count } = await exportCsv()
    expect(count).toBe(2)
    expect(text.charCodeAt(0)).toBe(0xfeff)
    const lines = text.slice(1).trim().split('\r\n')
    expect(lines[0]).toBe(
      'lang,word,article/gender,plural,pos,translations_en,translations_ro,translations_de,definition,example,synonyms,antonyms,tags',
    )
    expect(lines[1]).toBe('de,Haus,das,Häuser,noun,house,casă,,building to live in,"Das Haus ist ""alt"" & groß.",Gebäude,,"b1 wohnen, home"')
    expect(lines[2]).toBe('en,house,,,noun,,,das Haus,,,,,')

    // Round trip through the importer into an empty library.
    const drafts = toDrafts(sniff(text), { wordLang: 'en', transLang: 'en' })
    expect(drafts[0]).toMatchObject({
      lang: 'de',
      lemma: 'Haus',
      grammar: { article: 'das', gender: 'n', plural: 'Häuser' },
      definition: 'building to live in',
      synonyms: ['Gebäude'],
      tags: ['b1 wohnen', 'home'],
    })
    expect(drafts[1].translations).toEqual([{ lang: 'de', lemma: 'Haus' }])
  })
})

describe('JSON backup', () => {
  it('round-trips every synced table and never includes local secrets', async () => {
    const { haus } = await seed()
    await setLocal('anthropicKey', 'sk-secret')
    await setLocal('githubToken', 'ghp-secret')
    await setSetting('dailyNew', 7)
    await db.reviews.put({ id: 'rv1', cardId: `${haus.id}:recog`, entryId: haus.id, rating: 3, mode: 'srs', reviewedAt: 1, deviceId: 'd' })
    const { text } = await exportBackupJson()
    expect(text).not.toContain('secret')
    const backup = parseBackup(text)
    const before = await snapshot()

    fresh('restore')
    const sum = await restoreBackup(backup, 'merge')
    expect(sum.entries).toBe(2)
    expect(await snapshot()).toEqual(before)
    expect(await db.local.count()).toBe(0)

    // Merging again writes nothing new.
    const again = await restoreBackup(backup, 'merge')
    expect(again).toMatchObject({ entries: 0, relations: 0, sets: 0, cards: 0, reviews: 0, settings: 0 })
  })

  it('merge is last-write-wins by updatedAt; reviews are a union', async () => {
    const { haus } = await seed()
    await db.reviews.put({ id: 'rv1', cardId: 'c', entryId: haus.id, rating: 3, mode: 'srs', reviewedAt: 1, deviceId: 'd' })
    const backup = await exportBackup()
    // Local changes after the backup: newer edit to Haus, an extra review.
    await db.entries.put({ ...haus, notes: 'local newer', updatedAt: haus.updatedAt + 10_000 })
    await db.reviews.put({ id: 'rv2', cardId: 'c', entryId: haus.id, rating: 1, mode: 'srs', reviewedAt: 2, deviceId: 'd' })
    // Backup has a newer version of "house".
    const house = backup.entries.find((e) => e.lemma === 'house')!
    house.notes = 'from backup'
    house.updatedAt += 10_000
    await restoreBackup(backup, 'merge')
    expect((await db.entries.get(haus.id))!.notes).toBe('local newer')
    expect((await db.entries.get(house.id))!.notes).toBe('from backup')
    expect((await db.reviews.toArray()).map((r) => r.id).sort()).toEqual(['rv1', 'rv2'])
  })

  it('replace wipes synced tables but keeps device-local data', async () => {
    const { set } = await seed()
    const backup = await exportBackup({ setId: set.id })
    expect(backup.partial).toBe(true)
    expect(backup.entries.map((e) => e.lemma)).toEqual(['Haus'])
    expect(backup.cards).toEqual([])
    await setLocal('anthropicKey', 'k')
    await saveEntry({ lang: 'en', lemma: 'extra' })
    await restoreBackup(backup, 'replace')
    expect((await db.entries.toArray()).map((e) => e.lemma)).toEqual(['Haus'])
    expect(await db.local.get('anthropicKey')).toBeTruthy()
    // Partial backups carry no cards: they are recreated.
    expect(await db.cards.count()).toBe(2)
  })

  it('rejects files that are not backups', () => {
    expect(() => parseBackup('{"hello":1}')).toThrow(/not an ankii backup/)
    expect(() => parseBackup('nope')).toThrow(/not valid JSON/)
    expect(() => parseBackup(JSON.stringify({ format: 'ankii-backup', version: 99, entries: [] }))).toThrow(/newer version/)
  })
})

describe('Obsidian', () => {
  it('zips the vault files', async () => {
    const { data, count } = await exportObsidianZip()
    expect(count).toBe(2)
    const files = unzipSync(data)
    expect(Object.keys(files).sort()).toEqual(['German/Haus.md', 'Sets/B1.md'])
    expect(strFromU8(files['German/Haus.md'])).toBe('# das Haus\n')
  })

  it('writes into a directory handle', async () => {
    const written: Record<string, string> = {}
    const dir = (prefix: string): FileSystemDirectoryHandle =>
      ({
        getDirectoryHandle: async (name: string) => dir(`${prefix}${name}/`),
        getFileHandle: async (name: string) => ({
          createWritable: async () => ({
            write: async (c: string) => {
              written[prefix + name] = c
            },
            close: async () => {},
          }),
        }),
      }) as unknown as FileSystemDirectoryHandle
    const count = await writeFilesToDirectory(dir(''), [
      { path: 'German/Haus.md', content: 'x' },
      { path: '../evil.md', content: 'y' },
    ])
    expect(count).toBe(2)
    expect(written).toEqual({ 'German/Haus.md': 'x', 'evil.md': 'y' })
  })
})

describe('import then export', () => {
  it('imported words appear in the CSV', async () => {
    await importDrafts([{ lang: 'ro', lemma: 'carte', translations: [{ lang: 'en', lemma: 'book' }] }], { onExisting: 'skip' })
    const { text } = await exportCsv({ langs: ['ro'] })
    expect(text).toContain('ro,carte,,,,book,,,')
  })
})

async function snapshot() {
  const sortById = <T extends { id: string }>(x: T[]) => [...x].sort((a, b) => a.id.localeCompare(b.id))
  return {
    entries: sortById(await db.entries.toArray()),
    relations: sortById(await db.relations.toArray()),
    sets: sortById(await db.sets.toArray()),
    cards: sortById(await db.cards.toArray()),
    reviews: sortById(await db.reviews.toArray()),
    settings: (await db.settings.toArray()).sort((a, b) => a.key.localeCompare(b.key)),
  }
}
