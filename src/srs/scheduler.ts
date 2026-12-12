import { DefaultScheduler, Rating } from 'ts-fsrs'
import type { FsrsState } from '../core/types'

export { Rating }
export type Grade = 1 | 2 | 3 | 4

type Scheduler = Awaited<ReturnType<typeof DefaultScheduler>>

const cache = new Map<number, Promise<Scheduler>>()

/** One scheduler per desired-retention value (FSRS-7 defaults, no fuzz so tests are deterministic). */
export function getScheduler(desiredRetention = 0.9): Promise<Scheduler> {
  const key = Math.round(desiredRetention * 1000)
  let s = cache.get(key)
  if (!s) {
    s = DefaultScheduler({ desiredRetention })
    cache.set(key, s)
  }
  return s
}

type NativeCard = ReturnType<Scheduler['newCard']>

export function toNative(st: FsrsState): NativeCard {
  return {
    ...st,
    dueAt: new Date(st.dueAt),
    lastReviewAt: st.lastReviewAt ? new Date(st.lastReviewAt) : null,
  } as unknown as NativeCard
}

export function fromNative(c: unknown): FsrsState {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(c as Record<string, unknown>)) {
    out[k] = v instanceof Date ? v.toISOString() : v
  }
  return out as FsrsState
}

export async function newFsrsState(cardId: string, at = new Date(), desiredRetention = 0.9): Promise<FsrsState> {
  const s = await getScheduler(desiredRetention)
  return fromNative(s.newCard({ cardId, now: at } as never))
}

export const GRADES: Grade[] = [1, 2, 3, 4]
export const GRADE_LABELS: Record<Grade, string> = { 1: 'Again', 2: 'Hard', 3: 'Good', 4: 'Easy' }

/** Run one FSRS review. Returns the next state and the serialised revlog. */
export async function reviewState(
  st: FsrsState,
  grade: Grade,
  at = new Date(),
  desiredRetention = 0.9,
): Promise<{ state: FsrsState; revlog: Record<string, unknown> }> {
  const s = await getScheduler(desiredRetention)
  const r = s.review({ card: toNative(st), grade, now: at } as never) as unknown as { card: unknown; revlog: unknown }
  return { state: fromNative(r.card), revlog: fromNative(r.revlog) as unknown as Record<string, unknown> }
}

/** Due time (ms epoch) for each grade if the card were answered at `at`. */
export async function previewDue(st: FsrsState, at = new Date(), desiredRetention = 0.9): Promise<Record<Grade, number>> {
  const s = await getScheduler(desiredRetention)
  const out = {} as Record<Grade, number>
  const items = s.preview({ card: toNative(st), now: at } as never) as unknown as Iterable<{
    grade: number
    card: { dueAt: Date | string }
  }>
  for (const it of items) out[it.grade as Grade] = new Date(it.card.dueAt).getTime()
  return out
}

/** Short human interval: "<1m", "10m", "14h", "5d", "2.3mo", "1.2y". */
export function formatInterval(ms: number): string {
  const min = ms / 60000
  if (min < 1) return '<1m'
  if (min < 60) return `${Math.round(min)}m`
  const h = min / 60
  if (h < 24) return `${Math.round(h)}h`
  const d = h / 24
  if (d < 30) return `${Math.round(d)}d`
  const mo = d / 30.44
  if (mo < 12) return `${mo < 10 ? mo.toFixed(1).replace(/\.0$/, '') : Math.round(mo)}mo`
  const y = d / 365.25
  return `${y < 10 ? y.toFixed(1).replace(/\.0$/, '') : Math.round(y)}y`
}
