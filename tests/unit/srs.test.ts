import { beforeEach, describe, expect, it } from 'vitest'
import { db, useDatabase } from '../../src/core/db'
import { addRelation, cardId, saveEntry, saveSet } from '../../src/core/repo'
import { setSetting } from '../../src/core/settings'
import type { Entry } from '../../src/core/types'
import { blankWord, checkTyped, choiceOptions, loadLibIndex } from '../../src/srs/content'
import { buildQueue, dueSummary, recordAnswer, spreadSiblings, type QueueItem } from '../../src/srs/queue'
import { formatInterval, previewDue } from '../../src/srs/scheduler'
import { CRAM_GAP, StudySession } from '../../src/srs/session'

let createdAt = 1_000_000

async function word(lemma: string, opts: Partial<Entry> & { tr?: string } = {}): Promise<Entry> {
  const { tr, ...rest } = opts
  const e = await saveEntry({ lang: 'de', lemma, ...rest })
  // Deterministic library order.
  createdAt += 1000
  await db.entries.update(e.id, { createdAt })
  if (tr) await addRelation(e.id, 'translation', 'en', tr)
  return (await db.entries.get(e.id))!
}

function noAdjacentSiblings(items: QueueItem[]) {
  for (let i = 1; i < items.length; i++) expect(items[i].entry.id).not.toBe(items[i - 1].entry.id)
}

/** Make a card a review card due at `due` (ms). */
async function makeReview(entryId: string, dir: 'recog' | 'prod', due: number) {
  const id = cardId(entryId, dir)
  const c = (await db.cards.get(id))!
  await db.cards.put({ ...c, due, fsrs: { ...c.fsrs, reps: 3, state: 2, dueAt: new Date(due).toISOString() } })
}

beforeEach(() => {
  useDatabase('test-' + Math.random())
})

describe('SRS queue', () => {
  it('limits new cards per day and keeps siblings apart', async () => {
    await setSetting('dailyNew', 4)
    for (const [l, t] of [
      ['Haus', 'house'],
      ['Baum', 'tree'],
      ['Hund', 'dog'],
    ])
      await word(l, { tr: t })
    const q = await buildQueue({ mode: 'srs', dirs: ['recog', 'prod'] })
    expect(q).toHaveLength(4)
    expect(q.every((i) => !i.virtual)).toBe(true)
    noAdjacentSiblings(q)
    const s = await dueSummary()
    expect(s).toMatchObject({ due: 0, newToday: 4, total: 6 })
  })

  it('puts due reviews first (oldest due first), then new cards in set order', async () => {
    const a = await word('Haus', { tr: 'house' })
    const b = await word('Baum', { tr: 'tree' })
    const c = await word('Hund', { tr: 'dog' })
    const d = await word('Katze', { tr: 'cat' })
    const set = await saveSet({ name: 'S', entryIds: [d.id, c.id, a.id] })
    const t = Date.now()
    await makeReview(a.id, 'recog', t - 1000)
    await makeReview(c.id, 'recog', t - 5000)
    await makeReview(b.id, 'recog', t - 9000) // not in the set
    await makeReview(d.id, 'recog', t + 86400000) // not due yet

    const q = await buildQueue({ mode: 'srs', setId: set.id, dirs: ['recog'] })
    expect(q.map((i) => i.entry.lemma)).toEqual(['Hund', 'Haus'])

    const q2 = await buildQueue({ mode: 'srs', setId: set.id, dirs: ['prod'] })
    expect(q2.map((i) => i.entry.lemma)).toEqual(['Katze', 'Hund', 'Haus'])

    const all = await buildQueue({ mode: 'srs', dirs: ['recog'] })
    expect(all.map((i) => i.entry.lemma)).toEqual(['Baum', 'Hund', 'Haus'])
  })

  it('caps reviews by the daily maximum minus reviews done today', async () => {
    await setSetting('dailyReviewMax', 2)
    const es = [await word('Haus', { tr: 'house' }), await word('Baum', { tr: 'tree' }), await word('Hund', { tr: 'dog' })]
    for (const e of es) await makeReview(e.id, 'recog', Date.now() - 1000)
    expect((await dueSummary()).due).toBe(2)
    const q = await buildQueue({ mode: 'srs', dirs: ['recog'] })
    expect(q.filter((i) => i.card.fsrs.reps > 0)).toHaveLength(2)
    await recordAnswer(q[0], 3, { mode: 'srs' })
    expect((await dueSummary()).due).toBe(1)
  })

  it('counts new cards introduced today against the daily new limit', async () => {
    await setSetting('dailyNew', 2)
    await word('Haus', { tr: 'house' })
    await word('Baum', { tr: 'tree' })
    const q = await buildQueue({ mode: 'srs', dirs: ['recog'] })
    expect(q).toHaveLength(2)
    await recordAnswer(q[0], 3, { mode: 'srs' })
    // Practice answers do not count.
    await recordAnswer(q[1], 3, { mode: 'shuffle' })
    expect((await dueSummary()).newToday).toBe(1)
    expect(await buildQueue({ mode: 'srs', dirs: ['recog'] })).toHaveLength(1)
  })

  it('dueSummary honours the set filter', async () => {
    const a = await word('Haus', { tr: 'house' })
    const b = await word('Baum', { tr: 'tree' })
    await word('Hund', { tr: 'dog' })
    const set = await saveSet({ name: 'S', entryIds: [a.id, b.id] })
    await makeReview(a.id, 'recog', Date.now() - 1000)
    await makeReview(b.id, 'recog', Date.now() + 3600_000)
    const s = await dueSummary(set.id)
    expect(s.due).toBe(1)
    expect(s.newToday).toBe(2) // two prod cards
    expect(s.total).toBe(4)
    expect(s.nextDue).toBeGreaterThan(Date.now())
    expect((await dueSummary()).total).toBe(6)
  })

  it('skips production cards that have nothing to prompt with, and unstudied / deleted words', async () => {
    await word('Haus') // nothing to prompt with
    await word('Baum', { senses: [{ id: 's1', def: 'eine große Pflanze', examples: [] }] })
    await word('Hund', { tr: 'dog', study: false })
    const q = await buildQueue({ mode: 'srs', dirs: ['recog', 'prod'] })
    expect(q.map((i) => `${i.entry.lemma}:${i.dir}`).sort()).toEqual(['Baum:prod', 'Baum:recog', 'Haus:recog'])
  })
})

describe('reviews', () => {
  it('SRS review updates the card and appends a log', async () => {
    const e = await word('Haus', { tr: 'house' })
    const [item] = await buildQueue({ mode: 'srs', dirs: ['recog'] })
    const before = (await db.cards.get(item.card.id))!
    const rec = await recordAnswer(item, 3, { mode: 'srs', durationMs: 4200 })
    const after = (await db.cards.get(item.card.id))!
    expect(after.fsrs.reps).toBe(1)
    expect(after.due).toBeGreaterThan(before.due)
    expect(after.due).toBe(new Date(after.fsrs.dueAt).getTime())
    expect(after.updatedAt).toBeGreaterThanOrEqual(before.updatedAt)
    const logs = await db.reviews.toArray()
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ cardId: item.card.id, entryId: e.id, rating: 3, mode: 'srs', durationMs: 4200 })
    expect(logs[0].deviceId).toBeTruthy()
    expect(logs[0].fsrsLog).toMatchObject({ rating: 3, state: 0 })
    expect(rec.prevCard?.fsrs.reps).toBe(0)
  })

  it('practice modes log but never change FSRS state', async () => {
    await word('Haus', { tr: 'house' })
    for (const mode of ['linear', 'shuffle', 'cram'] as const) {
      const q = await buildQueue({ mode, dirs: ['recog'] })
      const before = (await db.cards.get(q[0].card.id))!
      const rec = await recordAnswer(q[0], 1, { mode })
      expect(rec.card).toBeNull()
      expect(await db.cards.get(q[0].card.id)).toEqual(before)
    }
    const logs = await db.reviews.toArray()
    expect(logs.map((l) => l.mode).sort()).toEqual(['cram', 'linear', 'shuffle'])
    expect(logs.every((l) => !l.fsrsLog)).toBe(true)
  })

  it('SRS refuses virtual cards', async () => {
    await word('Haus', { tr: 'house', study: false })
    const [item] = await buildQueue({ mode: 'linear', dirs: ['recog'] })
    expect(item.virtual).toBe(true)
    await expect(recordAnswer(item, 3, { mode: 'srs' })).rejects.toThrow()
    await recordAnswer(item, 3, { mode: 'linear' })
    expect(await db.cards.count()).toBe(0)
  })
})

describe('practice queues', () => {
  it('linear follows set order, direction by direction', async () => {
    const a = await word('Haus', { tr: 'house' })
    const b = await word('Baum') // no prompt for prod
    const c = await word('Hund', { tr: 'dog' })
    const set = await saveSet({ name: 'S', entryIds: [c.id, a.id, b.id] })
    const q = await buildQueue({ mode: 'linear', setId: set.id, dirs: ['recog', 'prod'] })
    expect(q.map((i) => `${i.entry.lemma}:${i.dir}`)).toEqual([
      'Hund:recog',
      'Haus:recog',
      'Baum:recog',
      'Hund:prod',
      'Haus:prod',
    ])
  })

  it('linear without a set uses library order', async () => {
    await word('Haus', { tr: 'house' })
    await word('Baum', { tr: 'tree' })
    const q = await buildQueue({ mode: 'linear', dirs: ['recog'] })
    expect(q.map((i) => i.entry.lemma)).toEqual(['Haus', 'Baum'])
  })

  it('shuffle contains the same items in random order', async () => {
    for (const l of ['A1', 'B1', 'C1', 'D1', 'E1']) await word(l, { tr: l.toLowerCase() })
    const lin = await buildQueue({ mode: 'linear', dirs: ['recog', 'prod'] })
    let seed = 7
    const rand = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646
    const sh = await buildQueue({ mode: 'shuffle', dirs: ['recog', 'prod'], rand })
    expect(sh.map((i) => i.card.id).sort()).toEqual(lin.map((i) => i.card.id).sort())
    expect(sh.map((i) => i.card.id)).not.toEqual(lin.map((i) => i.card.id))
    noAdjacentSiblings(sh)
  })

  it('spreadSiblings separates same-entry items when possible', () => {
    const it = (id: string) => ({ entry: { id } })
    expect(spreadSiblings([it('a'), it('a'), it('b'), it('b')]).map((x) => x.entry.id)).toEqual(['a', 'b', 'a', 'b'])
    expect(spreadSiblings([it('a'), it('a')]).map((x) => x.entry.id)).toEqual(['a', 'a'])
  })
})

describe('sessions', () => {
  it('cram re-queues misses until every card was answered correctly once', async () => {
    for (const l of ['A1', 'B1', 'C1', 'D1', 'E1', 'F1', 'G1']) await word(l, { tr: l.toLowerCase() })
    const q = await buildQueue({ mode: 'cram', dirs: ['recog'] })
    const s = new StudySession(q, { mode: 'cram' })
    const first = s.current!.card.id
    const out = await s.answer(1)
    expect(out.requeued).toBe(true)
    // Comes back after CRAM_GAP other cards.
    for (let i = 0; i < CRAM_GAP; i++) {
      expect(s.current!.card.id).not.toBe(first)
      await s.answer(3)
    }
    expect(s.current!.card.id).toBe(first)
    let guard = 0
    while (!s.finished && guard++ < 50) await s.answer(3)
    expect(s.finished).toBe(true)
    expect(s.mastered.size).toBe(7)
    expect(s.done).toBe(8)
    expect(s.counts).toEqual({ 1: 1, 2: 0, 3: 7, 4: 0 })
    expect(await db.reviews.count()).toBe(8)
  })

  it('shuffle does not re-queue misses', async () => {
    await word('Haus', { tr: 'house' })
    const s = new StudySession(await buildQueue({ mode: 'shuffle', dirs: ['recog'] }), { mode: 'shuffle' })
    await s.answer(1)
    expect(s.finished).toBe(true)
  })

  it('SRS requeues learning-step cards in the same session', async () => {
    await word('Haus', { tr: 'house' })
    const s = new StudySession(await buildQueue({ mode: 'srs', dirs: ['recog'] }), { mode: 'srs' })
    const out = await s.answer(1) // Again → ~1 minute
    expect(out.requeued).toBe(true)
    expect(s.current?.card.fsrs.reps).toBe(1)
    const out2 = await s.answer(4) // Easy graduates: days away
    expect(out2.requeued).toBe(false)
    expect(s.finished).toBe(true)
    expect((await db.cards.get(out2.record.log.cardId))!.fsrs.reps).toBe(2)
  })

  it('undo restores the card row, deletes the log and shows the card again', async () => {
    await word('Haus', { tr: 'house' })
    await word('Baum', { tr: 'tree' })
    const s = new StudySession(await buildQueue({ mode: 'srs', dirs: ['recog'] }), { mode: 'srs' })
    const item = s.current!
    const before = (await db.cards.get(item.card.id))!
    await s.answer(4)
    expect(s.current!.card.id).not.toBe(item.card.id)
    expect(s.canUndo).toBe(true)
    expect(await s.undo()).toBe(true)
    expect(s.current!.card.id).toBe(item.card.id)
    expect(s.done).toBe(0)
    expect(s.counts[4]).toBe(0)
    const after = (await db.cards.get(item.card.id))!
    expect(after.fsrs).toEqual(before.fsrs)
    expect(after.due).toBe(before.due)
    const logs = await db.reviews.toArray()
    expect(logs).toHaveLength(1)
    expect(logs[0].deleted).toBe(true) // tombstoned so sync can't resurrect it
    expect(await s.undo()).toBe(false)
  })
})

describe('card content', () => {
  it('blanks the word and its forms in examples', async () => {
    const e = await word('Haus', { pos: 'noun', grammar: { article: 'das', plural: 'Häuser' } })
    expect(blankWord('Das Haus ist alt.', e)).toBe('_____ ist alt.')
    expect(blankWord('Ich sehe ein Haus.', e)).toBe('Ich sehe ein _____.')
    expect(blankWord('Zwei Häuser.', e)).toBe('Zwei _____.')
    expect(blankWord('Ein Hausboot.', e)).toBeNull()
    const v = await word('arbeiten', { lang: 'de', pos: 'verb' })
    expect(blankWord('Sie arbeitet viel.', v)).toBe('Sie _____ viel.')
  })

  it('checks typed recognition answers against any translation', async () => {
    const e = await word('Haus', { tr: 'house' })
    await addRelation(e.id, 'translation', 'en', 'home')
    await addRelation(e.id, 'translation', 'ro', 'casă')
    const idx = await loadLibIndex()
    expect(checkTyped(idx, e, 'recog', 'home')?.verdict).toBe('exact')
    expect(checkTyped(idx, e, 'recog', 'casa')?.verdict).toBe('close')
    expect(checkTyped(idx, e, 'recog', 'car')?.verdict).toBe('wrong')
    expect(checkTyped(idx, e, 'prod', 'Haus')?.verdict).toBe('exact')
    const bare = await word('Baum')
    expect(checkTyped(await loadLibIndex(), bare, 'recog', 'tree')).toBeNull()
  })

  it('builds multiple choice with linked distractors and handles small libraries', async () => {
    const a = await word('Haus', { tr: 'house', pos: 'noun' })
    let idx = await loadLibIndex()
    expect(choiceOptions(idx, a, 'recog', 'en')).toBeNull() // only one word
    const b = await word('Maus', { tr: 'mouse', pos: 'noun' })
    idx = await loadLibIndex()
    const two = choiceOptions(idx, a, 'prod', 'en')!
    expect(two).toHaveLength(2)
    expect(two.filter((o) => o.correct).map((o) => o.label)).toEqual(['Haus'])

    for (const l of ['Baum', 'Hund', 'Katze', 'Tisch']) await word(l, { tr: l.toLowerCase() + '-en', pos: 'noun' })
    await addRelation(a.id, 'confusable', 'de', 'Hose') // stub: usable for production
    idx = await loadLibIndex()
    for (let i = 0; i < 5; i++) {
      const opts = choiceOptions(idx, a, 'prod', 'en')!
      expect(opts).toHaveLength(4)
      expect(opts.map((o) => o.label)).toContain('Hose')
      expect(new Set(opts.map((o) => o.label)).size).toBe(4)
      const rec = choiceOptions(idx, a, 'recog', 'en')!
      expect(rec.find((o) => o.correct)?.label).toBe('house')
    }
    // A word sharing a translation would also be correct: never offered.
    await addRelation(b.id, 'translation', 'en', 'house')
    idx = await loadLibIndex()
    for (let i = 0; i < 5; i++) expect(choiceOptions(idx, a, 'prod', 'en')!.map((o) => o.label)).not.toContain('Maus')
  })

  it('previews intervals per grade', async () => {
    await word('Haus', { tr: 'house' })
    const [item] = await buildQueue({ mode: 'srs', dirs: ['recog'] })
    const now = new Date()
    const p = await previewDue(item.card.fsrs, now)
    expect(p[1]).toBeLessThan(p[3])
    expect(p[3]).toBeLessThan(p[4])
    expect(formatInterval(p[1] - now.getTime())).toBe('1m')
    expect(formatInterval(30_000)).toBe('<1m')
    expect(formatInterval(3 * 86400000)).toBe('3d')
  })
})
