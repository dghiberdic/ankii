// Public sync API: status, manual sync, auto sync, and the GitHub config.
// The token lives only in the device-local `local` table and is never synced or logged.

import { useEffect, useState } from 'preact/hooks'
import type { Transaction } from 'dexie'
import { db, deviceId, getLocal, setLocal } from '../core/db'
import { runSync, isSyncTransaction, repoKeyOf, STATE_KEY, type SyncResult } from './engine'
import { GitHub, SyncError, type FetchFn, type GitHubConfig, type RepoInfo } from './github'

export type { GitHubConfig } from './github'
export { SyncError } from './github'

export interface SyncStatus {
  state: 'off' | 'idle' | 'syncing' | 'error'
  lastSyncAt?: number
  message?: string
  /** True when the last attempt failed because the device is offline. */
  offline?: boolean
}

export const CONFIG_KEY = 'github'
export const LAST_SYNC_KEY = 'sync.lastSyncAt'
/** Debounce after local edits before syncing. */
export const CHANGE_DEBOUNCE_MS = 20_000
const RETRY_MS = 5 * 60_000
const STALE_ON_RESUME_MS = 5 * 60_000

// ---------------------------------------------------------------------------
// Config

export const DEFAULT_CONFIG: GitHubConfig = {
  owner: '',
  repo: '',
  branch: 'main',
  token: '',
  writeVault: true,
  vaultDir: 'vault',
}

export function isConfigured(c: Partial<GitHubConfig> | null | undefined): c is GitHubConfig {
  return !!(c && c.owner && c.repo && c.token)
}

/** Stored config (token included) or null when sync is not set up on this device. */
export async function getSyncConfig(): Promise<GitHubConfig | null> {
  const c = await getLocal<Partial<GitHubConfig> | null>(CONFIG_KEY, null)
  return isConfigured(c) ? { ...DEFAULT_CONFIG, ...c } : null
}

/** Stored config even without a token (for pre-filling the settings form). */
export async function getStoredConfig(): Promise<GitHubConfig> {
  const c = await getLocal<Partial<GitHubConfig> | null>(CONFIG_KEY, null)
  return { ...DEFAULT_CONFIG, ...(c ?? {}) }
}

export async function saveSyncConfig(c: GitHubConfig): Promise<void> {
  const prev = await getLocal<Partial<GitHubConfig> | null>(CONFIG_KEY, null)
  const next: GitHubConfig = { ...DEFAULT_CONFIG, ...c, owner: c.owner.trim(), repo: c.repo.trim(), token: c.token.trim() }
  if (!prev || repoKeyOf({ ...DEFAULT_CONFIG, ...prev }) !== repoKeyOf(next)) await setLocal(STATE_KEY, null)
  await setLocal(CONFIG_KEY, next)
  configured = isConfigured(next)
  if (!configured) setStatus({ state: 'off', message: undefined, offline: false })
  else if (status.state === 'off') setStatus({ state: 'idle', message: undefined })
}

/** Forget the token on this device. Local words and the repository are untouched. */
export async function disconnectSync(): Promise<void> {
  const prev = await getStoredConfig()
  await setLocal(CONFIG_KEY, { ...prev, token: '' })
  await setLocal(STATE_KEY, null)
  configured = false
  clearTimeout(debounceTimer)
  clearTimeout(retryTimer)
  setStatus({ state: 'off', message: undefined, offline: false })
}

/** Accepts "owner/repo", "https://github.com/owner/repo(.git)" or separate owner + repo. */
export function parseRepoInput(owner: string, repo: string): { owner: string; repo: string } {
  const r = repo.trim().replace(/\.git$/i, '').replace(/\/+$/, '')
  const m = /(?:github\.com[/:])?([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(r)
  if (m && (r.includes('/') || r.includes('github.com'))) return { owner: m[1], repo: m[2] }
  return { owner: owner.trim().replace(/^@/, ''), repo: r }
}

export interface ConnectionCheck {
  repo: RepoInfo
  warnings: string[]
}

/** GET the repository and check access. Throws SyncError with a friendly message. */
export async function testConnection(c: Pick<GitHubConfig, 'owner' | 'repo' | 'token'>): Promise<ConnectionCheck> {
  const repo = await new GitHub(c, fetchImpl).getRepo()
  if (repo.permissions && repo.permissions.push === false) {
    throw new SyncError(
      'forbidden',
      `You can read ${repo.full_name} but not write to it. Give the token "Contents: Read and write".`,
    )
  }
  const warnings: string[] = []
  if (!repo.private) {
    warnings.push(
      `${repo.full_name} is PUBLIC: anyone can read your words and study history. Make it private (repository Settings → General → Danger Zone → Change visibility).`,
    )
  }
  return { repo, warnings }
}

// ---------------------------------------------------------------------------
// Network (tests swap in an in-memory GitHub)

let fetchImpl: FetchFn = (input, init) => fetch(input, init)
export function setSyncFetch(f: FetchFn | null): void {
  fetchImpl = f ?? ((input, init) => fetch(input, init))
}

// ---------------------------------------------------------------------------
// Status

let status: SyncStatus = { state: 'off' }
const listeners = new Set<(s: SyncStatus) => void>()

function setStatus(patch: Partial<SyncStatus>) {
  status = { ...status, ...patch }
  for (const l of listeners) l(status)
}

export function getSyncStatus(): SyncStatus {
  return status
}

export function useSyncStatus(): SyncStatus {
  const [s, set] = useState<SyncStatus>(status)
  useEffect(() => {
    listeners.add(set)
    set(status)
    return () => {
      listeners.delete(set)
    }
  }, [])
  return s
}

/** Re-read config and last sync time (after settings changes, or on start). */
export async function refreshSyncStatus(): Promise<void> {
  const cfg = await getSyncConfig()
  configured = !!cfg
  const last = await getLocal<number | undefined>(LAST_SYNC_KEY, undefined)
  if (!cfg) setStatus({ state: 'off', lastSyncAt: last, message: undefined, offline: false })
  else if (status.state === 'off') setStatus({ state: 'idle', lastSyncAt: last })
}

// ---------------------------------------------------------------------------
// Sync

let running: Promise<void> | null = null
let again = false
let dirty = false
let configured = false
let debounceTimer: ReturnType<typeof setTimeout> | undefined
let retryTimer: ReturnType<typeof setTimeout> | undefined
let lastResult: SyncResult | undefined

export function lastSyncResult(): SyncResult | undefined {
  return lastResult
}

function deviceKind(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : ''
  if (/iPhone/.test(ua)) return 'iPhone'
  if (/iPad/.test(ua)) return 'iPad'
  if (/Android/.test(ua)) return 'Android'
  if (/Windows/.test(ua)) return 'Windows'
  if (/Mac OS X|Macintosh/.test(ua)) return 'Mac'
  if (/Linux/.test(ua)) return 'Linux'
  return 'device'
}

async function runOnce(): Promise<boolean> {
  const cfg = await getSyncConfig()
  configured = !!cfg
  if (!cfg) {
    setStatus({ state: 'off', message: undefined, offline: false })
    return false
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    setStatus({
      state: 'error',
      offline: true,
      message: "You're offline. Changes are saved on this device and will sync when you're back online.",
    })
    return false
  }
  clearTimeout(retryTimer)
  dirty = false
  setStatus({ state: 'syncing', message: undefined })
  try {
    const id = await deviceId()
    const res = await runSync(new GitHub(cfg, fetchImpl), cfg, `${deviceKind()} ${id.slice(-4)}`)
    lastResult = res
    const t = Date.now()
    await setLocal(LAST_SYNC_KEY, t)
    const bits: string[] = []
    if (res.pulled) bits.push(`${res.pulled} change${res.pulled === 1 ? '' : 's'} received`)
    if (res.pushed) bits.push(`${res.pushed} file${res.pushed === 1 ? '' : 's'} updated on GitHub`)
    setStatus({ state: 'idle', lastSyncAt: t, offline: false, message: bits.length ? bits.join(', ') : 'Up to date' })
    return true
  } catch (e) {
    dirty = true
    const se = e instanceof SyncError ? e : null
    if (!se) console.warn('ankii sync failed:', e instanceof Error ? e.message : e)
    setStatus({
      state: 'error',
      offline: se?.kind === 'offline',
      message: se ? se.message : `Sync failed: ${e instanceof Error ? e.message : String(e)}`,
    })
    if (!se || ['server', 'ratelimit', 'conflict', 'other'].includes(se.kind)) {
      retryTimer = setTimeout(() => void syncNow({ reason: 'retry' }), RETRY_MS)
    }
    return false
  }
}

/**
 * Sync now. Never rejects: failures end up in the status (state 'error' with a
 * friendly message). Concurrent calls share one run; a call made while a run
 * is in progress causes exactly one follow-up run.
 */
export function syncNow(_opts: { reason?: string } = {}): Promise<void> {
  if (running) {
    again = true
    return running
  }
  clearTimeout(debounceTimer)
  running = (async () => {
    try {
      let ok: boolean
      do {
        again = false
        ok = await runOnce()
      } while (again && ok)
    } catch (e) {
      // runOnce handles its own errors; this is only a safety net.
      setStatus({ state: 'error', message: e instanceof Error ? e.message : String(e) })
    } finally {
      running = null
    }
  })()
  return running
}

// ---------------------------------------------------------------------------
// Auto sync

function scheduleAfterChange() {
  if (!configured) return
  clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => void syncNow({ reason: 'changes' }), CHANGE_DEBOUNCE_MS)
}

function onLocalWrite(trans: Transaction | undefined) {
  if (isSyncTransaction(trans)) return // sync's own writes must not trigger another sync
  dirty = true
  scheduleAfterChange()
}

let hookedDb: unknown = null
// Only creating/updating: synced tables use tombstones, and a deleting hook would make
// Dexie read every row on clear().
function installHooks() {
  if (hookedDb === db) return
  hookedDb = db
  for (const t of [db.entries, db.relations, db.sets, db.cards, db.settings, db.reviews] as const) {
    const table = t as unknown as {
      hook(ev: 'creating', fn: (k: unknown, o: unknown, tr: Transaction) => void): void
      hook(ev: 'updating', fn: (m: unknown, k: unknown, o: unknown, tr: Transaction) => void): void
    }
    table.hook('creating', (_k, _o, tr) => onLocalWrite(tr))
    table.hook('updating', (_m, _k, _o, tr) => onLocalWrite(tr))
  }
}

/** True when local edits are waiting for the next sync. */
export function hasPendingChanges(): boolean {
  return dirty
}

let started = false

/** Called once from main.tsx: sync on start, when coming online, when hidden, and ~20 s after changes. */
export function startAutoSync(): void {
  installHooks()
  if (started) return
  started = true
  void refreshSyncStatus()
    .then(() => {
      if (configured) return syncNow({ reason: 'start' })
    })
    .catch(() => {})
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  window.addEventListener('online', () => void syncNow({ reason: 'online' }))
  window.addEventListener('offline', () => {
    if (configured) setStatus({ offline: true, message: "You're offline. Changes will sync when you're back online." })
  })
  document.addEventListener('visibilitychange', () => {
    if (!configured) return
    if (document.visibilityState === 'hidden') {
      if (dirty) void syncNow({ reason: 'hidden' })
    } else if (dirty || Date.now() - (status.lastSyncAt ?? 0) > STALE_ON_RESUME_MS) {
      void syncNow({ reason: 'visible' })
    }
  })
}
