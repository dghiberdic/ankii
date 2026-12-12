import type { Entry, Lang } from './types'

/** Romanian legacy cedilla letters -> correct comma-below letters. */
export function fixRomanian(s: string): string {
  return s
    .replace(/ş/g, 'ș') // ş -> ș
    .replace(/Ş/g, 'Ș') // Ş -> Ș
    .replace(/ţ/g, 'ț') // ţ -> ț
    .replace(/Ţ/g, 'Ț') // Ţ -> Ț
}

/** Clean user-typed text: NFC, Romanian comma-below, collapse whitespace. */
export function clean(s: string): string {
  return fixRomanian((s ?? '').normalize('NFC')).replace(/\s+/g, ' ').trim()
}

function stripMarks(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').normalize('NFC')
}

/** German transliterations: ä->ae etc. Applied before stripping marks so "Häuser" and "Haeuser" match. */
function germanFold(s: string): string {
  return s
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/Ä/g, 'Ae')
    .replace(/Ö/g, 'Oe')
    .replace(/Ü/g, 'Ue')
    .replace(/ß/g, 'ss')
    .replace(/ẞ/g, 'SS')
}

/**
 * Lookup key for a lemma: lowercase, diacritics folded, punctuation trimmed.
 * German umlauts fold to ae/oe/ue/ss so both spellings collide; Romanian
 * diacritics are dropped. Used for duplicate detection and linking stubs.
 */
export function norm(lemma: string, lang: Lang): string {
  let s = clean(lemma).toLowerCase()
  if (lang === 'de') s = germanFold(s)
  s = stripMarks(s)
  return s
    .replace(/[“”"'’‘`.,;:!?¿¡()[\]{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

const DE_ARTICLES = /^(der|die|das|den|dem|des|ein|eine)\s+/i
const RO_INF = /^(a)\s+(?=\S)/i
const EN_TO = /^(to)\s+(?=\S)/i

/** Strip a leading article / infinitive marker so "das Haus" and "Haus" compare equal for answers. */
export function stripLeading(s: string, lang: Lang): string {
  if (lang === 'de') return s.replace(DE_ARTICLES, '')
  if (lang === 'ro') return s.replace(RO_INF, '')
  if (lang === 'en') return s.replace(EN_TO, '').replace(/^(the|a|an)\s+/i, '')
  return s
}

export type AnswerVerdict = 'exact' | 'close' | 'wrong'

export interface AnswerCheck {
  verdict: AnswerVerdict
  /** Human explanation for "close" (e.g. missing diacritics, wrong article). */
  note?: string
  expected: string
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  const m = a.length
  const n = b.length
  if (!m) return n
  if (!n) return m
  let prev = Array.from({ length: n + 1 }, (_, j) => j)
  for (let i = 1; i <= m; i++) {
    const cur = [i]
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    prev = cur
  }
  return prev[n]
}

/** The form a learner should produce for an entry, e.g. "das Haus" for a German noun. */
export function displayForm(e: Pick<Entry, 'lang' | 'lemma' | 'pos' | 'grammar'>): string {
  if (e.lang === 'de' && e.pos === 'noun' && e.grammar?.article && !DE_ARTICLES.test(e.lemma)) {
    return `${e.grammar.article} ${e.lemma}`
  }
  return e.lemma
}

/**
 * Compare a typed answer against an entry.
 * - exact: matches (case-insensitive except German nouns' capitalisation is not enforced),
 *   including German ae/oe/ue/ss spellings and Romanian cedilla letters.
 * - close: right word but missing diacritics, missing/wrong German article, or one typo.
 * - wrong: anything else.
 */
export function checkAnswer(
  typed: string,
  e: Pick<Entry, 'lang' | 'lemma' | 'pos' | 'grammar' | 'alt'>,
  opts: { requireArticle?: boolean } = {},
): AnswerCheck {
  const expected = displayForm(e)
  const lang = e.lang
  const t = clean(typed)
  if (!t) return { verdict: 'wrong', expected }

  const candidates = [expected, e.lemma, ...(e.alt ?? [])].map(clean).filter(Boolean)

  const lower = (s: string) => s.toLowerCase()
  const folded = (s: string) => (lang === 'de' ? lower(germanFold(s)) : lower(s))

  // German noun with article: if article required, compare full form.
  const isDeNoun = lang === 'de' && e.pos === 'noun' && !!e.grammar?.article
  if (isDeNoun && opts.requireArticle) {
    const want = folded(expected)
    if (folded(t) === want) return { verdict: 'exact', expected }
    const typedArticle = t.match(DE_ARTICLES)?.[1]?.toLowerCase()
    if (folded(stripLeading(t, lang)) === folded(e.lemma)) {
      return {
        verdict: 'close',
        expected,
        note: typedArticle ? `Article is "${e.grammar.article}", not "${typedArticle}".` : `Don't forget the article: ${expected}.`,
      }
    }
  }

  for (const c of candidates) {
    if (folded(t) === folded(c)) return { verdict: 'exact', expected }
    if (folded(stripLeading(t, lang)) === folded(stripLeading(c, lang))) return { verdict: 'exact', expected }
  }

  for (const c of candidates) {
    const a = stripMarks(folded(stripLeading(t, lang)))
    const b = stripMarks(folded(stripLeading(c, lang)))
    if (a === b) return { verdict: 'close', expected, note: 'Check the diacritics.' }
    const d = levenshtein(a, b)
    if (b.length >= 5 && d === 1) return { verdict: 'close', expected, note: 'One letter off.' }
  }
  return { verdict: 'wrong', expected }
}

/** Split a list typed as "a, b; c" into clean items. */
export function splitList(s: string): string[] {
  return (s ?? '')
    .split(/[,;\n]/)
    .map(clean)
    .filter(Boolean)
}

/** Safe file name for an Obsidian note. */
export function fileSafe(s: string): string {
  return clean(s).replace(/[\\/:*?"<>|#^[\]]/g, '-').slice(0, 120) || 'untitled'
}
