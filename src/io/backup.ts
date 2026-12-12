// Full JSON backup of every synced table (never the device-local table, which
// holds the API key and GitHub token) and restore by merge or replace.
import { db } from '../core/db'
import { ensureCards } from '../core/repo'
import type { Card, Entry, Lang, Relation, ReviewLog, SettingRow, WordSet } from '../core/types'

export const BACKUP_FORMAT = 'ankii-backup'
export const BACKUP_VERSION = 1

export interface Backup {
  format: typeof BACKUP_FORMAT
  version: number
  exportedAt: string
  appVersion?: string
  /** True when filtered by set/language: only words, links and sets are included. */
  partial?: boolean
  entries: Entry[]
  relations: Relation[]
  sets: WordSet[]
  cards: Card[]
  reviews: ReviewLog[]
  settings: SettingRow[]
}

export interface ExportFilter {
  /** Only words in this set (in set order). */
  setId?: string
  /** Only words in these languages (empty/undefined = all). */
  langs?: Lang[]
}

export function isFiltered(f?: ExportFilter): boolean {
  return !!(f?.setId || (f?.langs && f.langs.length && f.langs.length < 3))
}

export function isBackup(x: unknown): x is Backup {
  if (!x || typeof x !== 'object') return false
  const b = x as Partial<Backup>
  return b.format === BACKUP_FORMAT && Array.isArray(b.entries)
}

/** Parse and validate backup JSON; throws a readable error. */
export function parseBackup(text: string): Backup {
  let data: unknown
  try {
    data = JSON.parse(text.replace(/^﻿/, ''))
  } catch {
    throw new Error('This file is not valid JSON.')
  }
  if (!isBackup(data)) throw new Error('This is not an ankii backup file.')
  if (typeof data.version === 'number' && data.version > BACKUP_VERSION) {
    throw new Error('This backup was made by a newer version of ankii. Update the app first.')
  }
  const arr = <T>(v: T[] | undefined) => (Array.isArray(v) ? v : [])
  const withId = <T extends { id?: unknown }>(v: T[]) => v.filter((r) => r && typeof r.id === 'string')
  return {
    ...data,
    entries: withId(arr(data.entries)),
    relations: withId(arr(data.relations)),
    sets: withId(arr(data.sets)),
    cards: withId(arr(data.cards)),
    reviews: withId(arr(data.reviews)),
    settings: arr(data.settings).filter((r) => r && typeof r.key === 'string'),
  }
}

function appVersion(): string | undefined {
  try {
    return typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : undefined
  } catch {
    return undefined
  }
}

/** Live (non-deleted) entries matching a filter; set order when filtered by set, else by language and word. */
export async function selectEntries(filter: ExportFilter = {}): Promise<Entry[]> {
  const all = (await db.entries.toArray()).filter((e) => !e.deleted)
  const langOk = (e: Entry) => !filter.langs?.length || filter.langs.includes(e.lang)
  if (filter.setId) {
    const set = await db.sets.get(filter.setId)
    if (!set || set.deleted) return []
    const byId = new Map(all.map((e) => [e.id, e]))
    return set.entryIds.map((id) => byId.get(id)).filter((e): e is Entry => !!e && langOk(e))
  }
  return all
    .filter(langOk)
    .sort((a, b) => a.lang.localeCompare(b.lang) || a.lemma.localeCompare(b.lemma, undefined, { sensitivity: 'base' }))
}

/**
 * Build a backup. Without a filter: every row of every synced table, tombstones
 * included (so restoring/syncing keeps deletions). With a filter: only the
 * matching words, their outgoing links and the sets that contain them.
 */
export async function exportBackup(filter: ExportFilter = {}): Promise<Backup> {
  const head = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    appVersion: appVersion(),
  } as const
  if (!isFiltered(filter)) {
    const [entries, relations, sets, cards, reviews, settings] = await Promise.all([
      db.entries.toArray(),
      db.relations.toArray(),
      db.sets.toArray(),
      db.cards.toArray(),
      db.reviews.toArray(),
      db.settings.toArray(),
    ])
    return { ...head, entries, relations, sets, cards, reviews, settings }
  }
  const entries = await selectEntries(filter)
  const ids = new Set(entries.map((e) => e.id))
  const relations = (await db.relations.toArray()).filter((r) => !r.deleted && ids.has(r.fromId))
  const sets = (await db.sets.toArray())
    .filter((s) => !s.deleted && (!filter.setId || s.id === filter.setId))
    .map((s) => ({ ...s, entryIds: s.entryIds.filter((id) => ids.has(id)) }))
    .filter((s) => s.entryIds.length || s.id === filter.setId)
  return { ...head, partial: true, entries, relations, sets, cards: [], reviews: [], settings: [] }
}

export interface RestoreSummary {
  mode: 'merge' | 'replace'
  /** Rows written per table (new or newer than the local copy). */
  entries: number
  relations: number
  sets: number
  cards: number
  reviews: number
  settings: number
}

type Stamped = { id: string; updatedAt: number }

/** Rows from `incoming` that are new or strictly newer (by updatedAt) than the local ones. */
async function newer<T extends Stamped>(table: import('dexie').Table<T, string>, incoming: T[]): Promise<T[]> {
  if (!incoming.length) return []
  const local = await table.bulkGet(incoming.map((r) => r.id))
  return incoming.filter((r, i) => {
    const l = local[i]
    return !l || (Number(r.updatedAt) || 0) > (Number(l.updatedAt) || 0)
  })
}

/**
 * Restore a backup.
 * - merge: last-write-wins per row by updatedAt; reviews are a union by id; settings LWW by key.
 * - replace: wipe every synced table and load the backup (device-local data is kept).
 */
export async function restoreBackup(b: Backup, mode: 'merge' | 'replace'): Promise<RestoreSummary> {
  const sum: RestoreSummary = { mode, entries: 0, relations: 0, sets: 0, cards: 0, reviews: 0, settings: 0 }
  const tables = [db.entries, db.relations, db.sets, db.cards, db.reviews, db.settings]
  let written: Entry[] = []
  await db.transaction('rw', tables, async () => {
    if (mode === 'replace') {
      await Promise.all(tables.map((t) => t.clear()))
      await db.entries.bulkPut(b.entries)
      await db.relations.bulkPut(b.relations)
      await db.sets.bulkPut(b.sets)
      await db.cards.bulkPut(b.cards)
      await db.reviews.bulkPut(b.reviews)
      await db.settings.bulkPut(b.settings)
      written = b.entries
      Object.assign(sum, {
        entries: b.entries.length,
        relations: b.relations.length,
        sets: b.sets.length,
        cards: b.cards.length,
        reviews: b.reviews.length,
        settings: b.settings.length,
      })
      return
    }
    const entries = await newer(db.entries, b.entries)
    const relations = await newer(db.relations, b.relations)
    const sets = await newer(db.sets, b.sets)
    const cards = await newer(db.cards, b.cards)
    await db.entries.bulkPut(entries)
    await db.relations.bulkPut(relations)
    await db.sets.bulkPut(sets)
    await db.cards.bulkPut(cards)
    const haveReviews = await db.reviews.bulkGet(b.reviews.map((r) => r.id))
    const reviews = b.reviews.filter((_, i) => !haveReviews[i])
    await db.reviews.bulkPut(reviews)
    const haveSettings = await db.settings.bulkGet(b.settings.map((s) => s.key))
    const settings = b.settings.filter((s, i) => !haveSettings[i] || (s.updatedAt ?? 0) > (haveSettings[i]!.updatedAt ?? 0))
    await db.settings.bulkPut(settings)
    written = entries
    Object.assign(sum, {
      entries: entries.length,
      relations: relations.length,
      sets: sets.length,
      cards: cards.length,
      reviews: reviews.length,
      settings: settings.length,
    })
  })
  // Partial backups carry no cards: make sure restored words can be studied.
  if (!b.cards.length) for (const e of written) if (!e.deleted) await ensureCards(e)
  return sum
}
