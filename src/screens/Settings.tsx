import { useLive } from '../core/hooks'
import { ensureAllCards } from '../core/repo'
import { getSettings, setSetting, type Settings } from '../core/settings'
import { LANGS, LANG_NAMES, type CardDir, type Lang } from '../core/types'
import { applyTheme } from '../theme'
import { Field, Seg, TopBar } from '../ui/components'
import { ClaudeSettings } from './settings/ClaudeSettings'
import { SyncSettings } from './settings/SyncSettings'

export function SettingsScreen() {
  const s = useLive(() => getSettings(), [])
  if (!s) return <TopBar title="Settings" />

  const put = <K extends keyof Settings>(k: K, v: Settings[K]) => setSetting(k, v)

  async function setDirs(v: 'both' | CardDir) {
    await put('studyDirs', v === 'both' ? ['recog', 'prod'] : [v])
    await ensureAllCards()
  }

  return (
    <>
      <TopBar title="Settings" />
      <main class="content stack">
        <section class="panel stack-sm">
          <h2>Study</h2>
          <Field label="I mostly think in">
            <select value={s.nativeLang} onChange={(e) => put('nativeLang', (e.target as HTMLSelectElement).value as Lang)}>
              {LANGS.map((l) => (
                <option value={l}>{LANG_NAMES[l]}</option>
              ))}
            </select>
          </Field>
          <div class="field">
            <span>Cards per word</span>
            <Seg
              label="Cards per word"
              value={s.studyDirs.length === 2 ? 'both' : s.studyDirs[0]}
              onChange={setDirs}
              options={[
                { value: 'both', label: 'Both ways' },
                { value: 'recog', label: 'Word → meaning' },
                { value: 'prod', label: 'Meaning → word' },
              ]}
            />
          </div>
          <div class="field">
            <span>Default answer style</span>
            <Seg
              label="Default answer style"
              value={s.answerStyle}
              onChange={(v) => put('answerStyle', v)}
              options={[
                { value: 'flip', label: 'Flip' },
                { value: 'type', label: 'Type' },
                { value: 'choice', label: 'Choice' },
              ]}
            />
          </div>
          <div class="grid-2">
            <Field label="New cards per day">
              <input
                type="number"
                min={0}
                max={500}
                value={s.dailyNew}
                onChange={(e) => put('dailyNew', Math.max(0, Number((e.target as HTMLInputElement).value) || 0))}
              />
            </Field>
            <Field label="Max reviews per day">
              <input
                type="number"
                min={1}
                max={5000}
                value={s.dailyReviewMax}
                onChange={(e) => put('dailyReviewMax', Math.max(1, Number((e.target as HTMLInputElement).value) || 200))}
              />
            </Field>
          </div>
          <Field label={`Target memory: ${Math.round(s.desiredRetention * 100)}%`} hint="Higher means more reviews. 90% is the usual choice.">
            <input
              type="range"
              min={0.8}
              max={0.97}
              step={0.01}
              value={s.desiredRetention}
              onChange={(e) => put('desiredRetention', Number((e.target as HTMLInputElement).value))}
            />
          </Field>
          <label class="check">
            <input type="checkbox" checked={s.requireArticle} onChange={(e) => put('requireArticle', (e.target as HTMLInputElement).checked)} />
            German nouns: require the article when typing (der/die/das)
          </label>
          <label class="check">
            <input type="checkbox" checked={s.autoSpeak} onChange={(e) => put('autoSpeak', (e.target as HTMLInputElement).checked)} />
            Read words aloud automatically
          </label>
        </section>

        <ClaudeSettings />
        <SyncSettings />

        <section class="panel stack-sm">
          <h2>Data</h2>
          <a class="btn" href="#/import">
            Import &amp; export (Anki, CSV, Quizlet, JSON backup, Obsidian)
          </a>
        </section>

        <section class="panel stack-sm">
          <h2>Appearance</h2>
          <Seg
            label="Theme"
            value={s.theme}
            onChange={async (v) => {
              await put('theme', v)
              applyTheme(v)
            }}
            options={[
              { value: 'auto', label: 'Auto' },
              { value: 'light', label: 'Light' },
              { value: 'dark', label: 'Dark' },
            ]}
          />
        </section>
        <p class="small muted center">ankii {__APP_VERSION__} · your data lives on this device{' '}
          and in your own sync repo — nowhere else.</p>
      </main>
    </>
  )
}
