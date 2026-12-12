// STUB — owned by the Claude agent. Contract: keep these signatures and types.
import type { Grammar, Lang, Pos } from '../core/types'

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

/** Turn arbitrary pasted text / CSV / exported word lists into draft entries using Claude. */
export async function extractEntries(
  _text: string,
  _opts: { defaultLang?: Lang; signal?: AbortSignal } = {},
): Promise<DraftEntry[]> {
  throw new Error('Claude is not set up yet.')
}
