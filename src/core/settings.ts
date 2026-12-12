import { db, now } from './db'
import type { AnswerStyle, CardDir, Lang } from './types'

export const DEFAULT_SYSTEM_PROMPT = `You are my personal vocabulary tutor inside my word app. I study English, Romanian and German.

When I ask you to define a word, give:
- the meaning(s), most common first, short and precise
- part of speech and the grammar I need (German: article, plural, verb forms; Romanian: gender, plural, definite form; English: irregular forms)
- 2 natural example sentences with translations
- a short etymology / word history, and say clearly when it is uncertain or disputed
- translations into the other two languages
- synonyms, antonyms and words that are easily confused with it

Connect the word to words that are already in my collection when it makes sense (shared roots, cognates, translations, synonyms) and mention which ones.
Be concise. Use markdown headings and bullet points.`

export interface Settings {
  nativeLang: Lang
  studyDirs: CardDir[]
  dailyNew: number
  dailyReviewMax: number
  desiredRetention: number
  requireArticle: boolean
  answerStyle: AnswerStyle
  autoSpeak: boolean
  claudeModel: string
  claudeEffort: 'low' | 'medium' | 'high'
  systemPrompt: string
  theme: 'auto' | 'light' | 'dark'
}

export const DEFAULT_SETTINGS: Settings = {
  nativeLang: 'en',
  studyDirs: ['recog', 'prod'],
  dailyNew: 20,
  dailyReviewMax: 200,
  desiredRetention: 0.9,
  requireArticle: true,
  answerStyle: 'flip',
  autoSpeak: false,
  claudeModel: 'claude-opus-5-5',
  claudeEffort: 'medium',
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
  theme: 'auto',
}

export async function getSettings(): Promise<Settings> {
  const rows = await db.settings.toArray()
  const out: Record<string, unknown> = { ...DEFAULT_SETTINGS }
  for (const r of rows) if (r.key in DEFAULT_SETTINGS) out[r.key] = r.value
  return out as unknown as Settings
}

export async function setSetting<K extends keyof Settings>(key: K, value: Settings[K]): Promise<void> {
  await db.settings.put({ key, value, updatedAt: now() })
}
