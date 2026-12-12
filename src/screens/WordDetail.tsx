import { useState } from 'preact/hooks'
import { enrichEntry } from '../claude/enrich'
import { db, getLocal } from '../core/db'
import { applyEnrichment } from '../core/enrichApply'
import { useLive } from '../core/hooks'
import { displayForm } from '../core/normalize'
import {
  addRelation,
  addToSet,
  deleteEntry,
  deleteRelation,
  getEntry,
  listSets,
  relationsOf,
  removeFromSet,
  saveEntry,
  type RelationView,
} from '../core/repo'
import {
  LANGS,
  LANG_NAMES,
  RELATION_LABELS,
  RELATION_TYPES,
  type Entry,
  type Lang,
  type RelationType,
} from '../core/types'
import { navigate, type Route } from '../router'
import { canSpeak, speak } from '../speech'
import { Empty, Icon, LangPill, SourceBadge, TopBar, confirmAction, errorText, toast } from '../ui/components'
import { Markdown } from '../ui/markdown'

const WIKT_LANG: Record<Lang, string> = { en: 'English', ro: 'Romanian', de: 'German' }

export function grammarLine(e: Entry): string {
  const g = e.grammar ?? {}
  const parts: string[] = []
  if (e.pos) parts.push(e.pos)
  if (g.gender) parts.push({ m: 'masculine', f: 'feminine', n: 'neuter' }[g.gender] ?? g.gender)
  if (g.plural) parts.push(`pl. ${g.plural}`)
  if (g.genitive) parts.push(`gen. ${g.genitive}`)
  if (g.definite) parts.push(`def. ${g.definite}`)
  if (g.verbForms) parts.push(g.verbForms)
  if (g.separable) parts.push('separable')
  if (g.governs) parts.push(g.governs)
  if (g.note) parts.push(g.note)
  return parts.join(' · ')
}

export function WordDetailScreen({ route }: { route: Route }) {
  const id = route.parts[1]
  const entry = useLive(() => getEntry(id), [id])
  const rels = useLive(() => relationsOf(id), [id])
  const sets = useLive(() => listSets(), [])
  const cards = useLive(async () => (await db.cards.where('entryId').equals(id).toArray()).filter((c) => !c.deleted), [id])
  const hasKey = useLive(() => getLocal<string>('anthropicKey', ''), [])
  const [busy, setBusy] = useState(false)
  const isNew = route.query.get('new') === '1'

  if (entry === undefined) {
    return (
      <>
        <TopBar title="Word" backTo="/words" />
        <main class="content">
          <Empty>Loading… If this stays, the word may have been deleted.</Empty>
        </main>
      </>
    )
  }

  async function enrich() {
    if (!entry) return
    setBusy(true)
    try {
      const r = await enrichEntry({ lang: entry.lang, lemma: entry.lemma, pos: entry.pos })
      await applyEnrichment(entry.id, r)
      toast('Filled in by Claude — check the AI-marked parts')
      if (isNew) navigate(`/word/${entry.id}`, { replace: true })
    } catch (e) {
      toast(errorText(e), { error: true })
    } finally {
      setBusy(false)
    }
  }

  async function remove() {
    if (!entry || !confirmAction(`Delete "${entry.lemma}"? Its review history stays, links to it become placeholders.`)) return
    await deleteEntry(entry.id)
    toast('Deleted')
    navigate('/words', { replace: true })
  }

  const grouped = new Map<string, RelationView[]>()
  for (const r of rels ?? []) {
    const key = r.label
    grouped.set(key, [...(grouped.get(key) ?? []), r])
  }
  const memberOf = new Set((sets ?? []).filter((s) => s.entryIds.includes(id)).map((s) => s.id))

  return (
    <>
      <TopBar
        title={entry.lemma}
        backTo="/words"
        right={
          <a class="btn btn-ghost btn-sm" href={`#/word/${entry.id}/edit`}>
            Edit
          </a>
        }
      />
      <main class="content stack">
        <section class="stack-sm">
          <div class="row">
            <LangPill lang={entry.lang} />
            <span class="muted small">{LANG_NAMES[entry.lang]}</span>
            {entry.ipa && (
              <span class="muted small">
                /{entry.ipa.replace(/^\/|\/$/g, '')}/ <SourceBadge src={entry.provenance.ipa} />
              </span>
            )}
          </div>
          <div class="row">
            <div class="word-title grow" lang={entry.lang} data-testid="word-title">
              {displayForm(entry)}
            </div>
            {canSpeak() && (
              <button
                class="btn btn-ghost btn-icon"
                aria-label="Pronounce"
                onClick={() => speak(displayForm(entry), entry.lang) || toast('No voice for this language on this device')}
              >
                <Icon name="speaker" />
              </button>
            )}
          </div>
          {grammarLine(entry) && (
            <div class="word-sub">
              {grammarLine(entry)} <SourceBadge src={entry.provenance.grammar ?? entry.provenance.pos} />
            </div>
          )}
        </section>

        {(isNew || (entry.senses.length === 0 && !rels?.length)) && (
          <div class="banner stack-sm">
            {hasKey ? (
              <>
                <span>Let Claude fill in meaning, grammar, examples, etymology and links?</span>
                <div class="row">
                  <button class="btn btn-primary btn-sm" onClick={enrich} disabled={busy} data-testid="enrich">
                    {busy ? 'Asking Claude…' : 'Fill in with Claude'}
                  </button>
                  <a class="btn btn-sm" href={`#/word/${entry.id}/edit`}>
                    Write it myself
                  </a>
                </div>
              </>
            ) : (
              <span>
                Add the meaning yourself (<a href={`#/word/${entry.id}/edit`}>edit</a>) or add a Claude API key in{' '}
                <a href="#/settings">Settings</a> to fill it in automatically.
              </span>
            )}
          </div>
        )}

        {entry.senses.length > 0 && (
          <section class="panel stack-sm" data-testid="senses">
            {entry.senses.map((s, i) => (
              <div class="stack-sm">
                <div>
                  {entry.senses.length > 1 && <b>{i + 1}. </b>}
                  {s.def} <SourceBadge src={s.src} />
                </div>
                {s.examples.map((ex) => (
                  <div class="small" style="padding-left:.8rem;border-left:3px solid var(--line)">
                    <i lang={entry.lang}>{ex.text}</i>
                    {ex.tr && <div class="muted">{ex.tr}</div>}
                  </div>
                ))}
              </div>
            ))}
          </section>
        )}

        <section class="stack-sm" data-testid="relations">
          <div class="section-title">Connections</div>
          {[...grouped.entries()].map(([label, list]) => (
            <div class="stack-sm">
              <div class="label">
                {label === 'derivatives'
                  ? 'Derivatives'
                  : RELATION_LABELS[label as RelationType] ?? label}
              </div>
              <div class="row">
                {list.map((r) => (
                  <RelChip r={r} />
                ))}
              </div>
            </div>
          ))}
          {!rels?.length && <p class="muted small">No connections yet.</p>}
          <AddRelation entry={entry} />
        </section>

        {entry.etymology && (
          <section class="stack-sm">
            <div class="section-title">
              Word history <SourceBadge src={entry.provenance.etymology} />
            </div>
            <Markdown text={entry.etymology} />
          </section>
        )}

        {entry.notes && (
          <section class="stack-sm">
            <div class="section-title">
              Notes <SourceBadge src={entry.provenance.notes} />
            </div>
            <Markdown text={entry.notes} />
          </section>
        )}

        {entry.tags.length > 0 && (
          <div class="row">
            {entry.tags.map((t) => (
              <a class="chip" href={`#/words?tag=${encodeURIComponent(t)}`}>
                #{t}
              </a>
            ))}
          </div>
        )}

        <section class="stack-sm">
          <div class="section-title">Sets</div>
          <div class="row">
            {(sets ?? []).map((s) => (
              <button
                class="chip"
                style={memberOf.has(s.id) ? 'background:var(--primary-soft);border-color:var(--primary)' : ''}
                onClick={() => (memberOf.has(s.id) ? removeFromSet(s.id, [id]) : addToSet(s.id, [id]))}
                aria-pressed={memberOf.has(s.id)}
              >
                {memberOf.has(s.id) ? '✓ ' : '+ '}
                {s.name}
              </button>
            ))}
            {!sets?.length && (
              <span class="muted small">
                No sets yet. <a href="#/sets">Create one</a>.
              </span>
            )}
          </div>
        </section>

        <section class="stack-sm">
          <div class="section-title">Review</div>
          <label class="check">
            <input
              type="checkbox"
              checked={entry.study}
              onChange={(e) => saveEntry({ ...entry, study: (e.target as HTMLInputElement).checked })}
            />
            Include in spaced-repetition reviews
          </label>
          {cards?.map((c) => (
            <div class="small muted">
              {c.dir === 'recog' ? 'Recognise (word → meaning)' : 'Produce (meaning → word)'}:{' '}
              {c.suspended
                ? 'paused'
                : c.fsrs.reps === 0
                  ? 'new'
                  : `due ${new Date(c.due).toLocaleDateString()} · ${c.fsrs.reps} reviews, ${c.fsrs.lapses} lapses`}
            </div>
          ))}
        </section>

        <div class="grid-2">
          <a class="btn" href={`#/ask?word=${entry.id}`}>
            Ask Claude
          </a>
          <button class="btn" onClick={enrich} disabled={busy || !hasKey}>
            {busy ? 'Asking…' : 'Fill gaps with Claude'}
          </button>
          <a
            class="btn"
            href={`https://en.wiktionary.org/wiki/${encodeURIComponent(entry.lemma)}#${WIKT_LANG[entry.lang]}`}
            target="_blank"
            rel="noopener noreferrer"
          >
            Wiktionary ↗
          </a>
          <button class="btn btn-danger" onClick={remove}>
            Delete
          </button>
        </div>
      </main>
    </>
  )
}

function RelChip({ r }: { r: RelationView }) {
  const content = (
    <>
      <LangPill lang={r.other.lang} />
      <span lang={r.other.lang}>{r.other.lemma}</span>
      <SourceBadge src={r.src} />
    </>
  )
  return (
    <span class={`chip ${r.other.entryId ? '' : 'stub'}`} title={r.note ?? ''}>
      {r.other.entryId ? (
        <a href={`#/word/${r.other.entryId}`} class="row" style="gap:.3rem;color:inherit">
          {content}
        </a>
      ) : (
        <a
          href={`#/words/new?lang=${r.other.lang}&lemma=${encodeURIComponent(r.other.lemma)}`}
          class="row"
          style="gap:.3rem;color:inherit"
          title="Not in your words yet — tap to add"
        >
          {content} <span class="muted">+</span>
        </a>
      )}
      <button
        class="x"
        aria-label={`Remove link to ${r.other.lemma}`}
        onClick={() => confirmAction(`Remove the link to "${r.other.lemma}"?`) && deleteRelation(r.relationId)}
      >
        ×
      </button>
    </span>
  )
}

function AddRelation({ entry }: { entry: Entry }) {
  const [open, setOpen] = useState(false)
  const [type, setType] = useState<RelationType>('translation')
  const [lang, setLang] = useState<Lang>(entry.lang === 'en' ? 'ro' : 'en')
  const [text, setText] = useState('')

  if (!open)
    return (
      <button class="btn btn-sm" style="align-self:flex-start" onClick={() => setOpen(true)} data-testid="add-link">
        + Add connection
      </button>
    )

  async function submit(e: Event) {
    e.preventDefault()
    const items = text
      .split(/[,;]/)
      .map((s) => s.trim())
      .filter(Boolean)
    let added = 0
    for (const it of items) {
      const r = await addRelation(entry.id, type, lang, it)
      if (r) added++
    }
    toast(added ? `Linked ${added} word${added > 1 ? 's' : ''}` : 'Already linked')
    setText('')
  }

  return (
    <form class="panel stack-sm" onSubmit={submit}>
      <div class="grid-2">
        <label class="field">
          <span>Type</span>
          <select
            value={type}
            onChange={(e) => {
              const t = (e.target as HTMLSelectElement).value as RelationType
              setType(t)
              if (t !== 'translation' && t !== 'cognate') setLang(entry.lang)
              else if (lang === entry.lang) setLang(entry.lang === 'en' ? 'ro' : 'en')
            }}
          >
            {RELATION_TYPES.map((t) => (
              <option value={t}>{t === 'derived' ? 'derived from' : t}</option>
            ))}
          </select>
        </label>
        <label class="field">
          <span>Language</span>
          <select value={lang} onChange={(e) => setLang((e.target as HTMLSelectElement).value as Lang)}>
            {LANGS.map((l) => (
              <option value={l}>{LANG_NAMES[l]}</option>
            ))}
          </select>
        </label>
      </div>
      <input
        type="text"
        placeholder="word, or several separated by commas"
        value={text}
        lang={lang}
        autocapitalize="off"
        onInput={(e) => setText((e.target as HTMLInputElement).value)}
        aria-label="Linked word"
      />
      <div class="row">
        <button class="btn btn-primary btn-sm" type="submit" disabled={!text.trim()}>
          Link
        </button>
        <button class="btn btn-sm" type="button" onClick={() => setOpen(false)}>
          Done
        </button>
      </div>
    </form>
  )
}
