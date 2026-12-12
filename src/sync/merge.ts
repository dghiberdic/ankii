// Merging local and remote records. Pure functions (no I/O) so they are easy to test.
//
// Synced records: last write wins by updatedAt; on a tie a tombstone wins; on a
// full tie the record whose canonical JSON sorts last wins, so every device
// picks the same one. Review logs are append-only: union by id.

import type { ReviewLog } from '../core/types'
import { emptyData, SYNCED_TABLES, type DataSet } from './layout'
import { canonicalJson } from './util'

interface Versioned {
  updatedAt: number
  deleted?: boolean
}

/** True when `a` should replace `b`. */
export function wins(a: Versioned, b: Versioned): boolean {
  const ta = Number(a.updatedAt) || 0
  const tb = Number(b.updatedAt) || 0
  if (ta !== tb) return ta > tb
  if (!!a.deleted !== !!b.deleted) return !!a.deleted
  return canonicalJson(a) > canonicalJson(b)
}

export function sameRecord(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b)
}

export interface MergeResult<T> {
  /** Winners for every key. */
  merged: T[]
  /** Remote records that must be written locally (new or newer than the local copy). */
  toLocal: T[]
}

export function mergeLww<T extends Versioned>(local: T[], remote: T[], keyOf: (r: T) => string): MergeResult<T> {
  const byKey = new Map<string, T>()
  for (const r of local) {
    const k = keyOf(r)
    const cur = byKey.get(k)
    if (!cur || wins(r, cur)) byKey.set(k, r)
  }
  const localByKey = new Map(byKey)
  const toLocalByKey = new Map<string, T>()
  for (const r of remote) {
    const k = keyOf(r)
    if (typeof k !== 'string' || !k) continue
    const cur = byKey.get(k)
    if (!cur || wins(r, cur)) {
      byKey.set(k, r)
      const mine = localByKey.get(k)
      if (!mine || !sameRecord(mine, r)) toLocalByKey.set(k, r)
      else toLocalByKey.delete(k)
    }
  }
  return { merged: [...byKey.values()], toLocal: [...toLocalByKey.values()] }
}

type MaybeDeleted = { deleted?: boolean }
const isDeleted = (r: ReviewLog) => !!(r as ReviewLog & MaybeDeleted).deleted

/**
 * Review logs: union by id. An undone review is marked `deleted: true` and that
 * is sticky: if either side has the tombstone, the merged record is deleted.
 */
export function mergeUnion(local: ReviewLog[], remote: ReviewLog[]): MergeResult<ReviewLog> {
  const byId = new Map<string, ReviewLog>()
  for (const r of local) {
    const cur = byId.get(r.id)
    if (!cur || (isDeleted(r) && !isDeleted(cur))) byId.set(r.id, r)
  }
  const toLocal = new Map<string, ReviewLog>()
  for (const r of remote) {
    if (typeof r.id !== 'string' || !r.id) continue
    const cur = byId.get(r.id)
    if (!cur) {
      byId.set(r.id, r)
      toLocal.set(r.id, r)
    } else if (isDeleted(r) && !isDeleted(cur)) {
      const dead = { ...cur, deleted: true } as ReviewLog
      byId.set(r.id, dead)
      toLocal.set(r.id, dead)
    }
  }
  return { merged: [...byId.values()], toLocal: [...toLocal.values()] }
}

export interface DataMerge {
  merged: DataSet
  toLocal: DataSet
  /** Number of remote records written locally. */
  pulled: number
}

export function mergeData(local: DataSet, remote: DataSet): DataMerge {
  const merged = emptyData()
  const toLocal = emptyData()
  let pulled = 0
  for (const t of SYNCED_TABLES) {
    const keyOf = t === 'settings' ? (r: Versioned) => (r as unknown as { key: string }).key : (r: Versioned) => (r as unknown as { id: string }).id
    const res = mergeLww(local[t] as Versioned[], remote[t] as Versioned[], keyOf)
    ;(merged as unknown as Record<string, Versioned[]>)[t] = res.merged
    ;(toLocal as unknown as Record<string, Versioned[]>)[t] = res.toLocal
    pulled += res.toLocal.length
  }
  const rv = mergeUnion(local.reviews, remote.reviews)
  merged.reviews = rv.merged
  toLocal.reviews = rv.toLocal
  pulled += rv.toLocal.length
  return { merged, toLocal, pulled }
}
