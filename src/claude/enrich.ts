// Structured dictionary entry from Claude, grounded in Wiktionary when available.
import { z } from 'zod'
import { db } from '../core/db'
import { clean, fixRomanian } from '../core/normalize'
import { findEntry, listEntries } from '../core/repo'
import { getSettings } from '../core/settings'
import { LANGS, LANG_NAMES, POS_LIST, type Example, type Grammar, type Lang, type Pos, type RelationType } from '../core/types'
import { callStructured, type ClaudeConfig } from './client'
import { relatedLibraryLines } from './context'
import { fetchWiktionary, groundingText } from './wiktionary'

export interface EnrichResult {
  pos?: Pos
  grammar?: Grammar
  ipa?: string
  senses: { def: string; defLang: Lang; examples: Example[] }[]
  etymology?: string
  /** Accepted alternative spellings. */
  alt?: string[]
  relations: { type: RelationType; lang: Lang; lemma: string; note?: string }[]
  /** Short markdown note (usage, register, mnemonics). */
  notes?: string
}

export interface EnrichInput {
  lang: Lang
  lemma: string
  pos?: Pos
  /** Free text hint from the user, e.g. "the financial sense". */
  hint?: string
}

const REL_TYPES = ['translation', 'synonym', 'antonym', 'cognate', 'confusable', 'related', 'derived'] as const

/** Every field required (empty string / false / [] = unknown) so constrained decoding stays simple. */
export const EnrichSchema = z.object({
  pos: z.enum(POS_LIST as [Pos, ...Pos[]]),
  ipa: z.string().describe('IPA without slashes, "" if unsure'),
  grammar: z.object({
    gender: z.enum(['m', 'f', 'n', '']),
    article: z.string().describe('German nouns: der/die/das; otherwise ""'),
    plural: z.string(),
    genitive: z.string().describe('German nouns: genitive singular, e.g. "des Hauses"'),
    definite: z.string().describe('Romanian nouns: definite singular form, e.g. "casa"'),
    verbForms: z.string().describe('German "ging, ist gegangen"; Romanian "lucrez, lucrat"; English irregular "went, gone"'),
    separable: z.boolean().describe('German separable verb'),
    governs: z.string().describe('case / preposition it takes, e.g. "warten auf + Akk."'),
    note: z.string().describe('irregularities, register, US/UK variant; "" if nothing notable'),
  }),
  senses: z
    .array(
      z.object({
        def: z.string(),
        examples: z.array(z.object({ text: z.string(), tr: z.string() })),
      }),
    )
    .describe('1-3 senses, most common first, each with 1-2 examples'),
  etymology: z.string().describe('"" when not supported by the Wiktionary extract or well established'),
  etymologySource: z.enum(['wiktionary', 'established', 'uncertain', 'none']),
  alt: z.array(z.string()).describe('accepted alternative spellings / variants'),
  relations: z.array(
    z.object({
      type: z.enum(REL_TYPES),
      lang: z.enum(LANGS as [Lang, ...Lang[]]),
      lemma: z.string(),
      note: z.string(),
    }),
  ),
  notes: z.string().describe('short markdown usage note or mnemonic; "" if nothing useful'),
})
export type EnrichRaw = z.infer<typeof EnrichSchema>

const ENRICH_SYSTEM = `You write precise learner's-dictionary entries for a personal vocabulary app. The learner studies English, Romanian and German.

Rules:
- Definitions: short and precise, most common sense first, 1-3 senses, each with 1-2 natural example sentences in the word's language plus a translation into the definition language.
- Grammar: German nouns: article (der/die/das), gender, plural, genitive singular. German verbs: verbForms as "Präteritum, Perfekt" (e.g. "ging, ist gegangen"), separable, and governed case/preposition if any. Romanian nouns: gender (m, f or n — neuter exists), plural, definite singular form. Romanian verbs: verbForms as "present 1sg, past participle" (e.g. "lucrez, lucrat"). English: irregular forms only. Leave fields "" when they don't apply.
- Romanian spelling uses comma-below ș ț (never cedilla ş ţ). German nouns are capitalised.
- Etymology: only state what the Wiktionary extract supports (etymologySource "wiktionary") or what is well established in standard etymological dictionaries ("established"). If it is unclear or disputed, say so briefly ("uncertain"). Never invent intermediate forms or dates. If you are not sure, return "" with "none". Romanian etymologies are frequently disputed — be conservative.
- Relations: translations into each of the other two languages (1-3 each, most common first); a few synonyms and antonyms in the same language; cognates in the other two languages only when genuinely related; "confusable" words learners mix up (false friends, look-alikes, near-homophones). Use lemma forms (German nouns without article, verbs without "to"/"a"). When a fitting word is already in the learner's library, use exactly that spelling.
- notes: one or two short lines on usage, register or a memorable hint — or "".`

function cleanList(xs: string[], lang?: Lang): string[] {
  const out = new Set<string>()
  for (const x of xs) {
    const c = clean(lang === 'ro' ? fixRomanian(x) : x)
    if (c) out.add(c)
  }
  return [...out]
}

const DE_ARTICLE: Record<string, string> = { m: 'der', f: 'die', n: 'das' }
const DE_GENDER: Record<string, 'm' | 'f' | 'n'> = { der: 'm', die: 'f', das: 'n' }

/** Turn Claude's raw structured answer into an EnrichResult that fits applyEnrichment. */
export function toEnrichResult(raw: EnrichRaw, input: EnrichInput, defLang: Lang, grounded: boolean): EnrichResult {
  const ro = (s: string) => (input.lang === 'ro' ? fixRomanian(s) : s)
  const g = raw.grammar
  const pos = input.pos ?? raw.pos
  const grammar: Grammar = {}
  const put = (k: keyof Grammar, v: string) => {
    const c = clean(ro(v ?? ''))
    if (c) (grammar as Record<string, unknown>)[k] = c
  }
  if (g.gender && input.lang !== 'en' && (pos === 'noun' || !pos)) grammar.gender = g.gender
  put('plural', g.plural)
  put('genitive', g.genitive)
  put('definite', g.definite)
  put('verbForms', g.verbForms)
  put('governs', g.governs)
  put('note', g.note)
  if (input.lang === 'de' && pos === 'noun') {
    const art = clean(g.article).toLowerCase()
    if (DE_GENDER[art]) {
      grammar.article = art
      grammar.gender = grammar.gender || DE_GENDER[art]
    } else if (grammar.gender && DE_ARTICLE[grammar.gender]) {
      grammar.article = DE_ARTICLE[grammar.gender]
    }
  }
  if (input.lang === 'de' && pos === 'verb' && g.separable) grammar.separable = true

  const senses = raw.senses
    .filter((s) => s.def.trim())
    .slice(0, 3)
    .map((s) => ({
      def: clean(s.def),
      defLang,
      examples: s.examples
        .filter((x) => x.text.trim())
        .slice(0, 2)
        .map((x) => {
          const ex: Example = { text: clean(ro(x.text)) }
          const tr = clean(defLang === 'ro' ? fixRomanian(x.tr) : x.tr)
          if (tr && tr !== ex.text) ex.tr = tr
          return ex
        }),
    }))

  let etymology: string | undefined
  const ety = raw.etymology.trim()
  if (ety && raw.etymologySource !== 'none') {
    etymology = ety
    if (raw.etymologySource === 'uncertain' && !/uncertain|unclear|disputed|unknown/i.test(ety)) etymology = `Uncertain: ${ety}`
    if (raw.etymologySource === 'wiktionary' && grounded) etymology += '\n\n_Based on Wiktionary._'
  }

  const selfKey = `${input.lang}:${clean(input.lemma).toLowerCase()}`
  const seen = new Set<string>()
  const perLangTr: Record<string, number> = {}
  const relations: EnrichResult['relations'] = []
  for (const r of raw.relations) {
    const lemma = clean(r.lang === 'ro' ? fixRomanian(r.lemma) : r.lemma)
    if (!lemma) continue
    if (r.type === 'translation') {
      if (r.lang === input.lang) continue
      perLangTr[r.lang] = (perLangTr[r.lang] ?? 0) + 1
      if (perLangTr[r.lang] > 3) continue
    }
    if ((r.type === 'synonym' || r.type === 'antonym') && r.lang !== input.lang) continue
    if (r.type === 'cognate' && r.lang === input.lang) continue
    const key = `${r.type}:${r.lang}:${lemma.toLowerCase()}`
    if (seen.has(key) || `${r.lang}:${lemma.toLowerCase()}` === selfKey) continue
    seen.add(key)
    relations.push({ type: r.type, lang: r.lang, lemma, ...(r.note.trim() ? { note: clean(r.note) } : {}) })
  }

  const ipa = clean(raw.ipa).replace(/^[/[]|[/\]]$/g, '')
  const alt = cleanList(raw.alt, input.lang).filter((a) => a.toLowerCase() !== clean(input.lemma).toLowerCase())
  const notes = raw.notes.trim()
  return {
    pos,
    grammar: Object.keys(grammar).length ? grammar : undefined,
    ipa: ipa || undefined,
    senses,
    etymology,
    alt: alt.length ? alt : undefined,
    relations,
    notes: notes || undefined,
  }
}

/** Build the user message (exported for tests). */
export function enrichPrompt(input: EnrichInput, defLang: Lang, grounding: string | null, libraryLines: string[]): string {
  const others = LANGS.filter((l) => l !== input.lang).map((l) => LANG_NAMES[l])
  const defRule =
    defLang === input.lang
      ? defLang === 'en'
        ? `Write the definitions in English (the word's own language and the learner's main language). Example translations are not needed: leave "tr" as "".`
        : `Write the definitions in ${LANG_NAMES[defLang]} (the word's own language and the learner's main language), each followed by a short English gloss in parentheses. Translate the examples into English.`
      : `Write the definitions and example translations in ${LANG_NAMES[defLang]} (the learner's main language).`
  const parts = [
    `Word: ${input.lemma}`,
    `Language: ${LANG_NAMES[input.lang]} (${input.lang})`,
    input.pos ? `Part of speech (given by the learner): ${input.pos}` : '',
    input.hint ? `Learner's hint: ${input.hint}` : '',
    defRule,
    `Translations: into ${others.join(' and ')}.`,
    grounding
      ? `<wiktionary_extract>\n${grounding}\n</wiktionary_extract>`
      : 'No Wiktionary extract is available for this word: be extra careful with the etymology (prefer "" / "none" over guessing).',
    libraryLines.length
      ? `<my_related_library_words>\n${libraryLines.join('\n')}\n</my_related_library_words>\nLink to these where they really are translations, synonyms, cognates or confusables.`
      : '',
  ]
  return parts.filter(Boolean).join('\n\n')
}

/** Ask Claude for a structured dictionary entry, grounded in Wiktionary when available. */
export async function enrichEntry(
  input: EnrichInput,
  opts: { signal?: AbortSignal; config?: ClaudeConfig; skipWiktionary?: boolean } = {},
): Promise<EnrichResult> {
  const settings = await getSettings()
  const defLang = settings.nativeLang
  const [wikt, entries, relations, self] = await Promise.all([
    opts.skipWiktionary ? Promise.resolve(null) : fetchWiktionary(input.lang, input.lemma, { signal: opts.signal }),
    listEntries(),
    db.relations.toArray(),
    findEntry(input.lang, input.lemma),
  ])
  const grounding = groundingText(wikt)
  const lines = relatedLibraryLines({ lang: input.lang, lemma: input.lemma, id: self?.id }, entries, relations)
  const raw = await callStructured(EnrichSchema, {
    system: [{ text: ENRICH_SYSTEM, cache: true }],
    user: enrichPrompt(input, defLang, grounding, lines),
    maxTokens: 12000,
    signal: opts.signal,
    config: opts.config,
  })
  return toEnrichResult(raw, input, defLang, !!wikt?.etymology)
}
