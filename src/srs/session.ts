// A study session: which card is up next, in-session requeues (FSRS learning
// steps, cram misses), per-grade counts and multi-level undo.
import type { StudyMode } from '../core/types'
import { recordAnswer, undoAnswer, type AnswerRecord, type QueueItem } from './queue'
import type { Grade } from './scheduler'

/** SRS cards due again within this window come back in the same session. */
export const LEARN_AHEAD_MS = 20 * 60 * 1000
/** A missed cram card comes back after this many other cards. */
export const CRAM_GAP = 5

interface Learning {
  item: QueueItem
  dueAt: number
}

interface Snapshot {
  queue: QueueItem[]
  learning: Learning[]
  cur: QueueItem | undefined
  done: number
  counts: Record<Grade, number>
  lastEntryId: string | null
  mastered: Set<string>
  rec: AnswerRecord
}

export interface AnswerOutcome {
  record: AnswerRecord
  /** True when the card will come back later in this session. */
  requeued: boolean
}

export class StudySession {
  readonly mode: StudyMode
  private queue: QueueItem[]
  private learning: Learning[] = []
  private cur: QueueItem | undefined
  private lastEntryId: string | null = null
  private history: Snapshot[] = []
  private clock: () => number
  private busy = false
  /** Distinct cards in this session. */
  readonly unique: number
  /** Answers given (including repeats). */
  done = 0
  counts: Record<Grade, number> = { 1: 0, 2: 0, 3: 0, 4: 0 }
  /** Cards answered correctly at least once (cram progress). */
  mastered = new Set<string>()
  /** Changes whenever the current card changes (use as a render key). */
  seq = 0

  constructor(items: QueueItem[], opts: { mode: StudyMode; clock?: () => number }) {
    this.mode = opts.mode
    this.queue = [...items]
    this.unique = new Set(items.map((i) => i.card.id)).size
    this.clock = opts.clock ?? Date.now
    this.advance()
  }

  get current(): QueueItem | undefined {
    return this.cur
  }

  get finished(): boolean {
    return !this.cur
  }

  get remaining(): number {
    return (this.cur ? 1 : 0) + this.queue.length + this.learning.length
  }

  get canUndo(): boolean {
    return this.history.length > 0 && !this.busy
  }

  /** Progress for the bar: answers so far vs answers so far + cards still to go. */
  get progress(): { done: number; total: number } {
    if (this.mode === 'cram') return { done: this.mastered.size, total: this.unique }
    return { done: this.done, total: this.done + this.remaining }
  }

  private advance() {
    const t = this.clock()
    this.learning.sort((a, b) => a.dueAt - b.dueAt)
    let next: QueueItem | undefined
    if (this.learning.length && this.learning[0].dueAt <= t) {
      next = this.learning.shift()!.item
    } else if (this.queue.length) {
      let i = 0
      if (this.mode !== 'linear' && this.lastEntryId) {
        const j = this.queue.findIndex((q) => q.entry.id !== this.lastEntryId)
        if (j > 0) i = j
      }
      next = this.queue.splice(i, 1)[0]
    } else if (this.learning.length) {
      // Nothing else left: show learning cards early rather than make the learner wait.
      next = this.learning.shift()!.item
    }
    this.cur = next
    this.seq++
  }

  async answer(grade: Grade, opts: { durationMs?: number } = {}): Promise<AnswerOutcome> {
    const item = this.cur
    if (!item) throw new Error('Session is finished')
    if (this.busy) throw new Error('Busy')
    this.busy = true
    try {
      const snap = {
        queue: [...this.queue],
        learning: [...this.learning],
        cur: this.cur,
        done: this.done,
        counts: { ...this.counts },
        lastEntryId: this.lastEntryId,
        mastered: new Set(this.mastered),
      }
      const t = this.clock()
      const record = await recordAnswer(item, grade, { mode: this.mode, now: t, durationMs: opts.durationMs })
      let requeued = false
      if (this.mode === 'srs' && record.card && record.card.due - t <= LEARN_AHEAD_MS) {
        this.learning.push({ item: { ...item, card: record.card }, dueAt: record.card.due })
        requeued = true
      }
      if (this.mode === 'cram') {
        if (grade === 1) {
          this.queue.splice(Math.min(this.queue.length, CRAM_GAP), 0, item)
          requeued = true
        } else {
          this.mastered.add(item.card.id)
        }
      }
      this.done++
      this.counts[grade]++
      this.lastEntryId = item.entry.id
      this.history.push({ ...snap, rec: record })
      this.advance()
      return { record, requeued }
    } finally {
      this.busy = false
    }
  }

  /** Undo the last answer; the card is shown again. Returns false if there was nothing to undo. */
  async undo(): Promise<boolean> {
    if (this.busy) return false
    const h = this.history.pop()
    if (!h) return false
    this.busy = true
    try {
      await undoAnswer(h.rec)
      this.queue = h.queue
      this.learning = h.learning
      this.cur = h.cur
      this.done = h.done
      this.counts = h.counts
      this.lastEntryId = h.lastEntryId
      this.mastered = h.mastered
      this.seq++
      return true
    } finally {
      this.busy = false
    }
  }
}
