// Turn pasted word lists / CSV / exports / messy notes into draft entries.
import { z } from 'zod'
import { clean } from '../core/normalize'
import { getSettings } from '../core/settings'
import { LANGS, LANG_NAMES, POS_LIST, type Grammar, type Lang, type Pos } from '../core/types'
import { callStructured, ClaudeError, claudeConfig, type ClaudeConfig } from './client'

export interface DraftEntry {
  lang: Lang
  lemma: string
  pos?: Pos
  grammar?: Grammar
  definition?: string
  translations: { lang: Lang; lemma: string }[]
  synonyms?: string[]
  antonyms?: string[]
  example?: string
  tags?: string[]
  /** The original line/record this came from. */
  raw?: string
  /** True when Claude was unsure (shown highlighted in the import preview). */
  needsReview?: boolean
}

export interface ExtractOptions {
  defaultLang?: Lang
  signal?: AbortSignal
  /** Called after each chunk: (chunks done, total chunks). */
  onProgress?: (done: number, total: number) => void
  /** Lines per request (default 120). */
  chunkSize?: number
  config?: ClaudeConfig
}

const LangEnum = z.enum(LANGS as [Lang, ...Lang[]])

export const ExtractSchema = z.object({
  entries: z.array(
    z.object({
      lang: LangEnum,
      lemma: z.string(),
      pos: z.enum(['', ...POS_LIST] as [string, ...string[]]),
      gender: z.enum(['m', 'f', 'n', '']),
      article: z.string().describe('German nouns: der/die/das, else ""'),
      plural: z.string(),
      verbForms: z.string(),
      definition: z.string().describe('only if the source gives one (or a translation in the same line can serve as a gloss); else ""'),
      translations: z.array(z.object({ lang: LangEnum, lemma: z.string() })),
      synonyms: z.array(z.string()),
      antonyms: z.array(z.string()),
      example: z.string(),
      tags: z.array(z.string()),
      raw: z.string().describe('the exact source line/record this entry came from'),
      needsReview: z.boolean(),
    }),
  ),
})
type RawDraft = z.infer<typeof ExtractSchema>['entries'][number]

const EXTRACT_SYSTEM = `You convert vocabulary material into structured word entries for a personal English / Romanian / German vocabulary app.
Input can be anything: CSV/TSV, Anki / Quizlet / Duolingo / Kindle exports, textbook vocabulary lists, "word - translation" lines, or messy notes.

Rules:
- One entry per vocabulary item (word or fixed phrase). Skip headers, page numbers, chapter titles, scheduling data and other noise.
- lang: the language of the item being learned; translations: the given equivalents in the other languages (detect each language; do not invent translations that are not in the source).
- Keep the learner's own wording for definitions/examples; don't add information that isn't in the source except obvious grammar (part of speech, German article/gender).
- German: nouns capitalised, the article goes into "article" (der/die/das) and "gender" (m/f/n) — not into the lemma. Plurals given like "das Haus, -¨er" → plural "Häuser".
- Romanian: always use comma-below ș ț (never ş ţ). Gender m, f or n (neuter) when known.
- Verbs: drop the infinitive marker ("to" / "a") from the lemma unless the source list consistently uses it.
- raw: copy the source line(s) the entry came from.
- needsReview: true when you had to guess (language unclear, ambiguous split between word and translation, OCR garbage, unsure part of speech or gender).
- tags: only tags present in the source (e.g. Anki tags, chapter names given as tags); else [].`

// ---------------------------------------------------------------------------
// Chunking

const HEADER_WORDS = /\b(front|back|word|words|term|terms|definition|definitions|translation|translations|meaning|lemma|english|german|romanian|deutsch|englisch|română|romana|tags?|notes?|example|plural|gender)\b/i

/** A first line that looks like a column header ("Front,Back,Tags"). */
export function detectHeader(lines: string[]): string | null {
  const first = lines.find((l) => l.trim())
  if (!first) return null
  const delim = /[\t;,|]/.test(first)
  if (!delim) return null
  const cells = first.split(/[\t;,|]/).map((c) => c.trim().replace(/^"|"$/g, ''))
  if (cells.length < 2 || cells.some((c) => c.length > 30)) return null
  return cells.filter((c) => HEADER_WORDS.test(c)).length >= Math.min(2, cells.length) ? first : null
}

/**
 * Split input into chunks of ~`size` non-empty lines. A header line is removed
 * from the data and returned separately so every chunk can repeat it.
 * Lines starting with Anki's "#" directives (#separator:tab) are kept as context too.
 */
export function chunkLines(text: string, size = 120): { header: string | null; chunks: string[] } {
  const all = (text ?? '').replace(/\r\n?/g, '\n').split('\n')
  const header = detectHeader(all)
  const directives = all.filter((l) => /^#\w+:/.test(l.trim()))
  let headerSkipped = false
  const data = all.filter((l) => {
    if (!l.trim() || /^#\w+:/.test(l.trim())) return false
    if (header && !headerSkipped && l === header) {
      headerSkipped = true
      return false
    }
    return true
  })
  const chunks: string[] = []
  for (let i = 0; i < data.length; i += size) chunks.push(data.slice(i, i + size).join('\n'))
  const ctx = [...directives, ...(header ? [header] : [])].join('\n')
  return { header: ctx || null, chunks }
}

// ---------------------------------------------------------------------------
// Normalisation

const DE_ARTICLES: Record<string, 'm' | 'f' | 'n'> = { der: 'm', die: 'f', das: 'n' }

function capFirst(s: string): string {
  return s ? s[0].toLocaleUpperCase('de') + s.slice(1) : s
}

/** Clean one raw draft: Romanian ș/ț, German article into grammar, capitalisation. */
export function normalizeDraft(r: RawDraft, defaultLang?: Lang): DraftEntry | null {
  const lang: Lang = r.lang ?? defaultLang ?? 'en'
  let lemma = clean(r.lemma)
  if (!lemma) return null
  const pos = (POS_LIST as string[]).includes(r.pos) ? (r.pos as Pos) : undefined
  const grammar: Grammar = {}
  if (r.gender && lang !== 'en') grammar.gender = r.gender
  let article = clean(r.article).toLowerCase()
  if (lang === 'de') {
    const m = lemma.match(/^(der|die|das)\s+(.+)$/i)
    if (m) {
      article = article || m[1].toLowerCase()
      lemma = m[2]
    }
    if (DE_ARTICLES[article]) {
      grammar.article = article
      grammar.gender = grammar.gender || DE_ARTICLES[article]
      lemma = capFirst(lemma)
    } else if (pos === 'noun') {
      lemma = capFirst(lemma)
    }
  }
  const plural = clean(r.plural)
  if (plural) grammar.plural = plural
  const vf = clean(r.verbForms)
  if (vf) grammar.verbForms = vf
  const translations = r.translations
    .map((t) => ({ lang: t.lang, lemma: clean(t.lemma) }))
    .filter((t) => t.lemma && !(t.lang === lang && t.lemma.toLowerCase() === lemma.toLowerCase()))
  const list = (xs: string[]) => [...new Set(xs.map(clean).filter(Boolean))]
  const d: DraftEntry = { lang, lemma, translations }
  if (pos) d.pos = pos
  if (Object.keys(grammar).length) d.grammar = grammar
  const def = clean(r.definition)
  if (def) d.definition = def
  const syn = list(r.synonyms)
  if (syn.length) d.synonyms = syn
  const ant = list(r.antonyms)
  if (ant.length) d.antonyms = ant
  const ex = clean(r.example)
  if (ex) d.example = ex
  const tags = list(r.tags).map((t) => t.toLowerCase())
  if (tags.length) d.tags = tags
  if (r.raw?.trim()) d.raw = r.raw.trim()
  if (r.needsReview) d.needsReview = true
  return d
}

const INF_MARKER: Partial<Record<Lang, RegExp>> = { en: /^to\s+(?=\S)/i, ro: /^a\s+(?=\S)/i }

/**
 * Verbs: drop "to " / "a " unless the user's list uses the marker consistently
 * (at least 80% of that language's verbs, and at least 3 of them).
 */
export function harmonizeInfinitives(drafts: DraftEntry[]): DraftEntry[] {
  const out = drafts.map((d) => ({ ...d }))
  for (const lang of ['en', 'ro'] as Lang[]) {
    const re = INF_MARKER[lang]!
    const verbs = out.filter((d) => d.lang === lang && (d.pos === 'verb' || re.test(d.lemma)))
    if (!verbs.length) continue
    const withMarker = verbs.filter((d) => re.test(d.raw ?? d.lemma) || re.test(d.lemma)).length
    const consistent = verbs.length >= 3 && withMarker / verbs.length >= 0.8
    if (consistent) continue
    for (const d of verbs) {
      if (re.test(d.lemma)) {
        d.lemma = d.lemma.replace(re, '')
        d.pos = d.pos ?? 'verb'
      }
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Extraction

function extractPrompt(chunk: string, header: string | null, defaultLang: Lang | undefined, nativeLang: Lang, part: string): string {
  return [
    defaultLang ? `Most items are probably ${LANG_NAMES[defaultLang]} (${defaultLang}) unless the text clearly says otherwise.` : '',
    `The learner's main language is ${LANG_NAMES[nativeLang]}: if a line pairs a word with a ${LANG_NAMES[nativeLang]} equivalent, the other side is usually the item being learned.`,
    header ? `Header / format lines of the source (context only, not entries):\n${header}` : '',
    `Source ${part}:\n<source>\n${chunk}\n</source>`,
  ]
    .filter(Boolean)
    .join('\n\n')
}

async function extractChunk(
  cfg: ClaudeConfig,
  chunk: string,
  header: string | null,
  o: ExtractOptions,
  nativeLang: Lang,
  part: string,
  depth = 0,
): Promise<RawDraft[]> {
  try {
    const res = await callStructured(ExtractSchema, {
      system: [{ text: EXTRACT_SYSTEM, cache: true }],
      user: extractPrompt(chunk, header, o.defaultLang, nativeLang, part),
      maxTokens: 32000,
      signal: o.signal,
      config: cfg,
    })
    return res.entries
  } catch (e) {
    // Too much output for one answer: split the chunk and try the halves.
    const lines = chunk.split('\n')
    if (e instanceof ClaudeError && e.kind === 'truncated' && lines.length > 10 && depth < 3) {
      const mid = Math.ceil(lines.length / 2)
      const a = await extractChunk(cfg, lines.slice(0, mid).join('\n'), header, o, nativeLang, part, depth + 1)
      const b = await extractChunk(cfg, lines.slice(mid).join('\n'), header, o, nativeLang, part, depth + 1)
      return [...a, ...b]
    }
    throw e
  }
}

/** Turn arbitrary pasted text / CSV / exported word lists into draft entries using Claude. */
export async function extractEntries(text: string, opts: ExtractOptions = {}): Promise<DraftEntry[]> {
  const { header, chunks } = chunkLines(text, opts.chunkSize ?? 120)
  if (!chunks.length) return []
  const cfg = opts.config ?? (await claudeConfig())
  const nativeLang = (await getSettings()).nativeLang
  const raws: RawDraft[] = []
  opts.onProgress?.(0, chunks.length)
  for (let i = 0; i < chunks.length; i++) {
    const part = chunks.length > 1 ? `part ${i + 1} of ${chunks.length}` : 'text'
    raws.push(...(await extractChunk(cfg, chunks[i], header, opts, nativeLang, part)))
    opts.onProgress?.(i + 1, chunks.length)
  }
  const drafts = raws.map((r) => normalizeDraft(r, opts.defaultLang)).filter((d): d is DraftEntry => !!d)
  return harmonizeInfinitives(drafts)
}
