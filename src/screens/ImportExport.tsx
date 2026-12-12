// Import & export. Route: #/import  (tabs: import | export; #/import?tab=export opens Export)
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { extractEntries, type DraftEntry, type ExtractOptions } from '../claude/extract'
import { getLocal } from '../core/db'
import { useLive } from '../core/hooks'
import { clean } from '../core/normalize'
import { listSets } from '../core/repo'
import { getSettings } from '../core/settings'
import { LANGS, LANG_NAMES, type Lang } from '../core/types'
import {
  canWriteDirectory,
  dateStamp,
  deliverFile,
  exportAnki,
  exportBackupJson,
  exportCsv,
  exportObsidianZip,
  safeFileName,
  shareFile,
  writeVaultToFolder,
  type DeliverResult,
} from '../io/export'
import { isFiltered, parseBackup, restoreBackup, selectEntries, type Backup, type RestoreSummary } from '../io/backup'
import { draftKey, existingIndex, importDrafts, type ImportSummary } from '../io/importer'
import {
  conversionPrompt,
  decodeBytes,
  defaultLangs,
  FIELDS,
  FIELD_LABELS,
  sniff,
  splitItems,
  toDrafts,
  type Field,
} from '../io/parse'
import type { Route } from '../router'
import { Empty, LangPill, Seg, TopBar, confirmAction, errorText, toast } from '../ui/components'
import './importexport.css'

type Tab = 'import' | 'export'

export function ImportExportScreen({ route }: { route: Route }) {
  const [tab, setTab] = useState<Tab>(route.parts[0] === 'export' || route.query.get('tab') === 'export' ? 'export' : 'import')
  const [pendingBackup, setPendingBackup] = useState<{ name: string; backup: Backup } | null>(null)

  return (
    <>
      <TopBar title="Import & export" backTo="/settings" />
      <main class="content stack ie">
        <Seg
          label="Import or export"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'import', label: 'Import' },
            { value: 'export', label: 'Export' },
          ]}
        />
        {tab === 'import' ? (
          <ImportPanel
            onBackup={(name, backup) => {
              setPendingBackup({ name, backup })
              setTab('export')
            }}
          />
        ) : (
          <ExportPanel pendingBackup={pendingBackup} />
        )}
      </main>
    </>
  )
}

// ===========================================================================
// Import

interface Row {
  d: DraftEntry
  include: boolean
}

const DELIM_OPTIONS: { value: string; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: '\t', label: 'Tab' },
  { value: ',', label: ',' },
  { value: ';', label: ';' },
  { value: '|', label: '|' },
  { value: ' - ', label: ' - ' },
  { value: ' = ', label: ' = ' },
  { value: ': ', label: ': ' },
  { value: 'custom', label: 'Other…' },
]

const ROW_OPTIONS: { value: string; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: '\n', label: 'New line' },
  { value: ';', label: ';' },
  { value: 'custom', label: 'Other…' },
]

const PREVIEW_PAGE = 100

function translationText(d: DraftEntry, transLang: Lang): string {
  return d.translations.map((t) => (t.lang === transLang ? t.lemma : `${t.lang}: ${t.lemma}`)).join(', ')
}

function parseTranslationText(s: string, fallback: Lang): { lang: Lang; lemma: string }[] {
  return splitItems(s).map((item) => {
    const m = item.match(/^(en|ro|de)\s*:\s*(.+)$/i)
    return m ? { lang: m[1].toLowerCase() as Lang, lemma: clean(m[2]) } : { lang: fallback, lemma: item }
  })
}

function ImportPanel({ onBackup }: { onBackup: (name: string, b: Backup) => void }) {
  const settings = useLive(() => getSettings(), [])
  const sets = useLive(() => listSets(), [])
  const hasKey = useLive(() => getLocal<string>('anthropicKey', ''), [])
  const existing = useLive(() => existingIndex(), [])

  const [text, setText] = useState('')
  const [fileName, setFileName] = useState('')
  const [delimOpt, setDelimOpt] = useState('auto')
  const [customDelim, setCustomDelim] = useState('')
  const [rowOpt, setRowOpt] = useState('auto')
  const [customRow, setCustomRow] = useState('')
  const [headerOpt, setHeaderOpt] = useState<'auto' | 'yes' | 'no'>('auto')
  const [langOverride, setLangOverride] = useState<{ wordLang?: Lang; transLang?: Lang }>({})

  const delimiter = delimOpt === 'auto' ? undefined : delimOpt === 'custom' ? customDelim.replace(/\\t/g, '\t') || undefined : delimOpt
  const rowSeparator = rowOpt === 'auto' ? undefined : rowOpt === 'custom' ? customRow.replace(/\\n/g, '\n') || undefined : rowOpt
  const detected = useMemo(
    () => sniff(text, { delimiter, rowSeparator, hasHeader: headerOpt === 'auto' ? undefined : headerOpt === 'yes' }),
    [text, delimiter, rowSeparator, headerOpt],
  )

  const [mapping, setMapping] = useState<Field[]>([])
  useEffect(() => setMapping(detected.mapping), [detected])
  const effMapping = mapping.length === detected.mapping.length ? mapping : detected.mapping

  const auto = defaultLangs(detected, settings?.nativeLang ?? 'en')
  const wordLang = langOverride.wordLang ?? auto.wordLang
  const transLang = langOverride.transLang ?? auto.transLang

  const parsed = useMemo(
    () => (detected.kind === 'backup' || detected.kind === 'empty' ? [] : toDrafts(detected, { mapping: effMapping, wordLang, transLang })),
    [detected, effMapping, wordLang, transLang],
  )

  // Claude's interpretation replaces the direct parse until the user goes back.
  const [claude, setClaude] = useState<{ drafts: DraftEntry[] } | null>(null)
  const [claudeBusy, setClaudeBusy] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  const [rows, setRows] = useState<Row[]>([])
  useEffect(() => setRows((claude?.drafts ?? parsed).map((d) => ({ d, include: true }))), [parsed, claude])
  const [showAll, setShowAll] = useState(false)

  const [target, setTarget] = useState<'none' | 'existing' | 'new'>('none')
  const [setId, setSetId] = useState('')
  const [newSetName, setNewSetName] = useState('')
  const [onExisting, setOnExisting] = useState<'skip' | 'merge'>('skip')
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [summary, setSummary] = useState<ImportSummary | null>(null)
  const [promptText, setPromptText] = useState<string | null>(null)

  useEffect(() => {
    if (!newSetName && (detected.deck || fileName)) setNewSetName(detected.deck ?? fileName.replace(/\.[^.]+$/, ''))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detected.deck, fileName])

  const statuses = useMemo(() => {
    const seen = new Set<string>()
    return rows.map((r) => {
      if (!clean(r.d.lemma)) return 'empty'
      const k = draftKey(r.d.lang, r.d.lemma)
      const dup = seen.has(k)
      if (r.include) seen.add(k)
      if (existing?.has(k)) return 'exists'
      return dup ? 'twice' : 'new'
    })
  }, [rows, existing])

  const included = rows.filter((r, i) => r.include && statuses[i] !== 'empty')
  const counts = {
    new: statuses.filter((s, i) => s === 'new' && rows[i].include).length,
    exists: statuses.filter((s, i) => s === 'exists' && rows[i].include).length,
  }

  async function onFile(e: Event) {
    const input = e.target as HTMLInputElement
    const f = input.files?.[0]
    if (!f) return
    try {
      const t = decodeBytes(await f.arrayBuffer())
      setFileName(f.name)
      setNewSetName('')
      setClaude(null)
      setSummary(null)
      setText(t)
      const d = sniff(t)
      if (d.kind === 'backup' && d.backup) toast('This is an ankii backup: tap “Restore this backup…”.')
    } catch (err) {
      toast(`Couldn't read the file: ${errorText(err)}`, { error: true })
    } finally {
      input.value = ''
    }
  }

  function updateRow(i: number, patch: Partial<Row> | ((r: Row) => Row)) {
    setRows((rs) => rs.map((r, j) => (j === i ? (typeof patch === 'function' ? patch(r) : { ...r, ...patch }) : r)))
  }

  async function interpret() {
    if (!text.trim()) return
    const ctrl = new AbortController()
    abortRef.current = ctrl
    setClaudeBusy('Sending to Claude…')
    try {
      const opts: ExtractOptions = {
        defaultLang: wordLang,
        signal: ctrl.signal,
        onProgress: (done, total) => setClaudeBusy(total > 1 ? `Claude is reading… part ${Math.min(done + 1, total)} of ${total}` : 'Claude is reading…'),
      }
      const drafts = await extractEntries(text, opts)
      if (!drafts.length) toast('Claude found no words in this text.', { error: true })
      else setClaude({ drafts })
    } catch (err) {
      if (!ctrl.signal.aborted) toast(errorText(err), { error: true })
    } finally {
      setClaudeBusy(null)
      abortRef.current = null
    }
  }

  async function copyPrompt() {
    const p = conversionPrompt(wordLang, transLang) + text
    try {
      await navigator.clipboard.writeText(p)
      toast('Prompt copied. Paste it into any AI chat, then paste the answer back here.', { ms: 5000 })
      setPromptText(null)
    } catch {
      setPromptText(p)
    }
  }

  async function commit() {
    if (!included.length) return
    if (target === 'existing' && !setId) {
      toast('Choose a set first.', { error: true })
      return
    }
    setProgress({ done: 0, total: included.length })
    try {
      const sum = await importDrafts(
        included.map((r) => r.d),
        {
          onExisting,
          setId: target === 'existing' ? setId : undefined,
          newSetName: target === 'new' ? newSetName || 'Imported words' : undefined,
          src: claude ? 'llm' : 'import',
          onProgress: (done, total) => {
            if (done === total || done % 20 === 0) setProgress({ done, total })
          },
        },
      )
      setSummary(sum)
    } catch (err) {
      toast(errorText(err), { error: true })
    } finally {
      setProgress(null)
    }
  }

  function reset() {
    setText('')
    setFileName('')
    setClaude(null)
    setSummary(null)
    setNewSetName('')
    setShowAll(false)
  }

  if (summary) {
    return (
      <section class="panel stack" data-testid="import-summary">
        <h2>Import finished</h2>
        <div class="grid-4">
          <div class="stat">
            <b>{summary.created}</b>
            <span>new</span>
          </div>
          <div class="stat">
            <b>{summary.merged}</b>
            <span>merged</span>
          </div>
          <div class="stat">
            <b>{summary.skipped}</b>
            <span>skipped</span>
          </div>
          <div class="stat">
            <b>{summary.links}</b>
            <span>links</span>
          </div>
        </div>
        {summary.skipped > 0 && onExisting === 'skip' && (
          <p class="small muted">Skipped words were already in your library and were left unchanged.</p>
        )}
        {summary.errors.length > 0 && (
          <div class="banner error small">
            {summary.errors.length} rows failed:
            <ul>
              {summary.errors.slice(0, 10).map((e) => (
                <li>{e}</li>
              ))}
            </ul>
          </div>
        )}
        <div class="row">
          {summary.setId && (
            <a class="btn btn-primary" href={`#/sets/${summary.setId}`}>
              Open the set
            </a>
          )}
          <a class={`btn ${summary.setId ? '' : 'btn-primary'}`} href="#/words">
            See my words
          </a>
          <button class="btn" onClick={reset}>
            Import more
          </button>
        </div>
      </section>
    )
  }

  const tabular = detected.headers.length >= 2
  const hasLangCol = effMapping.includes('lang')
  const visible = showAll ? rows : rows.slice(0, PREVIEW_PAGE)

  return (
    <>
      <section class="panel stack-sm">
        <h2>Paste or open a file</h2>
        <textarea
          class="ie-paste"
          data-testid="import-text"
          placeholder={'Paste words here, e.g.\nder Hund\tdog\ndie Katze - cat\ncasă; house\n…or a CSV, an Anki export, a Quizlet export'}
          value={text}
          autocapitalize="off"
          autocorrect="off"
          spellcheck={false}
          onInput={(e) => {
            setText((e.target as HTMLTextAreaElement).value)
            setClaude(null)
          }}
        />
        <div class="row">
          <label class="btn btn-sm ie-file">
            Open file…
            <input
              type="file"
              data-testid="import-file"
              accept=".txt,.csv,.tsv,.json,.md,text/plain,text/csv,text/tab-separated-values,application/json,text/markdown"
              onChange={onFile}
            />
          </label>
          {fileName && <span class="small muted">{fileName}</span>}
          {text && (
            <button class="btn btn-ghost btn-sm" onClick={reset}>
              Clear
            </button>
          )}
        </div>
        <p class="small muted" style="margin:0">
          Works with Anki (“Notes in Plain Text”), Quizlet (Export → copy), Mochi and LingQ CSV, spreadsheets saved as
          CSV, and simple lists. Kindle Vocabulary Builder: export the words to text first, then use Claude below.
        </p>
      </section>

      {text.trim() && (
        <div class="banner" data-testid="import-format">
          <b>Detected:</b> {detected.label}
        </div>
      )}

      {detected.kind === 'backup' && detected.backup && (
        <section class="panel stack-sm">
          <p style="margin:0">This is an ankii backup. Restoring it merges (or replaces) your whole library.</p>
          <button class="btn btn-primary" onClick={() => onBackup(fileName || 'backup.json', detected.backup!)}>
            Restore this backup…
          </button>
        </section>
      )}

      {detected.kind !== 'empty' && detected.kind !== 'backup' && (
        <>
          <section class="panel stack-sm">
            <h2>How to read it</h2>
            <div class="grid-2">
              <label class="field">
                <span>Words are in</span>
                <select
                  value={wordLang}
                  disabled={!!claude}
                  onChange={(e) => setLangOverride({ ...langOverride, wordLang: (e.target as HTMLSelectElement).value as Lang })}
                  data-testid="import-word-lang"
                >
                  {LANGS.map((l) => (
                    <option value={l}>{LANG_NAMES[l]}</option>
                  ))}
                </select>
              </label>
              <label class="field">
                <span>Translations are in</span>
                <select
                  value={transLang}
                  disabled={!!claude}
                  onChange={(e) => setLangOverride({ ...langOverride, transLang: (e.target as HTMLSelectElement).value as Lang })}
                  data-testid="import-trans-lang"
                >
                  {LANGS.map((l) => (
                    <option value={l}>{LANG_NAMES[l]}</option>
                  ))}
                </select>
              </label>
            </div>
            {hasLangCol && <p class="small muted" style="margin:0">Rows with a value in the Language column use that language.</p>}

            {tabular && !claude && (
              <div class="stack-sm" data-testid="import-mapping">
                <div class="label">Columns</div>
                {detected.headers.map((h, i) => (
                  <div class="ie-map-row">
                    <div class="grow ie-map-name">
                      <div class="title">{h}</div>
                      <div class="small muted ie-sample">{detected.rows.find((r) => r[i])?.[i]?.slice(0, 60) ?? ''}</div>
                    </div>
                    <select
                      aria-label={`Column ${h}`}
                      value={effMapping[i] ?? 'ignore'}
                      onChange={(e) => {
                        const m = [...effMapping]
                        m[i] = (e.target as HTMLSelectElement).value as Field
                        setMapping(m)
                      }}
                    >
                      {FIELDS.map((f) => (
                        <option value={f}>{FIELD_LABELS[f]}</option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
            )}

            {!claude && (
              <details class="ie-details">
                <summary>Separators and header row</summary>
                <div class="stack-sm" style="margin-top:0.5rem">
                  <div class="label">Between word and translation</div>
                  <Seg label="Column separator" value={delimOpt} onChange={setDelimOpt} options={DELIM_OPTIONS} />
                  {delimOpt === 'custom' && (
                    <input type="text" placeholder="Separator, e.g. ::  (\t = tab)" value={customDelim} onInput={(e) => setCustomDelim((e.target as HTMLInputElement).value)} />
                  )}
                  <div class="label">Between rows (Quizlet lets you choose)</div>
                  <Seg label="Row separator" value={rowOpt} onChange={setRowOpt} options={ROW_OPTIONS} />
                  {rowOpt === 'custom' && (
                    <input type="text" placeholder="Row separator, e.g. ##  (\n = new line)" value={customRow} onInput={(e) => setCustomRow((e.target as HTMLInputElement).value)} />
                  )}
                  <div class="label">First row is a header</div>
                  <Seg
                    label="Header row"
                    value={headerOpt}
                    onChange={setHeaderOpt}
                    options={[
                      { value: 'auto', label: 'Auto' },
                      { value: 'yes', label: 'Yes' },
                      { value: 'no', label: 'No' },
                    ]}
                  />
                </div>
              </details>
            )}
          </section>

          <section class="panel stack-sm">
            <h2>Messy list?</h2>
            {claude ? (
              <div class="banner stack-sm">
                <span>
                  Showing Claude’s reading: {claude.drafts.length} words. Highlighted rows are ones Claude was unsure about.
                </span>
                <button class="btn btn-sm" onClick={() => setClaude(null)}>
                  Use the direct reading instead
                </button>
              </div>
            ) : (
              <p class="small muted" style="margin:0">
                Claude can read anything: textbook lists, notes, Kindle or Duolingo exports. It fills in grammar and
                translations too.
              </p>
            )}
            <div class="row">
              {claudeBusy ? (
                <>
                  <span class="small">{claudeBusy}</span>
                  <button class="btn btn-sm" onClick={() => abortRef.current?.abort()}>
                    Cancel
                  </button>
                </>
              ) : (
                <button class="btn btn-primary" disabled={!hasKey || !text.trim()} onClick={interpret} data-testid="import-claude">
                  Interpret with Claude
                </button>
              )}
              <button class="btn btn-sm btn-ghost" onClick={copyPrompt} data-testid="import-copy-prompt">
                Copy prompt for any AI chat
              </button>
            </div>
            {!hasKey && (
              <p class="small muted" style="margin:0">
                Add a Claude API key in <a href="#/settings">Settings</a> to use this. Without a key: copy the prompt, paste
                it into any AI chat, and paste the answer back into the box above.
              </p>
            )}
            {promptText && (
              <textarea readOnly value={promptText} aria-label="Prompt to copy" onFocus={(e) => (e.target as HTMLTextAreaElement).select()} />
            )}
          </section>

          <section class="stack-sm">
            <div class="row-between">
              <div class="section-title" style="margin:0">
                Preview · {rows.length} rows
              </div>
              <div class="small muted">
                {counts.new} new · {counts.exists} already in library
              </div>
            </div>
            {rows.length === 0 ? (
              <Empty>No words found. Check the columns and separators above.</Empty>
            ) : (
              <div class="table-wrap">
                <table class="data ie-preview" data-testid="import-preview">
                  <thead>
                    <tr>
                      <th>
                        <input
                          type="checkbox"
                          aria-label="Include all"
                          checked={rows.every((r) => r.include)}
                          onChange={(e) => {
                            const on = (e.target as HTMLInputElement).checked
                            setRows((rs) => rs.map((r) => ({ ...r, include: on })))
                          }}
                        />
                      </th>
                      <th>Lang</th>
                      <th>Word</th>
                      <th>Translation</th>
                      <th>Definition</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visible.map((r, i) => {
                      const st = statuses[i]
                      return (
                        <tr class={`${r.include ? '' : 'off'} ${r.d.needsReview ? 'review' : ''}`} key={i}>
                          <td>
                            <input
                              type="checkbox"
                              aria-label={`Include ${r.d.lemma}`}
                              checked={r.include}
                              onChange={(e) => updateRow(i, { include: (e.target as HTMLInputElement).checked })}
                            />
                          </td>
                          <td>
                            <select
                              class="ie-lang"
                              aria-label="Language"
                              value={r.d.lang}
                              onChange={(e) => updateRow(i, (x) => ({ ...x, d: { ...x.d, lang: (e.target as HTMLSelectElement).value as Lang } }))}
                            >
                              {LANGS.map((l) => (
                                <option value={l}>{l.toUpperCase()}</option>
                              ))}
                            </select>
                          </td>
                          <td>
                            <input
                              type="text"
                              class="ie-cell"
                              aria-label="Word"
                              value={r.d.lemma}
                              onChange={(e) => updateRow(i, (x) => ({ ...x, d: { ...x.d, lemma: (e.target as HTMLInputElement).value } }))}
                            />
                            {r.d.grammar?.article && <div class="small muted">{r.d.grammar.article}{r.d.grammar.plural ? ` · pl. ${r.d.grammar.plural}` : ''}</div>}
                          </td>
                          <td>
                            <input
                              type="text"
                              class="ie-cell"
                              aria-label="Translation"
                              value={translationText(r.d, transLang)}
                              onChange={(e) =>
                                updateRow(i, (x) => ({
                                  ...x,
                                  d: { ...x.d, translations: parseTranslationText((e.target as HTMLInputElement).value, transLang) },
                                }))
                              }
                            />
                          </td>
                          <td class="ie-def">{r.d.definition ?? ''}</td>
                          <td class="ie-status">
                            {st === 'new' && <span class="badge ie-new">new</span>}
                            {st === 'exists' && <span class="badge ie-exists">exists</span>}
                            {st === 'twice' && <span class="badge">twice</span>}
                            {st === 'empty' && <span class="badge">no word</span>}
                            {r.d.needsReview && <span class="badge badge-ai">check</span>}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {!showAll && rows.length > PREVIEW_PAGE && (
              <button class="btn btn-sm" onClick={() => setShowAll(true)}>
                Show all {rows.length} rows
              </button>
            )}
          </section>

          <section class="panel stack-sm">
            <h2>Where to put them</h2>
            <div class="label">Add to a set</div>
            <Seg
              label="Target set"
              value={target}
              onChange={setTarget}
              options={[
                { value: 'none', label: 'No set' },
                { value: 'existing', label: 'Existing set' },
                { value: 'new', label: 'New set' },
              ]}
            />
            {target === 'existing' && (
              <select value={setId} onChange={(e) => setSetId((e.target as HTMLSelectElement).value)} aria-label="Set" data-testid="import-set">
                <option value="">Choose a set…</option>
                {(sets ?? []).map((s) => (
                  <option value={s.id}>{s.name}</option>
                ))}
              </select>
            )}
            {target === 'new' && (
              <input
                type="text"
                placeholder="New set name"
                value={newSetName}
                onInput={(e) => setNewSetName((e.target as HTMLInputElement).value)}
                aria-label="New set name"
                data-testid="import-new-set"
              />
            )}
            <div class="label">Words already in your library</div>
            <Seg
              label="Duplicates"
              value={onExisting}
              onChange={setOnExisting}
              options={[
                { value: 'skip', label: 'Skip them' },
                { value: 'merge', label: 'Add new info' },
              ]}
            />
            <p class="small muted" style="margin:0">
              {onExisting === 'skip'
                ? 'Existing words stay exactly as they are (they are still added to the set).'
                : 'Adds new meanings, examples, tags, grammar and links; never overwrites what you have.'}
            </p>
            {progress ? (
              <div class="stack-sm">
                <div class="progress">
                  <div style={{ width: `${(progress.done / Math.max(1, progress.total)) * 100}%` }} />
                </div>
                <span class="small muted">
                  Importing {progress.done} / {progress.total}…
                </span>
              </div>
            ) : (
              <button class="btn btn-primary btn-block" disabled={!included.length} onClick={commit} data-testid="import-commit">
                Import {included.length} {included.length === 1 ? 'word' : 'words'}
              </button>
            )}
          </section>
        </>
      )}
    </>
  )
}

// ===========================================================================
// Export

function ExportPanel({ pendingBackup }: { pendingBackup: { name: string; backup: Backup } | null }) {
  const sets = useLive(() => listSets(), [])
  const [setId, setSetId] = useState('')
  const [langs, setLangs] = useState<Lang[]>([...LANGS])
  const filter = { setId: setId || undefined, langs: langs.length === LANGS.length ? undefined : langs }
  const count = useLive(async () => (await selectEntries(filter)).length, [setId, langs.join(',')])
  const [busy, setBusy] = useState<string | null>(null)
  const [fallback, setFallback] = useState<{ name: string; url?: string; file?: File } | null>(null)
  const filtered = isFiltered(filter)
  const setName = sets?.find((s) => s.id === setId)?.name

  async function run(kind: string, make: () => Promise<{ name: string; data: BlobPart; mime: string; count: number }>) {
    setBusy(kind)
    setFallback(null)
    try {
      const f = await make()
      const res: DeliverResult = await deliverFile(f.name, f.data, f.mime)
      if (res.how === 'downloaded' && res.url) setFallback({ name: f.name, url: res.url })
      if (res.how === 'needs-tap' && res.file) setFallback({ name: f.name, file: res.file })
      if (res.how === 'shared' || res.how === 'downloaded') toast(`Exported ${f.count} ${kind === 'obsidian' ? 'notes' : 'words'}`)
    } catch (err) {
      toast(errorText(err), { error: true })
    } finally {
      setBusy(null)
    }
  }

  const suffix = safeFileName(setName ?? (filter.langs ? filter.langs.join('-') : 'all'))

  return (
    <>
      <section class="panel stack-sm">
        <h2>What to export</h2>
        <label class="field">
          <span>Words</span>
          <select value={setId} onChange={(e) => setSetId((e.target as HTMLSelectElement).value)} data-testid="export-set">
            <option value="">All words</option>
            {(sets ?? []).map((s) => (
              <option value={s.id}>Set: {s.name}</option>
            ))}
          </select>
        </label>
        <div class="row">
          {LANGS.map((l) => (
            <label class="check ie-lang-check">
              <input
                type="checkbox"
                checked={langs.includes(l)}
                onChange={(e) => {
                  const on = (e.target as HTMLInputElement).checked
                  setLangs(on ? LANGS.filter((x) => x === l || langs.includes(x)) : langs.filter((x) => x !== l))
                }}
              />
              <LangPill lang={l} /> {LANG_NAMES[l]}
            </label>
          ))}
        </div>
        <p class="small muted" style="margin:0">{count === undefined ? '…' : `${count} words match.`}</p>
      </section>

      <section class="list">
        <ExportRow
          title="Anki deck (.txt)"
          hint="In Anki: File → Import. Notes keep their ankii ID, so importing a newer export updates them instead of duplicating."
          testid="export-anki"
          busy={busy === 'anki'}
          disabled={!count}
          onClick={() =>
            run('anki', async () => {
              const r = await exportAnki(filter)
              return { name: `ankii-anki-${suffix}-${dateStamp()}.txt`, data: r.text, mime: 'text/plain;charset=utf-8', count: r.count }
            })
          }
        />
        <ExportRow
          title="Spreadsheet (.csv)"
          hint="Excel, Numbers, Google Sheets. One row per word with translations, grammar, definition and example. Can be imported back."
          testid="export-csv"
          busy={busy === 'csv'}
          disabled={!count}
          onClick={() =>
            run('csv', async () => {
              const r = await exportCsv(filter)
              return { name: `ankii-${suffix}-${dateStamp()}.csv`, data: r.text, mime: 'text/csv;charset=utf-8', count: r.count }
            })
          }
        />
        <ExportRow
          title={filtered ? 'Words as JSON (.json)' : 'Full backup (.json)'}
          hint={
            filtered
              ? 'Only the selected words with their links and sets (no review history). Restore merges them into any ankii.'
              : 'Everything: words, links, sets, review history and settings. Your API key and GitHub token are never included.'
          }
          testid="export-json"
          busy={busy === 'json'}
          onClick={() =>
            run('json', async () => {
              const r = await exportBackupJson(filter)
              return {
                name: filtered ? `ankii-words-${suffix}-${dateStamp()}.json` : `ankii-backup-${dateStamp()}.json`,
                data: r.text,
                mime: 'application/json',
                count: r.count,
              }
            })
          }
        />
        <ExportRow
          title="Obsidian vault (.zip)"
          hint="One note per word plus set notes, with links between words. Unzip into your vault. (Always the whole library.)"
          testid="export-obsidian"
          busy={busy === 'obsidian'}
          onClick={() =>
            run('obsidian', async () => {
              const r = await exportObsidianZip()
              return { name: `ankii-vault-${dateStamp()}.zip`, data: r.data as Uint8Array<ArrayBuffer>, mime: 'application/zip', count: r.count }
            })
          }
        />
        {canWriteDirectory() && (
          <ExportRow
            title="Write into my vault folder"
            hint="Pick your Obsidian vault (or a folder in it); notes are created or overwritten there."
            testid="export-obsidian-folder"
            busy={busy === 'folder'}
            onClick={async () => {
              setBusy('folder')
              try {
                const n = await writeVaultToFolder()
                toast(`Wrote ${n} notes`)
              } catch (err) {
                if (!(err instanceof DOMException && err.name === 'AbortError')) toast(errorText(err), { error: true })
              } finally {
                setBusy(null)
              }
            }}
          />
        )}
      </section>
      {fallback?.file && (
        <button
          class="btn btn-primary btn-block"
          data-testid="export-share"
          onClick={async () => {
            try {
              const r = await shareFile(fallback.file!)
              if (r.how === 'shared') setFallback(null)
            } catch (err) {
              toast(errorText(err), { error: true })
            }
          }}
        >
          Save {fallback.name}
        </button>
      )}
      {fallback?.url && (
        <p class="small muted">
          Nothing downloaded?{' '}
          <a href={fallback.url} download={fallback.name} target="_blank" rel="noopener">
            Open {fallback.name}
          </a>
        </p>
      )}

      <RestoreSection pending={pendingBackup} />
    </>
  )
}

function ExportRow(props: { title: string; hint: string; testid: string; busy?: boolean; disabled?: boolean; onClick: () => void }) {
  return (
    <button class="list-item ie-export" onClick={props.onClick} disabled={props.busy || props.disabled} data-testid={props.testid}>
      <div class="grow">
        <div class="title">{props.busy ? 'Preparing…' : props.title}</div>
        <div class="small muted ie-hint">{props.hint}</div>
      </div>
      <span class="chev">↓</span>
    </button>
  )
}

function RestoreSection({ pending }: { pending: { name: string; backup: Backup } | null }) {
  const [loaded, setLoaded] = useState<{ name: string; backup: Backup } | null>(pending)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<RestoreSummary | null>(null)
  useEffect(() => {
    if (pending) setLoaded(pending)
  }, [pending])

  async function onFile(e: Event) {
    const input = e.target as HTMLInputElement
    const f = input.files?.[0]
    if (!f) return
    setResult(null)
    try {
      setLoaded({ name: f.name, backup: parseBackup(decodeBytes(await f.arrayBuffer())) })
    } catch (err) {
      setLoaded(null)
      toast(errorText(err), { error: true })
    } finally {
      input.value = ''
    }
  }

  async function restore(mode: 'merge' | 'replace') {
    if (!loaded) return
    if (
      mode === 'replace' &&
      !confirmAction(
        'Replace everything? All words, sets, links, review history and settings on this device are deleted and replaced by the backup. This cannot be undone.',
      )
    )
      return
    setBusy(true)
    try {
      setResult(await restoreBackup(loaded.backup, mode))
      toast('Backup restored')
    } catch (err) {
      toast(errorText(err), { error: true })
    } finally {
      setBusy(false)
    }
  }

  const b = loaded?.backup
  const live = <T extends { deleted?: boolean }>(x: T[]) => x.filter((r) => !r.deleted).length
  return (
    <section class="panel stack-sm">
      <h2>Restore from a backup</h2>
      <label class="btn ie-file">
        Choose backup file…
        <input type="file" accept=".json,application/json" data-testid="restore-file" onChange={onFile} />
      </label>
      {b && (
        <>
          <div class="banner small">
            <b>{loaded!.name}</b>
            <br />
            {b.exportedAt ? `Made ${new Date(b.exportedAt).toLocaleString()} · ` : ''}
            {live(b.entries)} words · {live(b.sets)} sets · {b.reviews.length} reviews{b.partial ? ' · partial' : ''}
          </div>
          <div class="row">
            <button class="btn btn-primary" disabled={busy} onClick={() => restore('merge')} data-testid="restore-merge">
              Merge into my library
            </button>
            <button class="btn btn-danger" disabled={busy} onClick={() => restore('replace')} data-testid="restore-replace">
              Replace everything
            </button>
          </div>
          <p class="small muted" style="margin:0">
            Merge keeps whichever version of each word, set and card was changed last, and adds review history you don’t
            have yet.
          </p>
        </>
      )}
      {result && (
        <p class="small" data-testid="restore-summary">
          {result.mode === 'merge' ? 'Merged' : 'Restored'}: {result.entries} words, {result.sets} sets, {result.relations} links,{' '}
          {result.cards} cards, {result.reviews} reviews, {result.settings} settings.
        </p>
      )}
    </section>
  )
}
