import { useMemo, useState } from 'preact/hooks'
import { db } from '../core/db'
import { useLive } from '../core/hooks'
import { addToSet, listSets, saveSet } from '../core/repo'
import { displayForm, norm } from '../core/normalize'
import { LANGS, type Entry, type Lang } from '../core/types'
import type { Route } from '../router'
import { Empty, Icon, LangPill, Seg, TopBar, toast } from '../ui/components'

type LangFilter = Lang | 'all'
type Sort = 'recent' | 'az'

/** Everything the list needs in one live query: entries plus a one-line gloss per entry. */
async function loadLibrary() {
  const entries = (await db.entries.toArray()).filter((e) => !e.deleted)
  const byId = new Map(entries.map((e) => [e.id, e]))
  const rels = (await db.relations.toArray()).filter((r) => !r.deleted && r.type === 'translation')
  const tr = new Map<string, string[]>()
  const push = (id: string, s: string) => {
    const l = tr.get(id) ?? []
    if (!l.includes(s)) l.push(s)
    tr.set(id, l)
  }
  for (const r of rels) {
    const target = r.toId ? byId.get(r.toId) : undefined
    push(r.fromId, target?.lemma ?? r.toLemma)
    if (target) {
      const from = byId.get(r.fromId)
      if (from) push(target.id, from.lemma)
    }
  }
  return { entries, tr }
}

export function gloss(e: Entry, tr?: string[]): string {
  if (tr?.length) return tr.join(', ')
  return e.senses[0]?.def ?? ''
}

export function WordsScreen({ route }: { route: Route }) {
  const lib = useLive(loadLibrary, [])
  const [q, setQ] = useState(route.query.get('q') ?? '')
  const [lang, setLang] = useState<LangFilter>((route.query.get('lang') as LangFilter) || 'all')
  const [sort, setSort] = useState<Sort>('recent')
  const [tag, setTag] = useState<string>(route.query.get('tag') ?? '')
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const sets = useLive(() => listSets(), [])

  const tags = useMemo(() => {
    const s = new Set<string>()
    lib?.entries.forEach((e) => e.tags.forEach((t) => s.add(t)))
    return [...s].sort()
  }, [lib])

  const shown = useMemo(() => {
    if (!lib) return []
    const needle = q.trim()
    let list = lib.entries
    if (lang !== 'all') list = list.filter((e) => e.lang === lang)
    if (tag) list = list.filter((e) => e.tags.includes(tag))
    if (needle) {
      const n = needle.toLowerCase()
      list = list.filter((e) => {
        if (e.norm.includes(norm(needle, e.lang)) || e.lemma.toLowerCase().includes(n)) return true
        const g = gloss(e, lib.tr.get(e.id)).toLowerCase()
        return g.includes(n) || e.tags.some((t) => t.includes(n))
      })
    }
    list = [...list]
    if (sort === 'az') list.sort((a, b) => a.lemma.localeCompare(b.lemma, undefined, { sensitivity: 'base' }))
    else list.sort((a, b) => b.createdAt - a.createdAt)
    return list
  }, [lib, q, lang, sort, tag])

  function toggle(id: string) {
    const next = new Set(selected)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setSelected(next)
  }

  async function addSelectedTo(setId: string) {
    const ids = [...selected]
    if (!ids.length) return
    if (setId === '__new') {
      const name = prompt('Name of the new set')
      if (!name) return
      const s = await saveSet({ name, entryIds: ids })
      toast(`Created "${s.name}" with ${ids.length} words`)
    } else {
      await addToSet(setId, ids)
      toast(`Added ${ids.length} words to the set`)
    }
    setSelected(new Set())
    setSelecting(false)
  }

  return (
    <>
      <TopBar
        title="Words"
        right={
          <>
            <button class="btn btn-ghost btn-sm" onClick={() => setSelecting(!selecting)}>
              {selecting ? 'Done' : 'Select'}
            </button>
            <a class="btn btn-ghost btn-sm" href="#/import">
              Import
            </a>
            <a class="btn btn-primary btn-sm btn-icon" href="#/words/new" aria-label="New word">
              <Icon name="plus" size={20} />
            </a>
          </>
        }
      />
      <main class="content stack">
        <input
          type="search"
          placeholder="Search words, translations, tags"
          value={q}
          onInput={(e) => setQ((e.target as HTMLInputElement).value)}
          aria-label="Search"
          autocapitalize="off"
          spellcheck={false}
        />
        <div class="row-between">
          <Seg
            label="Language filter"
            value={lang}
            onChange={setLang}
            options={[{ value: 'all', label: 'All' }, ...LANGS.map((l) => ({ value: l as LangFilter, label: l.toUpperCase() }))]}
          />
          <Seg
            label="Sort"
            value={sort}
            onChange={setSort}
            options={[
              { value: 'recent', label: 'Recent' },
              { value: 'az', label: 'A–Z' },
            ]}
          />
        </div>
        {tags.length > 0 && (
          <div class="row">
            {tags.map((t) => (
              <button
                class="chip"
                style={tag === t ? 'background:var(--primary-soft);border-color:var(--primary)' : ''}
                onClick={() => setTag(tag === t ? '' : t)}
              >
                #{t}
              </button>
            ))}
          </div>
        )}

        {selecting && (
          <div class="banner row-between">
            <span>{selected.size} selected</span>
            <div class="row">
              <button class="btn btn-sm" onClick={() => setSelected(new Set(shown.map((e) => e.id)))}>
                All
              </button>
              <select
                aria-label="Add selected to set"
                style="width:auto"
                value=""
                onChange={(e) => addSelectedTo((e.target as HTMLSelectElement).value)}
                disabled={!selected.size}
              >
                <option value="" disabled>
                  Add to set…
                </option>
                {sets?.map((s) => <option value={s.id}>{s.name}</option>)}
                <option value="__new">+ New set</option>
              </select>
            </div>
          </div>
        )}

        {lib && shown.length === 0 ? (
          <Empty>
            {lib.entries.length === 0 ? (
              <>
                No words yet. <a href="#/words/new">Add one</a> or <a href="#/import">import a list</a>.
              </>
            ) : (
              <>
                No match for “{q}”.{' '}
                {q.trim() && (
                  <a href={`#/words/new?lemma=${encodeURIComponent(q.trim())}${lang !== 'all' ? `&lang=${lang}` : ''}`}>
                    Add “{q.trim()}”
                  </a>
                )}
              </>
            )}
          </Empty>
        ) : (
          <div class="list" data-testid="word-list">
            {shown.slice(0, 500).map((e) => (
              <a
                class="list-item"
                href={`#/word/${e.id}`}
                onClick={(ev) => {
                  if (selecting) {
                    ev.preventDefault()
                    toggle(e.id)
                  }
                }}
              >
                {selecting && <input type="checkbox" checked={selected.has(e.id)} aria-label={`Select ${e.lemma}`} />}
                <LangPill lang={e.lang} />
                <div class="grow">
                  <div class="title">{displayForm(e)}</div>
                  <div class="sub">{gloss(e, lib?.tr.get(e.id)) || <i>no meaning yet</i>}</div>
                </div>
                {!selecting && <span class="chev">›</span>}
              </a>
            ))}
          </div>
        )}
        {shown.length > 500 && <p class="muted small center">Showing 500 of {shown.length}. Refine the search.</p>}
        {lib && <p class="muted small center">{lib.entries.length} words</p>}
      </main>
    </>
  )
}
