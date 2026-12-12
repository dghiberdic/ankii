// Write draft entries (from the parsers or from Claude) into the library.
import type { DraftEntry } from '../claude/extract'
import { db } from '../core/db'
import { clean, norm } from '../core/normalize'
import { addRelation, addToSet, findEntry, newSense, saveEntry, saveSet, type EntryInput } from '../core/repo'
import type { Entry, Grammar, Lang, RelationType, Sense, Source } from '../core/types'

export interface ImportOptions {
  /** Add every imported (and every matched existing) word to this set. */
  setId?: string
  /** Create a new set with this name (used when setId is not given). */
  newSetName?: string
  /** What to do when the word (same language + normalised lemma) already exists. */
  onExisting: 'skip' | 'merge'
  /** Source recorded on new senses/links: 'import' (default) or 'llm' when Claude interpreted the text. */
  src?: Source
  onProgress?: (done: number, total: number) => void
  signal?: AbortSignal
}

export interface ImportSummary {
  created: number
  merged: number
  skipped: number
  /** New links (translations, synonyms, antonyms) created. */
  links: number
  /** Ids of every created/merged/matched word, in import order. */
  entryIds: string[]
  setId?: string
  errors: string[]
}

/** Duplicate key: language + normalised lemma (same rule as findEntry). */
export const draftKey = (lang: Lang, lemma: string) => `${lang}|${norm(lemma, lang)}`

/** Map of duplicate key → entry id for every live word in the library. */
export async function existingIndex(): Promise<Map<string, string>> {
  const byKey = new Map<string, string>()
  await db.entries.each((e) => {
    if (!e.deleted) byKey.set(`${e.lang}|${e.norm}`, e.id)
  })
  return byKey
}

/** For a preview: the id of the existing word for each draft, or null when it would be new. */
export async function findExisting(drafts: Pick<DraftEntry, 'lang' | 'lemma'>[]): Promise<(string | null)[]> {
  const byKey = await existingIndex()
  return drafts.map((d) => (clean(d.lemma) ? byKey.get(draftKey(d.lang, d.lemma)) ?? null : null))
}

function cleanGrammar(g?: Grammar): Grammar {
  const out: Grammar = {}
  if (!g) return out
  for (const [k, v] of Object.entries(g) as [keyof Grammar, Grammar[keyof Grammar]][]) {
    if (v === undefined || v === null || v === '') continue
    ;(out as Record<string, unknown>)[k] = typeof v === 'string' ? clean(v) : v
  }
  return out
}

const same = (a: string, b: string) => clean(a).toLowerCase() === clean(b).toLowerCase()

function draftSenses(d: DraftEntry, src: Source): Sense[] {
  const def = clean(d.definition ?? '') ? (d.definition ?? '').trim() : ''
  const ex = clean(d.example ?? '')
  if (!def && !ex) return []
  const s = newSense(def, undefined, src)
  if (ex) s.examples.push({ text: ex })
  return [s]
}

function newInput(d: DraftEntry, src: Source): EntryInput {
  const grammar = cleanGrammar(d.grammar)
  const provenance: Record<string, Source> = {}
  if (src === 'llm') {
    if (Object.keys(grammar).length) provenance.grammar = 'llm'
    if (d.pos) provenance.pos = 'llm'
  }
  return {
    lang: d.lang,
    lemma: d.lemma,
    pos: d.pos,
    grammar,
    senses: draftSenses(d, src),
    tags: d.tags ?? [],
    alt: [],
    provenance,
    study: true,
  }
}

/** Merge a draft into an existing word without overwriting anything the user already has. Null = nothing to change. */
function mergeInput(e: Entry, d: DraftEntry, src: Source): (EntryInput & { id: string }) | null {
  let changed = false
  const grammar = { ...cleanGrammar(d.grammar), ...cleanGrammar(e.grammar) }
  if (JSON.stringify(grammar) !== JSON.stringify(cleanGrammar(e.grammar))) changed = true
  const pos = e.pos ?? d.pos
  if (pos !== e.pos) changed = true

  const senses = e.senses.map((s) => ({ ...s, examples: [...s.examples] }))
  const def = (d.definition ?? '').trim()
  const ex = clean(d.example ?? '')
  let target: Sense | undefined
  if (def) {
    target = senses.find((s) => same(s.def, def))
    if (!target) {
      target = newSense(def, undefined, src)
      senses.push(target)
      changed = true
    }
  }
  if (ex && !senses.some((s) => s.examples.some((x) => same(x.text, ex)))) {
    target = target ?? senses[0]
    if (!target) {
      target = newSense('', undefined, src)
      senses.push(target)
    }
    target.examples.push({ text: ex })
    changed = true
  }

  const tags = [...e.tags]
  for (const t of d.tags ?? []) {
    const c = clean(t).toLowerCase()
    if (c && !tags.includes(c)) {
      tags.push(c)
      changed = true
    }
  }
  if (!changed) return null
  return {
    id: e.id,
    lang: e.lang,
    lemma: e.lemma,
    pos,
    grammar,
    ipa: e.ipa,
    senses,
    etymology: e.etymology,
    notes: e.notes,
    tags,
    alt: e.alt,
    provenance: e.provenance,
    study: e.study,
  }
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0))

/**
 * Save drafts into the library. Duplicates are found by language + normalised
 * lemma (the same key the app uses everywhere). Translations, synonyms and
 * antonyms become links; when the other word isn't in the library yet the
 * link is a stub that resolves itself once that word is added.
 */
export async function importDrafts(drafts: DraftEntry[], opts: ImportOptions): Promise<ImportSummary> {
  const src = opts.src ?? 'import'
  const sum: ImportSummary = { created: 0, merged: 0, skipped: 0, links: 0, entryIds: [], errors: [] }
  let setId = opts.setId
  if (!setId && opts.newSetName && clean(opts.newSetName)) setId = (await saveSet({ name: opts.newSetName })).id
  sum.setId = setId

  const seen = new Set<string>()
  const total = drafts.length
  for (let i = 0; i < total; i++) {
    if (opts.signal?.aborted) break
    const d = drafts[i]
    try {
      if (!clean(d.lemma ?? '')) {
        sum.skipped++
        continue
      }
      const existing = await findEntry(d.lang, d.lemma)
      let entry: Entry
      if (existing) {
        if (opts.onExisting === 'skip') {
          sum.skipped++
          if (!seen.has(existing.id)) {
            seen.add(existing.id)
            sum.entryIds.push(existing.id)
          }
          continue
        }
        const input = mergeInput(existing, d, src)
        entry = input ? await saveEntry(input) : existing
        sum.merged++
      } else {
        entry = await saveEntry(newInput(d, src))
        sum.created++
      }
      if (!seen.has(entry.id)) {
        seen.add(entry.id)
        sum.entryIds.push(entry.id)
      }
      const links: [RelationType, Lang, string][] = [
        ...(d.translations ?? []).map((t) => ['translation', t.lang, t.lemma] as [RelationType, Lang, string]),
        ...(d.synonyms ?? []).map((s) => ['synonym', d.lang, s] as [RelationType, Lang, string]),
        ...(d.antonyms ?? []).map((s) => ['antonym', d.lang, s] as [RelationType, Lang, string]),
      ]
      for (const [type, lang, lemma] of links) {
        if (!clean(lemma ?? '')) continue
        if (await addRelation(entry.id, type, lang, lemma, { src })) sum.links++
      }
    } catch (e) {
      sum.errors.push(`${d.lemma}: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      opts.onProgress?.(i + 1, total)
      if (i % 25 === 24) await tick()
    }
  }
  if (setId && sum.entryIds.length) await addToSet(setId, sum.entryIds)
  return sum
}
