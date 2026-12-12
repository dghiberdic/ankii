// STUB — owned by the Claude agent. Contract: keep these signatures and types.
import type { Example, Grammar, Lang, Pos, RelationType } from '../core/types'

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

/** Ask Claude for a structured dictionary entry, grounded in Wiktionary when available. */
export async function enrichEntry(_input: EnrichInput, _opts: { signal?: AbortSignal } = {}): Promise<EnrichResult> {
  throw new Error('Claude is not set up yet.')
}
