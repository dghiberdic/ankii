// All writes to the library go through here so updatedAt, tombstones,
// relation stubs and review cards stay consistent.
import { db, now, uid } from './db'
import { clean, norm } from './normalize'
import { getSettings } from './settings'
import { newFsrsState } from '../srs/scheduler'
import {
  SYMMETRIC,
  type Card,
  type CardDir,
  type Entry,
  type Lang,
  type Relation,
  type RelationType,
  type Sense,
  type Source,
  type WordSet,
} from './types'

export type EntryInput = Partial<Omit<Entry, 'id' | 'createdAt' | 'updatedAt' | 'norm'>> & {
  lang: Lang
  lemma: string
}

export function blankEntry(lang: Lang = 'en', lemma = ''): EntryInput {
  return { lang, lemma, grammar: {}, senses: [], tags: [], alt: [], provenance: {}, study: true }
}

export function newSense(def = '', defLang?: Lang, src?: Source): Sense {
  return { id: uid('s-').slice(0, 10), def, defLang, examples: [], src }
}

// ---------------------------------------------------------------------------
// Entries

export async function findEntry(lang: Lang, lemma: string): Promise<Entry | undefined> {
  const n = norm(lemma, lang)
  const list = await db.entries.where('[lang+norm]').equals([lang, n]).toArray()
  return list.find((e) => !e.deleted)
}

export async function getEntry(id: string): Promise<Entry | undefined> {
  const e = await db.entries.get(id)
  return e && !e.deleted ? e : undefined
}

export async function listEntries(): Promise<Entry[]> {
  return (await db.entries.toArray()).filter((e) => !e.deleted)
}

/** Create or update an entry. Returns the saved entry. */
export async function saveEntry(input: EntryInput & { id?: string }): Promise<Entry> {
  const t = now()
  const lemma = clean(input.lemma)
  if (!lemma) throw new Error('A word needs a lemma.')
  const existing = input.id ? await db.entries.get(input.id) : undefined
  const entry: Entry = {
    grammar: {},
    senses: [],
    tags: [],
    alt: [],
    provenance: {},
    study: true,
    ...existing,
    ...input,
    lemma,
    norm: norm(lemma, input.lang),
    id: existing?.id ?? input.id ?? uid('e-'),
    createdAt: existing?.createdAt ?? t,
    updatedAt: t,
    deleted: false,
  }
  entry.tags = [...new Set((entry.tags ?? []).map((x) => clean(x).toLowerCase()).filter(Boolean))]
  entry.alt = (entry.alt ?? []).map(clean).filter(Boolean)

  await db.transaction('rw', [db.entries, db.relations, db.cards, db.settings], async () => {
    await db.entries.put(entry)
    await resolveStubsFor(entry)
    if (existing && (existing.lemma !== entry.lemma || existing.lang !== entry.lang)) {
      // Keep the denormalised target text of incoming links in step with the rename.
      const incoming = await db.relations.where('toId').equals(entry.id).toArray()
      for (const r of incoming) {
        await db.relations.put({ ...r, toLang: entry.lang, toLemma: entry.lemma, toNorm: entry.norm, updatedAt: t })
      }
    }
  })
  await ensureCards(entry)
  return entry
}

/** Tombstone an entry, its cards and outgoing links; incoming links become stubs again. */
export async function deleteEntry(id: string): Promise<void> {
  const t = now()
  await db.transaction('rw', [db.entries, db.relations, db.cards, db.sets], async () => {
    const e = await db.entries.get(id)
    if (!e) return
    await db.entries.put({ ...e, deleted: true, updatedAt: t })
    for (const c of await db.cards.where('entryId').equals(id).toArray()) {
      await db.cards.put({ ...c, deleted: true, updatedAt: t })
    }
    for (const r of await db.relations.where('fromId').equals(id).toArray()) {
      await db.relations.put({ ...r, deleted: true, updatedAt: t })
    }
    for (const r of await db.relations.where('toId').equals(id).toArray()) {
      await db.relations.put({ ...r, toId: null, updatedAt: t })
    }
    for (const s of await db.sets.toArray()) {
      if (s.entryIds.includes(id)) await db.sets.put({ ...s, entryIds: s.entryIds.filter((x) => x !== id), updatedAt: t })
    }
  })
}

// ---------------------------------------------------------------------------
// Relations

async function resolveStubsFor(entry: Entry) {
  const stubs = await db.relations.where('[toLang+toNorm]').equals([entry.lang, entry.norm]).toArray()
  for (const r of stubs) {
    if (!r.deleted && r.toId === null && r.fromId !== entry.id) {
      await db.relations.put({ ...r, toId: entry.id, toLemma: entry.lemma, updatedAt: now() })
    }
  }
}

/** Link `fromId` to a word (existing or not). Returns null if the same link already exists. */
export async function addRelation(
  fromId: string,
  type: RelationType,
  toLang: Lang,
  toLemma: string,
  opts: { note?: string; src?: Source } = {},
): Promise<Relation | null> {
  const lemma = clean(toLemma)
  if (!lemma) return null
  const from = await db.entries.get(fromId)
  if (!from) throw new Error('Unknown word')
  const toNorm = norm(lemma, toLang)
  if (from.lang === toLang && from.norm === toNorm) return null
  const target = await findEntry(toLang, lemma)

  const existing = await relationsOf(fromId)
  if (
    existing.some(
      (v) =>
        v.type === type &&
        v.other.lang === toLang &&
        norm(v.other.lemma, toLang) === toNorm &&
        (SYMMETRIC[type] || v.outgoing),
    )
  ) {
    return null
  }

  const t = now()
  const rel: Relation = {
    id: uid('r-'),
    type,
    fromId,
    toId: target?.id ?? null,
    toLang,
    toLemma: target?.lemma ?? lemma,
    toNorm,
    note: opts.note,
    src: opts.src ?? 'user',
    createdAt: t,
    updatedAt: t,
  }
  await db.relations.put(rel)
  return rel
}

export async function deleteRelation(id: string): Promise<void> {
  const r = await db.relations.get(id)
  if (r) await db.relations.put({ ...r, deleted: true, updatedAt: now() })
}

export interface RelationView {
  relationId: string
  type: RelationType
  /** True when stored on this entry (fromId === entry). */
  outgoing: boolean
  /** Label for display, e.g. "Derived from" vs "Derivatives". */
  label: string
  other: { entryId: string | null; lang: Lang; lemma: string }
  note?: string
  src?: Source
}

/** Every link touching an entry, seen from that entry. Symmetric links show from both ends. */
export async function relationsOf(entryId: string): Promise<RelationView[]> {
  const out: RelationView[] = []
  const outgoing = (await db.relations.where('fromId').equals(entryId).toArray()).filter((r) => !r.deleted)
  for (const r of outgoing) {
    let lemma = r.toLemma
    let lang = r.toLang
    if (r.toId) {
      const t = await db.entries.get(r.toId)
      if (t && !t.deleted) {
        lemma = t.lemma
        lang = t.lang
      }
    }
    out.push({
      relationId: r.id,
      type: r.type,
      outgoing: true,
      label: r.type,
      other: { entryId: r.toId, lang, lemma },
      note: r.note,
      src: r.src,
    })
  }
  const incoming = (await db.relations.where('toId').equals(entryId).toArray()).filter((r) => !r.deleted)
  for (const r of incoming) {
    const f = await db.entries.get(r.fromId)
    if (!f || f.deleted) continue
    out.push({
      relationId: r.id,
      type: r.type,
      outgoing: false,
      label: SYMMETRIC[r.type] ? r.type : 'derivatives',
      other: { entryId: f.id, lang: f.lang, lemma: f.lemma },
      note: r.note,
      src: r.src,
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// Sets

export async function listSets(): Promise<WordSet[]> {
  return (await db.sets.toArray()).filter((s) => !s.deleted).sort((a, b) => a.name.localeCompare(b.name))
}

export async function saveSet(input: Partial<WordSet> & { name: string }): Promise<WordSet> {
  const t = now()
  const existing = input.id ? await db.sets.get(input.id) : undefined
  const set: WordSet = {
    entryIds: [],
    ...existing,
    ...input,
    name: clean(input.name) || 'Untitled set',
    id: existing?.id ?? input.id ?? uid('set-'),
    createdAt: existing?.createdAt ?? t,
    updatedAt: t,
    deleted: false,
  }
  set.entryIds = [...new Set(set.entryIds)]
  await db.sets.put(set)
  return set
}

export async function deleteSet(id: string): Promise<void> {
  const s = await db.sets.get(id)
  if (s) await db.sets.put({ ...s, deleted: true, updatedAt: now() })
}

export async function addToSet(setId: string, entryIds: string[]): Promise<void> {
  const s = await db.sets.get(setId)
  if (!s) return
  await saveSet({ ...s, entryIds: [...s.entryIds, ...entryIds.filter((id) => !s.entryIds.includes(id))] })
}

export async function removeFromSet(setId: string, entryIds: string[]): Promise<void> {
  const s = await db.sets.get(setId)
  if (!s) return
  await saveSet({ ...s, entryIds: s.entryIds.filter((id) => !entryIds.includes(id)) })
}

// ---------------------------------------------------------------------------
// Cards

export function cardId(entryId: string, dir: CardDir) {
  return `${entryId}:${dir}`
}

/** Make sure an entry has one card per enabled direction (or suspend them if study is off). */
export async function ensureCards(entry: Entry): Promise<void> {
  const settings = await getSettings()
  const t = now()
  for (const dir of ['recog', 'prod'] as CardDir[]) {
    const id = cardId(entry.id, dir)
    const existing = await db.cards.get(id)
    const wanted = entry.study && !entry.deleted && settings.studyDirs.includes(dir)
    if (!existing) {
      if (!wanted) continue
      const fsrs = await newFsrsState(id, new Date(t), settings.desiredRetention)
      const card: Card = { id, entryId: entry.id, dir, fsrs, due: t, createdAt: t, updatedAt: t }
      await db.cards.put(card)
    } else if (existing.deleted && wanted) {
      await db.cards.put({ ...existing, deleted: false, suspended: false, updatedAt: t })
    } else if (!existing.deleted && !!existing.suspended === wanted) {
      await db.cards.put({ ...existing, suspended: !wanted, updatedAt: t })
    }
  }
}

/** Re-run ensureCards for every entry (after changing the study directions setting). */
export async function ensureAllCards(): Promise<void> {
  for (const e of await listEntries()) await ensureCards(e)
}
