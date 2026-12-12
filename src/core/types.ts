// Core data model. Every synced record carries updatedAt (ms epoch) and an
// optional `deleted` tombstone so devices can merge last-write-wins.

export type Lang = 'en' | 'ro' | 'de'
export const LANGS: Lang[] = ['en', 'ro', 'de']
export const LANG_NAMES: Record<Lang, string> = { en: 'English', ro: 'Romanian', de: 'German' }
export const LANG_FLAGS: Record<Lang, string> = { en: 'EN', ro: 'RO', de: 'DE' }

export type Pos =
  | 'noun'
  | 'verb'
  | 'adjective'
  | 'adverb'
  | 'phrase'
  | 'preposition'
  | 'conjunction'
  | 'pronoun'
  | 'interjection'
  | 'other'
export const POS_LIST: Pos[] = [
  'noun',
  'verb',
  'adjective',
  'adverb',
  'phrase',
  'preposition',
  'conjunction',
  'pronoun',
  'interjection',
  'other',
]

/** Where a field's value came from. Shown as a badge; 'llm' gets an "AI" badge. */
export type Source = 'user' | 'llm' | 'wiktionary' | 'import'

export interface Synced {
  id: string
  createdAt: number
  updatedAt: number
  deleted?: boolean
}

export interface Grammar {
  /** German/Romanian noun gender: m, f, n. */
  gender?: 'm' | 'f' | 'n' | ''
  /** German article (der/die/das). */
  article?: string
  plural?: string
  /** German genitive singular, Romanian definite form, etc. */
  genitive?: string
  definite?: string
  /** Verb principal parts, e.g. "ging, ist gegangen" or "lucrez, lucrat". */
  verbForms?: string
  /** German separable verb (an|rufen). */
  separable?: boolean
  /** Governed case / preposition, e.g. "warten auf + Akk". */
  governs?: string
  /** Free-form note: irregular, US/UK variant, register... */
  note?: string
}

export interface Example {
  text: string
  /** Optional translation of the example. */
  tr?: string
}

export interface Sense {
  id: string
  def: string
  /** Language the definition is written in. */
  defLang?: Lang
  examples: Example[]
  src?: Source
}

export interface Entry extends Synced {
  lang: Lang
  lemma: string
  /** Normalised lemma used for lookup and duplicate detection (see normalize.ts). */
  norm: string
  pos?: Pos
  grammar: Grammar
  ipa?: string
  senses: Sense[]
  etymology?: string
  /** Free markdown notes (also what Claude's "define" answers can be saved into). */
  notes?: string
  tags: string[]
  /** Accepted alternative answers (US/UK spellings, variants). */
  alt: string[]
  /** Field name -> source, e.g. { etymology: 'llm' }. */
  provenance: Record<string, Source>
  /** When false the word is in the library but not scheduled for SRS review. */
  study: boolean
}

export type RelationType = 'translation' | 'synonym' | 'antonym' | 'related' | 'cognate' | 'derived' | 'confusable'
export const RELATION_TYPES: RelationType[] = [
  'translation',
  'synonym',
  'antonym',
  'related',
  'cognate',
  'derived',
  'confusable',
]
/** Symmetric relations are stored once and shown from both ends. 'derived' is directed: from is derived from to. */
export const SYMMETRIC: Record<RelationType, boolean> = {
  translation: true,
  synonym: true,
  antonym: true,
  related: true,
  cognate: true,
  confusable: true,
  derived: false,
}
export const RELATION_LABELS: Record<RelationType, string> = {
  translation: 'Translations',
  synonym: 'Synonyms',
  antonym: 'Antonyms',
  related: 'Related',
  cognate: 'Cognates',
  derived: 'Derived from',
  confusable: 'Easily confused with',
}

/**
 * A typed link between two words. The target may not exist yet as an entry:
 * then toId is null and (toLang, toLemma) describe it. When an entry with the
 * same lang + norm is created, toId gets filled in (see relations.ts).
 */
export interface Relation extends Synced {
  type: RelationType
  fromId: string
  toId: string | null
  toLang: Lang
  toLemma: string
  toNorm: string
  note?: string
  src?: Source
}

export interface WordSet extends Synced {
  name: string
  description?: string
  /** Ordered: linear study follows this order. */
  entryIds: string[]
}

export type CardDir = 'recog' | 'prod'
export const CARD_DIRS: CardDir[] = ['recog', 'prod']

/** FSRS card state as produced by ts-fsrs, with dates stored as ISO strings. */
export interface FsrsState {
  stability: number
  stabilityFast?: number
  difficulty: number
  state: number
  scheduleStatus: string
  dueAt: string
  lastReviewAt: string | null
  cardId: string
  reps: number
  lapses: number
  scheduledDays: number
  learningStep: number
  [k: string]: unknown
}

export interface Card {
  /** `${entryId}:${dir}` */
  id: string
  entryId: string
  dir: CardDir
  fsrs: FsrsState
  /** ms epoch copy of fsrs.dueAt, indexed. */
  due: number
  suspended?: boolean
  createdAt: number
  updatedAt: number
  deleted?: boolean
}

export type StudyMode = 'srs' | 'linear' | 'shuffle' | 'cram'
export type AnswerStyle = 'flip' | 'type' | 'choice'

/** Append-only review log. Practice modes (linear/shuffle/cram) are logged but do not move FSRS state. */
export interface ReviewLog {
  id: string
  cardId: string
  entryId: string
  /** 1 Again, 2 Hard, 3 Good, 4 Easy */
  rating: number
  mode: StudyMode
  reviewedAt: number
  durationMs?: number
  deviceId: string
  /** Serialised ts-fsrs revlog for SRS reviews (lets us re-optimise later). */
  fsrsLog?: Record<string, unknown>
  /** Set when the answer was undone; kept so sync doesn't resurrect it. */
  deleted?: boolean
}

export interface SettingRow {
  key: string
  value: unknown
  updatedAt: number
}

/** Device-local key/value (never synced): secrets, device id, sync bookkeeping. */
export interface LocalRow {
  key: string
  value: unknown
}
