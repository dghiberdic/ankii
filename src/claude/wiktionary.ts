// Grounding for Claude from English Wiktionary (CC BY-SA). Two cheap requests:
// the REST definition endpoint (definitions + examples per language code) and
// the MediaWiki parse API for the Etymology section of the right language.
// Everything here fails soft: any problem returns null.
import type { Lang } from '../core/types'

const WIKT_LANG_NAME: Record<Lang, string> = { en: 'English', ro: 'Romanian', de: 'German' }
const TIMEOUT_MS = 5000
const MAX_DEFS_CHARS = 2600
const MAX_ETY_CHARS = 1400

// ---------------------------------------------------------------------------
// Text helpers

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—' }

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
      return Number.isFinite(n) ? String.fromCodePoint(n) : m
    }
    return ENTITIES[code.toLowerCase()] ?? m
  })
}

/** Strip HTML tags (dropping <style>/<script> and reference markers), decode entities, collapse whitespace. */
export function stripHtml(html: string): string {
  return decodeEntities(
    (html ?? '')
      .replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/<sup[^>]*class="[^"]*reference[^"]*"[^>]*>[\s\S]*?<\/sup>/gi, '')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/\s+/g, ' ')
    .trim()
}

function cap(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1).replace(/\s+\S*$/, '') + '…'
}

// ---------------------------------------------------------------------------
// REST definitions

interface RestDefinition {
  definition?: string
  examples?: string[]
  parsedExamples?: { example?: string; translation?: string }[]
}
interface RestUsage {
  partOfSpeech?: string
  language?: string
  definitions?: RestDefinition[]
}

/**
 * Compact the REST `page/definition` JSON for one language: part of speech
 * headings, numbered definitions, at most one example each.
 */
export function parseRestDefinitions(json: unknown, lang: Lang): string | null {
  if (!json || typeof json !== 'object') return null
  const sections = (json as Record<string, RestUsage[]>)[lang]
  if (!Array.isArray(sections) || !sections.length) return null
  const out: string[] = []
  for (const u of sections) {
    const defs = (u.definitions ?? [])
      .map((d) => ({ def: stripHtml(d.definition ?? ''), d }))
      .filter((x) => x.def)
    if (!defs.length) continue
    out.push(`${u.partOfSpeech ?? 'Usage'}:`)
    defs.slice(0, 6).forEach(({ def, d }, i) => {
      out.push(`${i + 1}. ${cap(def, 300)}`)
      const pe = d.parsedExamples?.find((x) => x.example)
      const ex = pe?.example ? stripHtml(pe.example) : d.examples?.[0] ? stripHtml(d.examples[0]) : ''
      if (ex) {
        const tr = pe?.translation ? ` — ${stripHtml(pe.translation)}` : ''
        out.push(`   e.g. ${cap(ex + tr, 220)}`)
      }
    })
  }
  if (!out.length) return null
  return cap(out.join('\n'), MAX_DEFS_CHARS)
}

// ---------------------------------------------------------------------------
// Wikitext etymology

const LANG_CODES: Record<string, string> = {
  en: 'English',
  de: 'German',
  ro: 'Romanian',
  enm: 'Middle English',
  ang: 'Old English',
  gmh: 'Middle High German',
  goh: 'Old High German',
  gml: 'Middle Low German',
  osx: 'Old Saxon',
  nds: 'Low German',
  dum: 'Middle Dutch',
  nl: 'Dutch',
  non: 'Old Norse',
  got: 'Gothic',
  'gem-pro': 'Proto-Germanic',
  'gmw-pro': 'Proto-West Germanic',
  'ine-pro': 'Proto-Indo-European',
  la: 'Latin',
  'la-lat': 'Late Latin',
  'la-vul': 'Vulgar Latin',
  'la-med': 'Medieval Latin',
  'la-new': 'New Latin',
  ML: 'Medieval Latin',
  LL: 'Late Latin',
  VL: 'Vulgar Latin',
  grc: 'Ancient Greek',
  el: 'Greek',
  fr: 'French',
  frm: 'Middle French',
  fro: 'Old French',
  xno: 'Anglo-Norman',
  it: 'Italian',
  es: 'Spanish',
  pt: 'Portuguese',
  'roa-oro': 'Old Romanian',
  'sla-pro': 'Proto-Slavic',
  cu: 'Old Church Slavonic',
  orv: 'Old East Slavic',
  bg: 'Bulgarian',
  sr: 'Serbian',
  sh: 'Serbo-Croatian',
  ru: 'Russian',
  uk: 'Ukrainian',
  pl: 'Polish',
  cs: 'Czech',
  hu: 'Hungarian',
  tr: 'Turkish',
  ota: 'Ottoman Turkish',
  'trk-ota': 'Ottoman Turkish',
  sq: 'Albanian',
  ar: 'Arabic',
  fa: 'Persian',
  yi: 'Yiddish',
  he: 'Hebrew',
}

function langName(code: string): string {
  return LANG_CODES[code] ?? code
}

const DERIV = new Set(['inh', 'inh+', 'der', 'der+', 'bor', 'bor+', 'lbor', 'slbor', 'uder', 'ubor', 'calque', 'cal', 'clq', 'sl', 'semantic loan', 'psm', 'lw'])
const MENTION = new Set(['m', 'l', 'mention', 'link', 'll', 'm+', 'l-self'])
const COGNATE = new Set(['cog', 'cognate', 'noncog', 'nc', 'ncog'])
const AFFIX = new Set(['af', 'affix', 'compound', 'com', 'suffix', 'suf', 'prefix', 'pre', 'confix', 'con', 'blend'])
const UNKNOWN = new Set(['unk', 'unknown', 'unc', 'uncertain'])

function renderTemplate(body: string): string {
  const raw = body.split('|').map((s) => s.trim())
  const name = (raw[0] ?? '').toLowerCase()
  const pos = raw.slice(1).filter((a) => !/^[\w-]+=/.test(a))
  const named = Object.fromEntries(
    raw
      .slice(1)
      .filter((a) => /^[\w-]+=/.test(a))
      .map((a) => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]),
  ) as Record<string, string>
  const gloss = (g?: string) => (g ? ` (“${g}”)` : '')
  if (DERIV.has(name)) {
    // {{inh|de|gmh|hūs||house}} -> Middle High German hūs (“house”)
    const src = pos[1]
    const word = pos[2] || named.alt || ''
    return [src ? langName(src) : '', word].filter(Boolean).join(' ') + gloss(pos[4] || named.t || named.gloss)
  }
  if (COGNATE.has(name)) {
    const word = pos[1] || named.alt || ''
    return [pos[0] ? langName(pos[0]) : '', word].filter(Boolean).join(' ') + gloss(pos[3] || named.t)
  }
  if (MENTION.has(name)) return (pos[2] || pos[1] || '') + gloss(pos[3] || named.t || named.gloss)
  if (AFFIX.has(name)) return pos.slice(1).filter(Boolean).join(' + ')
  if (UNKNOWN.has(name)) return 'of uncertain origin'
  if (name === 'root' || name === 'etyl' || name.startsWith('etydate') || name === 'rfe' || name === 'top2' || name === 'nb...') return ''
  if (name === 'gloss' || name === 'gl') return `(“${pos[0] ?? ''}”)`
  if (name === 'q' || name === 'qualifier' || name === 'i') return `(${pos.join(', ')})`
  if (name === 'w' || name === 'pedia') return pos[1] || pos[0] || ''
  if (name === 'lang') return pos[1] || ''
  return ''
}

/** Turn a small piece of wikitext into plain text (templates rendered roughly, links unwrapped). */
export function cleanWikitext(s: string): string {
  let out = (s ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<ref[^>]*\/>/gi, '')
    .replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, '')
  // Innermost templates first.
  for (let i = 0; i < 6 && /\{\{[^{}]*\}\}/.test(out); i++) {
    out = out.replace(/\{\{([^{}]*)\}\}/g, (_m, body: string) => renderTemplate(body))
  }
  out = out
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1')
    .replace(/\[https?:\/\/\S+\s([^\]]+)\]/g, '$1')
    .replace(/'''?/g, '')
    .replace(/<[^>]+>/g, '')
  return decodeEntities(out)
    .split('\n')
    .map((l) => l.replace(/^[*#:]+\s*/, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .replace(/\(\s*\)/g, '')
    .replace(/ +([,.;])/g, '$1')
    .trim()
}

/** Pull the Etymology section(s) of the given language out of a page's wikitext. */
export function extractEtymology(wikitext: string, lang: Lang): string | null {
  if (!wikitext) return null
  const name = WIKT_LANG_NAME[lang]
  const lines = wikitext.replace(/\r\n?/g, '\n').split('\n')
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    if (new RegExp(`^==\\s*${name}\\s*==\\s*$`).test(lines[i])) {
      start = i + 1
      break
    }
  }
  if (start < 0) return null
  let end = lines.length
  for (let i = start; i < lines.length; i++) {
    if (/^==[^=].*[^=]==\s*$/.test(lines[i])) {
      end = i
      break
    }
  }
  const section = lines.slice(start, end)
  const parts: string[] = []
  for (let i = 0; i < section.length; i++) {
    const h = section[i].match(/^(={3,})\s*(Etymology(?:\s+\d+)?)\s*\1\s*$/)
    if (!h) continue
    const body: string[] = []
    for (let j = i + 1; j < section.length && !/^=+[^=].*=+\s*$/.test(section[j]); j++) body.push(section[j])
    const text = cleanWikitext(body.join('\n'))
    if (text) parts.push(parts.length || /\d/.test(h[2]) ? `${h[2]}: ${text}` : text)
  }
  if (!parts.length) return null
  return cap(parts.join('\n'), MAX_ETY_CHARS)
}

// ---------------------------------------------------------------------------
// Fetching

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

/** Page title Wiktionary uses: no leading article / infinitive marker, spaces as underscores. */
export function wiktionaryTitle(lemma: string, lang: Lang): string {
  let t = lemma.trim()
  if (lang === 'de') t = t.replace(/^(der|die|das)\s+/i, '')
  if (lang === 'ro') t = t.replace(/^a\s+(?=\S)/i, '')
  if (lang === 'en') t = t.replace(/^to\s+(?=\S)/i, '')
  return t.replace(/\s+/g, '_')
}

async function getJson(url: string, signal: AbortSignal, fetchImpl: FetchLike): Promise<unknown | null> {
  try {
    if (signal.aborted) return null
    const res = await fetchImpl(url, { signal, headers: { Accept: 'application/json' } })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

export interface WiktionaryResult {
  title: string
  definitions: string | null
  etymology: string | null
}

/**
 * Fetch and compact Wiktionary data for a word. 5 s overall timeout; returns
 * null when nothing useful came back (offline, missing page, timeout...).
 */
export async function fetchWiktionary(
  lang: Lang,
  lemma: string,
  opts: { signal?: AbortSignal; fetchImpl?: FetchLike; timeoutMs?: number } = {},
): Promise<WiktionaryResult | null> {
  const fetchImpl: FetchLike = opts.fetchImpl ?? ((u, i) => fetch(u, i))
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? TIMEOUT_MS)
  const onAbort = () => ctl.abort()
  opts.signal?.addEventListener('abort', onAbort)
  try {
    const base = wiktionaryTitle(lemma, lang)
    if (!base) return null
    const titles = [base]
    const flipped = base[0] === base[0].toUpperCase() ? base[0].toLowerCase() + base.slice(1) : base[0].toUpperCase() + base.slice(1)
    if (flipped !== base) titles.push(flipped)
    for (const title of titles) {
      if (ctl.signal.aborted) return null
      const enc = encodeURIComponent(title)
      const [defJson, parseJson] = await Promise.all([
        getJson(`https://en.wiktionary.org/api/rest_v1/page/definition/${enc}`, ctl.signal, fetchImpl),
        getJson(
          `https://en.wiktionary.org/w/api.php?action=parse&page=${enc}&prop=wikitext&format=json&formatversion=2&origin=*`,
          ctl.signal,
          fetchImpl,
        ),
      ])
      const definitions = parseRestDefinitions(defJson, lang)
      const wt = (parseJson as { parse?: { wikitext?: string | { '*': string } } } | null)?.parse?.wikitext
      const wikitext = typeof wt === 'string' ? wt : wt?.['*'] ?? ''
      const etymology = extractEtymology(wikitext, lang)
      if (definitions || etymology) return { title, definitions, etymology }
    }
    return null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
  }
}

/** Render a result as the grounding block given to Claude. */
export function groundingText(r: WiktionaryResult | null): string | null {
  if (!r) return null
  const parts: string[] = []
  if (r.definitions) parts.push(`Definitions:\n${r.definitions}`)
  parts.push(r.etymology ? `Etymology:\n${r.etymology}` : 'Etymology: (no etymology section on Wiktionary)')
  return parts.join('\n\n')
}
