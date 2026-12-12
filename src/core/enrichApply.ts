import type { EnrichResult } from '../claude/enrich'
import { addRelation, getEntry, newSense, saveEntry } from './repo'
import type { Entry, Grammar } from './types'

/**
 * Merge a Claude enrichment into a saved entry without overwriting anything
 * the user wrote: only empty fields are filled, and filled fields are marked
 * with provenance 'llm' so the UI shows an AI badge. Relations are added as
 * links (stubs if the target word isn't in the library yet).
 */
export async function applyEnrichment(
  entryId: string,
  r: EnrichResult,
  opts: { relations?: boolean; replaceSenses?: boolean } = {},
): Promise<Entry> {
  const e = await getEntry(entryId)
  if (!e) throw new Error('Word not found')
  const prov = { ...e.provenance }
  const patch: Partial<Entry> = {}

  if (!e.pos && r.pos) {
    patch.pos = r.pos
    prov.pos = 'llm'
  }
  if (!e.ipa && r.ipa) {
    patch.ipa = r.ipa
    prov.ipa = 'llm'
  }
  if (!e.etymology && r.etymology) {
    patch.etymology = r.etymology
    prov.etymology = 'llm'
  }
  if (r.grammar) {
    const g: Grammar = { ...e.grammar }
    let changed = false
    for (const [k, v] of Object.entries(r.grammar) as [keyof Grammar, Grammar[keyof Grammar]][]) {
      if (v === undefined || v === null || v === '') continue
      const cur = g[k]
      if (cur === undefined || cur === '' || cur === null) {
        ;(g as Record<string, unknown>)[k] = v
        changed = true
      }
    }
    if (changed) {
      patch.grammar = g
      prov.grammar = e.provenance.grammar === 'user' ? 'user' : 'llm'
    }
  }
  if (r.senses?.length && (opts.replaceSenses || e.senses.length === 0)) {
    patch.senses = r.senses
      .filter((s) => s.def?.trim())
      .map((s) => ({ ...newSense(s.def.trim(), s.defLang, 'llm'), examples: s.examples ?? [] }))
    prov.senses = 'llm'
  }
  if (r.alt?.length) {
    const alt = [...new Set([...(e.alt ?? []), ...r.alt])]
    if (alt.length !== e.alt.length) patch.alt = alt
  }
  if (r.notes && !e.notes) {
    patch.notes = r.notes
    prov.notes = 'llm'
  }

  const saved = await saveEntry({ ...e, ...patch, provenance: prov })
  if (opts.relations !== false) {
    for (const rel of r.relations ?? []) {
      try {
        await addRelation(saved.id, rel.type, rel.lang, rel.lemma, { note: rel.note, src: 'llm' })
      } catch {
        /* skip bad relation */
      }
    }
  }
  return saved
}
