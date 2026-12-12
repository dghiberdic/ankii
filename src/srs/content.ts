// What a study card shows and accepts: translations, glosses, example hints,
// multiple-choice options and typed-answer checking. Built on an in-memory
// snapshot of the library so a whole session needs only one database read.
import { db } from '../core/db'
import { checkAnswer, clean, displayForm, norm, stripLeading, type AnswerCheck } from '../core/normalize'
import { LANGS, type CardDir, type Entry, type Lang, type RelationType } from '../core/types'

export interface LinkedWord {
  type: RelationType
  /** Live entry id of the other end, or null for a placeholder (stub) link. */
  entryId: string | null
  lang: Lang
  lemma: string
  outgoing: boolean
}

export interface LibIndex {
  /** Every non-deleted entry. */
  entries: Map<string, Entry>
  /** Links seen from each entry (same rules as repo.relationsOf). */
  links: Map<string, LinkedWord[]>
}

export async function loadLibIndex(): Promise<LibIndex> {
  const entries = new Map<string, Entry>()
  for (const e of await db.entries.toArray()) if (!e.deleted) entries.set(e.id, e)
  const links = new Map<string, LinkedWord[]>()
  const add = (id: string, w: LinkedWord) => {
    const list = links.get(id)
    if (list) list.push(w)
    else links.set(id, [w])
  }
  for (const r of await db.relations.toArray()) {
    if (r.deleted) continue
    const from = entries.get(r.fromId)
    if (!from) continue
    const to = r.toId ? entries.get(r.toId) : undefined
    add(from.id, {
      type: r.type,
      entryId: to?.id ?? null,
      lang: to?.lang ?? r.toLang,
      lemma: to?.lemma ?? r.toLemma,
      outgoing: true,
    })
    if (to) add(to.id, { type: r.type, entryId: from.id, lang: from.lang, lemma: from.lemma, outgoing: false })
  }
  return { entries, links }
}

export function linksOf(idx: LibIndex, entryId: string, type?: RelationType): LinkedWord[] {
  const list = idx.links.get(entryId) ?? []
  const seen = new Set<string>()
  const out: LinkedWord[] = []
  for (const w of list) {
    if (type && w.type !== type) continue
    if (w.type === 'derived' && !w.outgoing) continue
    const key = `${w.type}|${w.lang}|${norm(w.lemma, w.lang)}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(w)
  }
  return out
}

/** Translations of an entry, the learner's native language first, then the other languages. */
export function translationsOf(idx: LibIndex, entry: Entry, nativeLang: Lang): LinkedWord[] {
  const rank = (l: Lang) => (l === nativeLang ? 0 : l === entry.lang ? 9 : 1 + LANGS.indexOf(l))
  return linksOf(idx, entry.id, 'translation').sort((a, b) => rank(a.lang) - rank(b.lang))
}

export function definitionsOf(entry: Entry) {
  return (entry.senses ?? []).filter((s) => clean(s.def))
}

/** A production card needs something to prompt with: a translation or a definition. */
export function canPrompt(idx: LibIndex, entry: Entry): boolean {
  return linksOf(idx, entry.id, 'translation').length > 0 || definitionsOf(entry).length > 0
}

/** Short meaning used as a multiple-choice label for recognition cards. */
export function glossOf(idx: LibIndex, entry: Entry, nativeLang: Lang): { text: string; lang?: Lang } | null {
  const tr = translationsOf(idx, entry, nativeLang)
  if (tr.length) {
    const lang = tr[0].lang
    const same = tr.filter((t) => t.lang === lang).slice(0, 3)
    return { text: same.map((t) => t.lemma).join(', '), lang }
  }
  const def = definitionsOf(entry)[0]
  if (def) {
    const d = clean(def.def)
    return { text: d.length > 90 ? `${d.slice(0, 87)}…` : d, lang: def.defLang }
  }
  return null
}

// ---------------------------------------------------------------------------
// Example sentence with the word blanked out (production hint)

export const BLANK = '_____'

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function formsOf(e: Entry): string[] {
  const raw = [e.lemma, displayForm(e), ...(e.alt ?? [])]
  const g = e.grammar ?? {}
  if (g.plural) raw.push(g.plural)
  if (g.definite) raw.push(g.definite)
  if (g.genitive) raw.push(g.genitive)
  if (g.verbForms) {
    for (const part of g.verbForms.split(/[,;/]/)) {
      const p = part.trim()
      if (!p) continue
      raw.push(p)
      const words = p.split(/\s+/)
      if (words.length > 1) raw.push(words[words.length - 1])
    }
  }
  const out = new Set<string>()
  for (const r of raw) {
    const c = clean(r.replace(/\|/g, ''))
    if (!c) continue
    out.add(c)
    const s = clean(stripLeading(c, e.lang))
    if (s) out.add(s)
  }
  return [...out].sort((a, b) => b.length - a.length)
}

const NOT_LETTER_BEFORE = '(?<![\\p{L}\\p{M}\\p{N}])'
const NOT_LETTER_AFTER = '(?![\\p{L}\\p{M}\\p{N}])'

/** Replace the word (and its known forms) in `text`; null when it does not occur. */
export function blankWord(text: string, e: Entry): string | null {
  for (const f of formsOf(e)) {
    const re = new RegExp(`${NOT_LETTER_BEFORE}${escapeRe(f)}${NOT_LETTER_AFTER}`, 'giu')
    if (re.test(text)) return text.replace(re, BLANK)
  }
  // Inflected forms: match a stem for longer single words ("laufen" -> "läuft" will not match, "lucrez" may).
  const lemma = clean(stripLeading(e.lemma, e.lang))
  if (!/\s/.test(lemma) && lemma.length >= 5) {
    const stem = lemma.slice(0, lemma.length - (lemma.length >= 7 ? 2 : 1))
    const re = new RegExp(`${NOT_LETTER_BEFORE}${escapeRe(stem)}[\\p{L}\\p{M}]*`, 'giu')
    if (re.test(text)) return text.replace(re, BLANK)
  }
  return null
}

/** First example sentence in which the word could be blanked out. */
export function blankedExample(e: Entry): { text: string; tr?: string } | null {
  for (const s of e.senses ?? []) {
    for (const ex of s.examples ?? []) {
      if (!ex.text) continue
      const b = blankWord(ex.text, e)
      if (b && b !== ex.text) return { text: b, tr: ex.tr }
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Typed answers

const RANK = { exact: 2, close: 1, wrong: 0 } as const

/**
 * Check a typed answer. Production: against the word itself. Recognition: against
 * every translation (any one is accepted). Returns null when there is nothing to
 * compare with (recognition card without translations).
 */
export function checkTyped(
  idx: LibIndex,
  entry: Entry,
  dir: CardDir,
  typed: string,
  opts: { requireArticle?: boolean; nativeLang?: Lang } = {},
): AnswerCheck | null {
  if (dir === 'prod') return checkAnswer(typed, entry, { requireArticle: opts.requireArticle })
  const tr = translationsOf(idx, entry, opts.nativeLang ?? 'en')
  if (!tr.length) return null
  let best: AnswerCheck | null = null
  for (const t of tr) {
    const target = (t.entryId && idx.entries.get(t.entryId)) || { lang: t.lang, lemma: t.lemma, grammar: {}, alt: [] }
    const r = checkAnswer(typed, target, { requireArticle: false })
    if (!best || RANK[r.verdict] > RANK[best.verdict]) best = r
    if (r.verdict === 'exact') break
  }
  const expected = tr.map((t) => t.lemma).join(', ')
  return best ? { ...best, expected } : null
}

/** Grade suggested for an answer verdict: exact → Good, close → Hard, wrong → Again. */
export function suggestedGrade(verdict: AnswerCheck['verdict']): 1 | 2 | 3 {
  return verdict === 'exact' ? 3 : verdict === 'close' ? 2 : 1
}

// ---------------------------------------------------------------------------
// Multiple choice

export interface ChoiceOption {
  label: string
  lang?: Lang
  correct: boolean
  entryId?: string | null
}

function shuffleInPlace<T>(a: T[], rand: () => number): T[] {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

const key = (s: string) => norm(s, 'en')

/**
 * Up to 4 options (1 correct + up to 3 distractors). Distractors come first from
 * the entry's confusable / antonym / synonym links, then same language + part of
 * speech, then same language, then anything. Candidates that would also be a
 * correct answer (same label, shared translation) are skipped. Returns null when
 * no distractor can be found or the card has no label to show.
 */
export function choiceOptions(
  idx: LibIndex,
  entry: Entry,
  dir: CardDir,
  nativeLang: Lang,
  rand: () => number = Math.random,
): ChoiceOption[] | null {
  const labelOf = (e: Entry): { text: string; lang?: Lang } | null =>
    dir === 'recog' ? glossOf(idx, e, nativeLang) : { text: displayForm(e), lang: e.lang }

  const correct = labelOf(entry)
  if (!correct) return null

  const myTr = new Set(linksOf(idx, entry.id, 'translation').map((t) => `${t.lang}|${norm(t.lemma, t.lang)}`))
  const shareTranslation = (e: Entry) =>
    linksOf(idx, e.id, 'translation').some((t) => myTr.has(`${t.lang}|${norm(t.lemma, t.lang)}`))

  const used = new Set<string>([key(correct.text)])
  if (dir === 'prod') {
    used.add(key(entry.lemma))
    for (const a of entry.alt ?? []) used.add(key(a))
  }
  const picked: ChoiceOption[] = []

  const tryAdd = (label: { text: string; lang?: Lang } | null, entryId: string | null, e?: Entry) => {
    if (picked.length >= 3 || !label || !label.text) return
    if (entryId === entry.id) return
    const k = key(label.text)
    if (!k || used.has(k)) return
    if (e && shareTranslation(e)) return
    used.add(k)
    picked.push({ label: label.text, lang: label.lang, correct: false, entryId })
  }

  // 1. Linked words, most useful first.
  for (const type of ['confusable', 'antonym', 'synonym'] as RelationType[]) {
    const ws = shuffleInPlace(linksOf(idx, entry.id, type), rand)
    for (const w of ws) {
      const e = w.entryId ? idx.entries.get(w.entryId) : undefined
      if (dir === 'recog') {
        if (e) tryAdd(labelOf(e), e.id, e)
      } else if (w.lang === entry.lang) {
        tryAdd(e ? labelOf(e) : { text: w.lemma, lang: w.lang }, e?.id ?? null, e)
      }
    }
  }

  // 2-4. Library words, from most to least similar.
  const others = shuffleInPlace(
    [...idx.entries.values()].filter((e) => e.id !== entry.id),
    rand,
  )
  const tiers = [
    others.filter((e) => e.lang === entry.lang && !!entry.pos && e.pos === entry.pos),
    others.filter((e) => e.lang === entry.lang),
    others,
  ]
  for (const tier of tiers) for (const e of tier) tryAdd(labelOf(e), e.id, e)

  if (!picked.length) return null
  return shuffleInPlace([{ label: correct.text, lang: correct.lang, correct: true, entryId: entry.id }, ...picked], rand)
}
