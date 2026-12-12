// Chat with Claude about the user's words: request shaping, history, persistence.
import type { BetaMessageParam, BetaTextBlockParam } from '@anthropic-ai/sdk/resources/beta/messages/messages'
import { db, getLocal, setLocal, uid } from '../core/db'
import { getEntry, listEntries, relationsOf, saveEntry } from '../core/repo'
import { DEFAULT_SYSTEM_PROMPT, getSettings } from '../core/settings'
import { LANG_NAMES, type Entry, type Lang } from '../core/types'
import { buildParams, claudeConfig, streamRequest, type ClaudeConfig, type ClaudeErrorKind, type SystemPart } from './client'
import { buildLexicon, detectMentions, explicitQueryWord, findInLibrary, wordContext, type QueryWord } from './context'

export const CHAT_KEY = 'chat.current'

export interface ChatMsg {
  id: string
  role: 'user' | 'assistant'
  text: string
  at: number
  /** User messages: word detail blocks sent along with this message. */
  context?: string
  /** User messages: library words this message is about. */
  wordIds?: string[]
  /** User messages: an explicitly asked-about word that is not in the library. */
  query?: QueryWord
  /** Assistant messages: failure info (text may hold a partial answer). */
  error?: { message: string; kind: ClaudeErrorKind; retryable: boolean }
  stopped?: boolean
  /** Assistant messages: entry created from the "Add to my words" offer. */
  addedEntryId?: string
  /** Assistant messages: entry ids this answer was saved into. */
  savedTo?: string[]
}

export interface ChatState {
  msgs: ChatMsg[]
  /** The word currently in focus (from #/ask?word=… or the last asked-about library word). */
  wordId?: string
}

export async function loadChat(): Promise<ChatState> {
  const s = await getLocal<ChatState | null>(CHAT_KEY, null)
  return s && Array.isArray(s.msgs) ? s : { msgs: [] }
}

export async function saveChat(s: ChatState): Promise<void> {
  await setLocal(CHAT_KEY, s)
}

export function newMsg(role: ChatMsg['role'], text: string, extra: Partial<ChatMsg> = {}): ChatMsg {
  return { id: uid('m-').slice(0, 14), role, text, at: Date.now(), ...extra }
}

// ---------------------------------------------------------------------------
// Request shaping

export function systemParts(prompt: string, nativeLang: Lang, lexicon: string): SystemPart[] {
  const base = (prompt ?? '').trim() || DEFAULT_SYSTEM_PROMPT
  const app =
    `\n\n(App context: this chat runs inside my vocabulary app. My main language is ${LANG_NAMES[nativeLang]}; ` +
    `answer in it unless I write in another language or ask otherwise. Romanian always uses ș ț with comma below. ` +
    `When I attach a <word_in_my_collection> block, that is the entry as saved in my library — build on it and point out anything in it that looks wrong.)`
  return [{ text: base + app }, { text: lexicon, cache: true }]
}

function userContent(m: ChatMsg): string | BetaTextBlockParam[] {
  if (!m.context) return m.text
  return [
    { type: 'text', text: m.context },
    { type: 'text', text: m.text },
  ]
}

/**
 * Prior turns as API messages: skips empty assistant turns, keeps the newest
 * turns within `maxMessages` / `maxChars`, and always starts with a user turn.
 */
export function historyToMessages(msgs: ChatMsg[], opts: { maxMessages?: number; maxChars?: number } = {}): BetaMessageParam[] {
  const maxMessages = opts.maxMessages ?? 30
  const maxChars = opts.maxChars ?? 100_000
  const usable = msgs.filter((m) => m.text.trim())
  const out: ChatMsg[] = []
  let size = 0
  for (let i = usable.length - 1; i >= 0; i--) {
    const m = usable[i]
    const len = m.text.length + (m.context?.length ?? 0)
    if (out.length && (out.length >= maxMessages || size + len > maxChars)) break
    out.unshift(m)
    size += len
  }
  while (out.length && out[0].role !== 'user') out.shift()
  return out.map((m) => (m.role === 'user' ? { role: 'user', content: userContent(m) } : { role: 'assistant', content: m.text }))
}

/** Work out which library words a new message is about and the context to attach. */
export async function prepareUserTurn(
  text: string,
  state: ChatState,
  entries?: Entry[],
): Promise<Pick<ChatMsg, 'context' | 'wordIds' | 'query'> & { focusId?: string }> {
  const all = entries ?? (await listEntries())
  const ids: string[] = []
  const add = (id?: string) => id && !ids.includes(id) && ids.push(id)
  const q = explicitQueryWord(text)
  let query: QueryWord | undefined
  let focusId = state.wordId
  if (q) {
    const hit = findInLibrary(q, all)
    if (hit) {
      add(hit.id)
      focusId = hit.id
    } else query = q
  } else if (state.wordId) add(state.wordId)
  for (const e of detectMentions(text, all, { max: 3 })) add(e.id)
  const wordIds = ids.slice(0, 3)

  // Detail blocks only for words whose details aren't already in the conversation.
  const sent = new Set(state.msgs.filter((m) => m.context).flatMap((m) => m.wordIds ?? []))
  const blocks: string[] = []
  for (const id of wordIds) {
    if (sent.has(id)) continue
    const e = all.find((x) => x.id === id) ?? (await getEntry(id))
    if (e) blocks.push(wordContext(e, await relationsOf(id)))
  }
  return { wordIds: wordIds.length ? wordIds : undefined, context: blocks.length ? blocks.join('\n\n') : undefined, query, focusId }
}

/** Stream Claude's reply to the conversation (last message must be the user's). */
export async function streamChatReply(
  msgs: ChatMsg[],
  opts: { signal?: AbortSignal; onText?: (t: string) => void; config?: ClaudeConfig } = {},
): Promise<string> {
  const cfg = opts.config ?? (await claudeConfig())
  const [settings, entries, relations] = await Promise.all([getSettings(), listEntries(), db.relations.toArray()])
  const lex = buildLexicon(entries, relations)
  const params = buildParams({
    model: cfg.model,
    effort: cfg.effort,
    maxTokens: 16000,
    system: systemParts(settings.systemPrompt, settings.nativeLang, lex.text),
    messages: historyToMessages(msgs),
    cacheMessages: true,
  })
  const res = await streamRequest(cfg.client, params, { signal: opts.signal, onText: opts.onText })
  return res.text
}

/** Append an answer to an entry's notes. Marks notes as AI-written only if they were empty. */
export async function saveToNotes(entryId: string, text: string): Promise<Entry> {
  const e = await getEntry(entryId)
  if (!e) throw new Error('Word not found')
  const existing = (e.notes ?? '').trim()
  const notes = existing ? `${existing}\n\n---\n\n${text.trim()}` : text.trim()
  const provenance = existing ? e.provenance : { ...e.provenance, notes: 'llm' as const }
  return saveEntry({ ...e, notes, provenance })
}
