import { describe, expect, it } from 'vitest'
import { classifyPath, emptyData, parseRecords, serializeData, serializeRecords } from '../../src/sync/layout'
import { base64ToUtf8, canonicalJson, gitBlobSha, utf8ToBase64 } from '../../src/sync/util'
import type { ReviewLog } from '../../src/core/types'

describe('deterministic serialisation', () => {
  it('sorts records by id and keys inside records, one record per line', () => {
    const a = serializeRecords([{ id: 'b', z: 1, a: { y: 2, x: 1 } }, { id: 'a', updatedAt: 1 }], (r) => r.id)
    const b = serializeRecords([{ id: 'a', updatedAt: 1 }, { a: { x: 1, y: 2 }, z: 1, id: 'b' }], (r) => r.id)
    expect(a).toBe(b)
    expect(a).toBe('[\n{"id":"a","updatedAt":1},\n{"a":{"x":1,"y":2},"id":"b","z":1}\n]\n')
    expect(JSON.parse(a)).toHaveLength(2)
  })

  it('drops undefined fields like JSON does', () => {
    expect(canonicalJson({ b: undefined, a: 1 })).toBe('{"a":1}')
  })

  it('empty tables serialise to an empty list', () => {
    expect(serializeRecords([], (r: { id: string }) => r.id)).toBe('[]\n')
  })

  it('splits review logs by UTC month and lays out every table', () => {
    const rv = (id: string, iso: string): ReviewLog => ({
      id,
      cardId: 'c',
      entryId: 'e',
      rating: 3,
      mode: 'srs',
      reviewedAt: Date.parse(iso),
      deviceId: 'd',
    })
    const files = serializeData({
      ...emptyData(),
      reviews: [rv('2', '2026-12-01T00:30:00Z'), rv('1', '2026-11-30T23:59:00Z'), rv('3', '2026-12-31T10:00:00Z')],
    })
    expect([...files.keys()]).toEqual([
      'ankii/entries.json',
      'ankii/relations.json',
      'ankii/sets.json',
      'ankii/cards.json',
      'ankii/settings.json',
      'ankii/reviews/2026-11.json',
      'ankii/reviews/2026-12.json',
    ])
    expect(JSON.parse(files.get('ankii/reviews/2026-12.json')!).map((r: ReviewLog) => r.id)).toEqual(['2', '3'])
  })

  it('classifies repository paths', () => {
    expect(classifyPath('ankii/entries.json')).toEqual({ table: 'entries' })
    expect(classifyPath('ankii/reviews/2026-01.json')).toEqual({ table: 'reviews', month: '2026-01' })
    expect(classifyPath('ankii/vault-manifest.json')).toBeNull()
    expect(classifyPath('vault/German/Haus.md')).toBeNull()
  })

  it('rejects broken data files with a clear message', () => {
    expect(() => parseRecords('{oops', 'ankii/entries.json')).toThrow(/ankii\/entries.json/)
  })
})

describe('git helpers', () => {
  it('computes git blob shas', async () => {
    // `printf 'hello\n' | git hash-object --stdin`
    expect(await gitBlobSha('hello\n')).toBe('ce013625030ba8dba906f756967f9e9ca394464a')
    expect(await gitBlobSha('')).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391')
  })

  it('round-trips UTF-8 through base64', () => {
    const s = 'Mädchen · casă · știință · ẞ — 漢字 😀'
    expect(base64ToUtf8(utf8ToBase64(s))).toBe(s)
    // GitHub wraps base64 at 60 columns
    const wrapped = utf8ToBase64(s.repeat(10)).replace(/(.{60})/g, '$1\n')
    expect(base64ToUtf8(wrapped)).toBe(s.repeat(10))
  })
})
