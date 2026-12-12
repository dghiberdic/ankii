import { describe, expect, it } from 'vitest'
import { mergeData, mergeLww, mergeUnion, wins } from '../../src/sync/merge'
import { emptyData } from '../../src/sync/layout'
import type { ReviewLog, SettingRow } from '../../src/core/types'

type Rec = { id: string; updatedAt: number; deleted?: boolean; v?: string }
const r = (id: string, updatedAt: number, extra: Partial<Rec> = {}): Rec => ({ id, updatedAt, ...extra })
const byId = (l: Rec[]) => Object.fromEntries(l.map((x) => [x.id, x]))

describe('last-write-wins merge', () => {
  it('keeps the newer record from either side', () => {
    const local = [r('a', 10, { v: 'local' }), r('b', 5, { v: 'local' }), r('c', 1)]
    const remote = [r('a', 9, { v: 'remote' }), r('b', 6, { v: 'remote' }), r('d', 3)]
    const res = mergeLww(local, remote, (x) => x.id)
    const m = byId(res.merged)
    expect(m.a.v).toBe('local')
    expect(m.b.v).toBe('remote')
    expect(Object.keys(m).sort()).toEqual(['a', 'b', 'c', 'd'])
    // only remote winners that differ from local go to Dexie
    expect(res.toLocal.map((x) => x.id).sort()).toEqual(['b', 'd'])
  })

  it('tombstones win ties and propagate', () => {
    const res = mergeLww([r('a', 10)], [r('a', 10, { deleted: true })], (x) => x.id)
    expect(res.merged[0].deleted).toBe(true)
    expect(res.toLocal).toHaveLength(1)
    const res2 = mergeLww([r('a', 10, { deleted: true })], [r('a', 10)], (x) => x.id)
    expect(res2.merged[0].deleted).toBe(true)
    expect(res2.toLocal).toHaveLength(0)
  })

  it('a newer edit beats an older tombstone (undelete)', () => {
    const res = mergeLww([r('a', 20, { v: 'back' })], [r('a', 10, { deleted: true })], (x) => x.id)
    expect(res.merged[0].deleted).toBeUndefined()
  })

  it('full ties resolve the same way on both devices', () => {
    const x = r('a', 10, { v: 'x' })
    const y = r('a', 10, { v: 'y' })
    const one = mergeLww([x], [y], (q) => q.id).merged[0]
    const two = mergeLww([y], [x], (q) => q.id).merged[0]
    expect(one).toEqual(two)
    expect(wins(x, y)).toBe(!wins(y, x))
  })

  it('identical records are not rewritten locally', () => {
    const res = mergeLww([r('a', 10, { v: 'same' })], [r('a', 10, { v: 'same' })], (x) => x.id)
    expect(res.toLocal).toHaveLength(0)
  })

  it('settings rows are keyed by key', () => {
    const local: SettingRow[] = [
      { key: 'theme', value: 'dark', updatedAt: 5 },
      { key: 'dailyNew', value: 10, updatedAt: 9 },
    ]
    const remote: SettingRow[] = [
      { key: 'theme', value: 'light', updatedAt: 7 },
      { key: 'dailyNew', value: 30, updatedAt: 2 },
      { key: 'autoSpeak', value: true, updatedAt: 1 },
    ]
    const d = mergeData({ ...emptyData(), settings: local }, { ...emptyData(), settings: remote })
    const m = Object.fromEntries(d.merged.settings.map((s) => [s.key, s.value]))
    expect(m).toEqual({ theme: 'light', dailyNew: 10, autoSpeak: true })
    expect(d.toLocal.settings.map((s) => s.key).sort()).toEqual(['autoSpeak', 'theme'])
  })
})

describe('review log merge', () => {
  const log = (id: string, rating = 3): ReviewLog => ({
    id,
    cardId: 'c',
    entryId: 'e',
    rating,
    mode: 'srs',
    reviewedAt: 1,
    deviceId: 'd',
  })
  it('is a union by id', () => {
    const res = mergeUnion([log('1'), log('2')], [log('2', 1), log('3')])
    expect(res.merged.map((x) => x.id).sort()).toEqual(['1', '2', '3'])
    expect(res.toLocal.map((x) => x.id)).toEqual(['3'])
    // existing local copy is kept
    expect(res.merged.find((x) => x.id === '2')!.rating).toBe(3)
  })

  it('an undone (deleted) review stays deleted whichever side has the tombstone', () => {
    const dead = { ...log('1'), deleted: true } as ReviewLog
    const fromRemote = mergeUnion([log('1')], [dead])
    expect((fromRemote.merged[0] as { deleted?: boolean }).deleted).toBe(true)
    expect(fromRemote.toLocal.map((x) => x.id)).toEqual(['1'])
    const fromLocal = mergeUnion([dead], [log('1')])
    expect((fromLocal.merged[0] as { deleted?: boolean }).deleted).toBe(true)
    expect(fromLocal.toLocal).toEqual([])
  })
})
