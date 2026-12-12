// GitHub sync & Obsidian settings. Rendered inside the Settings screen.
import { useEffect, useState } from 'preact/hooks'
import { useLive } from '../../core/hooks'
import {
  disconnectSync,
  getStoredConfig,
  isConfigured,
  parseRepoInput,
  saveSyncConfig,
  syncNow,
  testConnection,
  useSyncStatus,
  type GitHubConfig,
} from '../../sync'
import { Field, confirmAction, errorText, toast } from '../../ui/components'
import './sync.css'

const TOKEN_URL = 'https://github.com/settings/personal-access-tokens/new'
const NEW_REPO_URL = 'https://github.com/new'

function when(ms?: number): string {
  if (!ms) return 'never'
  const d = new Date(ms)
  const today = new Date().toDateString() === d.toDateString()
  return today
    ? `today ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
    : d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
}

export function SyncSettings() {
  const stored = useLive(() => getStoredConfig(), [])
  const status = useSyncStatus()
  const [owner, setOwner] = useState('')
  const [repo, setRepo] = useState('')
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    if (stored && !loaded) {
      // Keep anything typed before the stored config arrived.
      setOwner((o) => o || stored.owner)
      setRepo((r) => r || stored.repo)
      setLoaded(true)
    }
  }, [stored, loaded])

  if (!stored) return <section class="panel"><h2>Sync &amp; backup</h2></section>

  const connected = isConfigured(stored)

  async function saveAndTest(e: Event) {
    e.preventDefault()
    setProblem(null)
    setWarnings([])
    const parsed = parseRepoInput(owner, repo)
    const tok = token.trim() || stored!.token
    if (!parsed.owner || !parsed.repo) return setProblem('Enter your GitHub user name and the repository name.')
    if (!tok) return setProblem('Paste the access token.')
    setBusy(true)
    try {
      const check = await testConnection({ owner: parsed.owner, repo: parsed.repo, token: tok })
      const cfg: GitHubConfig = {
        ...stored!,
        owner: parsed.owner,
        repo: parsed.repo,
        token: tok,
        branch: check.repo.default_branch || 'main',
      }
      await saveSyncConfig(cfg)
      setOwner(parsed.owner)
      setRepo(parsed.repo)
      setToken('')
      setWarnings(check.warnings)
      toast(`Connected to ${check.repo.full_name}`)
      await syncNow({ reason: 'connect' })
    } catch (err) {
      setProblem(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  async function setVault(on: boolean) {
    await saveSyncConfig({ ...stored!, writeVault: on })
    if (on && connected) void syncNow({ reason: 'vault' })
  }

  async function disconnect() {
    if (!confirmAction('Remove the GitHub token from this device? Your words stay on this device and in the repository.')) return
    await disconnectSync()
    setToken('')
    setWarnings([])
    toast('Sync turned off on this device')
  }

  return (
    <section class="panel stack-sm sync-settings" data-testid="sync-settings">
      <h2>Sync &amp; backup</h2>
      <p class="small">
        Keep your words in a <b>private GitHub repository</b> (free). Every device you connect syncs through it, and
        because each sync is a commit, it is also a versioned backup you can restore from.
      </p>

      {connected && (
        <div class={`sync-status ${status.state === 'error' ? 'is-error' : ''}`} data-testid="sync-status">
          <div class="row-between">
            <span>
              <span class={`dot dot-${status.offline ? 'offline' : status.state}`} aria-hidden="true" />
              {status.state === 'syncing'
                ? 'Syncing…'
                : status.state === 'error'
                  ? status.offline
                    ? 'Offline'
                    : 'Sync problem'
                  : `Last sync: ${when(status.lastSyncAt)}`}
            </span>
            <button
              class="btn btn-sm"
              type="button"
              disabled={status.state === 'syncing'}
              onClick={() => void syncNow({ reason: 'manual' })}
              data-testid="sync-now"
            >
              Sync now
            </button>
          </div>
          {status.message && <div class="small muted">{status.message}</div>}
          <div class="small muted">
            {stored.owner}/{stored.repo} · {stored.branch}
          </div>
        </div>
      )}

      <details class="sync-steps" open={!connected}>
        <summary>How to set it up</summary>
        <ol class="small">
          <li>
            Sign in to GitHub (a free account is enough) and{' '}
            <a href={NEW_REPO_URL} target="_blank" rel="noopener noreferrer">
              create a new repository
            </a>
            , e.g. <code>ankii-data</code>. Choose <b>Private</b>. Leave it empty.
          </li>
          <li>
            <a href={TOKEN_URL} target="_blank" rel="noopener noreferrer">
              Create a fine-grained personal access token
            </a>
            : give it a name and an expiry, under <i>Repository access</i> pick <b>Only select repositories</b> and
            choose that repository, then under <i>Permissions → Repository permissions</i> set{' '}
            <b>Contents: Read and write</b>. Generate and copy the token.
          </li>
          <li>Paste your GitHub user name, the repository name and the token below, then tap Save &amp; test.</li>
          <li>
            Do the same once on each device (iPhone, PC). The token stays on the device and is never synced. Changes
            sync automatically when the app opens, goes to the background, comes back online, and shortly after edits.
          </li>
        </ol>
      </details>

      <form class="stack-sm" onSubmit={saveAndTest}>
        <div class="grid-2">
          <Field label="GitHub user name">
            <input
              type="text"
              value={owner}
              autocapitalize="off"
              autocomplete="username"
              spellcheck={false}
              placeholder="your-name"
              onInput={(e) => setOwner((e.target as HTMLInputElement).value)}
              data-testid="sync-owner"
            />
          </Field>
          <Field label="Repository">
            <input
              type="text"
              value={repo}
              autocapitalize="off"
              autocomplete="off"
              spellcheck={false}
              placeholder="ankii-data"
              onInput={(e) => setRepo((e.target as HTMLInputElement).value)}
              data-testid="sync-repo"
            />
          </Field>
        </div>
        <Field
          label="Access token"
          hint={stored.token ? 'A token is saved on this device. Leave empty to keep it.' : 'Starts with github_pat_'}
        >
          <input
            type="password"
            value={token}
            autocapitalize="off"
            autocomplete="off"
            spellcheck={false}
            placeholder={stored.token ? '•••••••• (saved)' : 'github_pat_…'}
            onInput={(e) => setToken((e.target as HTMLInputElement).value)}
            data-testid="sync-token"
          />
        </Field>
        <label class="check">
          <input
            type="checkbox"
            checked={stored.writeVault}
            onChange={(e) => void setVault((e.target as HTMLInputElement).checked)}
            data-testid="sync-vault"
          />
          <span>
            Write Obsidian notes
            <br />
            <small class="muted">
              One note per word and per set in <code>{stored.vaultDir || 'vault'}/</code>, linked by translation,
              synonym, cognate… Open the repository as an Obsidian vault to browse the graph. Your own notes are never
              touched.
            </small>
          </span>
        </label>

        {problem && (
          <div class="banner error" role="alert" data-testid="sync-problem">
            {problem}
          </div>
        )}
        {warnings.map((w) => (
          <div class="banner warn" role="alert">
            {w}
          </div>
        ))}

        <div class="row">
          <button class="btn btn-primary" type="submit" disabled={busy} data-testid="sync-save">
            {busy ? 'Checking…' : connected ? 'Save & test' : 'Connect'}
          </button>
          {connected && (
            <button class="btn btn-danger" type="button" onClick={disconnect} data-testid="sync-disconnect">
              Disconnect
            </button>
          )}
        </div>
      </form>
    </section>
  )
}
