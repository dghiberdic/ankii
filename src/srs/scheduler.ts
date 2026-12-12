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
