import { useState } from 'preact/hooks'
import { db } from '../core/db'
import { useLive } from '../core/hooks'
import { findEntry, listSets, saveEntry } from '../core/repo'
import { getSettings } from '../core/settings'
import { LANGS, type Lang } from '../core/types'
import { href, navigate } from '../router'
import { dueSummary } from '../srs/queue'
import { syncNow, useSyncStatus } from '../sync'
import { Icon, LangPill, Seg, TopBar, errorText, toast } from '../ui/components'

function timeAgo(ms?: number): string {
  if (!ms) return 'never'
  const s = Math.round((Date.now() - ms) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  return `${Math.round(s / 86400)} d ago`
}

export function HomeScreen() {
  const summary = useLive(() => dueSummary(), [])
  const counts = useLive(async () => {
    const entries = (await db.entries.toArray()).filter((e) => !e.deleted)
    const by: Record<Lang, number> = { en: 0, ro: 0, de: 0 }
    for (const e of entries) by[e.lang]++
    return { total: entries.length, by }
  }, [])
  const sets = useLive(() => listSets(), [])
  const settings = useLive(() => getSettings(), [])
  const sync = useSyncStatus()

  return (
    <>
      <TopBar
        title="ankii"
        right={
          sync.state !== 'off' ? (
            <button
              class="btn btn-ghost btn-sm"
              title={sync.message ?? ''}
              onClick={async () => {
                await syncNow({ reason: 'manual' })
                if (sync.offline) toast('Offline — will sync when you are back online')
              }}
              data-testid="sync-status"
            >
              <Icon name="sync" size={18} />
              {sync.state === 'syncing'
                ? 'Syncing…'
                : sync.offline
                  ? 'Offline'
                  : sync.state === 'error'
                    ? 'Sync error'
                    : timeAgo(sync.lastSyncAt)}
            </button>
          ) : null
        }
      />
      <main class="content stack">
        <section class="panel stack">
          <div class="grid-3" style="display:grid;grid-template-columns:repeat(3,1fr);gap:.5rem">
            <div class="stat" data-testid="stat-due">
              <b>{summary?.due ?? '–'}</b>
              <span>due</span>
            </div>
            <div class="stat" data-testid="stat-new">
              <b>{summary?.newToday ?? '–'}</b>
              <span>new today</span>
            </div>
            <div class="stat" data-testid="stat-words">
              <b>{counts?.total ?? '–'}</b>
              <span>words</span>
            </div>
          </div>
          <a
            class="btn btn-primary btn-block"
            href={href('/study', { mode: 'srs', style: settings?.answerStyle })}
            data-testid="study-now"
          >
            {summary && summary.due + summary.newToday > 0 ? `Study ${summary.due + summary.newToday} cards` : 'Study'}
          </a>
          {counts && counts.total > 0 && (
            <div class="row small muted">
              {LANGS.filter((l) => counts.by[l]).map((l) => (
                <span>
                  <LangPill lang={l} /> {counts.by[l]}
                </span>
              ))}
            </div>
          )}
        </section>

        <QuickAdd defaultLang={settings?.nativeLang === 'en' ? 'de' : 'en'} />

        <div class="row-between">
          <div class="section-title">Word sets</div>
          <a class="btn btn-ghost btn-sm" href="#/sets">
            All sets
          </a>
        </div>
        {sets && sets.length > 0 ? (
          <div class="list">
            {sets.slice(0, 6).map((s) => (
              <a class="list-item" href={`#/sets/${s.id}`}>
                <div class="grow">
                  <div class="title">{s.name}</div>
                  <div class="sub">{s.entryIds.length} words</div>
                </div>
                <span class="chev">›</span>
              </a>
            ))}
          </div>
        ) : (
          <p class="muted small">
            Group words into sets to study them in order, shuffled or crammed. <a href="#/sets">Create a set</a>.
          </p>
        )}

        {counts && counts.total === 0 && (
          <section class="panel stack-sm">
            <h2>Getting started</h2>
            <p class="small">
              Add a word above, or <a href="#/import">import a word list</a> from Anki, Quizlet, a spreadsheet or
              plain text. Add your Claude API key in <a href="#/settings">Settings</a> to fill in definitions and ask
              questions, and set up GitHub sync there to use the same words on your phone and PC.
            </p>
          </section>
        )}
      </main>
    </>
  )
}

function QuickAdd({ defaultLang }: { defaultLang: Lang }) {
  const [lang, setLang] = useState<Lang | null>(null)
  const [text, setText] = useState('')
  const cur = lang ?? defaultLang

  async function add(e: Event) {
    e.preventDefault()
    const lemma = text.trim()
    if (!lemma) return
    try {
      const existing = await findEntry(cur, lemma)
      if (existing) {
        toast(`"${existing.lemma}" is already in your words`)
        navigate(`/word/${existing.id}`)
        return
      }
      const saved = await saveEntry({ lang: cur, lemma })
      setText('')
      navigate(`/word/${saved.id}?new=1`)
    } catch (err) {
      toast(errorText(err), { error: true })
    }
  }

  return (
    <form class="panel stack-sm" onSubmit={add} data-testid="quick-add">
      <div class="row-between">
        <h2 style="margin:0">Add a word</h2>
        <Seg
          label="Language"
          value={cur}
          onChange={setLang}
          options={LANGS.map((l) => ({ value: l, label: l.toUpperCase() }))}
        />
      </div>
      <div class="row">
        <input
          class="grow"
          type="text"
          placeholder={cur === 'de' ? 'z.B. Haus' : cur === 'ro' ? 'de ex. casă' : 'e.g. serendipity'}
          value={text}
          autocapitalize="off"
          autocomplete="off"
          spellcheck={false}
          lang={cur}
          onInput={(e) => setText((e.target as HTMLInputElement).value)}
          aria-label="New word"
        />
        <button class="btn btn-primary btn-icon" type="submit" aria-label="Add word">
          <Icon name="plus" />
        </button>
      </div>
    </form>
  )
}
