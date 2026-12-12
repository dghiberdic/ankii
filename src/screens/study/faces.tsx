// Front and back faces of study cards.
import { displayForm } from '../../core/normalize'
import { LANG_NAMES, type Entry, type Lang } from '../../core/types'
import { canSpeak, speak } from '../../speech'
import { blankedExample, definitionsOf, linksOf, translationsOf, type LibIndex, type LinkedWord } from '../../srs/content'
import { Icon, LangPill, toast } from '../../ui/components'
import { grammarLine } from '../WordDetail'

export function SpeakButton({ text, lang }: { text: string; lang: Lang }) {
  if (!canSpeak()) return null
  return (
    <button
      type="button"
      class="btn btn-ghost btn-icon"
      aria-label="Pronounce"
      onClick={() => speak(text, lang) || toast('No voice for this language on this device')}
    >
      <Icon name="speaker" />
    </button>
  )
}

function WordChips({ words }: { words: LinkedWord[] }) {
  return (
    <div class="row st-chips">
      {words.map((w) => (
        <span class="chip">
          <LangPill lang={w.lang} />
          <span lang={w.lang}>{w.lemma}</span>
        </span>
      ))}
    </div>
  )
}

/** Recognition front: the word itself. */
export function RecogFront({ entry }: { entry: Entry }) {
  const form = displayForm(entry)
  return (
    <div class="st-face st-front">
      <div class="st-hint muted small">
        <LangPill lang={entry.lang} /> What does it mean?
      </div>
      <div class="row st-prompt-row">
        <div class="prompt" lang={entry.lang} data-testid="prompt">
          {form}
        </div>
        <SpeakButton text={form} lang={entry.lang} />
      </div>
    </div>
  )
}

/** Recognition back: translations, meanings, grammar, synonyms / antonyms. */
export function RecogBack({ entry, idx, nativeLang }: { entry: Entry; idx: LibIndex; nativeLang: Lang }) {
  const tr = translationsOf(idx, entry, nativeLang)
  const defs = definitionsOf(entry)
  const syn = linksOf(idx, entry.id, 'synonym')
  const ant = linksOf(idx, entry.id, 'antonym')
  const gram = grammarLine(entry)
  return (
    <div class="st-face st-back stack-sm" data-testid="answer">
      {tr.length > 0 && (
        <div class="row st-translations">
          {tr.map((t) => (
            <span class="st-tr">
              <LangPill lang={t.lang} /> <span lang={t.lang}>{t.lemma}</span>
            </span>
          ))}
        </div>
      )}
      {defs.length > 0 && (
        <ol class={`st-defs ${defs.length === 1 ? 'single' : ''}`}>
          {defs.slice(0, 3).map((s) => (
            <li>
              <span lang={s.defLang}>{s.def}</span>
              {s.examples[0]?.text && (
                <div class="st-example">
                  <i lang={entry.lang}>{s.examples[0].text}</i>
                  {s.examples[0].tr && <div class="muted">{s.examples[0].tr}</div>}
                </div>
              )}
            </li>
          ))}
        </ol>
      )}
      {!tr.length && !defs.length && (
        <p class="muted small">
          No meaning saved yet. <a href={`#/word/${entry.id}/edit`}>Add one</a>.
        </p>
      )}
      {gram && <div class="word-sub">{gram}</div>}
      {syn.length > 0 && (
        <div class="stack-sm">
          <div class="label">Synonyms</div>
          <WordChips words={syn} />
        </div>
      )}
      {ant.length > 0 && (
        <div class="stack-sm">
          <div class="label">Antonyms</div>
          <WordChips words={ant} />
        </div>
      )}
    </div>
  )
}

/** Production front: translations (native first) or the definition, plus a blanked example. */
export function ProdFront({ entry, idx, nativeLang }: { entry: Entry; idx: LibIndex; nativeLang: Lang }) {
  const tr = translationsOf(idx, entry, nativeLang)
  const defs = definitionsOf(entry)
  const ex = blankedExample(entry)
  return (
    <div class="st-face st-front">
      <div class="st-hint muted small">
        <LangPill lang={entry.lang} /> The {LANG_NAMES[entry.lang]} word{entry.pos ? ` (${entry.pos})` : ''} for…
      </div>
      {tr.length > 0 ? (
        <div class="prompt small-prompt st-prod-prompt" data-testid="prompt">
          {tr.map((t, i) => (
            <span class={`st-tr ${i === 0 ? 'first' : ''}`}>
              <LangPill lang={t.lang} /> <span lang={t.lang}>{t.lemma}</span>
            </span>
          ))}
        </div>
      ) : (
        <div class="prompt small-prompt" data-testid="prompt" lang={defs[0]?.defLang}>
          {defs[0]?.def}
        </div>
      )}
      {tr.length > 0 && defs[0] && <div class="muted small center" lang={defs[0].defLang}>{defs[0].def}</div>}
      {ex && (
        <div class="st-example center">
          <i lang={entry.lang}>{ex.text}</i>
          {ex.tr && <div class="muted small">{ex.tr}</div>}
        </div>
      )}
    </div>
  )
}

/** Production back: the word with its grammar. */
export function ProdBack({ entry }: { entry: Entry }) {
  const form = displayForm(entry)
  const gram = grammarLine(entry)
  return (
    <div class="st-face st-back stack-sm" data-testid="answer">
      <div class="row st-prompt-row">
        <div class="prompt" lang={entry.lang}>
          {form}
        </div>
        <SpeakButton text={form} lang={entry.lang} />
      </div>
      {entry.ipa && <div class="muted small center">/{entry.ipa.replace(/^\/|\/$/g, '')}/</div>}
      {gram && <div class="word-sub center">{gram}</div>}
    </div>
  )
}
