// Minimal GitHub REST client for the Git Data API (plus one Contents call to
// bootstrap an empty repository). Never logs or echoes the token.

import { base64ToUtf8, utf8ToBase64 } from './util'

export interface GitHubConfig {
  owner: string
  repo: string
  branch: string
  token: string
  /** Also write Obsidian notes into the repository. */
  writeVault: boolean
  /** Folder for the Obsidian notes, relative to the repository root. */
  vaultDir: string
}

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>

export type SyncErrorKind = 'offline' | 'auth' | 'forbidden' | 'notfound' | 'ratelimit' | 'conflict' | 'server' | 'data' | 'other'

export class SyncError extends Error {
  constructor(
    public kind: SyncErrorKind,
    message: string,
    public status?: number,
  ) {
    super(message)
    this.name = 'SyncError'
  }
}

export const API = 'https://api.github.com'

export interface RepoInfo {
  full_name: string
  private: boolean
  default_branch: string
  permissions?: { admin?: boolean; push?: boolean; pull?: boolean }
}

export interface TreeItem {
  path: string
  mode: string
  type: 'blob' | 'tree' | 'commit'
  sha: string
}

/** A change for POST /git/trees: inline content, or sha null to delete. */
export type TreeChange = { path: string; content: string } | { path: string; sha: null }

export class GitHub {
  constructor(
    private cfg: Pick<GitHubConfig, 'owner' | 'repo' | 'token'>,
    private fetchFn: FetchFn,
  ) {}

  private get base() {
    return `${API}/repos/${encodeURIComponent(this.cfg.owner)}/${encodeURIComponent(this.cfg.repo)}`
  }

  private get repoName() {
    return `${this.cfg.owner}/${this.cfg.repo}`
  }

  /** Raw request. Throws SyncError for network failures; returns the Response for any HTTP status. */
  async raw(path: string, init: { method?: string; body?: unknown; noStore?: boolean } = {}): Promise<Response> {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw offlineError()
    try {
      return await this.fetchFn(path.startsWith('http') ? path : `${this.base}${path}`, {
        method: init.method ?? 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${this.cfg.token}`,
          ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        // Refs and repo info must never come from the HTTP cache, or we would push on a stale parent.
        cache: init.noStore ? 'no-store' : 'default',
      })
    } catch {
      throw offlineError()
    }
  }

  /** Request that must succeed (2xx); maps failures to friendly SyncErrors. */
  async json<T>(path: string, init: { method?: string; body?: unknown; noStore?: boolean } = {}): Promise<T> {
    const res = await this.raw(path, init)
    if (!res.ok) throw await httpError(res, this.repoName)
    return (await res.json()) as T
  }

  getRepo(): Promise<RepoInfo> {
    return this.json<RepoInfo>('', { noStore: true })
  }

  /** Head commit sha of a branch, or null if the repository is completely empty. */
  async getRefSha(branch: string): Promise<string | null> {
    const res = await this.raw(`/git/ref/heads/${encodeURIComponent(branch)}`, { noStore: true })
    if (res.status === 409) return null // "Git Repository is empty."
    if (res.status === 404) {
      // Either the repo is missing/invisible, or only the branch is.
      const repo = await this.getRepo() // throws notfound if the repo itself is the problem
      if (repo.default_branch && repo.default_branch !== branch) {
        throw new SyncError(
          'notfound',
          `Branch "${branch}" does not exist in ${this.repoName} (its default branch is "${repo.default_branch}"). Save the sync settings again.`,
          404,
        )
      }
      throw new SyncError('notfound', `Branch "${branch}" was not found in ${this.repoName}.`, 404)
    }
    if (!res.ok) throw await httpError(res, this.repoName)
    const body = (await res.json()) as { object: { sha: string } }
    return body.object.sha
  }

  async getCommitTreeSha(commitSha: string): Promise<string> {
    const c = await this.json<{ tree: { sha: string } }>(`/git/commits/${commitSha}`)
    return c.tree.sha
  }

  /** All files (blobs) in a tree, recursively: path -> blob sha. */
  async getTreeFiles(treeSha: string): Promise<Map<string, string>> {
    const t = await this.json<{ tree: TreeItem[]; truncated?: boolean }>(`/git/trees/${treeSha}?recursive=1`)
    if (t.truncated) {
      throw new SyncError('data', 'The GitHub repository has too many files to sync. Use a repository just for ankii.')
    }
    const out = new Map<string, string>()
    for (const item of t.tree) if (item.type === 'blob') out.set(item.path, item.sha)
    return out
  }

  async getBlobText(sha: string): Promise<string> {
    const b = await this.json<{ content: string; encoding: string }>(`/git/blobs/${sha}`)
    return b.encoding === 'base64' ? base64ToUtf8(b.content) : b.content
  }

  async createTree(baseTree: string, changes: TreeChange[]): Promise<string> {
    const tree = changes.map((c) =>
      'content' in c
        ? { path: c.path, mode: '100644', type: 'blob', content: c.content }
        : { path: c.path, mode: '100644', type: 'blob', sha: null },
    )
    const r = await this.json<{ sha: string }>('/git/trees', { method: 'POST', body: { base_tree: baseTree, tree } })
    return r.sha
  }

  async createCommit(message: string, treeSha: string, parents: string[]): Promise<string> {
    const r = await this.json<{ sha: string }>('/git/commits', { method: 'POST', body: { message, tree: treeSha, parents } })
    return r.sha
  }

  /** Fast-forward a branch. Returns false when someone else pushed first (non-fast-forward). */
  async updateRef(branch: string, sha: string): Promise<boolean> {
    const res = await this.raw(`/git/refs/heads/${encodeURIComponent(branch)}`, {
      method: 'PATCH',
      body: { sha, force: false },
      noStore: true,
    })
    if (res.ok) return true
    if (res.status === 422 || res.status === 409) return false
    throw await httpError(res, this.repoName)
  }

  /** Create the first commit of an empty repository (the Git Data API refuses to work on empty repos). */
  async bootstrap(path: string, content: string): Promise<void> {
    await this.json(`/contents/${path.split('/').map(encodeURIComponent).join('/')}`, {
      method: 'PUT',
      body: { message: 'ankii: initialise repository', content: utf8ToBase64(content) },
    })
  }
}

export function offlineError(): SyncError {
  return new SyncError('offline', "You're offline. Changes are saved on this device and will sync when you're back online.")
}

export async function httpError(res: Response, repoName: string): Promise<SyncError> {
  let detail = ''
  try {
    const body = (await res.json()) as { message?: string }
    detail = typeof body?.message === 'string' ? body.message : ''
  } catch {
    /* ignore */
  }
  const s = res.status
  if (s === 401) {
    return new SyncError(
      'auth',
      'GitHub rejected the token (expired, revoked or mistyped). Create a new token and paste it in Settings → Sync.',
      s,
    )
  }
  if (s === 403 || s === 429) {
    const remaining = res.headers.get('x-ratelimit-remaining')
    if (s === 429 || remaining === '0' || /rate limit/i.test(detail)) {
      return new SyncError('ratelimit', 'GitHub rate limit reached. ankii will try again later.', s)
    }
    return new SyncError(
      'forbidden',
      `The token cannot write to ${repoName}. Give it access to this repository with "Contents: Read and write".`,
      s,
    )
  }
  if (s === 404) {
    return new SyncError(
      'notfound',
      `Repository ${repoName} not found, or the token has no access to it. Check the owner and name, and the token's repository access.`,
      s,
    )
  }
  if (s === 409) return new SyncError('conflict', `GitHub reported a conflict${detail ? `: ${detail}` : ''}.`, s)
  if (s >= 500) return new SyncError('server', `GitHub is having trouble (${s}). ankii will try again later.`, s)
  return new SyncError('other', `GitHub error ${s}${detail ? `: ${detail}` : ''}.`, s)
}
