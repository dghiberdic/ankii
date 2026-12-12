import { useMemo, useState } from 'preact/hooks'
import { db } from '../core/db'
import { useLive } from '../core/hooks'
import { displayForm, norm } from '../core/normalize'
import { addToSet, deleteSet, listSets, removeFromSet, saveSet } from '../core/repo'
import { getSettings } from '../core/settings'
import type { AnswerStyle, CardDir, Entry, StudyMode } from '../core/types'
import { href, navigate, type Route } from '../router'
import { Empty, LangPill, Seg, TopBar, confirmAction, toast } from '../ui/components'

export function SetsScreen() {
  const sets = useLive(() => listSets(), [])
  const [name, setName] = useState('')

  async function create(e: Event) {
    e.preventDefault()
    if (!name.trim()) return
    const s = await saveSet({ name })
    setName('')
    navigate(`/sets/${s.id}`)
  }

  return (
    <>
      <TopBar title="Word sets" />
      <main class="content stack">
        <form class="row" onSubmit={create}>
          <input
            class="grow"
            type="text"
            placeholder="New set name, e.g. German B1 — Wohnen"
            value={name}
            onInput={(e) => setName((e.target as HTMLInputElement).value)}
            aria-label="New set name"
          />
          <button class="btn btn-primary" type="submit" disabled={!name.trim()}>
            Create
          </button>
        </form>
        {sets && sets.length === 0 && (
          <Empty>Sets are ordered lists of words you can study in order, shuffled, or as a cram session.</Empty>
        )}
        {sets && sets.length > 0 && (
          <div class="list" data-testid="set-list">
            {sets.map((s) => (
              <a class="list-item" href={`#/sets/${s.id}`}>
                <div class="grow">
                  <div class="title">{s.name}</div>
                  <div class="sub">
                    {s.entryIds.length} words{s.description ? ` · ${s.description}` : ''}
                  </div>
                </div>
                <span class="chev">›</span>
              </a>
            ))}
          </div>
        )}
      </main>
    </>
  )
}

export function SetDetailScreen({ route }: { route: Route }) {
  const id = route.parts[1]
  const data = useLive(async () => {
    const set = await db.sets.get(id)
    if (!set || set.deleted) return null
    const all = (await db.entries.toArray()).filter((e) => !e.deleted)
    const byId = new Map(all.map((e) => [e.id, e]))
    const members = set.entryIds.map((x) => byId.get(x)).filter(Boolean) as Entry[]
    return { set, members, all }
  }, [id])
  const settings = useLive(() => getSettings(), [])
  const [mode, setMode] = useState<StudyMode>('linear')
  const [style, setStyle] = useState<AnswerStyle | null>(null)
  const [dirs, setDirs] = useState<'recog' | 'prod' | 'both'>('recog')
  const [adding, setAdding] = useState(false)
  const [q, setQ] = useState('')
  const [editing, setEditing] = useState(false)

  const candidates = useMemo(() => {
    if (!data || !q.trim()) return []
    const inSet = new Set(data.set.entryIds)
    const needle = q.trim().toLowerCase()
    return data.all
      .filter((e) => !inSet.has(e.id) && (e.lemma.toLowerCase().includes(needle) || e.norm.includes(norm(needle, e.lang))))
      .slice(0, 30)
  }, [data, q])

  if (data === undefined) return <TopBar title="Set" backTo="/sets" />
  if (data === null)
    return (
      <>
        <TopBar title="Set" backTo="/sets" />
        <main class="content">
          <Empty>This set was deleted.</Empty>
        </main>
      </>
    )

  const { set, members } = data
  const curStyle = style ?? settings?.answerStyle ?? 'flip'
  const dirList: CardDir[] = dirs === 'both' ? ['recog', 'prod'] : [dirs]

  async function move(i: number, delta: number) {
    const ids = [...set.entryIds]
    const j = i + delta
    if (j < 0 || j >= ids.length) return
    ;[ids[i], ids[j]] = [ids[j], ids[i]]
    await saveSet({ ...set, entryIds: ids })
  }

  async function remove() {
    if (!confirmAction(`Delete the set "${set.name}"? The words stay in your library.`)) return
    await deleteSet(set.id)
    navigate('/sets', { replace: true })
  }

  return (
    <>
      <TopBar
        title={set.name}
        backTo="/sets"
        right={
          <button class="btn btn-ghost btn-sm" onClick={() => setEditing(!editing)}>
            {editing ? 'Done' : 'Edit'}
          </button>
        }
      />
      <main class="content stack">
        {editing && (
          <section class="panel stack-sm">
            <input
              type="text"
              value={set.name}
              aria-label="Set name"
              onChange={(e) => saveSet({ ...set, name: (e.target as HTMLInputElement).value })}
            />
            <textarea
              placeholder="Description (optional)"
              value={set.description ?? ''}
              onChange={(e) => saveSet({ ...set, description: (e.target as HTMLTextAreaElement).value })}
            />
            <button class="btn btn-danger btn-sm" style="align-self:flex-start" onClick={remove}>
              Delete set
            </button>
          </section>
        )}

        <section class="panel stack-sm" data-testid="study-options">
          <div class="label">Study this set</div>
          <Seg
            label="Mode"
            value={mode}
            onChange={setMode}
            options={[
              { value: 'linear', label: 'In order' },
              { value: 'shuffle', label: 'Shuffle' },
              { value: 'srs', label: 'Due (SRS)' },
              { value: 'cram', label: 'Cram' },
            ]}
          />
          <p class="small muted" style="margin:0">
            {mode === 'linear' && 'Every word once, in the order below. Practice only: your review schedule is not changed.'}
            {mode === 'shuffle' && 'Every word once, in random order. Practice only.'}
            {mode === 'srs' && 'Only the cards from this set that are due, graded with FSRS (updates your schedule).'}
            {mode === 'cram' && 'Repeat until you know every word; missed words come back. Practice only.'}
          </p>
          <div class="row">
            <Seg
              label="Direction"
              value={dirs}
              onChange={setDirs}
              options={[
                { value: 'recog', label: 'Word → meaning' },
                { value: 'prod', label: 'Meaning → word' },
                { value: 'both', label: 'Both' },
              ]}
            />
          </div>
          <Seg
            label="Answer style"
            value={curStyle}
            onChange={setStyle}
            options={[
              { value: 'flip', label: 'Flip card' },
              { value: 'type', label: 'Type answer' },
              { value: 'choice', label: 'Multiple choice' },
            ]}
          />
          <a
            class={`btn btn-primary btn-block ${members.length ? '' : 'disabled'}`}
            href={href('/study', { set: set.id, mode, style: curStyle, dirs: dirList.join(',') })}
            data-testid="start-set-study"
            onClick={(e) => {
              if (!members.length) {
                e.preventDefault()
                toast('Add some words first')
              }
            }}
          >
            Start ({members.length} words)
          </a>
        </section>

        <div class="row-between">
          <div class="section-title">Words</div>
          <button class="btn btn-ghost btn-sm" onClick={() => setAdding(!adding)} data-testid="add-to-set">
            {adding ? 'Close' : '+ Add words'}
          </button>
        </div>

        {adding && (
          <section class="panel stack-sm">
            <input
              type="search"
              placeholder="Search your words"
              value={q}
              autocapitalize="off"
              onInput={(e) => setQ((e.target as HTMLInputElement).value)}
              aria-label="Search words to add"
            />
            {candidates.map((e) => (
              <button class="list-item" onClick={() => addToSet(set.id, [e.id])}>
                <LangPill lang={e.lang} />
                <span class="grow">{displayForm(e)}</span>
                <span class="muted">+ add</span>
              </button>
            ))}
            {q.trim() && candidates.length === 0 && (
              <p class="small muted">
                Not found.{' '}
                <a href={`#/words/new?lemma=${encodeURIComponent(q.trim())}`}>Create “{q.trim()}”</a>, then add it here.
              </p>
            )}
          </section>
        )}

        {members.length === 0 ? (
          <Empty>No words in this set yet.</Empty>
        ) : (
          <div class="list" data-testid="set-members">
            {members.map((e, i) => (
              <div class="list-item">
                <span class="muted small" style="width:1.6rem">
                  {i + 1}
                </span>
                <LangPill lang={e.lang} />
                <a class="grow" href={`#/word/${e.id}`} style="color:inherit">
                  {displayForm(e)}
                </a>
                {editing && (
                  <>
                    <button class="btn btn-sm btn-ghost" aria-label="Move up" onClick={() => move(i, -1)}>
                      ↑
                    </button>
                    <button class="btn btn-sm btn-ghost" aria-label="Move down" onClick={() => move(i, 1)}>
                      ↓
                    </button>
                    <button class="btn btn-sm btn-ghost btn-danger" aria-label="Remove from set" onClick={() => removeFromSet(set.id, [e.id])}>
                      ×
                    </button>
                  </>
                )}
              </div>
            ))}
          </div>
        )}
      </main>
    </>
  )
}
