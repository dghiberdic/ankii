// The sync algorithm: pull changed data files from GitHub, merge them with the
// local Dexie tables, write back what is newer remotely, and push one commit
// with whatever is newer locally (plus the Obsidian vault when enabled).

import type { Transaction } from 'dexie'
import { db, getLocal, setLocal } from '../core/db'
import { GitHub, SyncError, type GitHubConfig, type TreeChange } from './github'
import {
  classifyPath,
  emptyData,
  keyOfTable,
  MANIFEST_PATH,
  parseRecords,
  README,
  README_PATH,
  serializeData,
  SYNCED_TABLES,
  tablePath,
  type DataSet,
} from './layout'
import { mergeData, sameRecord, wins } from './merge'
import { renderVault, VAULT_FORMAT } from './obsidian'
import { cmp, gitBlobSha, sha1Hex } from './util'

/** Max attempts when another device pushes between our read and our ref update. */
export const MAX_ATTEMPTS = 4
/** Tree entries per POST /git/trees request (large first vault exports are split). */
const TREE_CHUNK = 300

export interface VaultManifest {
  generatedBy: 'ankii'
  format: number
  dir: string
  /** Hash of the data files the notes were generated from. */
  source: string
  files: string[]
}

export interface SyncState {
  /** owner/repo@branch the state belongs to. */
  repoKey: string
  commit?: string
  /** Data file path -> blob sha at the last successful sync. */
  shas: Record<string, string>
  manifest?: { sha: string; data: VaultManifest }
}

export interface SyncResult {
  /** Records written locally from the repository. */
  pulled: number
  /** Files written to the repository (0 when nothing changed). */
  pushed: number
  commit: string
  attempts: number
}

export const STATE_KEY = 'sync.state'
export const repoKeyOf = (c: Pick<GitHubConfig, 'owner' | 'repo' | 'branch'>) =>
  `${c.owner}/${c.repo}@${c.branch}`.toLowerCase()

// ---------------------------------------------------------------------------
// Marking sync's own writes so the auto-sync hooks ignore them.

const SYNC_TAG = '__ankiiSyncWrite'

export function isSyncTransaction(trans: Transaction | undefined | null): boolean {
  let t = trans as (Transaction & { parent?: Transaction }) | undefined | null
  while (t) {
    if ((t as unknown as Record<string, unknown>)[SYNC_TAG]) return true
    t = t.parent
  }
  return false
}

// ---------------------------------------------------------------------------

export async function readLocalData(): Promise<DataSet> {
  const [entries, relations, sets, cards, settings, reviews] = await Promise.all([
    db.entries.toArray(),
    db.relations.toArray(),
    db.sets.toArray(),
    db.cards.toArray(),
    db.settings.toArray(),
    db.reviews.toArray(),
  ])
  return { entries, relations, sets, cards, settings, reviews }
}

/**
 * Write remote winners to Dexie. Re-checks each record against the current
 * local copy inside the transaction, so an edit made while sync was talking to
 * GitHub is never overwritten by an older remote version.
 */
export async function applyRemote(toLocal: DataSet): Promise<number> {
  const tables = [...SYNCED_TABLES, 'reviews' as const].filter((t) => toLocal[t].length)
  if (!tables.length) return 0
  let written = 0
  await db.transaction(
    'rw',
    tables.map((t) => db.table(t)),
    async (tx) => {
      ;(tx as unknown as Record<string, unknown>)[SYNC_TAG] = true
      for (const t of tables) {
        const recs = toLocal[t] as unknown as Record<string, unknown>[]
        const keyOf = keyOfTable(t) as (r: unknown) => string
        const table = db.table(t)
        const current = (await table.bulkGet(recs.map(keyOf))) as (Record<string, unknown> | undefined)[]
        const put = recs.filter((r, i) => {
          const cur = current[i]
          if (!cur) return true
          // Reviews are append-only; the only change that travels is an undo tombstone.
          if (t === 'reviews') return !!(r as { deleted?: boolean }).deleted && !cur.deleted
          return wins(r as never, cur as never) && !sameRecord(r, cur)
        })
        if (put.length) {
          await table.bulkPut(put)
          written += put.length
        }
      }
    },
  )
  return written
}

async function loadState(cfg: GitHubConfig): Promise<SyncState> {
  const s = await getLocal<SyncState | null>(STATE_KEY, null)
  const repoKey = repoKeyOf(cfg)
  if (!s || s.repoKey !== repoKey || typeof s.shas !== 'object') return { repoKey, shas: {} }
  return s
}

export function normalizeVaultDir(dir: string | undefined): string {
  const d = (dir ?? 'vault').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim()
  if (d.split('/').some((p) => p === '..' || p === '.' || p === '.obsidian' || p === '.git')) return 'vault'
  return d
}

/** Paths ankii may delete: only markdown notes it generated, never data, config or .obsidian. */
function deletable(path: string): boolean {
  return path.endsWith('.md') && !path.startsWith('.') && !path.includes('/.') && !path.startsWith('ankii/') && path !== README_PATH
}

function parseManifest(text: string): VaultManifest | null {
  try {
    const m = JSON.parse(text) as VaultManifest
    if (m && Array.isArray(m.files)) return m
  } catch {
    /* ignore */
  }
  return null
}

async function planVault(
  cfg: GitHubConfig,
  data: DataSet,
  shas: Record<string, string>,
  tree: Map<string, string>,
  state: SyncState,
  blob: (sha: string) => Promise<string>,
): Promise<{ changes: TreeChange[]; manifest?: { sha: string; data: VaultManifest } }> {
  const dir = normalizeVaultDir(cfg.vaultDir)
  const source = await sha1Hex(
    (['entries', 'relations', 'sets'] as const).map((t) => `${tablePath(t)}:${shas[tablePath(t)] ?? ''}`).join('\n'),
  )
  const mSha = tree.get(MANIFEST_PATH)
  let old: VaultManifest | null = null
  if (mSha) old = state.manifest?.sha === mSha ? state.manifest.data : parseManifest(await blob(mSha))
  if (old && mSha && old.format === VAULT_FORMAT && old.dir === dir && old.source === source) {
    return { changes: [], manifest: { sha: mSha, data: old } }
  }

  const oldFiles = new Set(old?.files ?? [])
  const changes: TreeChange[] = []
  const files: string[] = []
  for (const f of renderVault(data)) {
    const path = dir ? `${dir}/${f.path}` : f.path
    const remoteSha = tree.get(path)
    // A note at this path that ankii did not write is the user's own: leave it alone.
    if (remoteSha && !oldFiles.has(path)) continue
    files.push(path)
    if (remoteSha !== (await gitBlobSha(f.content))) changes.push({ path, content: f.content })
  }
  const keep = new Set(files)
  for (const p of [...oldFiles].sort(cmp)) {
    if (!keep.has(p) && tree.has(p) && deletable(p)) changes.push({ path: p, sha: null })
  }
  const manifest: VaultManifest = { generatedBy: 'ankii', format: VAULT_FORMAT, dir, source, files: files.sort(cmp) }
  const content = JSON.stringify(manifest, null, 1) + '\n'
  const sha = await gitBlobSha(content)
  if (sha !== mSha) changes.push({ path: MANIFEST_PATH, content })
  return { changes, manifest: { sha, data: manifest } }
}

function commitMessage(label: string, changes: TreeChange[]): string {
  const data = changes.filter((c) => c.path.startsWith('ankii/') && c.path !== MANIFEST_PATH).map((c) => c.path.slice(6))
  const notes = changes.filter((c) => c.path.endsWith('.md') && c.path !== README_PATH).length
  const parts = [...data]
  if (notes) parts.push(`${notes} note${notes === 1 ? '' : 's'}`)
  return `ankii sync from ${label}${parts.length ? `: ${parts.join(', ')}` : ''}`
}

/** One full sync against GitHub. Throws SyncError with a user-facing message on failure. */
export async function runSync(gh: GitHub, cfg: GitHubConfig, label: string): Promise<SyncResult> {
  const state = await loadState(cfg)
  const blobs = new Map<string, string>()
  const blob = async (sha: string) => {
    let t = blobs.get(sha)
    if (t === undefined) blobs.set(sha, (t = await gh.getBlobText(sha)))
    return t
  }
  let pulled = 0

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    // 1. Where is the branch now?
    let head = await gh.getRefSha(cfg.branch)
    if (head === null) {
      await gh.bootstrap(README_PATH, README)
      head = await gh.getRefSha(cfg.branch)
      if (!head) throw new SyncError('other', 'Could not initialise the empty GitHub repository.')
    }
    const baseTree = await gh.getCommitTreeSha(head)
    const tree = await gh.getTreeFiles(baseTree)

    // 2. Fetch only the data files that changed since our last sync.
    const remote = emptyData()
    for (const [path, sha] of [...tree].sort((a, b) => cmp(a[0], b[0]))) {
      const c = classifyPath(path)
      if (!c || state.shas[path] === sha) continue
      const recs = parseRecords<never>(await blob(sha), path)
      ;(remote[c.table] as unknown[]).push(...recs)
    }

    // 3. Merge and write remote winners locally.
    const local = await readLocalData()
    const m = mergeData(local, remote)
    pulled += await applyRemote(m.toLocal)

    // 4. What would the repository look like now?
    const changes: TreeChange[] = []
    const shas: Record<string, string> = {}
    for (const [path, content] of serializeData(m.merged)) {
      const sha = await gitBlobSha(content)
      shas[path] = sha
      if (tree.get(path) !== sha) changes.push({ path, content })
    }
    if (!tree.has(README_PATH)) changes.push({ path: README_PATH, content: README })
    let manifest = state.manifest
    if (cfg.writeVault) {
      const v = await planVault(cfg, m.merged, shas, tree, state, blob)
      changes.push(...v.changes)
      manifest = v.manifest
    }

    if (!changes.length) {
      await setLocal(STATE_KEY, { repoKey: state.repoKey, commit: head, shas, manifest } satisfies SyncState)
      return { pulled, pushed: 0, commit: head, attempts: attempt }
    }

    // 5. One commit with everything, then fast-forward the branch.
    let treeSha = baseTree
    for (let i = 0; i < changes.length; i += TREE_CHUNK) {
      treeSha = await gh.createTree(treeSha, changes.slice(i, i + TREE_CHUNK))
    }
    const commit = await gh.createCommit(commitMessage(label, changes), treeSha, [head])
    if (await gh.updateRef(cfg.branch, commit)) {
      await setLocal(STATE_KEY, { repoKey: state.repoKey, commit, shas, manifest } satisfies SyncState)
      return { pulled, pushed: changes.length, commit, attempts: attempt }
    }
    // Another device pushed in between: pull its commit, merge again, retry.
  }
  throw new SyncError('conflict', 'Another device kept syncing at the same time. ankii will try again shortly.')
}
