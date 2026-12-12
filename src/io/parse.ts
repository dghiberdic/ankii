// Sniff and parse word lists from other tools: ankii backups, Anki text
// exports, CSV/TSV spreadsheets (with or without a header row), Quizlet
// copy-paste exports, "word - translation" lists and one-word-per-line lists.
// Everything here is pure (no database) so it is easy to test.
import Papa from 'papaparse'
import type { DraftEntry } from '../claude/extract'
import { clean } from '../core/normalize'
import { LANGS, POS_LIST, type Grammar, type Lang, type Pos } from '../core/types'
import { isBackup, type Backup } from './backup'

// ---------------------------------------------------------------------------
// Column fields

export type Field =
  | 'ignore'
  | 'word'
  | 'translation'
  | 'translation_en'
  | 'translation_ro'
  | 'translation_de'
  | 'definition'
  | 'example'
  | 'tags'
  | 'pos'
  | 'gender'
  | 'plural'
  | 'lang'
  | 'synonyms'
  | 'antonyms'

export const FIELD_LABELS: Record<Field, string> = {
  ignore: '— ignore —',
  word: 'Word',
  translation: 'Translation',
  translation_en: 'Translation (EN)',
  translation_ro: 'Translation (RO)',
  translation_de: 'Translation (DE)',
  definition: 'Definition',
  example: 'Example',
  tags: 'Tags',
  pos: 'Part of speech',
  gender: 'Gender / article',
  plural: 'Plural',
  lang: 'Language',
  synonyms: 'Synonyms',
  antonyms: 'Antonyms',
}
export const FIELDS = Object.keys(FIELD_LABELS) as Field[]

export type FormatKind = 'empty' | 'backup' | 'anki' | 'table' | 'json' | 'pairs' | 'list'

export interface Detected {
  kind: FormatKind
  /** Human readable description, e.g. "Anki notes (tab-separated, HTML)". */
  label: string
  /** Column separator actually used (null for one-word-per-line lists). */
  delimiter: string | null
  rowSeparator: string
  hasHeader: boolean
  /** Column titles: from the header row, or "Column 1", "Column 2"… */
  headers: string[]
  rows: string[][]
  /** Guessed field for each column. */
  mapping: Field[]
  /** Language guessed from the file (header "German", a language column…). */
  wordLang?: Lang
  transLang?: Lang
  /** Fields contain HTML (Anki). */
  html: boolean
  /** Anki #deck: header (a good default set name). */
  deck?: string
  /** Tags applied to every row (Anki #tags: header). */
  tags: string[]
  backup?: Backup
}

export interface SniffOptions {
  /** Column separator; undefined = auto. Use '\t' for tab. */
  delimiter?: string
  /** Row separator; undefined = auto (newline, or ";" for one-line Quizlet exports). */
  rowSeparator?: string
  /** Force the first row to be (or not be) a header. */
  hasHeader?: boolean
}

export const DELIMITER_NAMES: Record<string, string> = {
  '\t': 'tab',
  ',': 'comma',
  ';': 'semicolon',
  '|': 'pipe',
  ' ': 'space',
  ':': 'colon',
  ': ': 'colon',
  ' - ': '" - "',
  ' – ': '" – "',
  ' — ': '" — "',
  ' = ': '" = "',
}

// ---------------------------------------------------------------------------
// Text helpers

/** Decode file bytes: UTF-8 (with/without BOM), UTF-16 with BOM, else Windows-1250 (covers RO + DE). */
export function decodeBytes(buf: ArrayBuffer | Uint8Array): string {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2))
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2))
  try {
    return stripBom(new TextDecoder('utf-8', { fatal: true }).decode(b))
  } catch {
    try {
      return new TextDecoder('windows-1250').decode(b)
    } catch {
      return new TextDecoder('utf-8').decode(b)
    }
  }
}

function stripBom(s: string): string {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  laquo: '«',
  raquo: '»',
  bdquo: '„',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
}

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m
    }
    return ENTITIES[code.toLowerCase()] ?? m
  })
}

/** Simple HTML → text for Anki fields: <br>/<div>/<p>/<li> become newlines, other tags and [sound:…] go away. */
export function stripHtml(s: string): string {
  if (!s) return ''
  const text = s
    .replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/\[sound:[^\]]*\]/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(div|p|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<(li|div|p|tr|h[1-6])(\s[^>]*)?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
  return decodeEntities(text)
    .split('\n')
    .map((l) => l.replace(/[ \t ]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
}

function stripMarks(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '')
}

function words(s: string): number {
  return s.trim().split(/\s+/).filter(Boolean).length
}

// ---------------------------------------------------------------------------
// Value parsers

const LANG_ALIASES: Record<string, Lang> = {
  en: 'en',
  eng: 'en',
  english: 'en',
  englisch: 'en',
  engleza: 'en',
  anglais: 'en',
  de: 'de',
  ger: 'de',
  deu: 'de',
  german: 'de',
  deutsch: 'de',
  germana: 'de',
  allemand: 'de',
  ro: 'ro',
  rum: 'ro',
  ron: 'ro',
  rom: 'ro',
  romanian: 'ro',
  romana: 'ro',
  rumanisch: 'ro',
  roumain: 'ro',
}

export function parseLang(v: string): Lang | undefined {
  const k = stripMarks(clean(v).toLowerCase()).replace(/[^a-z]/g, '')
  return LANG_ALIASES[k]
}

const POS_ALIASES: Record<string, Pos> = {
  n: 'noun',
  s: 'noun',
  noun: 'noun',
  nomen: 'noun',
  substantiv: 'noun',
  substantive: 'noun',
  subst: 'noun',
  sb: 'noun',
  v: 'verb',
  vb: 'verb',
  verb: 'verb',
  vt: 'verb',
  vi: 'verb',
  adj: 'adjective',
  adjective: 'adjective',
  adjektiv: 'adjective',
  adjectiv: 'adjective',
  adv: 'adverb',
  adverb: 'adverb',
  phrase: 'phrase',
  expression: 'phrase',
  idiom: 'phrase',
  redewendung: 'phrase',
  expresie: 'phrase',
  locutiune: 'phrase',
  prep: 'preposition',
  preposition: 'preposition',
  praposition: 'preposition',
  prepozitie: 'preposition',
  conj: 'conjunction',
  conjunction: 'conjunction',
  konjunktion: 'conjunction',
  conjunctie: 'conjunction',
  pron: 'pronoun',
  pronoun: 'pronoun',
  pronomen: 'pronoun',
  pronume: 'pronoun',
  interj: 'interjection',
  interjection: 'interjection',
  interjektion: 'interjection',
  interjectie: 'interjection',
  other: 'other',
}

export function parsePos(v: string): Pos | undefined {
  const k = stripMarks(clean(v).toLowerCase()).replace(/[^a-z]/g, '')
  if (!k) return undefined
  return POS_ALIASES[k] ?? (POS_LIST as string[]).find((p) => p === k) as Pos | undefined
}

const ARTICLE_GENDER: Record<string, 'm' | 'f' | 'n'> = { der: 'm', die: 'f', das: 'n' }
const GENDER_ARTICLE: Record<'m' | 'f' | 'n', string> = { m: 'der', f: 'die', n: 'das' }
const GENDER_ALIASES: Record<string, 'm' | 'f' | 'n'> = {
  m: 'm',
  masc: 'm',
  masculine: 'm',
  maskulin: 'm',
  masculin: 'm',
  mannlich: 'm',
  f: 'f',
  fem: 'f',
  feminine: 'f',
  feminin: 'f',
  weiblich: 'f',
  n: 'n',
  neut: 'n',
  neuter: 'n',
  neutrum: 'n',
  neutru: 'n',
  sachlich: 'n',
  ambigen: 'n',
}

/** Apply a "gender / article" cell ("der", "m", "feminine", "n."…) to a grammar object. */
export function applyGender(g: Grammar, v: string, lang: Lang): void {
  const k = stripMarks(clean(v).toLowerCase()).replace(/[^a-z]/g, '')
  if (!k) return
  if (ARTICLE_GENDER[k]) {
    g.article = k
    g.gender = ARTICLE_GENDER[k]
    return
  }
  const gender = GENDER_ALIASES[k]
  if (gender) {
    g.gender = gender
    if (lang === 'de' && !g.article) g.article = GENDER_ARTICLE[gender]
  }
}

function umlaut(s: string): string {
  const map: Record<string, string> = { a: 'ä', o: 'ö', u: 'ü', A: 'Ä', O: 'Ö', U: 'Ü', au: 'äu', Au: 'Äu' }
  return s.replace(/(au|Au|a|o|u|A|O|U)([^aouAOU]*)$/, (_m, v: string, rest: string) => (map[v] ?? v) + rest)
}

/** "-e" → Hunde, "¨-er" → Häuser, "-" → same as singular, "die Häuser" → Häuser. */
function pluralFrom(lemma: string, notation: string): string | undefined {
  const n = clean(notation)
  if (!n) return undefined
  if (/^(-|–|—)$/.test(n)) return lemma
  const m = n.match(/^(?:[-–](?:¨|"|:)?|¨|"|(?:¨|"|:)[-–])(\p{L}*)$/u)
  if (m) {
    const uml = /[¨":]/.test(n)
    return (uml ? umlaut(lemma) : lemma) + m[1]
  }
  const full = n.replace(/^die\s+/i, '')
  if (/^\p{L}[\p{L}-]*$/u.test(full)) return full
  return undefined
}

/**
 * German noun notations: "der Hund", "Hund, der", "Hund (der)", "der Hund, -e",
 * "das Haus, ¨-er", "die Katze (-n)". Returns the bare lemma plus article/gender/plural.
 */
export function splitGerman(word: string): { lemma: string; article?: string; gender?: 'm' | 'f' | 'n'; plural?: string } {
  let s = clean(word)
  let article: string | undefined
  let m = s.match(/^(der|die|das)\s+(\S.*)$/i)
  if (m) {
    article = m[1].toLowerCase()
    s = m[2]
  } else {
    m = s.match(/^(.+?)\s*(?:,\s*|\()\s*(der|die|das)\s*\)?$/i)
    if (m) {
      article = m[2].toLowerCase()
      s = m[1]
    }
  }
  if (!article) return { lemma: s }
  let plural: string | undefined
  const pm = s.match(/^(.+?)\s*(?:,\s*(.+)|\(([^)]*)\))$/)
  if (pm) {
    const p = pluralFrom(pm[1], pm[2] ?? pm[3] ?? '')
    if (p !== undefined) {
      s = pm[1]
      plural = p
    }
  }
  return { lemma: s.trim(), article, gender: ARTICLE_GENDER[article], plural }
}

/** Split a list cell ("house, home; dwelling" or "house / home") into items. */
export function splitItems(s: string): string[] {
  return s
    .split(/\s*(?:[,;\n]|\s\/\s)\s*/)
    .map(clean)
    .filter(Boolean)
}

/** Tags: comma/semicolon separated when present, otherwise space separated (Anki). */
export function splitTags(s: string): string[] {
  const t = clean(s)
  if (!t) return []
  const parts = /[,;]/.test(t) ? t.split(/[,;]/) : t.split(/\s+/)
  return parts.map((x) => clean(x).toLowerCase()).filter(Boolean)
}

// ---------------------------------------------------------------------------
// Header guessing

const HEADER_RULES: [RegExp, Field][] = [
  [/^(translations?|tr|meanings?|back) (en|ro|de)$/, 'translation'],
  [/^(word|words|term|terms|front|lemma|expression|vocabulary|vocab|wort|worter|cuvant|cuvinte|question|headword|word phrase|phrase|card front|front side)$/, 'word'],
  [/^(translation|translations|back|meaning|meanings|answer|ubersetzung|traducere|traduceri|hint|gloss|card back|back side)$/, 'translation'],
  [/^(definition|definitions|def|explanation|description|erklarung|definitie|bedeutung)$/, 'definition'],
  [/^(example|examples|sentence|sentences|example sentence|context|usage|fragment|beispiel|beispielsatz|exemplu|propozitie)$/, 'example'],
  [/^(tags|tag|labels|label|category|categories)$/, 'tags'],
  [/^(pos|part of speech|type|word type|word class|wortart|class|parte de vorbire)$/, 'pos'],
  [/^(gender|article|artikel|genus|article gender|gender article|gen)$/, 'gender'],
  [/^(plural|pl|plural form|mehrzahl)$/, 'plural'],
  [/^(lang|language|sprache|limba|word lang|word language)$/, 'lang'],
  [/^(synonyms|synonym|syn|synonyme|sinonime)$/, 'synonyms'],
  [/^(antonyms|antonym|ant|antonyme|antonime)$/, 'antonyms'],
]

function headerKey(h: string): string {
  return stripMarks(clean(stripHtml(h)).toLowerCase())
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/** Guess the field of each header cell. Language-named columns: first → word, others → translation_<lang>. */
export function guessMapping(headers: string[]): { mapping: Field[]; known: number; wordLang?: Lang } {
  const mapping: Field[] = []
  let known = 0
  let wordLang: Lang | undefined
  let hasWord = false
  for (const h of headers) {
    const key = headerKey(h)
    let field: Field = 'ignore'
    const trm = key.match(/^(?:translations?|tr|meanings?|back) (en|ro|de)$/)
    const asLang = key && !/ /.test(key) && key.length > 2 ? LANG_ALIASES[key] : undefined
    if (trm) field = `translation_${trm[1]}` as Field
    else if (asLang) {
      if (!hasWord) {
        field = 'word'
        wordLang = asLang
      } else field = `translation_${asLang}` as Field
    } else {
      for (const [re, f] of HEADER_RULES) {
        if (re.test(key)) {
          field = f
          break
        }
      }
    }
    if (field === 'word') {
      if (hasWord) field = 'ignore'
      hasWord = true
    }
    if (field !== 'ignore') known++
    mapping.push(field)
  }
  return { mapping, known, wordLang }
}

function looksLikeHeader(headers: string[]): boolean {
  const { mapping, known } = guessMapping(headers)
  const core = mapping.some((f) => f === 'word' || f === 'translation' || f === 'definition' || f.startsWith('translation_'))
  return core && known >= Math.ceil(headers.length / 2)
}

function defaultMapping(cols: number, rows: string[][]): Field[] {
  const m: Field[] = []
  for (let i = 0; i < cols; i++) {
    if (i === 0) m.push('word')
    else if (i === 1) m.push('translation')
    else if (i === 2) {
      const sample = rows.slice(0, 30).map((r) => r[2] ?? '').filter(Boolean)
      const avg = sample.length ? sample.reduce((a, s) => a + words(s), 0) / sample.length : 0
      m.push(avg >= 4 ? 'example' : 'ignore')
    } else m.push('ignore')
  }
  return m
}

// ---------------------------------------------------------------------------
// Splitting rows and columns

const SINGLE = ['\t', '|', ';', ',']
const MULTI = [' = ', ' – ', ' — ', ' - ', ': ']
const PRIORITY = ['\t', ' = ', ' – ', ' — ', ' - ', '|', ';', ',', ': ']

function papaRows(text: string, delimiter: string, newline: string): string[][] {
  // Papa only understands real line breaks; custom row separators (Quizlet) are split by hand, without quoting.
  if (newline !== '\n') return splitRows(text, newline).map((l) => l.split(delimiter).map((c) => c.trim()))
  const res = Papa.parse<string[]>(text, { delimiter, newline: '\n', skipEmptyLines: 'greedy', quoteChar: '"' })
  return res.data.map((r) => r.map((c) => (c ?? '').trim()))
}

function splitFirst(line: string, sep: string): string[] {
  const i = line.indexOf(sep)
  if (i < 0) return [line.trim()]
  return [line.slice(0, i).trim(), line.slice(i + sep.length).trim()]
}

function splitRows(text: string, rowSep: string): string[] {
  return text
    .split(rowSep)
    .map((l) => l.trim())
    .filter(Boolean)
}

function rowsFor(text: string, delimiter: string, rowSep: string): string[][] {
  if (delimiter.length === 1 && delimiter !== ':' && delimiter !== ' ') return papaRows(text, delimiter, rowSep)
  return splitRows(text, rowSep).map((l) => (delimiter.length === 1 ? l.split(delimiter).map((c) => c.trim()) : splitFirst(l, delimiter)))
}

interface DelimGuess {
  delimiter: string
  score: number
  consistent: boolean
  cols: number
}

function scoreDelimiter(lines: string[], d: string, rowSep: string): DelimGuess {
  if (MULTI.includes(d)) {
    const hits = lines.filter((l) => {
      const p = splitFirst(l, d)
      return p.length === 2 && p[0] && p[1]
    }).length
    return { delimiter: d, score: hits / lines.length, consistent: true, cols: 2 }
  }
  const sample = lines.slice(0, 60).join(rowSep)
  const rows = papaRows(sample, d, rowSep)
  if (!rows.length) return { delimiter: d, score: 0, consistent: false, cols: 1 }
  const counts = new Map<number, number>()
  for (const r of rows) counts.set(r.length, (counts.get(r.length) ?? 0) + 1)
  let mode = 1
  let modeN = 0
  for (const [c, n] of counts) if (n > modeN || (n === modeN && c > mode)) [mode, modeN] = [c, n]
  const multi = rows.filter((r) => r.length >= 2 && r[0] && r.slice(1).some(Boolean)).length
  return { delimiter: d, score: multi / rows.length, consistent: mode >= 2 && modeN / rows.length >= 0.8, cols: mode }
}

export function detectDelimiter(text: string, rowSep = '\n'): DelimGuess | null {
  const lines = splitRows(text, rowSep).slice(0, 200)
  if (!lines.length) return null
  let best: DelimGuess | null = null
  for (const d of PRIORITY) {
    if (!SINGLE.includes(d) && !MULTI.includes(d)) continue
    const g = scoreDelimiter(lines, d, rowSep)
    // Single-character separators in free text (commas in translations) count only when consistent.
    const eff = SINGLE.includes(d) && d !== '\t' && !g.consistent ? g.score * 0.7 : g.score
    if (eff >= 0.6 && (!best || eff > best.score + 0.05)) best = { ...g, score: eff }
  }
  return best
}

// ---------------------------------------------------------------------------
// Anki headers

const ANKI_SEPARATORS: Record<string, string> = {
  tab: '\t',
  comma: ',',
  semicolon: ';',
  pipe: '|',
  space: ' ',
  colon: ':',
}

interface AnkiHeaders {
  separator?: string
  html?: boolean
  tags: string[]
  columns?: string
  deck?: string
  notetype?: string
  special: Map<number, 'notetype' | 'deck' | 'tags' | 'guid'>
}

const ANKI_KEYS = /^#(separator|html|tags|columns|notetype|deck|notetype column|deck column|tags column|guid column):(.*)$/i

function readAnkiHeaders(lines: string[]): { headers: AnkiHeaders | null; bodyStart: number } {
  const h: AnkiHeaders = { tags: [], special: new Map() }
  let i = 0
  let any = false
  for (; i < lines.length; i++) {
    const line = lines[i]
    if (!line.startsWith('#')) break
    const m = line.match(ANKI_KEYS)
    if (!m) break
    any = true
    const key = m[1].toLowerCase()
    const val = m[2].trim()
    if (key === 'separator') h.separator = ANKI_SEPARATORS[val.toLowerCase()] ?? (m[2].length === 1 ? m[2] : val[0])
    else if (key === 'html') h.html = val.toLowerCase() === 'true'
    else if (key === 'tags') h.tags = splitTags(val)
    else if (key === 'columns') h.columns = m[2]
    else if (key === 'deck') h.deck = val
    else if (key === 'notetype') h.notetype = val
    else {
      const n = parseInt(val, 10)
      if (n > 0) h.special.set(n - 1, key.split(' ')[0] as 'notetype' | 'deck' | 'tags' | 'guid')
    }
  }
  return { headers: any ? h : null, bodyStart: i }
}

// ---------------------------------------------------------------------------
// JSON

function fromJsonArray(arr: unknown[]): { headers: string[]; rows: string[][] } | null {
  const objs = arr.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x))
  if (!objs.length) {
    // Array of strings → a list.
    const strs = arr.filter((x): x is string => typeof x === 'string')
    return strs.length ? { headers: ['word'], rows: strs.map((s) => [s]) } : null
  }
  const flat = objs.map((o) => {
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(o)) {
      if (k === 'translations' && Array.isArray(v) && v.some((t) => t && typeof t === 'object')) {
        for (const t of v as { lang?: string; lemma?: string; word?: string }[]) {
          const l = parseLang(t?.lang ?? '') ?? 'en'
          const key = `translations_${l}`
          const w = t?.lemma ?? t?.word ?? ''
          if (w) out[key] = out[key] ? `${out[key]}; ${w}` : w
        }
      } else if (k === 'grammar' && v && typeof v === 'object') {
        const g = v as Grammar
        if (g.article || g.gender) out['gender'] = g.article || g.gender || ''
        if (g.plural) out['plural'] = g.plural
      } else if (Array.isArray(v)) out[k] = v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join('; ')
      else if (v !== null && v !== undefined && typeof v !== 'object') out[k] = String(v)
    }
    return out
  })
  const headers: string[] = []
  for (const o of flat) for (const k of Object.keys(o)) if (!headers.includes(k)) headers.push(k)
  return { headers, rows: flat.map((o) => headers.map((h) => o[h] ?? '')) }
}

// ---------------------------------------------------------------------------
// Sniffing

function delimName(d: string | null): string {
  if (d === null) return ''
  return DELIMITER_NAMES[d] ?? `"${d}"`
}

export function sniff(input: string, opts: SniffOptions = {}): Detected {
  const text = stripBom(input ?? '').replace(/\r\n?/g, '\n')
  const base: Detected = {
    kind: 'empty',
    label: 'Nothing to import yet',
    delimiter: null,
    rowSeparator: '\n',
    hasHeader: false,
    headers: [],
    rows: [],
    mapping: [],
    html: false,
    tags: [],
  }
  const trimmed = text.trim()
  if (!trimmed) return base

  // JSON: ankii backup or an array of objects (e.g. produced by an AI chat).
  if (trimmed[0] === '{' || trimmed[0] === '[') {
    try {
      const data = JSON.parse(trimmed) as unknown
      if (isBackup(data)) {
        return { ...base, kind: 'backup', label: `ankii backup (${data.entries.length} words)`, backup: data }
      }
      const arr = Array.isArray(data)
        ? data
        : data && typeof data === 'object'
          ? (Object.values(data as Record<string, unknown>).find(Array.isArray) as unknown[] | undefined)
          : undefined
      const t = arr ? fromJsonArray(arr) : null
      if (t) {
        const g = guessMapping(t.headers)
        return {
          ...base,
          kind: 'json',
          label: `JSON list (${t.rows.length} items)`,
          hasHeader: true,
          headers: t.headers,
          rows: t.rows,
          mapping: g.mapping,
          wordLang: g.wordLang,
        }
      }
    } catch {
      /* not JSON: fall through */
    }
  }

  let lines = text.split('\n')
  const { headers: anki, bodyStart } = readAnkiHeaders(lines)
  lines = lines.slice(bodyStart)
  let body = lines.join('\n')

  // Row separator: newline, or a custom one (Quizlet lets you choose e.g. ";").
  let rowSep = opts.rowSeparator || '\n'
  if (!opts.rowSeparator && !anki) {
    const nonEmpty = splitRows(body, '\n')
    if (nonEmpty.length === 1) {
      const segs = splitRows(nonEmpty[0], ';')
      const withPair = segs.filter((s) => /\t| - | – | = |,|: /.test(s)).length
      if (segs.length >= 2 && withPair / segs.length >= 0.8) rowSep = ';'
    }
  }
  if (rowSep !== '\n') body = body.replace(/\n+$/, '')

  let delimiter: string | null = opts.delimiter ?? anki?.separator ?? null
  let consistent = true
  if (delimiter === null) {
    if (anki) delimiter = '\t'
    else {
      const g = detectDelimiter(body, rowSep)
      if (g) {
        delimiter = g.delimiter
        consistent = g.consistent
        // A single line "Hund, Katze, Maus" is a list, not a one-row table.
        if (splitRows(body, rowSep).length === 1 && (delimiter === ',' || delimiter === ';') && !looksLikeHeader(papaRows(body, delimiter, rowSep)[0] ?? [])) {
          const items = splitRows(body, rowSep)[0].split(delimiter).map(clean).filter(Boolean)
          return {
            ...base,
            kind: 'list',
            label: `List of words (${items.length}, separated by ${delimName(delimiter)})`,
            delimiter,
            headers: ['Word'],
            rows: items.map((w) => [w]),
            mapping: ['word'],
          }
        }
      }
    }
  }

  // German noun lists ("der Hund, -e", "Hund, der") use commas for grammar, not columns.
  if (delimiter === ',' && opts.delimiter === undefined && !anki) {
    const lines = splitRows(body, rowSep)
    const grammarish = lines.filter((l) => /,\s*(?:[-–¨"](?:\p{L}*)|(?:der|die|das))\s*$/iu.test(l)).length
    if (grammarish / lines.length >= 0.6) delimiter = null
  }

  if (delimiter === null || delimiter === '') {
    const rows = splitRows(body, rowSep).map((l) => [l])
    return {
      ...base,
      kind: 'list',
      label: `List of words, one per ${rowSep === '\n' ? 'line' : `"${rowSep}"`} (${rows.length})`,
      rowSeparator: rowSep,
      headers: ['Word'],
      rows,
      mapping: ['word'],
    }
  }

  // Pairs that use free-text separators (", " in translations) split at the first separator only.
  const pairMode = MULTI.includes(delimiter) || (!anki && (delimiter === ',' || delimiter === ';') && !consistent)
  let rows = pairMode ? splitRows(body, rowSep).map((l) => splitFirst(l, delimiter as string)) : rowsFor(body, delimiter, rowSep)
  rows = rows.filter((r) => r.some(Boolean))
  const width = rows.reduce((w, r) => Math.max(w, r.length), 0)
  rows = rows.map((r) => (r.length < width ? [...r, ...Array(width - r.length).fill('')] : r))

  const html = anki?.html ?? (anki ? true : false)
  let headers: string[]
  let mapping: Field[]
  let hasHeader = false
  let wordLang: Lang | undefined

  if (anki) {
    const special = anki.special
    const colNames = anki.columns ? anki.columns.split(delimiter).map((c) => c.trim()) : null
    headers = Array.from({ length: width }, (_, i) => colNames?.[i] || (special.get(i) ? `${special.get(i)}` : `Column ${i + 1}`))
    const g = colNames ? guessMapping(colNames) : null
    const guessed = g?.mapping
    wordLang = g?.wordLang
    const order = (['word', 'translation'] as Field[]).filter((f) => !guessed?.includes(f))
    mapping = []
    for (let i = 0; i < width; i++) {
      const sp = special.get(i)
      if (sp === 'tags') mapping.push('tags')
      else if (sp) mapping.push('ignore')
      else if (guessed?.[i] && guessed[i] !== 'ignore') mapping.push(guessed[i])
      else mapping.push(order.shift() ?? 'ignore')
    }
    if (opts.hasHeader) {
      hasHeader = true
      headers = rows[0] ?? headers
      rows = rows.slice(1)
    }
  } else {
    const first = rows[0] ?? []
    hasHeader = opts.hasHeader ?? (rows.length > 1 && looksLikeHeader(first))
    if (hasHeader) {
      headers = first.map((h, i) => h || `Column ${i + 1}`)
      rows = rows.slice(1)
      const g = guessMapping(headers)
      mapping = g.mapping
      wordLang = g.wordLang
      if (!mapping.includes('word')) {
        const i = mapping.indexOf('ignore')
        if (i >= 0) mapping[i] = 'word'
      }
    } else {
      headers = Array.from({ length: width }, (_, i) => `Column ${i + 1}`)
      mapping = defaultMapping(width, rows)
    }
  }

  // A language column fixes the word language; guess the translation language from translation_xx columns.
  const kind: FormatKind = anki ? 'anki' : hasHeader || width >= 3 ? 'table' : width === 2 ? 'pairs' : 'list'
  const rowWord = rowSep === '\n' ? '' : `, rows separated by "${rowSep}"`
  const label = anki
    ? `Anki notes (${delimName(delimiter)}-separated${html ? ', HTML' : ''}${anki.deck ? `, deck “${anki.deck}”` : ''})`
    : kind === 'table'
      ? `Table, ${delimName(delimiter)}-separated, ${width} columns${hasHeader ? ' with a header row' : ''}${rowWord}`
      : kind === 'pairs'
        ? `Word ${delimName(delimiter).replace(/"/g, '')} translation pairs${rowWord}`
        : `List of words${rowWord}`

  return {
    ...base,
    kind,
    label,
    delimiter,
    rowSeparator: rowSep,
    hasHeader,
    headers,
    rows,
    mapping,
    wordLang,
    html,
    deck: anki?.deck,
    tags: anki?.tags ?? [],
  }
}

// ---------------------------------------------------------------------------
// Rows → drafts

export interface DraftOptions {
  mapping?: Field[]
  /** Language of the word column (unless a "language" column says otherwise). */
  wordLang: Lang
  /** Language of the "translation" column. */
  transLang: Lang
}

/** Translations cell: short items become translations; a long phrase is really a definition. */
function parseTranslationCell(value: string): { items: string[]; definition?: string } {
  const lines = value.split('\n').map(clean).filter(Boolean)
  if (!lines.length) return { items: [] }
  const first = lines[0]
  const rest = lines.slice(1).join('\n')
  const items = splitItems(first)
  if (!items.length || items.some((x) => words(x) > 5)) {
    return { items: [], definition: lines.join('\n') }
  }
  return { items, definition: rest || undefined }
}

function langLemma(lemma: string, lang: Lang): string {
  return lang === 'de' ? splitGerman(lemma).lemma : lemma
}

/** Turn detected rows into draft entries using a column mapping and default languages. */
export function toDrafts(d: Detected, opts: DraftOptions): DraftEntry[] {
  const mapping = opts.mapping ?? d.mapping
  const out: DraftEntry[] = []
  for (const row of d.rows) {
    const cell = (i: number) => {
      const v = row[i] ?? ''
      return (d.html ? stripHtml(v) : v.replace(/\r/g, '')).trim()
    }
    let lang = opts.wordLang
    let lemmaRaw = ''
    const grammar: Grammar = {}
    let pos: Pos | undefined
    const trCells: { lang: Lang; value: string }[] = []
    const defs: string[] = []
    const examples: string[] = []
    const tags: string[] = [...d.tags]
    const synonyms: string[] = []
    const antonyms: string[] = []
    let genderCell = ''

    mapping.forEach((field, i) => {
      const value = cell(i)
      if (!value || field === 'ignore') return
      switch (field) {
        case 'word':
          lemmaRaw = value.split('\n')[0]
          break
        case 'translation':
          trCells.push({ lang: opts.transLang, value })
          break
        case 'translation_en':
        case 'translation_ro':
        case 'translation_de':
          trCells.push({ lang: field.slice(-2) as Lang, value })
          break
        case 'definition':
          defs.push(value)
          break
        case 'example':
          examples.push(value)
          break
        case 'tags':
          tags.push(...splitTags(value))
          break
        case 'pos':
          pos = parsePos(value) ?? pos
          break
        case 'gender':
          genderCell = value
          break
        case 'plural':
          grammar.plural = clean(value)
          break
        case 'lang':
          lang = parseLang(value) ?? lang
          break
        case 'synonyms':
          synonyms.push(...splitItems(value))
          break
        case 'antonyms':
          antonyms.push(...splitItems(value))
          break
      }
    })

    let lemma = clean(lemmaRaw)
    if (!lemma) continue
    if (genderCell) applyGender(grammar, genderCell, lang)
    if (lang === 'de') {
      const g = splitGerman(lemma)
      if (g.article) {
        lemma = g.lemma
        grammar.article = grammar.article || g.article
        grammar.gender = grammar.gender || g.gender
        if (g.plural && !grammar.plural) grammar.plural = g.plural
      }
    }
    if (!pos && (grammar.article || grammar.gender || grammar.plural)) pos = 'noun'
    if (!pos && lang === 'en' && /^to\s+\S/i.test(lemma)) pos = 'verb'
    if (!pos && lang === 'ro' && /^a\s+\S/.test(lemma)) pos = 'verb'

    const translations: { lang: Lang; lemma: string }[] = []
    for (const tc of trCells) {
      const { items, definition } = parseTranslationCell(tc.value)
      if (definition) defs.push(definition)
      for (const it of items) {
        if (tc.lang === lang) {
          // Same language: it's a synonym-ish gloss, keep it as a definition.
          defs.push(it)
          continue
        }
        const l = langLemma(it, tc.lang)
        if (l && !translations.some((t) => t.lang === tc.lang && t.lemma.toLowerCase() === l.toLowerCase())) {
          translations.push({ lang: tc.lang, lemma: l })
        }
      }
    }

    const draft: DraftEntry = { lang, lemma, translations, raw: row.filter(Boolean).join(' | ') }
    if (pos) draft.pos = pos
    if (Object.keys(grammar).length) draft.grammar = grammar
    if (defs.length) draft.definition = [...new Set(defs.map((x) => x.trim()))].join('\n')
    if (examples.length) draft.example = examples[0]
    const uniqTags = [...new Set(tags)]
    if (uniqTags.length) draft.tags = uniqTags
    if (synonyms.length) draft.synonyms = synonyms
    if (antonyms.length) draft.antonyms = antonyms
    out.push(draft)
  }
  return out
}

/** Convenience: sniff + convert in one go. */
export function parseText(text: string, opts: DraftOptions & SniffOptions): { detected: Detected; drafts: DraftEntry[] } {
  const detected = sniff(text, opts)
  return { detected, drafts: toDrafts(detected, { ...opts, wordLang: opts.wordLang ?? detected.wordLang, mapping: opts.mapping }) }
}

/**
 * Language of the word column when no header says so, from unmistakable cues:
 * German articles ("der Hund", "Tisch, der") and umlauts/ß, Romanian diacritics.
 * Needs a clear majority of the rows that show any cue; otherwise undefined.
 */
function guessWordLang(d: Detected): Lang | undefined {
  const col = Math.max(0, d.mapping.indexOf('word'))
  const votes: Record<string, number> = {}
  for (const row of d.rows.slice(0, 200)) {
    const v = stripHtml(row[col] ?? '')
    const l = /[ăâîșțşţ]/i.test(v)
      ? 'ro'
      : /[äöüß]/i.test(v) || /^(der|die|das)\s+\p{Lu}/u.test(v) || /^\p{Lu}\p{L}*,\s*(der|die|das)\b/u.test(v)
        ? 'de'
        : null
    if (l) votes[l] = (votes[l] ?? 0) + 1
  }
  const [best, n] = Object.entries(votes).sort((a, b) => b[1] - a[1])[0] ?? []
  const total = Object.values(votes).reduce((a, b) => a + b, 0)
  return best && n! * 3 >= total * 2 ? (best as Lang) : undefined
}

/** Default languages for a detection, given the user's native language. */
export function defaultLangs(d: Detected, nativeLang: Lang): { wordLang: Lang; transLang: Lang } {
  const fallbackWord = LANGS.find((l) => l !== nativeLang) ?? 'de'
  const wordLang = d.wordLang ?? guessWordLang(d) ?? fallbackWord
  const trCols = d.mapping.filter((f) => f.startsWith('translation_')).map((f) => f.slice(-2) as Lang)
  const transLang = trCols.find((l) => l !== wordLang) ?? (nativeLang !== wordLang ? nativeLang : LANGS.find((l) => l !== wordLang)!)
  return { wordLang, transLang }
}

/** Prompt for any AI chat (no API key needed): asks for TSV that this parser reads directly. */
export function conversionPrompt(wordLang: Lang, transLang: Lang): string {
  const names: Record<Lang, string> = { en: 'English', ro: 'Romanian', de: 'German' }
  return `Convert the word list below into a tab-separated table for my vocabulary app.

Rules:
- First line is exactly this header (tab-separated): lang	word	article	plural	pos	translation_en	translation_ro	translation_de	definition	example	tags
- One row per word. lang is en, ro or de (most words are ${names[wordLang]}).
- word: the dictionary form without article (German nouns: put der/die/das in "article", plural in "plural"). Use correct Romanian diacritics ș ț ă â î.
- pos: noun, verb, adjective, adverb, phrase, preposition, conjunction, pronoun or interjection.
- translations: separate several with "; ". Fill at least the ${names[transLang]} column. Leave unknown cells empty; do not invent.
- example: one short example sentence if the source has one.
- Output only the table inside one code block, nothing else.

Word list:
`
}
