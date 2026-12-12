// Claude section of the Settings screen: device-local API key, model, effort, system prompt.
import { useEffect, useRef, useState } from 'preact/hooks'
import { EFFORTS, MODELS, getApiKey, saveApiKey, testApiKey, toClaudeError, type Effort } from '../../claude/client'
import { useLive } from '../../core/hooks'
import { DEFAULT_SYSTEM_PROMPT, getSettings, setSetting } from '../../core/settings'
import { Field, Seg, toast } from '../../ui/components'

type TestState = { status: 'idle' } | { status: 'testing' } | { status: 'ok'; model: string } | { status: 'error'; message: string }

export function ClaudeSettings() {
  const s = useLive(() => getSettings(), [])
  const storedKey = useLive(() => getApiKey(), [])
  const [key, setKey] = useState('')
  const [show, setShow] = useState(false)
  const [test, setTest] = useState<TestState>({ status: 'idle' })
  const [prompt, setPrompt] = useState<string | null>(null)

  // Mirror the stored key into the field, but never over what the user is typing
  // (the stored value can arrive after they started pasting a key).
  const lastStored = useRef('')
  useEffect(() => {
    if (storedKey === undefined) return
    const prev = lastStored.current
    lastStored.current = storedKey
    setKey((cur) => (cur === prev ? storedKey : cur))
  }, [storedKey])
  useEffect(() => {
    if (s && prompt === null) setPrompt(s.systemPrompt)
  }, [s])

  if (!s) return <section class="panel"><h2>Claude</h2></section>

  const dirty = key.trim() !== (storedKey ?? '')
  const model = MODELS.find((m) => m.id === s.claudeModel)

  async function save() {
    await saveApiKey(key)
    setTest({ status: 'idle' })
    toast(key.trim() ? 'Key saved on this device' : 'Key removed from this device')
  }

  async function runTest() {
    setTest({ status: 'testing' })
    try {
      const m = await testApiKey(key, s!.claudeModel)
      setTest({ status: 'ok', model: m })
      if (dirty) await saveApiKey(key)
    } catch (e) {
      setTest({ status: 'error', message: toClaudeError(e).message })
    }
  }

  async function savePrompt() {
    await setSetting('systemPrompt', (prompt ?? '').trim() || DEFAULT_SYSTEM_PROMPT)
    toast('Instructions saved')
  }

  async function resetPrompt() {
    setPrompt(DEFAULT_SYSTEM_PROMPT)
    await setSetting('systemPrompt', DEFAULT_SYSTEM_PROMPT)
    toast('Instructions reset to default')
  }

  return (
    <section class="panel stack-sm" data-testid="claude-settings">
      <h2>Claude</h2>
      <p class="small muted">
        Claude fills in words, imports messy lists and answers questions in Ask. You use your own Claude API key; requests go
        straight from this app to Anthropic and are billed to your account.
      </p>

      <Field label="API key" hint="Stored only on this device and never synced — your phone and your PC each need it entered once.">
        <div class="row" style="flex-wrap:nowrap">
          <input
            type={show ? 'text' : 'password'}
            value={key}
            placeholder="sk-ant-…"
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            data-testid="claude-key"
            aria-label="API key"
            onInput={(e) => {
              setKey((e.target as HTMLInputElement).value)
              setTest({ status: 'idle' })
            }}
          />
          <button type="button" class="btn btn-sm" onClick={() => setShow(!show)} aria-pressed={show}>
            {show ? 'Hide' : 'Show'}
          </button>
        </div>
      </Field>
      <div class="row">
        <button class="btn btn-primary btn-sm" onClick={save} disabled={!dirty} data-testid="claude-key-save">
          Save
        </button>
        <button class="btn btn-sm" onClick={runTest} disabled={!key.trim() || test.status === 'testing'} data-testid="claude-key-test">
          {test.status === 'testing' ? 'Testing…' : 'Test'}
        </button>
        {storedKey && !dirty && <span class="small muted">Key saved on this device.</span>}
      </div>
      {test.status === 'ok' && (
        <div class="banner small" role="status" data-testid="claude-test-result">
          It works — {test.model} answered.{dirty ? ' Key saved.' : ''}
        </div>
      )}
      {test.status === 'error' && (
        <div class="banner error small" role="alert" data-testid="claude-test-result">
          {test.message}
        </div>
      )}
      <details class="small">
        <summary>How do I get a key?</summary>
        <ol>
          <li>
            Sign in at{' '}
            <a href="https://platform.claude.com/settings/keys" target="_blank" rel="noopener noreferrer">
              platform.claude.com
            </a>{' '}
            (the Claude Console, separate from a claude.ai subscription) and add some credit under Billing.
          </li>
          <li>Go to <b>API keys</b> → <b>Create key</b>, copy it and paste it above.</li>
          <li>
            Recommended: make a dedicated key for this app in its own workspace with a <b>low monthly spend limit</b> (e.g. $5).
            The key is stored in this browser, so anyone with access to this device could use it.
          </li>
        </ol>
      </details>

      <Field label="Model" hint={model ? `${model.note}. Roughly ${model.price}.` : undefined}>
        <select value={s.claudeModel} onChange={(e) => setSetting('claudeModel', (e.target as HTMLSelectElement).value)} data-testid="claude-model">
          {MODELS.map((m) => (
            <option value={m.id}>
              {m.label} — {m.note}
            </option>
          ))}
          {!model && <option value={s.claudeModel}>{s.claudeModel}</option>}
        </select>
      </Field>
      <p class="small muted">
        Rough costs with Opus: filling in a word ≈ 2–6 cents. Chats also send your word list (cached for 5 minutes, so
        follow-up questions are cheap); with a few thousand words the first question after a pause can cost 10–20 cents.
        Sonnet is about half that, Haiku a small fraction.
      </p>

      <div class="field">
        <span>Effort</span>
        <Seg<Effort>
          label="Effort"
          value={s.claudeEffort}
          onChange={(v) => setSetting('claudeEffort', v)}
          options={EFFORTS.map((x) => ({ value: x.value, label: x.label }))}
        />
        <small class="muted">{EFFORTS.find((x) => x.value === s.claudeEffort)?.hint}. Higher effort thinks longer and uses more tokens.</small>
      </div>

      <Field label="Instructions for Ask (system prompt)" hint="Sent with every chat message, followed by your word list.">
        <textarea
          rows={8}
          value={prompt ?? ''}
          onInput={(e) => setPrompt((e.target as HTMLTextAreaElement).value)}
          data-testid="claude-system-prompt"
        />
      </Field>
      <div class="row">
        <button class="btn btn-sm btn-primary" onClick={savePrompt} disabled={(prompt ?? '') === s.systemPrompt}>
          Save instructions
        </button>
        <button class="btn btn-sm" onClick={resetPrompt} disabled={s.systemPrompt === DEFAULT_SYSTEM_PROMPT && prompt === DEFAULT_SYSTEM_PROMPT}>
          Reset to default
        </button>
      </div>
    </section>
  )
}
