import type { ComponentChildren, JSX } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { back } from '../router'
import { LANG_FLAGS, type Lang, type Source } from '../core/types'

export function TopBar(props: { title: string; backTo?: string | true; right?: ComponentChildren }) {
  return (
    <header class="topbar">
      {props.backTo && (
        <button
          class="back"
          aria-label="Back"
          onClick={() => back(typeof props.backTo === 'string' ? props.backTo : '/')}
        >
          ‹
        </button>
      )}
      <h1>{props.title}</h1>
      {props.right}
    </header>
  )
}

export function LangPill({ lang }: { lang: Lang }) {
  return <span class={`lang lang-${lang}`}>{LANG_FLAGS[lang]}</span>
}

export function SourceBadge({ src }: { src?: Source }) {
  if (!src || src === 'user') return null
  if (src === 'llm')
    return (
      <span class="badge badge-ai" title="Written by Claude: check it">
        AI
      </span>
    )
  if (src === 'wiktionary')
    return (
      <span class="badge" title="From Wiktionary (CC BY-SA)">
        Wikt
      </span>
    )
  return <span class="badge">{src}</span>
}

export function Seg<T extends string>(props: {
  value: T
  options: { value: T; label: string }[]
  onChange: (v: T) => void
  label?: string
}) {
  return (
    <div class="seg" role="radiogroup" aria-label={props.label}>
      {props.options.map((o) => (
        <button
          type="button"
          role="radio"
          aria-checked={props.value === o.value}
          class={props.value === o.value ? 'on' : ''}
          onClick={() => props.onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

export function Field(props: { label: string; children: ComponentChildren; hint?: string }) {
  if (!props.hint)
    return (
      <label class="field">
        <span>{props.label}</span>
        {props.children}
      </label>
    )
  return (
    <div class="field">
      <label class="field">
        <span>{props.label}</span>
        {props.children}
      </label>
      <small class="muted">{props.hint}</small>
    </div>
  )
}

export function Empty(props: { children: ComponentChildren }) {
  return <div class="empty">{props.children}</div>
}

// ---------------------------------------------------------------------------
// Toasts

type ToastMsg = { id: number; text: string; error?: boolean }
let toastListeners: ((t: ToastMsg[]) => void)[] = []
let toasts: ToastMsg[] = []
let toastSeq = 1

export function toast(text: string, opts: { error?: boolean; ms?: number } = {}) {
  const t = { id: toastSeq++, text, error: opts.error }
  toasts = [...toasts, t]
  toastListeners.forEach((l) => l(toasts))
  setTimeout(() => {
    toasts = toasts.filter((x) => x.id !== t.id)
    toastListeners.forEach((l) => l(toasts))
  }, opts.ms ?? (opts.error ? 6000 : 2600))
}

export function Toasts() {
  const [list, setList] = useState<ToastMsg[]>(toasts)
  useEffect(() => {
    toastListeners.push(setList)
    return () => {
      toastListeners = toastListeners.filter((l) => l !== setList)
    }
  }, [])
  return (
    <div class="toast-wrap" aria-live="polite">
      {list.map((t) => (
        <div class={`toast ${t.error ? 'error' : ''}`} key={t.id}>
          {t.text}
        </div>
      ))}
    </div>
  )
}

export function errorText(e: unknown): string {
  if (e instanceof Error) return e.message
  return String(e)
}

// ---------------------------------------------------------------------------
// Icons (inline SVG, stroke = currentColor)

const ICONS: Record<string, JSX.Element> = {
  today: <path d="M4 7h16M4 12h16M4 17h10" />,
  words: (
    <>
      <path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z" />
      <path d="M5 17a3 3 0 0 1 3-3h11" />
    </>
  ),
  sets: (
    <>
      <rect x="3" y="4" width="13" height="13" rx="2" />
      <path d="M8 21h11a2 2 0 0 0 2-2V8" />
    </>
  ),
  ask: (
    <>
      <path d="M4 5h16v11H9l-5 4z" />
      <path d="M9 10h6" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1" />
    </>
  ),
  speaker: (
    <>
      <path d="M4 9v6h4l5 4V5L8 9z" />
      <path d="M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  sync: (
    <>
      <path d="M20 11a8 8 0 0 0-14.3-4.9L4 8" />
      <path d="M4 4v4h4M4 13a8 8 0 0 0 14.3 4.9L20 16" />
      <path d="M20 20v-4h-4" />
    </>
  ),
}

export function Icon({ name, size = 24 }: { name: keyof typeof ICONS | string; size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      {ICONS[name] ?? null}
    </svg>
  )
}

/** Confirm wrapper so tests and iOS standalone both work. */
export function confirmAction(text: string): boolean {
  return window.confirm(text)
}
