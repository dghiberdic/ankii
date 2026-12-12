// Builds the text context Claude sees about the user's library: a compact
// lexicon (cached system block), per-word detail blocks, and detection of which
// library words a chat message is about.
import { displayForm, stripLeading } from '../core/normalize'
import type { RelationView } from '../core/repo'
import { LANG_NAMES, type Entry, type Lang, type Pos, type Relation } from '../core/types'

const POS_ABBR: Record<Pos, string> = {
  noun: 'n.',
  verb: 'v.',
  adjective: 'adj.',
  adverb: 'adv.',
  phrase: 'phr.',
  preposition: 'prep.',
  conjunction: 'conj.',
  pronoun: 'pron.',
  interjection: 'interj.',
  other: '',
}
const GENDER: Record<string, string> = { m: 'm', f: 'f', n: 'n' }

function short(s: string, n: number): string {
  const t = (s ?? '').replace(/\s+/g, ' ').trim()
  return t.length <= n ? t : t.slice(0, n - 1).trimEnd() + '…'
}

// ---------------------------------------------------------------------------
// Lexicon ("My collection")

export interface LexTranslation {
  lang: Lang
  lemma: string
}

/** One compact line, e.g. `de das Haus (n., n) — house; ro casă`. */
export function lexiconLine(e: Entry, translations: LexTranslation[] = []): string {
  const tags: string[] = []
  if (e.pos && POS_ABBR[e.pos]) tags.push(POS_ABBR[e.pos])
  if (e.lang !== 'en' && e.grammar?.gender && GENDER[e.grammar.gender] && !(e.lang === 'de' && e.grammar.article)) {
    tags.push(GENDER[e.grammar.gender])
  }
  let line = `${e.lang} ${displayForm(e)}${tags.length ? ` (${tags.join(', ')})` : ''}`
  const def = e.senses?.[0]?.def
  const seen = new Set<string>()
  const tr = translations
    .filter((t) => t.lang !== e.lang)
    .filter((t) => {
      const k = `${t.lang}:${t.lemma.toLowerCase()}`
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
    .slice(0, 4)
  const right: string[] = []
  if (def) right.push(short(def, 60))
  if (tr.length) right.push(tr.map((t) => `${t.lang} ${t.lemma}`).join(', '))
  if (right.length) line += ` — ${right.join('; ')}`
  return short(line, 140)
}

/** Translations per entry id, from relations seen from both ends. */
export function translationIndex(entries: Entry[], relations: Relation[]): Map<string, LexTranslation[]> {
  const byId = new Map(entries.map((e) => [e.id, e]))
  const out = new Map<string, LexTranslation[]>()
  const push = (id: string, t: LexTranslation) => {
    if (!byId.has(id)) return
    const list = out.get(id) ?? []
    list.push(t)
    out.set(id, list)
  }
  for (const r of relations) {
    if (r.deleted || r.type !== 'translation') continue
    const from = byId.get(r.fromId)
    if (!from) continue
    const to = r.toId ? byId.get(r.toId) : undefined
    push(from.id, { lang: to?.lang ?? r.toLang, lemma: to?.lemma ?? r.toLemma })
    if (to) push(to.id, { lang: from.lang, lemma: from.lemma })
  }
  return out
}

export interface LexiconResult {
  text: string
  included: number
  total: number
}

/**
 * The cached "My collection" block: oldest first (stable order), at most
 * `maxWords` lines — when the library is bigger, the oldest words are dropped.
 */
export function buildLexicon(entries: Entry[], relations: Relation[], opts: { maxWords?: number; maxChars?: number } = {}): LexiconResult {
  const maxWords = opts.maxWords ?? 3000
  const maxChars = opts.maxChars ?? 180_000
  const live = entries.filter((e) => !e.deleted)
  const sorted = [...live].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  let kept = sorted.slice(Math.max(0, sorted.length - maxWords))
  const idx = translationIndex(live, relations)
  let lines = kept.map((e) => lexiconLine(e, idx.get(e.id)))
  let size = lines.reduce((n, l) => n + l.length + 1, 0)
  while (lines.length && size > maxChars) {
    size -= lines[0].length + 1
    lines = lines.slice(1)
    kept = kept.slice(1)
  }
  const total = live.length
  const head =
    `# My collection\n` +
    `These are the words in my library, one per line: language, word, (part of speech, gender) — meaning; translations.\n` +
    (kept.length < total ? `It has ${total} words; only the newest ${kept.length} are listed.\n` : `It has ${total} words.\n`) +
    `When a word I ask about relates to one of these (translation, cognate, shared root, synonym, easily confused), point it out.`
  return { text: `${head}\n\n${lines.join('\n') || '(empty so far)'}`, included: kept.length, total }
}

// ---------------------------------------------------------------------------
// Per-word detail block

export function grammarSummary(e: Entry): string {
  const g = e.grammar ?? {}
  const parts: string[] = []
  if (e.pos) parts.push(e.pos)
  if (g.gender) parts.push({ m: 'masculine', f: 'feminine', n: 'neuter' }[g.gender] ?? g.gender)
  if (g.plural) parts.push(`plural ${g.plural}`)
  if (g.genitive) parts.push(`genitive ${g.genitive}`)
  if (g.definite) parts.push(`definite ${g.definite}`)
  if (g.verbForms) parts.push(`forms: ${g.verbForms}`)
  if (g.separable) parts.push('separable')
  if (g.governs) parts.push(`governs ${g.governs}`)
  if (g.note) parts.push(g.note)
  return parts.join(', ')
}

/** Full details of one library word plus its connected words, attached to a user message. */
export function wordContext(e: Entry, rels: RelationView[] = []): string {
  const lines: string[] = [`<word_in_my_collection lang="${e.lang}">`, `Word: ${displayForm(e)} (${LANG_NAMES[e.lang]})`]
  const gram = grammarSummary(e)
  if (gram) lines.push(`Grammar: ${gram}`)
  if (e.ipa) lines.push(`IPA: /${e.ipa.replace(/^\/|\/$/g, '')}/`)
  if (e.alt?.length) lines.push(`Also spelled: ${e.alt.join(', ')}`)
  if (e.senses?.length) {
    lines.push('My meanings:')
    e.senses.forEach((s, i) => {
      lines.push(`${i + 1}. ${short(s.def, 300)}`)
      for (const ex of s.examples.slice(0, 2)) lines.push(`   e.g. ${short(ex.text, 200)}${ex.tr ? ` — ${short(ex.tr, 200)}` : ''}`)
    })
  }
  if (e.etymology) lines.push(`Word history in my notes: ${short(e.etymology, 600)}`)
  if (e.notes) lines.push(`My notes: ${short(e.notes, 800)}`)
  if (e.tags?.length) lines.push(`Tags: ${e.tags.join(', ')}`)
  if (rels.length) {
    const groups = new Map<string, string[]>()
    for (const r of rels) {
      const label = r.label === 'derivatives' ? 'derivatives' : r.type === 'derived' ? 'derived from' : r.type
      groups.set(label, [...(groups.get(label) ?? []), `${r.other.lang} ${r.other.lemma}${r.other.entryId ? '' : ' (not in my library yet)'}`])
    }
    lines.push('Connected words:')
    for (const [label, list] of groups) lines.push(`- ${label}: ${list.join(', ')}`)
  }
  lines.push('</word_in_my_collection>')
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Mention detection

/** Lowercase, diacritics stripped, German umlauts as plain vowels (ä -> a), ß -> ss. */
export function foldText(s: string): string {
  return (s ?? '')
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .normalize('NFC')
}

/** Same but umlauts transliterated (ä -> ae), so "Maedchen" matches "Mädchen". */
function foldTranslit(s: string): string {
  return foldText(s.toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue'))
}

function tokens(s: string): string[] {
  return foldText(s).match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) ?? []
}

/** Forms of an entry to look for in text: lemma without article / "a" / "to", plus alternatives. */
export function entryForms(e: Pick<Entry, 'lang' | 'lemma' | 'alt'>): string[] {
  const out = new Set<string>()
  for (const raw of [e.lemma, ...(e.alt ?? [])]) {
    const base = stripLeading(raw.trim(), e.lang).trim()
    for (const f of [foldText(base), foldTranslit(base)]) {
      const t = tokens(f).join(' ')
      if (t) out.add(t)
    }
  }
  return [...out]
}

const STOP = new Set(['the', 'and', 'for', 'you', 'are', 'not', 'but', 'was', 'can', 'what', 'how', 'why', 'who', 'die', 'der', 'das', 'und', 'ist', 'ein', 'eine', 'cum', 'este', 'sau', 'mai', 'ce', 'pe', 'la', 'din', 'word', 'mean', 'means', 'define'])

/**
 * Library words mentioned in a message (diacritic/umlaut-insensitive, ignoring
 * German articles and Romanian "a" / English "to"). Longest matches first.
 */
export function detectMentions(text: string, entries: Entry[], opts: { max?: number; exclude?: string[] } = {}): Entry[] {
  const max = opts.max ?? 3
  const hay = ` ${tokens(text).join(' ')} `
  if (hay.trim() === '') return []
  const hits: { e: Entry; len: number; at: number }[] = []
  for (const e of entries) {
    if (e.deleted || opts.exclude?.includes(e.id)) continue
    let best: { len: number; at: number } | null = null
    for (const f of entryForms(e)) {
      if (f.length < 3 || STOP.has(f)) continue
      const at = hay.indexOf(` ${f} `)
      if (at >= 0 && (!best || f.length > best.len)) best = { len: f.length, at }
    }
    if (best) hits.push({ e, ...best })
  }
  hits.sort((a, b) => b.len - a.len || a.at - b.at)
  // Drop matches that are contained in a longer phrase match ("Haus" inside "nach Hause gehen").
  const chosen: typeof hits = []
  for (const h of hits) {
    if (chosen.some((c) => h.at >= c.at && h.at + h.len <= c.at + c.len && c.e.lang === h.e.lang)) continue
    chosen.push(h)
    if (chosen.length >= max) break
  }
  return chosen.map((h) => h.e)
}

export interface QueryWord {
  word: string
  lang?: Lang
}

const LANG_WORDS: [RegExp, Lang][] = [
  [/\b(german|deutsch|germană)\b/i, 'de'],
  [/\b(romanian|rumänisch|română|romana)\b/i, 'ro'],
  [/\b(english|englisch|engleză)\b/i, 'en'],
]

const QUERY_PATTERNS: RegExp[] = [
  /\bwhat\s+(?:does|do|is)\s+(?:the\s+)?(?:(?:german|romanian|english)\s+)?(?:word\s+)?(.+?)\s+mean\b/i,
  /\bwhat(?:'s| is)\s+the\s+(?:meaning|etymology|origin|history|plural|gender|article)\s+of\s+(?:the\s+)?(?:word\s+)?(.+?)(?=\s*(?:[?!.,;:]|$|\s+in\s+\p{L}+\s*[?!.]?$))/iu,
  /\b(?:define|definition\s+of|meaning\s+of|etymology\s+of|origin\s+of|(?:word\s+)?history\s+of|translate|pronounce|pronunciation\s+of|examples?\s+(?:of|for|with)|synonyms?\s+(?:of|for)|antonyms?\s+(?:of|for)|mnemonic\s+for|conjugate|decline)\s+(?:the\s+)?(?:(?:german|romanian|english)\s+)?(?:word\s+|verb\s+|noun\s+)?(.+?)(?=\s*(?:[?!.,;:]|$|\s+(?:in|into|to|from|and|please)\s))/iu,
  /\bwas\s+(?:bedeutet|heißt|heisst)\s+(.+?)(?=\s*(?:[?!.,;:]|$))/iu,
  /\bce\s+(?:înseamnă|inseamna|înseamna|insemna)\s+(.+?)(?=\s*(?:[?!.,;:]|$))/iu,
]

/** Captures containing these are sentences about something else, not a word to look up. */
const NOT_A_WORD = new Set(['this', 'that', 'these', 'those', 'it', 'them', 'my', 'your', 'our', 'difference', 'between', 'sentence', 'following', 'all', 'some', 'words', 'phrase'])

function cleanQuery(s: string): string {
  return s
    .replace(/^["“„«‚'‘`*_]+|["”“»'’`*_]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Guess the language of a single word from its letters (null when it could be any). */
export function guessLang(word: string): Lang | undefined {
  if (/[ăâîșțşţ]/i.test(word)) return 'ro'
  if (/[äöüß]/i.test(word) || /^(der|die|das)\s+\p{Lu}/u.test(word)) return 'de'
  return undefined
}

/**
 * The word a message explicitly asks about: "define X", "what does X mean",
 * "history of X", a quoted word after such a phrase, "was bedeutet X", "ce înseamnă X".
 */
export function explicitQueryWord(text: string): QueryWord | null {
  const t = (text ?? '').trim()
  for (const re of QUERY_PATTERNS) {
    const m = t.match(re)
    if (!m) continue
    let w = m[1]
    const quoted = w.match(/["“„«‚'‘`]([^"”“»'’`]{1,40})["”“»'’`]/)
    if (quoted) w = quoted[1]
    w = cleanQuery(w)
    const words = w.split(' ')
    if (!w || words.length > 4 || w.length > 40) continue
    if (!quoted && words.some((x) => NOT_A_WORD.has(x.toLowerCase()))) continue
    let lang: Lang | undefined
    for (const [re2, l] of LANG_WORDS) if (re2.test(t)) lang = l
    return { word: w, lang: guessLang(w) ?? lang }
  }
  return null
}

/** Find a library entry for a query word (diacritic/umlaut/article-insensitive). */
export function findInLibrary(q: QueryWord, entries: Entry[]): Entry | undefined {
  const forms = new Set(entryForms({ lang: q.lang ?? 'en', lemma: q.word, alt: [] }))
  for (const lang of q.lang ? [q.lang] : (['de', 'ro', 'en'] as Lang[])) {
    for (const f of entryForms({ lang, lemma: q.word, alt: [] })) forms.add(f)
  }
  const candidates = entries.filter((e) => !e.deleted && (!q.lang || e.lang === q.lang))
  return candidates.find((e) => entryForms(e).some((f) => forms.has(f)))
}

// ---------------------------------------------------------------------------
// Related words for enrichment

function lev(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    prev = cur
  }
  return prev[b.length]
}

/**
 * Library words worth showing Claude when enriching `lemma`: look-alikes in any
 * language (cognates, confusables), words already linked to it, and words whose
 * meanings mention it. Returns compact lexicon lines.
 */
export function relatedLibraryLines(
  target: { lang: Lang; lemma: string; id?: string },
  entries: Entry[],
  relations: Relation[],
  max = 40,
): string[] {
  const live = entries.filter((e) => !e.deleted && e.id !== target.id)
  const idx = translationIndex(entries, relations)
  const t = foldText(stripLeading(target.lemma, target.lang))
  const scored: { e: Entry; score: number }[] = []
  const linked = new Set<string>()
  for (const r of relations) {
    if (r.deleted) continue
    if (target.id && r.fromId === target.id && r.toId) linked.add(r.toId)
    if (target.id && r.toId === target.id) linked.add(r.fromId)
    if (!target.id && r.toLang === target.lang && foldText(r.toLemma) === foldText(target.lemma)) linked.add(r.fromId)
  }
  for (const e of live) {
    const f = foldText(stripLeading(e.lemma, e.lang))
    let score = 0
    if (linked.has(e.id)) score += 10
    if (t.length >= 4 && f.length >= 4) {
      if (f.slice(0, 4) === t.slice(0, 4)) score += 3
      const d = lev(f, t)
      if (d <= Math.max(1, Math.floor(Math.min(f.length, t.length) / 4))) score += 4
      if (f.includes(t) || t.includes(f)) score += 2
    }
    if (t.length >= 3 && e.senses.some((s) => tokens(s.def).includes(t))) score += 3
    if (score > 0) scored.push({ e, score })
  }
  scored.sort((a, b) => b.score - a.score || a.e.lemma.localeCompare(b.e.lemma))
  return scored.slice(0, max).map(({ e }) => lexiconLine(e, idx.get(e.id)))
}
