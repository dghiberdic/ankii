// Study queues and answer recording.
// SRS mode moves FSRS state; practice modes (linear / shuffle / cram) only log.
import { db, deviceId, uid } from '../core/db'
import { cardId } from '../core/repo'
import { getSettings } from '../core/settings'
import type { Card, CardDir, Entry, ReviewLog, StudyMode } from '../core/types'
import { canPrompt, loadLibIndex, type LibIndex } from './content'
import { newFsrsState, reviewState, type Grade } from './scheduler'

export interface DueSummary {
  /** Review cards due now (state != new), capped by the daily review limit. */
  due: number
  /** New cards available today (respecting the daily new limit). */
  newToday: number
  /** All active cards. */
  total: number
  /** Earliest future due time (ms) of a review card, if any. */
  nextDue?: number
}

export interface QueueItem {
  entry: Entry
  /** The card row; for practice items without a row this is a virtual new card (never saved). */
  card: Card
  dir: CardDir
  virtual: boolean
}

export interface BuildQueueOptions {
  setId?: string
  mode: StudyMode
  dirs?: CardDir[]
  /** Clock override (tests). */
  now?: number
  /** Reuse an already loaded library snapshot. */
  index?: LibIndex
  /** Random source for shuffle / cram (tests). */
  rand?: () => number
}

/** Local midnight of the day containing `t`. */
export function startOfDay(t = Date.now()): number {
  const d = new Date(t)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

interface Active {
  card: Card
  entry: Entry
}

async function setOrder(setId?: string): Promise<Map<string, number> | null> {
  if (!setId) return null
  const set = await db.sets.get(setId)
  const order = new Map<string, number>()
  if (set && !set.deleted) set.entryIds.forEach((id, i) => order.set(id, i))
  return order
}

/** Cards that SRS may schedule: not deleted / suspended, entry alive and marked for study, and promptable. */
async function activeCards(idx: LibIndex, order: Map<string, number> | null): Promise<Active[]> {
  const out: Active[] = []
  for (const card of await db.cards.toArray()) {
    if (card.deleted || card.suspended) continue
    const entry = idx.entries.get(card.entryId)
    if (!entry || !entry.study) continue
    if (order && !order.has(entry.id)) continue
    if (card.dir === 'prod' && !canPrompt(idx, entry)) continue
    out.push({ card, entry })
  }
  return out
}

/** SRS work already done today: distinct review cards answered, and new cards introduced. */
export async function todayCounts(now = Date.now()): Promise<{ reviewed: number; newDone: number }> {
  const logs = (await db.reviews.where('reviewedAt').aboveOrEqual(startOfDay(now)).toArray())
    .filter((l) => l.mode === 'srs' && !l.deleted)
    .sort((a, b) => a.reviewedAt - b.reviewedAt)
  const newCards = new Set<string>()
  const reviewCards = new Set<string>()
  for (const l of logs) {
    if (newCards.has(l.cardId) || reviewCards.has(l.cardId)) continue
    if (l.fsrsLog?.state === 0) newCards.add(l.cardId)
    else reviewCards.add(l.cardId)
  }
  return { reviewed: reviewCards.size, newDone: newCards.size }
}

async function limits(now: number) {
  const s = await getSettings()
  const done = await todayCounts(now)
  return {
    reviewsLeft: Math.max(0, s.dailyReviewMax - done.reviewed),
    newLeft: Math.max(0, s.dailyNew - done.newDone),
  }
}

export async function dueSummary(setId?: string): Promise<DueSummary> {
  const t = Date.now()
  const idx = await loadLibIndex()
  const list = await activeCards(idx, await setOrder(setId))
  const lim = await limits(t)
  let due = 0
  let fresh = 0
  let nextDue: number | undefined
  for (const { card } of list) {
    if (card.fsrs.reps === 0) fresh++
    else if (card.due <= t) due++
    else if (nextDue === undefined || card.due < nextDue) nextDue = card.due
  }
  return { due: Math.min(due, lim.reviewsLeft), newToday: Math.min(fresh, lim.newLeft), total: list.length, nextDue }
}

/** Reorder so two cards of the same entry are not next to each other (when possible). */
export function spreadSiblings<T extends { entry: { id: string } }>(items: T[]): T[] {
  const out = [...items]
  for (let i = 1; i < out.length; i++) {
    const prev = out[i - 1].entry.id
    if (out[i].entry.id !== prev) continue
    let j = i + 1
    while (j < out.length && out[j].entry.id === prev) j++
    if (j < out.length) {
      const [x] = out.splice(j, 1)
      out.splice(i, 0, x)
    }
  }
  return out
}

export function shuffle<T>(items: T[], rand: () => number = Math.random): T[] {
  const a = [...items]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

export async function buildQueue(opts: BuildQueueOptions): Promise<QueueItem[]> {
  const t = opts.now ?? Date.now()
  const settings = await getSettings()
  const dirs = opts.dirs?.length ? opts.dirs : settings.studyDirs
  const idx = opts.index ?? (await loadLibIndex())
  const order = await setOrder(opts.setId)

  if (opts.mode === 'srs') {
    const list = (await activeCards(idx, order)).filter((a) => dirs.includes(a.card.dir))
    const lim = await limits(t)
    const reviews = list
      .filter((a) => a.card.fsrs.reps > 0 && a.card.due <= t)
      .sort((a, b) => a.card.due - b.card.due)
      .slice(0, lim.reviewsLeft)
    const dirRank = (d: CardDir) => dirs.indexOf(d)
    const fresh = list
      .filter((a) => a.card.fsrs.reps === 0)
      .sort((a, b) =>
        order
          ? (order.get(a.entry.id)! - order.get(b.entry.id)!) || dirRank(a.card.dir) - dirRank(b.card.dir)
          : a.entry.createdAt - b.entry.createdAt ||
            a.entry.id.localeCompare(b.entry.id) ||
            dirRank(a.card.dir) - dirRank(b.card.dir),
      )
      .slice(0, lim.newLeft)
    const items = [...reviews, ...fresh].map((a) => ({ entry: a.entry, card: a.card, dir: a.card.dir, virtual: false }))
    return spreadSiblings(items)
  }

  // Practice modes: every word of the set (or library) × chosen directions.
  let entries: Entry[]
  if (order) {
    entries = [...order.keys()].map((id) => idx.entries.get(id)).filter((e): e is Entry => !!e)
  } else {
    entries = [...idx.entries.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  }
  const cards = new Map<string, Card>()
  for (const c of await db.cards.toArray()) if (!c.deleted) cards.set(c.id, c)

  const items: QueueItem[] = []
  // Direction-major so the two cards of one word are far apart in linear mode.
  for (const dir of dirs) {
    for (const entry of entries) {
      if (dir === 'prod' && !canPrompt(idx, entry)) continue
      const id = cardId(entry.id, dir)
      const real = cards.get(id)
      if (real) {
        items.push({ entry, card: real, dir, virtual: false })
      } else {
        const fsrs = await newFsrsState(id, new Date(t), settings.desiredRetention)
        items.push({ entry, dir, virtual: true, card: { id, entryId: entry.id, dir, fsrs, due: t, createdAt: t, updatedAt: t } })
      }
    }
  }
  if (opts.mode === 'linear') return items
  return spreadSiblings(shuffle(items, opts.rand))
}

// ---------------------------------------------------------------------------
// Answers

export interface AnswerRecord {
  log: ReviewLog
  /** Card row before an SRS review (null in practice modes). */
  prevCard: Card | null
  /** Card row after an SRS review (null in practice modes). */
  card: Card | null
}

/**
 * Record an answer. SRS: FSRS review, card row updated, log appended with the
 * revlog. Practice modes: log only, FSRS state untouched.
 */
export async function recordAnswer(
  item: QueueItem,
  grade: Grade,
  opts: { mode: StudyMode; now?: number; durationMs?: number },
): Promise<AnswerRecord> {
  const t = opts.now ?? Date.now()
  const dev = await deviceId()
  const log: ReviewLog = {
    id: uid('rv-'),
    cardId: item.card.id,
    entryId: item.entry.id,
    rating: grade,
    mode: opts.mode,
    reviewedAt: t,
    deviceId: dev,
  }
  if (opts.durationMs !== undefined) log.durationMs = Math.max(0, Math.round(opts.durationMs))

  if (opts.mode !== 'srs') {
    await db.reviews.add(log)
    return { log, prevCard: null, card: null }
  }
  if (item.virtual) throw new Error('Cannot schedule a card that is not in the library')

  const settings = await getSettings()
  const prev = (await db.cards.get(item.card.id)) ?? item.card
  // Compute outside the transaction: IndexedDB transactions must not wait on foreign promises.
  const { state, revlog } = await reviewState(prev.fsrs, grade, new Date(t), settings.desiredRetention)
  const card: Card = { ...prev, fsrs: state, due: new Date(state.dueAt).getTime(), updatedAt: Math.max(t, prev.updatedAt + 1) }
  log.fsrsLog = revlog
  await db.transaction('rw', [db.cards, db.reviews], async () => {
    await db.cards.put(card)
    await db.reviews.add(log)
  })
  return { log, prevCard: prev, card }
}

/** Undo a recorded answer: restore the previous card row and tombstone the log. */
export async function undoAnswer(rec: AnswerRecord): Promise<void> {
  await db.transaction('rw', [db.cards, db.reviews], async () => {
    if (rec.prevCard) {
      // Fresh updatedAt so the restored state wins last-write-wins sync.
      await db.cards.put({ ...rec.prevCard, updatedAt: Math.max(Date.now(), (rec.card?.updatedAt ?? 0) + 1) })
    }
    // Tombstone instead of delete so sync doesn't bring the undone review back.
    await db.reviews.put({ ...rec.log, deleted: true })
  })
}
