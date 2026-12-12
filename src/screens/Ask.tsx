// Route: #/ask?word=<entryId>&q=<prefilled question>
import { useEffect, useRef, useState } from 'preact/hooks'
import {
  loadChat,
  newMsg,
  prepareUserTurn,
  saveChat,
  saveToNotes,
  streamChatReply,
  type ChatMsg,
  type ChatState,
} from '../claude/chat'
import { KEY_STORAGE, toClaudeError } from '../claude/client'
import { guessLang } from '../claude/context'
import { enrichEntry } from '../claude/enrich'
import { db, getLocal } from '../core/db'
import { applyEnrichment } from '../core/enrichApply'
import { useLive } from '../core/hooks'
import { displayForm } from '../core/normalize'
import { blankEntry, findEntry, getEntry, saveEntry } from '../core/repo'
import { getSettings } from '../core/settings'
import { LANGS, LANG_NAMES, type Entry, type Lang } from '../core/types'
import { navigate, type Route } from '../router'
import { Empty, LangPill, TopBar, errorText, toast } from '../ui/components'
import { Markdown } from '../ui/markdown'
import './ask.css'

const QUICK: { label: string; prompt: (w: string, lang: string) => string }[] = [
  { label: 'Define', prompt: (w, l) => `Define "${w}" (${l}).` },
  {
    label: 'Word history',
    prompt: (w, l) => `Tell me the history of the ${l} word "${w}": where it comes from and how its meaning developed. Say clearly what is uncertain.`,
  },
  { label: 'Examples', prompt: (w, l) => `Give me 5 natural example sentences with "${w}" (${l}), from everyday to more formal, each with a translation.` },
  {
    label: 'Compare synonyms',
    prompt: (w, l) => `Compare "${w}" (${l}) with its closest synonyms and easily confused words. When do I use which? Short examples.`,
  },
  { label: 'Mnemonic', prompt: (w, l) => `Give me a short, memorable mnemonic for "${w}" (${l}) — its meaning and any tricky grammar (gender, plural, forms).` },
]

const SUGGESTIONS = [
  'What does "Fernweh" mean?',
  'Difference between "a ști" and "a cunoaște"?',
  'History of the word "nice"',
  'Which of my German words are false friends in English?',
]

function isCoarsePointer(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches
}

function nearBottom(): boolean {
  return window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 220
}

export function AskScreen({ route }: { route: Route }) {
  const hasKey = useLive(() => getLocal<string>(KEY_STORAGE, ''), [])
  const routeWord = route.query.get('word') ?? undefined
  const routeQ = route.query.get('q') ?? ''

  const [chat, setChat] = useState<ChatState | null>(null)
  const chatRef = useRef<ChatState | null>(null)
  const [input, setInput] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [live, setLive] = useState('')
  const abortRef = useRef<AbortController | null>(null)
  const endRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  function commit(next: ChatState) {
    chatRef.current = next
    setChat(next)
    void saveChat(next)
  }
  function patchMsg(id: string, patch: Partial<ChatMsg>) {
    const cur = chatRef.current
    if (!cur) return
    commit({ ...cur, msgs: cur.msgs.map((m) => (m.id === id ? { ...m, ...patch } : m)) })
  }

  // Load the persisted conversation, then apply the route's word / question.
  useEffect(() => {
    let alive = true
    loadChat().then((s) => {
      if (!alive) return
      const next = routeWord && s.wordId !== routeWord ? { ...s, wordId: routeWord } : s
      chatRef.current = next
      setChat(next)
      if (next !== s) void saveChat(next)
    })
    return () => {
      alive = false
    }
  }, [routeWord])
  useEffect(() => {
    if (routeQ) setInput(routeQ)
  }, [routeQ])
  useEffect(() => () => abortRef.current?.abort(), [])

  // Entries referenced by the conversation (names for buttons, focus word).
  const ids = [...new Set([chat?.wordId, ...(chat?.msgs ?? []).flatMap((m) => [...(m.wordIds ?? []), m.addedEntryId])].filter(Boolean))] as string[]
  const idsKey = ids.join(',')
  const words = useLive(async () => {
    const list = await db.entries.bulkGet(ids)
    return new Map(list.filter((e): e is Entry => !!e && !e.deleted).map((e) => [e.id, e]))
  }, [idsKey])
  const focus = chat?.wordId ? words?.get(chat.wordId) : undefined

  useEffect(() => {
    if (busyId && nearBottom()) endRef.current?.scrollIntoView({ block: 'end' })
  }, [live, busyId])
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' })
  }, [chat?.msgs.length])

  async function run(state: ChatState, asstId: string) {
    const idx = state.msgs.findIndex((m) => m.id === asstId)
    const history = state.msgs.slice(0, idx)
    const ctl = new AbortController()
    abortRef.current = ctl
    setBusyId(asstId)
    setLive('')
    let latest = ''
    let frame = 0
    try {
      const text = await streamChatReply(history, {
        signal: ctl.signal,
        onText: (t) => {
          latest = t
          if (!frame) {
            frame = requestAnimationFrame(() => {
              frame = 0
              setLive(latest)
            })
          }
        },
      })
      patchMsg(asstId, { text, error: undefined, stopped: false })
    } catch (e) {
      const err = toClaudeError(e)
      const partial = err.partial ?? latest
      if (err.kind === 'aborted') patchMsg(asstId, { text: partial, stopped: true, error: undefined })
      else patchMsg(asstId, { text: partial, error: { message: err.message, kind: err.kind, retryable: err.retryable } })
    } finally {
      if (frame) cancelAnimationFrame(frame)
      abortRef.current = null
      setBusyId(null)
      setLive('')
    }
  }

  async function send(textArg?: string) {
    const text = (textArg ?? input).trim()
    const cur = chatRef.current
    if (!text || !cur || busyId) return
    setInput('')
    if (inputRef.current) inputRef.current.style.height = ''
    try {
      const prep = await prepareUserTurn(text, cur)
      const user = newMsg('user', text, { context: prep.context, wordIds: prep.wordIds, query: prep.query })
      const asst = newMsg('assistant', '')
      const next: ChatState = { msgs: [...cur.msgs, user, asst], wordId: prep.focusId }
      commit(next)
      await run(next, asst.id)
    } catch (e) {
      toast(errorText(e), { error: true })
    }
  }

  function retry(asstId: string) {
    const cur = chatRef.current
    if (!cur || busyId) return
    const idx = cur.msgs.findIndex((m) => m.id === asstId)
    if (idx < 0) return
    const fresh = newMsg('assistant', '')
    const next: ChatState = { ...cur, msgs: [...cur.msgs.slice(0, idx), fresh] }
    commit(next)
    void run(next, fresh.id)
  }

  function stop() {
    abortRef.current?.abort()
  }

  function newChat() {
    abortRef.current?.abort()
    commit({ msgs: [], wordId: routeWord })
    setInput('')
    inputRef.current?.focus()
  }

  function clearFocus() {
    const cur = chatRef.current
    if (!cur) return
    commit({ ...cur, wordId: undefined })
    if (routeWord) navigate('/ask', { replace: true })
  }

  if (hasKey === undefined || chat === null) {
    return (
      <>
        <TopBar title="Ask Claude" />
        <main class="content" />
      </>
    )
  }

  if (!hasKey) {
    return (
      <>
        <TopBar title="Ask Claude" />
        <main class="content">
          <Empty>
            <p>
              <b>Chat with Claude about your words</b>
            </p>
            <p>Definitions, word histories, examples and comparisons that know your collection.</p>
            <p>
              Add your own Claude API key in <a href="#/settings">Settings → Claude</a> to start. It stays on this device.
            </p>
            <a class="btn btn-primary" href="#/settings">
              Open Settings
            </a>
          </Empty>
        </main>
      </>
    )
  }

  const msgs = chat.msgs
  const lastAsst = [...msgs].reverse().find((m) => m.role === 'assistant')

  return (
    <>
      <TopBar
        title="Ask Claude"
        right={
          <button class="btn btn-ghost btn-sm" onClick={newChat} data-testid="chat-new" disabled={!msgs.length && !busyId}>
            New chat
          </button>
        }
      />
      <main class="content ask-main">
        <div class="chat" aria-live="polite">
          {!msgs.length && (
            <div class="empty stack-sm">
              <p>
                Ask anything about words — meanings, grammar, word history, differences between similar words. Claude sees the
                list of words in your collection.
              </p>
              {!focus && (
                <div class="row" style="justify-content:center">
                  {SUGGESTIONS.map((s) => (
                    <button class="chip" style="cursor:pointer" onClick={() => setInput(s)}>
                      {s}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {msgs.map((m, i) =>
            m.role === 'user' ? (
              <UserBubble m={m} words={words} />
            ) : (
              <AssistantBubble
                m={m}
                prev={msgs[i - 1]}
                streaming={busyId === m.id}
                liveText={busyId === m.id ? live : ''}
                isLast={m.id === lastAsst?.id}
                busy={!!busyId}
                words={words}
                onRetry={() => retry(m.id)}
                onPatch={(p) => patchMsg(m.id, p)}
                onFocus={(id) => chatRef.current && commit({ ...chatRef.current, wordId: id })}
              />
            ),
          )}
          <div ref={endRef} />
        </div>

        <div class="ask-dock">
          {focus && (
            <>
              <div class="ask-focus small">
                <span class="muted">About</span>
                <LangPill lang={focus.lang} />
                <a href={`#/word/${focus.id}`} lang={focus.lang}>
                  <b>{displayForm(focus)}</b>
                </a>
                <button class="btn btn-ghost btn-sm" onClick={clearFocus} aria-label="Stop focusing on this word">
                  ×
                </button>
              </div>
              <div class="ask-chips" role="group" aria-label="Quick questions">
                {QUICK.map((q) => (
                  <button
                    class="chip"
                    disabled={!!busyId}
                    onClick={() => send(q.prompt(displayForm(focus), LANG_NAMES[focus.lang]))}
                  >
                    {q.label}
                  </button>
                ))}
              </div>
            </>
          )}
          <form
            class="composer"
            onSubmit={(e) => {
              e.preventDefault()
              void send()
            }}
          >
            <textarea
              ref={inputRef}
              rows={1}
              value={input}
              placeholder={focus ? `Ask about “${focus.lemma}”…` : 'Ask about a word…'}
              aria-label="Message to Claude"
              data-testid="chat-input"
              onInput={(e) => {
                const el = e.target as HTMLTextAreaElement
                setInput(el.value)
                el.style.height = ''
                el.style.height = `${Math.min(el.scrollHeight + 2, 160)}px`
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && (!isCoarsePointer() || e.ctrlKey || e.metaKey)) {
                  e.preventDefault()
                  void send()
                }
              }}
            />
            {busyId ? (
              <button type="button" class="btn" onClick={stop} data-testid="chat-stop">
                Stop
              </button>
            ) : (
              <button type="submit" class="btn btn-primary" disabled={!input.trim()} data-testid="chat-send">
                Send
              </button>
            )}
          </form>
        </div>
      </main>
    </>
  )
}

function UserBubble({ m, words }: { m: ChatMsg; words?: Map<string, Entry> }) {
  const about = (m.wordIds ?? []).map((id) => words?.get(id)).filter((e): e is Entry => !!e)
  return (
    <>
      <div class="msg user" data-testid="chat-message" data-role="user">
        {m.text}
      </div>
      {about.length > 0 && <div class="msg-about">with your notes on {about.map((e) => e.lemma).join(', ')}</div>}
    </>
  )
}

function AssistantBubble(props: {
  m: ChatMsg
  prev?: ChatMsg
  streaming: boolean
  liveText: string
  isLast: boolean
  busy: boolean
  words?: Map<string, Entry>
  onRetry: () => void
  onPatch: (p: Partial<ChatMsg>) => void
  onFocus: (id: string) => void
}) {
  const { m, prev, streaming, words } = props
  const text = streaming ? props.liveText : m.text
  const [saving, setSaving] = useState<string | null>(null)
  const [filling, setFilling] = useState(false)
  const query = prev?.role === 'user' ? prev.query : undefined
  const [addLang, setAddLang] = useState<Lang>(query?.lang ?? guessLang(query?.word ?? '') ?? 'de')

  useEffect(() => {
    if (query?.lang) return
    // Default the "add" language to something other than the learner's own language.
    getSettings().then((s) => setAddLang((l) => (l === s.nativeLang ? (LANGS.find((x) => x !== s.nativeLang) ?? l) : l)))
  }, [query?.word])

  const targets = [
    ...(prev?.role === 'user' ? (prev.wordIds ?? []) : []),
    ...(m.addedEntryId ? [m.addedEntryId] : []),
  ]
    .filter((id, i, a) => a.indexOf(id) === i)
    .map((id) => words?.get(id))
    .filter((e): e is Entry => !!e)
    .slice(0, 2)
  const added = m.addedEntryId ? words?.get(m.addedEntryId) : undefined
  const done = !streaming && !!text.trim()

  async function save(e: Entry) {
    setSaving(e.id)
    try {
      await saveToNotes(e.id, text)
      props.onPatch({ savedTo: [...(m.savedTo ?? []), e.id] })
      toast(`Saved to the notes of “${e.lemma}”`)
    } catch (err) {
      toast(errorText(err), { error: true })
    } finally {
      setSaving(null)
    }
  }

  async function addWord() {
    if (!query) return
    try {
      const existing = await findEntry(addLang, query.word)
      const e = existing ?? (await saveEntry(blankEntry(addLang, query.word)))
      props.onPatch({ addedEntryId: e.id })
      props.onFocus(e.id)
      toast(existing ? `“${e.lemma}” is already in your words` : `Added “${e.lemma}” to your words`)
    } catch (err) {
      toast(errorText(err), { error: true })
    }
  }

  async function fill() {
    if (!m.addedEntryId) return
    setFilling(true)
    try {
      const e = await getEntry(m.addedEntryId)
      if (!e) throw new Error('Word not found')
      const r = await enrichEntry({ lang: e.lang, lemma: e.lemma, pos: e.pos })
      await applyEnrichment(e.id, r)
      toast('Filled in by Claude — check the AI-marked parts')
    } catch (err) {
      toast(toClaudeError(err).message, { error: true })
    } finally {
      setFilling(false)
    }
  }

  function copy() {
    navigator.clipboard
      ?.writeText(text)
      .then(() => toast('Copied'))
      .catch(() => toast('Copy failed', { error: true }))
  }

  return (
    <div class="msg assistant" data-testid="chat-message" data-role="assistant" aria-busy={streaming}>
      {text ? (
        <div class={streaming ? 'typing' : ''}>
          <Markdown text={text} />
        </div>
      ) : streaming ? (
        <span class="muted typing">Thinking</span>
      ) : null}
      {m.stopped && <div class="small muted">Stopped.</div>}
      {m.error && (
        <div class="banner error msg-error small" role="alert">
          {m.error.message}
          {m.error.kind === 'nokey' || m.error.kind === 'auth' ? (
            <>
              {' '}
              <a href="#/settings">Settings</a>
            </>
          ) : null}
        </div>
      )}
      {!streaming && (done || m.error || m.stopped) && (
        <div class="msg-actions">
          {done && (
            <button class="btn btn-sm" onClick={copy}>
              Copy
            </button>
          )}
          {done &&
            targets.map((e) => {
              const saved = m.savedTo?.includes(e.id)
              return (
                <button
                  class="btn btn-sm"
                  onClick={() => save(e)}
                  disabled={saved || saving === e.id}
                  data-testid="save-to-notes"
                >
                  {saved ? `Saved to notes of ${e.lemma} ✓` : `Save to notes of ${e.lemma}`}
                </button>
              )
            })}
          {done && query && !m.addedEntryId && (
            <span class="row" style="gap:.3rem">
              <button class="btn btn-sm" onClick={addWord} data-testid="add-word">
                Add “{query.word}” to my words
              </button>
              <select
                value={addLang}
                aria-label="Language of the new word"
                onChange={(e) => setAddLang((e.target as HTMLSelectElement).value as Lang)}
              >
                {LANGS.map((l) => (
                  <option value={l}>{LANG_NAMES[l]}</option>
                ))}
              </select>
            </span>
          )}
          {added && (
            <>
              {added.senses.length === 0 && (
                <button class="btn btn-sm btn-primary" onClick={fill} disabled={filling || props.busy} data-testid="fill-added">
                  {filling ? 'Filling in…' : `Fill in “${added.lemma}” with Claude`}
                </button>
              )}
              <a class="btn btn-sm" href={`#/word/${added.id}`}>
                Open “{added.lemma}”
              </a>
            </>
          )}
          {props.isLast && (m.error?.retryable || m.stopped) && (
            <button class="btn btn-sm" onClick={props.onRetry} disabled={props.busy} data-testid="chat-retry">
              Try again
            </button>
          )}
        </div>
      )}
    </div>
  )
}
