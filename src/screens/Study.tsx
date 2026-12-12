// Study session screen.
// Route: #/study?set=<setId|''>&mode=srs|linear|shuffle|cram&dirs=recog,prod&style=flip|type|choice
import { useEffect, useState } from 'preact/hooks'
import { db } from '../core/db'
import { getSettings, type Settings } from '../core/settings'
import { CARD_DIRS, type AnswerStyle, type CardDir, type StudyMode } from '../core/types'
import { back, href, type Route } from '../router'
import { loadLibIndex, type LibIndex } from '../srs/content'
import { buildQueue, dueSummary, startOfDay, todayCounts, type DueSummary } from '../srs/queue'
import { GRADES, GRADE_LABELS, formatInterval, type Grade } from '../srs/scheduler'
import { StudySession } from '../srs/session'
import { Empty, TopBar, errorText, toast } from '../ui/components'
import { StudyCard } from './study/StudyCard'
import './study.css'

const MODES: StudyMode[] = ['srs', 'linear', 'shuffle', 'cram']
const STYLES: AnswerStyle[] = ['flip', 'type', 'choice']
const MODE_LABELS: Record<StudyMode, string> = {
  srs: 'Review',
  linear: 'In order',
  shuffle: 'Shuffle',
  cram: 'Cram',
}

interface Loaded {
  settings: Settings
  idx: LibIndex
  session: StudySession
  setName: string | null
  dirs: CardDir[]
  style: AnswerStyle
  /** Filled when there is nothing to study. */
  empty?: { summary: DueSummary; newLimitReached: boolean }
}

function parseDirs(s: string | null): CardDir[] | null {
  if (!s) return null
  const list = s.split(',').filter((d): d is CardDir => (CARD_DIRS as string[]).includes(d))
  return list.length ? [...new Set(list)] : null
}

export function StudyScreen({ route }: { route: Route }) {
  const q = route.query
  const setId = q.get('set') || undefined
  const modeParam = q.get('mode') as StudyMode | null
  const mode: StudyMode = modeParam && MODES.includes(modeParam) ? modeParam : 'srs'
  const styleParam = q.get('style') as AnswerStyle | null
  const dirsParam = parseDirs(q.get('dirs'))

  const [run, setRun] = useState(0)
  const [data, setData] = useState<Loaded | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [, setTick] = useState(0)
  const rerender = () => setTick((t) => t + 1)

  useEffect(() => {
    let alive = true
    setData(null)
    ;(async () => {
      const settings = await getSettings()
      const dirs = dirsParam ?? settings.studyDirs
      const style = styleParam && STYLES.includes(styleParam) ? styleParam : settings.answerStyle
      const idx = await loadLibIndex()
      const items = await buildQueue({ setId, mode, dirs, index: idx })
      const set = setId ? await db.sets.get(setId) : undefined
      const session = new StudySession(items, { mode })
      let empty: Loaded['empty']
      if (!items.length) {
        const summary = await dueSummary(setId)
        const done = await todayCounts()
        empty = { summary, newLimitReached: done.newDone >= settings.dailyNew }
      }
      if (alive) setData({ settings, idx, session, setName: set && !set.deleted ? set.name : null, dirs, style, empty })
    })().catch((e) => alive && setError(errorText(e)))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run])

  const backTo = setId ? `/sets/${setId}` : '/'
  const session = data?.session
  const title = data?.setName ? `${data.setName} · ${MODE_LABELS[mode]}` : mode === 'srs' ? 'Review' : `Practice · ${MODE_LABELS[mode]}`

  async function onAnswer(g: Grade, durationMs: number) {
    if (!session) return
    await session.answer(g, { durationMs })
    rerender()
  }

  async function onUndo() {
    if (!session) return
    try {
      if (await session.undo()) rerender()
    } catch (e) {
      toast(errorText(e), { error: true })
    }
  }

  // Ctrl/Cmd+Z undoes the last answer.
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        const tag = (e.target as HTMLElement | null)?.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA') return
        e.preventDefault()
        void onUndo()
      }
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  })

  const progress = session?.progress
  const pct = progress && progress.total ? Math.round((progress.done / progress.total) * 100) : 0

  return (
    <>
      <TopBar
        title={title}
        backTo={backTo}
        right={
          session && session.unique > 0 ? (
            <button
              class="btn btn-ghost btn-sm"
              onClick={onUndo}
              disabled={!session.canUndo}
              data-testid="undo"
              aria-label="Undo last answer"
              title="Undo last answer (Ctrl+Z)"
            >
              ↶ Undo
            </button>
          ) : null
        }
      />
      <main class="content st-main">
        {error ? (
          <Empty>Could not start the session: {error}</Empty>
        ) : !data || !session ? (
          <Empty>Loading…</Empty>
        ) : data.empty ? (
          <EmptyState data={data} setId={setId} mode={mode} />
        ) : session.finished ? (
          <DoneScreen
            session={session}
            mode={mode}
            setId={setId}
            onMore={() => setRun((r) => r + 1)}
            onBack={() => back(backTo)}
          />
        ) : (
          <div class="st-session">
            <div class="st-progress-row">
              <div class="progress grow" role="progressbar" aria-valuemin={0} aria-valuemax={progress!.total} aria-valuenow={progress!.done}>
                <div style={{ width: `${pct}%` }} />
              </div>
              <span class="small muted" data-testid="progress-count">
                {progress!.done}/{progress!.total}
              </span>
            </div>
            <StudyCard
              key={session.seq}
              item={session.current!}
              idx={data.idx}
              settings={data.settings}
              mode={mode}
              style={data.style}
              onAnswer={onAnswer}
            />
          </div>
        )}
      </main>
    </>
  )
}

function practiceLinks(setId: string | undefined, dirs: CardDir[], style: AnswerStyle) {
  return (['linear', 'shuffle', 'cram'] as StudyMode[]).map((m) => (
    <a class="btn" href={href('/study', { set: setId, mode: m, dirs: dirs.join(','), style })}>
      {MODE_LABELS[m]}
    </a>
  ))
}

function EmptyState({ data, setId, mode }: { data: Loaded; setId?: string; mode: StudyMode }) {
  const { summary, newLimitReached } = data.empty!
  const now = Date.now()
  if (mode !== 'srs' || summary.total === 0) {
    return (
      <div class="st-empty stack" data-testid="study-empty">
        <h2>Nothing to study here yet</h2>
        <p class="muted">
          {setId
            ? 'This set has no words you can study in the chosen directions.'
            : 'Add some words first, then come back to study them.'}
        </p>
        <div class="grid-2">
          <a class="btn btn-primary" href={setId ? `#/sets/${setId}` : '#/words'}>
            {setId ? 'Open the set' : 'Add words'}
          </a>
          <a class="btn" href="#/sets">
            Word sets
          </a>
        </div>
      </div>
    )
  }
  return (
    <div class="st-empty stack" data-testid="study-empty">
      <h2>All caught up</h2>
      <p>
        Nothing is due right now.
        {summary.nextDue && (
          <>
            {' '}
            Next review in <b>{formatInterval(summary.nextDue - now)}</b>{' '}
            <span class="muted">
              ({formatWhen(summary.nextDue, now)})
            </span>
            .
          </>
        )}
      </p>
      {newLimitReached && (
        <p class="small muted">
          You reached today's limit of {data.settings.dailyNew} new cards. You can change it in{' '}
          <a href="#/settings">Settings</a>.
        </p>
      )}
      <div class="section-title">Practise anyway (does not change your schedule)</div>
      <div class="st-practice-links">{practiceLinks(setId, data.dirs, data.style)}</div>
      <a class="btn btn-ghost" href="#/sets">
        Browse word sets
      </a>
    </div>
  )
}

function DoneScreen(props: {
  session: StudySession
  mode: StudyMode
  setId?: string
  onMore: () => void
  onBack: () => void
}) {
  const { session, mode, setId } = props
  const [more, setMore] = useState<number | null>(null)
  useEffect(() => {
    if (mode !== 'srs') return
    dueSummary(setId)
      .then((s) => setMore(s.due + s.newToday))
      .catch(() => setMore(0))
  }, [])

  const c = session.counts
  return (
    <div class="st-done stack" data-testid="session-done">
      <h2 class="center">{mode === 'cram' ? 'You know them all!' : 'Session complete'}</h2>
      <p class="center muted">
        {session.done} answer{session.done === 1 ? '' : 's'} · {session.unique} card{session.unique === 1 ? '' : 's'}
      </p>
      {mode === 'srs' ? (
        <div class="grid-4">
          {GRADES.map((g) => (
            <div class={`stat st-stat-${g}`} data-testid={`count-${g}`}>
              <b>{c[g]}</b>
              <span>{GRADE_LABELS[g]}</span>
            </div>
          ))}
        </div>
      ) : (
        <div class="grid-2">
          <div class="stat st-stat-3" data-testid="count-knew">
            <b>{c[2] + c[3] + c[4]}</b>
            <span>Knew it</span>
          </div>
          <div class="stat st-stat-1" data-testid="count-missed">
            <b>{c[1]}</b>
            <span>Missed</span>
          </div>
        </div>
      )}
      <div class="stack-sm">
        {mode === 'srs' && more !== null && more > 0 && (
          <button class="btn btn-primary btn-block" onClick={props.onMore} data-testid="study-more">
            Study more ({more})
          </button>
        )}
        {mode !== 'srs' && (
          <button class="btn btn-primary btn-block" onClick={props.onMore} data-testid="study-more">
            Go again
          </button>
        )}
        <button class="btn btn-block" onClick={props.onBack} data-testid="done-back">
          Back
        </button>
      </div>
    </div>
  )
}

function formatWhen(t: number, now: number): string {
  const d = new Date(t)
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  if (startOfDay(t) === startOfDay(now)) return `today ${time}`
  if (t - now < 6 * 86400000) return d.toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' })
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric' })
}
