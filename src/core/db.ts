import Dexie, { type Table } from 'dexie'
import type { Card, Entry, LocalRow, Relation, ReviewLog, SettingRow, WordSet } from './types'

export class AnkiiDB extends Dexie {
  entries!: Table<Entry, string>
  relations!: Table<Relation, string>
  sets!: Table<WordSet, string>
  cards!: Table<Card, string>
  reviews!: Table<ReviewLog, string>
  settings!: Table<SettingRow, string>
  local!: Table<LocalRow, string>

  constructor(name = 'ankii') {
    super(name)
    this.version(1).stores({
      entries: 'id, [lang+norm], lang, norm, updatedAt, *tags',
      relations: 'id, fromId, toId, [toLang+toNorm], type, updatedAt',
      sets: 'id, name, updatedAt',
      cards: 'id, entryId, due, updatedAt',
      reviews: 'id, cardId, entryId, reviewedAt',
      settings: 'key',
      local: 'key',
    })
  }
}

export let db = new AnkiiDB()

/** Tests use this to get a fresh database. */
export function useDatabase(name: string): AnkiiDB {
  db = new AnkiiDB(name)
  return db
}

export function uid(prefix = ''): string {
  const c = globalThis.crypto
  const id = c?.randomUUID ? c.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return prefix + id
}

export const now = () => Date.now()

// ---------------------------------------------------------------------------
// Device-local storage (never synced)

export async function getLocal<T>(key: string, fallback: T): Promise<T> {
  const row = await db.local.get(key)
  return row ? (row.value as T) : fallback
}

export async function setLocal(key: string, value: unknown): Promise<void> {
  await db.local.put({ key, value })
}

export async function deviceId(): Promise<string> {
  let id = await getLocal<string | null>('deviceId', null)
  if (!id) {
    id = uid('dev-').slice(0, 16)
    await setLocal('deviceId', id)
  }
  return id
}

/** Ask the browser not to evict our storage (iOS grants this to Home Screen apps). */
export async function requestPersistence(): Promise<boolean> {
  try {
    if (navigator.storage?.persisted && (await navigator.storage.persisted())) return true
    if (navigator.storage?.persist) return await navigator.storage.persist()
  } catch {
    /* ignore */
  }
  return false
}
