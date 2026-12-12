import { useEffect, useState } from 'preact/hooks'
import { enrichEntry } from '../claude/enrich'
import { getLocal } from '../core/db'
import { applyEnrichment } from '../core/enrichApply'
import { clean, splitList } from '../core/normalize'
import { addRelation, blankEntry, findEntry, getEntry, newSense, saveEntry, type EntryInput } from '../core/repo'
import { LANGS, LANG_NAMES, POS_LIST, type Entry, type Lang, type Pos, type Sense } from '../core/types'
import { navigate, type Route } from '../router'
import { Field, Seg, TopBar, errorText, toast } from '../ui/components'

type Form = EntryInput & { id?: string }

/** Route: #/words/new?lang=de&lemma=Haus   or   #/word/<id>/edit */
export function WordEditScreen({ route }: { route: Route }) {
  const editingId = route.parts[0] === 'word' ? route.parts[1] : undefined
  const [form, setForm] = useState<Form | null>(null)
  const [translations, setTranslations] = useState<Record<Lang, string>>({ en: '', ro: '', de: '' })
  const [synonyms, setSynonyms] = useState('')
  const [antonyms, setAntonyms] = useState('')
  const [saving, setSaving] = useState(false)
  const [hasKey, setHasKey] = useState(false)

  useEffect(() => {
    getLocal<string>('anthropicKey', '').then((k) => setHasKey(!!k))
    if (editingId) {
      getEntry(editingId).then((e) => setForm(e ? { ...e } : null))
    } else {
      const lang = (route.query.get('lang') as Lang) || 'en'
      setForm({ ...blankEntry(LANGS.includes(lang) ? lang : 'en', route.query.get('lemma') ?? '') })
    }
  }, [editingId])

  if (!form) {
    return (
      <>
        <TopBar title="Word" backTo="/words" />
        <main class="content muted">Loading…</main>
      </>
    )
  }

  const set = (patch: Partial<Form>) => setForm({ ...form, ...patch })
  const setGrammar = (patch: Partial<Entry['grammar']>) => set({ grammar: { ...form.grammar, ...patch } })
  const prov = (field: string) => ({ ...(form.provenance ?? {}), [field]: 'user' as const })
  const senses: Sense[] = form.senses ?? []
  const setSense = (i: number, patch: Partial<Sense>) =>
    set({ senses: senses.map((s, j) => (j === i ? { ...s, ...patch, src: 'user' } : s)), provenance: prov('senses') })

  async function save(e?: Event, then: 'view' | 'enrich' = 'view') {
    e?.preventDefault()
    if (!form) return
    if (!clean(form.lemma)) {
      toast('Type the word first', { error: true })
      return
    }
    setSaving(true)
    try {
      if (!form.id) {
        const dupe = await findEntry(form.lang, form.lemma)
        if (dupe) {
          toast(`"${dupe.lemma}" already exists — opened it`)
          navigate(`/word/${dupe.id}`, { replace: true })
          return
        }
      }
      const cleanedSenses = senses
        .map((s) => ({ ...s, def: clean(s.def), examples: s.examples.filter((x) => clean(x.text)) }))
        .filter((s) => s.def || s.examples.length)
      const saved = await saveEntry({ ...form, senses: cleanedSenses })
      for (const l of LANGS) {
        for (const w of splitList(translations[l])) await addRelation(saved.id, 'translation', l, w)
      }
      for (const w of splitList(synonyms)) await addRelation(saved.id, 'synonym', saved.lang, w)
      for (const w of splitList(antonyms)) await addRelation(saved.id, 'antonym', saved.lang, w)
      if (then === 'enrich') {
        try {
          const r = await enrichEntry({ lang: saved.lang, lemma: saved.lemma, pos: saved.pos })
          await applyEnrichment(saved.id, r)
          toast('Filled in by Claude — check the AI-marked parts')
        } catch (err) {
          toast(errorText(err), { error: true })
        }
      } else {
        toast('Saved')
      }
      navigate(`/word/${saved.id}`, { replace: true })
    } catch (err) {
      toast(errorText(err), { error: true })
    } finally {
      setSaving(false)
    }
  }

  const lang = form.lang
  const isNoun = form.pos === 'noun'
  const isVerb = form.pos === 'verb'

  return (
    <>
      <TopBar
        title={form.id ? `Edit ${form.lemma}` : 'New word'}
        backTo={form.id ? `/word/${form.id}` : '/words'}
        right={
          <button class="btn btn-primary btn-sm" onClick={() => save()} disabled={saving} data-testid="save-word">
            Save
          </button>
        }
      />
      <main class="content">
        <form class="stack" onSubmit={(e) => save(e)}>
          <Seg
            label="Language"
            value={lang}
            onChange={(l) => set({ lang: l })}
            options={LANGS.map((l) => ({ value: l, label: LANG_NAMES[l] }))}
          />
          <Field label="Word" hint={lang === 'de' ? 'Nouns without the article; set the article below.' : lang === 'ro' ? 'Verbs as "a lucra" or "lucra" — both work.' : undefined}>
            <input
              type="text"
              value={form.lemma}
              lang={lang}
              autocapitalize="off"
              autocomplete="off"
              spellcheck={false}
              onInput={(e) => set({ lemma: (e.target as HTMLInputElement).value })}
              required
              data-testid="lemma"
            />
          </Field>
          <div class="grid-2">
            <Field label="Part of speech">
              <select value={form.pos ?? ''} onChange={(e) => set({ pos: ((e.target as HTMLSelectElement).value || undefined) as Pos, provenance: prov('pos') })}>
                <option value="">—</option>
                {POS_LIST.map((p) => (
                  <option value={p}>{p}</option>
                ))}
              </select>
            </Field>
            <Field label="Pronunciation (IPA)">
              <input type="text" value={form.ipa ?? ''} onInput={(e) => set({ ipa: (e.target as HTMLInputElement).value, provenance: prov('ipa') })} />
            </Field>
          </div>

          {(isNoun || isVerb || lang !== 'en') && (
            <section class="panel stack-sm">
              <div class="label">Grammar</div>
              {isNoun && lang !== 'en' && (
                <div class="grid-2">
                  {lang === 'de' && (
                    <Field label="Article">
                      <select
                        value={form.grammar?.article ?? ''}
                        onChange={(e) => {
                          const article = (e.target as HTMLSelectElement).value
                          setGrammar({ article, gender: ({ der: 'm', die: 'f', das: 'n' } as const)[article as 'der'] ?? form.grammar?.gender })
                        }}
                      >
                        <option value="">—</option>
                        <option value="der">der</option>
                        <option value="die">die</option>
                        <option value="das">das</option>
                      </select>
                    </Field>
                  )}
                  {lang === 'ro' && (
                    <Field label="Gender">
                      <select value={form.grammar?.gender ?? ''} onChange={(e) => setGrammar({ gender: (e.target as HTMLSelectElement).value as 'm' })}>
                        <option value="">—</option>
                        <option value="m">masculine</option>
                        <option value="f">feminine</option>
                        <option value="n">neuter</option>
                      </select>
                    </Field>
                  )}
                  <Field label="Plural">
                    <input type="text" value={form.grammar?.plural ?? ''} lang={lang} onInput={(e) => setGrammar({ plural: (e.target as HTMLInputElement).value })} />
                  </Field>
                  {lang === 'de' && (
                    <Field label="Genitive">
                      <input type="text" value={form.grammar?.genitive ?? ''} lang={lang} onInput={(e) => setGrammar({ genitive: (e.target as HTMLInputElement).value })} />
                    </Field>
                  )}
                  {lang === 'ro' && (
                    <Field label="Definite form">
                      <input type="text" value={form.grammar?.definite ?? ''} lang={lang} onInput={(e) => setGrammar({ definite: (e.target as HTMLInputElement).value })} />
                    </Field>
                  )}
                </div>
              )}
              {isVerb && (
                <>
                  <Field label={lang === 'de' ? 'Principal parts' : lang === 'ro' ? 'Forms (1sg present, participle)' : 'Irregular forms'}>
                    <input
                      type="text"
                      placeholder={lang === 'de' ? 'ging, ist gegangen' : lang === 'ro' ? 'lucrez, lucrat' : 'went, gone'}
                      value={form.grammar?.verbForms ?? ''}
                      lang={lang}
                      onInput={(e) => setGrammar({ verbForms: (e.target as HTMLInputElement).value })}
                    />
                  </Field>
                  {lang === 'de' && (
                    <label class="check">
                      <input type="checkbox" checked={!!form.grammar?.separable} onChange={(e) => setGrammar({ separable: (e.target as HTMLInputElement).checked })} />
                      Separable verb
                    </label>
                  )}
                </>
              )}
              <Field label="Case / preposition / usage note">
                <input
                  type="text"
                  placeholder={lang === 'de' ? 'warten auf + Akk' : ''}
                  value={form.grammar?.governs ?? ''}
                  onInput={(e) => setGrammar({ governs: (e.target as HTMLInputElement).value })}
                />
              </Field>
            </section>
          )}

          <section class="stack-sm">
            <div class="label">Meanings</div>
            {senses.map((s, i) => (
              <div class="panel stack-sm">
                <textarea
                  placeholder="Definition / meaning"
                  value={s.def}
                  style="min-height:60px"
                  onInput={(e) => setSense(i, { def: (e.target as HTMLTextAreaElement).value })}
                  aria-label={`Meaning ${i + 1}`}
                />
                {s.examples.map((ex, j) => (
                  <div class="grid-2">
                    <input
                      type="text"
                      placeholder="Example sentence"
                      value={ex.text}
                      lang={lang}
                      onInput={(e) => setSense(i, { examples: s.examples.map((x, k) => (k === j ? { ...x, text: (e.target as HTMLInputElement).value } : x)) })}
                    />
                    <input
                      type="text"
                      placeholder="Translation (optional)"
                      value={ex.tr ?? ''}
                      onInput={(e) => setSense(i, { examples: s.examples.map((x, k) => (k === j ? { ...x, tr: (e.target as HTMLInputElement).value } : x)) })}
                    />
                  </div>
                ))}
                <div class="row">
                  <button type="button" class="btn btn-sm" onClick={() => setSense(i, { examples: [...s.examples, { text: '' }] })}>
                    + Example
                  </button>
                  <button type="button" class="btn btn-sm btn-danger" onClick={() => set({ senses: senses.filter((_, j) => j !== i) })}>
                    Remove meaning
                  </button>
                </div>
              </div>
            ))}
            <button type="button" class="btn btn-sm" style="align-self:flex-start" onClick={() => set({ senses: [...senses, newSense('', undefined, 'user')] })} data-testid="add-meaning">
              + Meaning
            </button>
          </section>

          <section class="panel stack-sm">
            <div class="label">Quick links {form.id ? '(adds to existing connections)' : ''}</div>
            {LANGS.filter((l) => l !== lang).map((l) => (
              <Field label={`Translation → ${LANG_NAMES[l]}`}>
                <input
                  type="text"
                  placeholder="comma separated"
                  value={translations[l]}
                  lang={l}
                  autocapitalize="off"
                  onInput={(e) => setTranslations({ ...translations, [l]: (e.target as HTMLInputElement).value })}
                  data-testid={`tr-${l}`}
                />
              </Field>
            ))}
            <div class="grid-2">
              <Field label="Synonyms">
                <input type="text" value={synonyms} lang={lang} autocapitalize="off" onInput={(e) => setSynonyms((e.target as HTMLInputElement).value)} />
              </Field>
              <Field label="Antonyms">
                <input type="text" value={antonyms} lang={lang} autocapitalize="off" onInput={(e) => setAntonyms((e.target as HTMLInputElement).value)} />
              </Field>
            </div>
          </section>

          <Field label="Word history / etymology">
            <textarea value={form.etymology ?? ''} onInput={(e) => set({ etymology: (e.target as HTMLTextAreaElement).value, provenance: prov('etymology') })} />
          </Field>
          <Field label="Notes (markdown)">
            <textarea value={form.notes ?? ''} onInput={(e) => set({ notes: (e.target as HTMLTextAreaElement).value, provenance: prov('notes') })} />
          </Field>
          <div class="grid-2">
            <Field label="Tags" hint="comma separated">
              <input
                type="text"
                value={(form.tags ?? []).join(', ')}
                autocapitalize="off"
                onInput={(e) => set({ tags: splitList((e.target as HTMLInputElement).value) })}
              />
            </Field>
            <Field label="Also accept (spellings)" hint="comma separated">
              <input type="text" value={(form.alt ?? []).join(', ')} lang={lang} autocapitalize="off" onInput={(e) => set({ alt: splitList((e.target as HTMLInputElement).value) })} />
            </Field>
          </div>
          <label class="check">
            <input type="checkbox" checked={form.study !== false} onChange={(e) => set({ study: (e.target as HTMLInputElement).checked })} />
            Include in spaced-repetition reviews
          </label>
          <div class="grid-2">
            <button class="btn btn-primary" type="submit" disabled={saving}>
              Save
            </button>
            <button class="btn" type="button" disabled={saving || !hasKey} onClick={() => save(undefined, 'enrich')} title={hasKey ? '' : 'Add a Claude API key in Settings'}>
              Save + fill with Claude
            </button>
          </div>
        </form>
      </main>
    </>
  )
}
