// One card of a study session: front, answer input (flip / type / choice), back, grading.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { displayForm, type AnswerCheck } from '../../core/normalize'
import type { Settings } from '../../core/settings'
import type { AnswerStyle, StudyMode } from '../../core/types'
import { speak } from '../../speech'
import { checkTyped, choiceOptions, suggestedGrade, translationsOf, type LibIndex } from '../../srs/content'
import type { QueueItem } from '../../srs/queue'
import { GRADES, GRADE_LABELS, formatInterval, previewDue, type Grade } from '../../srs/scheduler'
import { LangPill, errorText, toast } from '../../ui/components'
import { ProdBack, ProdFront, RecogBack, RecogFront } from './faces'

const GRADE_CLASS: Record<Grade, string> = { 1: 'g-again', 2: 'g-hard', 3: 'g-good', 4: 'g-easy' }

export interface StudyCardProps {
  item: QueueItem
  idx: LibIndex
  settings: Settings
  mode: StudyMode
  style: AnswerStyle
  onAnswer: (grade: Grade, durationMs: number) => Promise<void>
}

export function StudyCard({ item, idx, settings, mode, style, onAnswer }: StudyCardProps) {
  const { entry, dir } = item
  const srs = mode === 'srs'
  const [revealed, setRevealed] = useState(false)
  const [typed, setTyped] = useState('')
  const [check, setCheck] = useState<AnswerCheck | null>(null)
  const [chosen, setChosen] = useState<number | null>(null)
  const [previews, setPreviews] = useState<{ at: number; due: Record<Grade, number> } | null>(null)
  const [busy, setBusy] = useState(false)
  const start = useRef(Date.now())
  const inputRef = useRef<HTMLInputElement>(null)

  const choices = useMemo(
    () => (style === 'choice' ? choiceOptions(idx, entry, dir, settings.nativeLang) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  )
  const canType = dir === 'prod' || translationsOf(idx, entry, settings.nativeLang).length > 0
  const eff: AnswerStyle = style === 'choice' && choices ? 'choice' : style === 'type' && canType ? 'type' : 'flip'
  const fellBack = eff !== style

  const suggested: Grade | null =
    eff === 'type' && check
      ? suggestedGrade(check.verdict)
      : eff === 'choice' && chosen !== null && choices
        ? choices[chosen].correct
          ? 3
          : 1
        : null

  const form = displayForm(entry)

  // Speech: the word is spoken when it appears (recognition) or is revealed (production).
  useEffect(() => {
    if (settings.autoSpeak && dir === 'recog') speak(form, entry.lang)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    if (revealed && settings.autoSpeak && dir === 'prod') speak(form, entry.lang)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealed])

  useEffect(() => {
    if (!srs || item.virtual) return
    const at = Date.now()
    previewDue(item.card.fsrs, new Date(at), settings.desiredRetention)
      .then((due) => setPreviews({ at, due }))
      .catch(() => setPreviews(null))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (eff === 'type') inputRef.current?.focus({ preventScroll: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function grade(g: Grade) {
    if (busy) return
    setBusy(true)
    try {
      await onAnswer(g, Math.min(Date.now() - start.current, 5 * 60 * 1000))
    } catch (e) {
      toast(errorText(e), { error: true })
      setBusy(false)
    }
  }

  function reveal() {
    setRevealed(true)
  }

  function submitTyped(e?: Event) {
    e?.preventDefault()
    if (!check) {
      const r = checkTyped(idx, entry, dir, typed, {
        requireArticle: settings.requireArticle,
        nativeLang: settings.nativeLang,
      })
      setCheck(r ?? { verdict: 'wrong', expected: form })
      inputRef.current?.blur()
      setRevealed(true)
    } else if (suggested) {
      void grade(practiceGrade(suggested))
    }
  }

  function giveUp() {
    setTyped('')
    setCheck({ verdict: 'wrong', expected: form })
    inputRef.current?.blur()
    setRevealed(true)
  }

  function pick(i: number) {
    if (revealed || !choices || i < 0 || i >= choices.length) return
    setChosen(i)
    setRevealed(true)
  }

  /** In practice modes only Missed (1) and Knew it (3) exist. */
  function practiceGrade(g: Grade): Grade {
    return srs ? g : g === 1 ? 1 : 3
  }

  // Desktop keyboard: Space/Enter show / accept, 1-4 grade (or pick a choice).
  const keyRef = useRef<(e: KeyboardEvent) => void>(() => {})
  keyRef.current = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || busy) return
    const t = e.target as HTMLElement | null
    const tag = t?.tagName
    const isEnterSpace = e.key === 'Enter' || e.key === ' '
    if ((tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') && !(t as HTMLInputElement).readOnly) return
    if (tag === 'INPUT' && e.key === 'Enter') return // the form's submit handles it
    if ((tag === 'BUTTON' || tag === 'A') && isEnterSpace) return // native activation
    const digit = /^[1-9]$/.test(e.key) ? Number(e.key) : 0

    if (!revealed) {
      if (eff === 'flip' && isEnterSpace) {
        e.preventDefault()
        reveal()
      } else if (eff === 'choice' && digit) {
        e.preventDefault()
        pick(digit - 1)
      } else if (eff === 'type' && isEnterSpace) {
        e.preventDefault()
        inputRef.current?.focus()
      }
      return
    }
    if (isEnterSpace) {
      e.preventDefault()
      void grade(practiceGrade(suggested ?? 3))
    } else if (digit >= 1 && digit <= 4) {
      e.preventDefault()
      void grade(practiceGrade(digit as Grade))
    }
  }
  useEffect(() => {
    const h = (e: KeyboardEvent) => keyRef.current(e)
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [])

  const front =
    dir === 'recog' ? <RecogFront entry={entry} /> : <ProdFront entry={entry} idx={idx} nativeLang={settings.nativeLang} />
  const back =
    dir === 'recog' ? <RecogBack entry={entry} idx={idx} nativeLang={settings.nativeLang} /> : <ProdBack entry={entry} />

  const answerLang = dir === 'prod' ? entry.lang : translationsOf(idx, entry, settings.nativeLang)[0]?.lang

  return (
    <div class="st-card">
      <div class={`flash st-flash ${revealed ? 'revealed' : ''}`} data-testid="flash" data-dir={dir} data-revealed={revealed}>
        {front}
        {revealed && <hr />}
        {revealed && eff === 'type' && check && <TypedVerdict check={check} typed={typed} />}
        {revealed && eff === 'choice' && choices && chosen !== null && (
          <div class={`center ${choices[chosen].correct ? 'verdict-exact' : 'verdict-wrong'}`} data-testid="verdict">
            {choices[chosen].correct ? 'Correct' : (
              <>
                Not quite: you picked <span lang={choices[chosen].lang}>{choices[chosen].label}</span>
              </>
            )}
          </div>
        )}
        {revealed && back}
        {revealed && (
          <a class="st-edit small muted" href={`#/word/${entry.id}`}>
            Open word
          </a>
        )}
      </div>

      <div class="st-actions">
        {fellBack && !revealed && (
          <p class="small muted center st-note">
            {style === 'choice' ? 'Not enough words for multiple choice: flip this one.' : 'No translation to type: flip this one.'}
          </p>
        )}

        {!revealed && eff === 'flip' && (
          <button class="btn btn-primary btn-block st-big" onClick={reveal} data-testid="show-answer">
            Show answer
          </button>
        )}

        {eff === 'type' && (
          <form class="st-type" onSubmit={submitTyped}>
            <input
              ref={inputRef}
              type="text"
              value={typed}
              readOnly={!!check}
              class={check ? `st-typed verdict-${check.verdict}` : ''}
              lang={answerLang}
              placeholder={dir === 'prod' ? `Type the word${settings.requireArticle && entry.lang === 'de' && entry.pos === 'noun' ? ' with its article' : ''}` : 'Type the meaning'}
              autocomplete="off"
              autocapitalize="off"
              autocorrect="off"
              spellcheck={false}
              enterkeyhint={check ? 'next' : 'done'}
              aria-label="Your answer"
              onInput={(e) => setTyped((e.target as HTMLInputElement).value)}
              data-testid="answer-input"
            />
            {!check && (
              <div class="grid-2">
                <button type="button" class="btn" onClick={giveUp}>
                  Don't know
                </button>
                <button type="submit" class="btn btn-primary" data-testid="check-answer" disabled={!typed.trim()}>
                  Check
                </button>
              </div>
            )}
          </form>
        )}

        {!revealed && eff === 'choice' && choices && (
          <div class="st-options">
            {choices.map((o, i) => (
              <button
                class="btn st-option"
                onClick={() => pick(i)}
                data-testid="choice-option"
                data-correct={o.correct ? 'true' : undefined}
              >
                <span class="st-key">{i + 1}</span>
                {o.lang && o.lang !== entry.lang && dir === 'recog' && <LangPill lang={o.lang} />}
                <span lang={o.lang}>{o.label}</span>
              </button>
            ))}
          </div>
        )}

        {revealed &&
          (srs ? (
            <div class="grades" role="group" aria-label="How well did you know it?">
              {GRADES.map((g) => (
                <button
                  class={`btn ${GRADE_CLASS[g]} ${suggested === g ? 'st-suggested' : ''}`}
                  onClick={() => grade(g)}
                  disabled={busy}
                  data-testid={`grade-${g}`}
                >
                  {GRADE_LABELS[g]}
                  <small>{previews ? formatInterval(previews.due[g] - previews.at) : ' '}</small>
                </button>
              ))}
            </div>
          ) : (
            <div class="grid-2 st-practice">
              <button
                class={`btn g-again st-big ${suggested === 1 ? 'st-suggested' : ''}`}
                onClick={() => grade(1)}
                disabled={busy}
                data-testid="missed"
              >
                Missed
              </button>
              <button
                class={`btn g-good st-big ${suggested && suggested > 1 ? 'st-suggested' : ''}`}
                onClick={() => grade(3)}
                disabled={busy}
                data-testid="knew"
              >
                Knew it
              </button>
            </div>
          ))}

        <p class="st-keys small muted center">
          {!revealed
            ? eff === 'flip'
              ? 'Space: show answer'
              : eff === 'choice'
                ? 'Keys 1–4: pick an answer'
                : 'Enter: check'
            : srs
              ? '1 Again · 2 Hard · 3 Good · 4 Easy · Space: ' + GRADE_LABELS[suggested ?? 3]
              : `1 Missed · 3 Knew it · Space: ${suggested === 1 ? 'Missed' : 'Knew it'}`}
        </p>
      </div>
    </div>
  )
}

function TypedVerdict({ check, typed }: { check: AnswerCheck; typed: string }) {
  return (
    <div class="center stack-sm" data-testid="verdict">
      <div class={`verdict-${check.verdict}`}>
        {check.verdict === 'exact' ? 'Correct' : check.verdict === 'close' ? 'Almost' : typed.trim() ? 'Not quite' : 'Answer'}
      </div>
      {check.note && <div class="small">{check.note}</div>}
      {check.verdict !== 'exact' && typed.trim() && (
        <div class="small muted">
          You typed: <s>{typed}</s>
        </div>
      )}
    </div>
  )
}
