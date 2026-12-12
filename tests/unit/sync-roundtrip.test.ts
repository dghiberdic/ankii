import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { useDatabase, type AnkiiDB } from '../../src/core/db'
import { norm } from '../../src/core/normalize'
import type { Card, Entry, Lang, Relation, ReviewLog, WordSet } from '../../src/core/types'
import {
  disconnectSync,
  getSyncStatus,
  hasPendingChanges,
  lastSyncResult,
  saveSyncConfig,
  setSyncFetch,
  startAutoSync,
  syncNow,
  testConnection,
  type GitHubConfig,
} from '../../src/sync'
import { applyRemote } from '../../src/sync/engine'
import { emptyData, serializeRecords } from '../../src/sync/layout'
import { canonicalJson, gitBlobSha, sha1Hex, utf8ToBase64 } from '../../src/sync/util'

// ---------------------------------------------------------------------------
// In-memory fake of the GitHub endpoints ankii uses (Git Data API + one Contents PUT).

const OWNER = 'me'
const REPO = 'ankii-data'
const TOKEN = 'test-token-not-real'
const BASE = `https://api.github.com/repos/${OWNER}/${REPO}`

type Files = Map<string, string> // path -> blob sha

class FakeGitHub {
  blobs = new Map<string, string>()
  trees = new Map<string, Files>()
  commits = new Map<string, { tree: string; parents: string[]; message: string }>()
  refs = new Map<string, string>()
  repoInfo = { full_name: `${OWNER}/${REPO}`, private: true, default_branch: 'main', permissions: { push: true } }
  log: string[] = []
  beforeUpdateRef: (() => Promise<void>) | null = null
  private seq = 0

  fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const method = (init.method ?? 'GET').toUpperCase()
    const headers = (init.headers ?? {}) as Record<string, string>
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    this.log.push(`${method} ${url.replace(BASE, '')}`)
    if (headers.Authorization !== `Bearer ${TOKEN}`) return json(401, { message: 'Bad credentials' })
    if (!url.startsWith(BASE)) return json(404, { message: 'Not Found' })
    const path = url.slice(BASE.length)
    const empty = this.refs.size === 0
    let m: RegExpExecArray | null

    if (method === 'GET' && path === '') return json(200, this.repoInfo)
    if (method === 'GET' && (m = /^\/git\/ref\/heads\/(.+)$/.exec(path))) {
      if (empty) return json(409, { message: 'Git Repository is empty.' })
      const sha = this.refs.get(decodeURIComponent(m[1]))
      return sha ? json(200, { object: { sha, type: 'commit' } }) : json(404, { message: 'Not Found' })
    }
    if (empty && path.startsWith('/git/')) return json(409, { message: 'Git Repository is empty.' })
    if (method === 'GET' && (m = /^\/git\/commits\/(\w+)$/.exec(path))) {
      const c = this.commits.get(m[1])
      return c ? json(200, { sha: m[1], tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })) }) : json(404, {})
    }
    if (method === 'GET' && (m = /^\/git\/trees\/(\w+)\?recursive=1$/.exec(path))) {
      const t = this.trees.get(m[1])
      if (!t) return json(404, {})
      const dirs = new Set<string>()
      for (const p of t.keys()) p.split('/').slice(0, -1).forEach((_, i, a) => dirs.add(a.slice(0, i + 1).join('/')))
      const tree = [
        ...[...dirs].map((p) => ({ path: p, mode: '040000', type: 'tree', sha: 'd'.repeat(40) })),
        ...[...t].map(([p, sha]) => ({ path: p, mode: '100644', type: 'blob', sha })),
      ]
      return json(200, { sha: m[1], tree, truncated: false })
    }
    if (method === 'GET' && (m = /^\/git\/blobs\/(\w+)$/.exec(path))) {
      const c = this.blobs.get(m[1])
      if (c === undefined) return json(404, {})
      return json(200, { sha: m[1], encoding: 'base64', content: utf8ToBase64(c).replace(/(.{60})/g, '$1\n') })
    }
    if (method === 'POST' && path === '/git/trees') {
      const base = this.trees.get(body.base_tree)
      if (!base) return json(422, { message: 'Invalid tree' })
      const next = new Map(base)
      for (const item of body.tree as { path: string; content?: string; sha?: string | null }[]) {
        if (item.sha === null) next.delete(item.path)
        else next.set(item.path, await this.putBlob(item.content!))
      }
      return json(201, { sha: await this.putTree(next) })
    }
    if (method === 'POST' && path === '/git/commits') {
      const sha = await this.putCommit(body.tree, body.parents, body.message)
      return json(201, { sha })
    }
    if (method === 'PATCH' && (m = /^\/git\/refs\/heads\/(.+)$/.exec(path))) {
      if (this.beforeUpdateRef) {
        const hook = this.beforeUpdateRef
        this.beforeUpdateRef = null
        await hook()
      }
      const branch = decodeURIComponent(m[1])
      const cur = this.refs.get(branch)
      const c = this.commits.get(body.sha)
      if (!c) return json(422, { message: 'Object does not exist' })
      if (!body.force && cur && !c.parents.includes(cur)) return json(422, { message: 'Update is not a fast forward' })
      this.refs.set(branch, body.sha)
      return json(200, { object: { sha: body.sha } })
    }
    if (method === 'PUT' && (m = /^\/contents\/(.+)$/.exec(path))) {
      if (!empty) return json(422, { message: '"sha" wasn\'t supplied.' })
      const content = new TextDecoder().decode(Uint8Array.from(atob(body.content), (ch) => ch.charCodeAt(0)))
      const tree = new Map([[decodeURIComponent(m[1]), await this.putBlob(content)]])
      const commit = await this.putCommit(await this.putTree(tree), [], body.message)
      this.refs.set(this.repoInfo.default_branch, commit)
      return json(201, { commit: { sha: commit } })
    }
    return json(404, { message: `fake: no route for ${method} ${path}` })
  }

  async putBlob(content: string) {
    const sha = await gitBlobSha(content)
    this.blobs.set(sha, content)
    return sha
  }
  async putTree(files: Files) {
    const sha = await sha1Hex('tree' + canonicalJson([...files].sort()))
    this.trees.set(sha, files)
    return sha
  }
  async putCommit(tree: string, parents: string[], message: string) {
    const sha = await sha1Hex(`commit ${tree} ${parents.join(',')} ${message} ${this.seq++}`)
    this.commits.set(sha, { tree, parents, message })
    return sha
  }

  head() {
    return this.refs.get('main')!
  }
  /** Files at the branch head: path -> content. */
  files(): Map<string, string> {
    const t = this.trees.get(this.commits.get(this.head())!.tree)!
    return new Map([...t].map(([p, sha]) => [p, this.blobs.get(sha)!]))
  }
  commitCount() {
    let n = 0
    for (let c: string | undefined = this.head(); c; c = this.commits.get(c)!.parents[0]) n++
    return n
  }
  /** Push a commit directly, as another device (or the user on github.com) would. */
  async pushDirect(changes: Record<string, string | null>, message = 'other device') {
    const next = new Map(this.trees.get(this.commits.get(this.head())!.tree)!)
    for (const [p, c] of Object.entries(changes)) {
      if (c === null) next.delete(p)
      else next.set(p, await this.putBlob(c))
    }
    this.refs.set('main', await this.putCommit(await this.putTree(next), [this.head()], message))
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

// ---------------------------------------------------------------------------
// Fixtures

const T = Date.UTC(2026, 10, 20, 9)

function entry(id: string, lang: Lang, lemma: string, extra: Partial<Entry> = {}): Entry {
  return {
    id,
    lang,
    lemma,
    norm: norm(lemma, lang),
    grammar: {},
    senses: [],
    tags: [],
    alt: [],
    provenance: {},
    study: true,
    createdAt: T,
    updatedAt: T,
    ...extra,
  }
}

const card = (entryId: string, updatedAt = T): Card => ({
  id: `${entryId}:recog`,
  entryId,
  dir: 'recog',
  due: T,
  fsrs: {
    stability: 0,
    difficulty: 0,
    state: 0,
    scheduleStatus: 'new',
    dueAt: new Date(T).toISOString(),
    lastReviewAt: null,
    cardId: `${entryId}:recog`,
    reps: 0,
    lapses: 0,
    scheduledDays: 0,
    learningStep: 0,
  },
  createdAt: T,
  updatedAt,
})

const review = (id: string, iso: string): ReviewLog => ({
  id,
  cardId: 'e1:recog',
  entryId: 'e1',
  rating: 3,
  mode: 'srs',
  reviewedAt: Date.parse(iso),
  deviceId: 'dev-a',
})

const config: GitHubConfig = { owner: OWNER, repo: REPO, branch: 'main', token: TOKEN, writeVault: true, vaultDir: 'vault' }

const fake = new FakeGitHub()

async function onDevice<T>(which: 'A' | 'B', fn: (db: AnkiiDB) => Promise<T>): Promise<T> {
  return fn(useDatabase(which === "A" ? "sync-device-a" : "sync-device-b"))
}

beforeAll(() => setSyncFetch(fake.fetch))
afterAll(async () => {
  await disconnectSync()
  setSyncFetch(null)
})

// ---------------------------------------------------------------------------

describe('sync round trip between two devices', () => {
  it('device A bootstraps the empty repository and pushes everything', async () => {
    await onDevice('A', async (db) => {
      const haus = entry('e1', 'de', 'Haus', { pos: 'noun', grammar: { article: 'das' } })
      const house = entry('e2', 'en', 'house')
      await db.entries.bulkPut([haus, house])
      const r: Relation = {
        id: 'r1',
        type: 'translation',
        fromId: 'e1',
        toId: 'e2',
        toLang: 'en',
        toLemma: 'house',
        toNorm: 'house',
        createdAt: T,
        updatedAt: T,
      }
      await db.relations.put(r)
      const set: WordSet = { id: 's1', name: 'Home', entryIds: ['e1', 'e2'], createdAt: T, updatedAt: T }
      await db.sets.put(set)
      await db.cards.bulkPut([card('e1'), card('e2')])
      await db.settings.put({ key: 'dailyNew', value: 15, updatedAt: T })
      await db.reviews.bulkPut([review('rv1', '2026-11-30T10:00:00Z'), review('rv2', '2026-12-02T10:00:00Z')])
      await saveSyncConfig(config)
      await syncNow({ reason: 'test' })
    })
    expect(getSyncStatus()).toMatchObject({ state: 'idle' })
    expect(fake.log).toContain('PUT /contents/README.md') // empty-repo bootstrap
    const files = fake.files()
    expect([...files.keys()].sort()).toEqual([
      'README.md',
      'ankii/cards.json',
      'ankii/entries.json',
      'ankii/relations.json',
      'ankii/reviews/2026-11.json',
      'ankii/reviews/2026-12.json',
      'ankii/sets.json',
      'ankii/settings.json',
      'ankii/vault-manifest.json',
      'vault/English/house.md',
      'vault/German/Haus.md',
      'vault/Sets/Home.md',
    ])
    expect(JSON.parse(files.get('ankii/entries.json')!).map((e: Entry) => e.id)).toEqual(['e1', 'e2'])
    expect(files.get('vault/German/Haus.md')).toContain('translations:\n  - "[[house]]"')
    expect(fake.commitCount()).toBe(2) // bootstrap + sync
    // the token is not written anywhere in the repo
    for (const c of files.values()) expect(c).not.toContain(TOKEN)
  })

  it('a second sync with nothing new makes no commit and downloads nothing', async () => {
    const before = fake.commitCount()
    fake.log = []
    await onDevice('A', () => syncNow())
    expect(fake.commitCount()).toBe(before)
    expect(fake.log.filter((l) => l.includes('/git/blobs/'))).toEqual([])
    expect(fake.log.filter((l) => l.startsWith('POST') || l.startsWith('PATCH'))).toEqual([])
    expect(lastSyncResult()).toMatchObject({ pulled: 0, pushed: 0 })
  })

  it('device B pulls everything into its own database', async () => {
    await onDevice('B', async (db) => {
      await saveSyncConfig({ ...config, writeVault: false })
      await syncNow()
      expect(getSyncStatus().state).toBe('idle')
      expect((await db.entries.toArray()).map((e) => e.lemma).sort()).toEqual(['Haus', 'house'])
      expect(await db.relations.count()).toBe(1)
      expect((await db.sets.get('s1'))?.entryIds).toEqual(['e1', 'e2'])
      expect(await db.cards.count()).toBe(2)
      expect((await db.settings.get('dailyNew'))?.value).toBe(15)
      expect(await db.reviews.count()).toBe(2)
      // device-local data stays local
      expect(await db.local.get('deviceId')).toBeDefined()
    })
    expect(lastSyncResult()).toMatchObject({ pulled: 9, pushed: 0 })
  })

  it('a deletion on B reaches A via a tombstone and removes the generated note', async () => {
    await onDevice('B', async (db) => {
      const e = (await db.entries.get('e2'))!
      await db.entries.put({ ...e, deleted: true, updatedAt: T + 1000 })
      const s = (await db.sets.get('s1'))!
      await db.sets.put({ ...s, entryIds: ['e1'], updatedAt: T + 1000 })
      await db.reviews.put(review('rv3', '2026-12-03T10:00:00Z'))
      await db.reviews.put({ ...review('rv1', '2026-11-30T10:00:00Z'), deleted: true } as ReviewLog) // undone review
      await syncNow()
    })
    expect(JSON.parse(fake.files().get('ankii/entries.json')!).find((e: Entry) => e.id === 'e2').deleted).toBe(true)

    await onDevice('A', async (db) => {
      await syncNow()
      expect((await db.entries.get('e2'))?.deleted).toBe(true)
      expect((await db.sets.get('s1'))?.entryIds).toEqual(['e1'])
      expect(await db.reviews.count()).toBe(3)
      expect(((await db.reviews.get('rv1')) as { deleted?: boolean }).deleted).toBe(true)
    })
    const files = fake.files()
    expect(files.has('vault/English/house.md')).toBe(false)
    // the link stays, now unresolved (the word is gone but the relation still names it)
    expect(files.get('vault/German/Haus.md')).toContain('"[[house]]"')
    expect(JSON.parse(files.get('ankii/vault-manifest.json')!).files).not.toContain('vault/English/house.md')
  })

  it('retries after a non-fast-forward and merges what the other device pushed', async () => {
    // The user also keeps their own notes and Obsidian config in the repo.
    await fake.pushDirect({
      'vault/My own note.md': '# mine',
      'vault/.obsidian/app.json': '{}',
      'vault/German/Katze.md': '# my own Katze note',
    })
    await onDevice('A', async (db) => {
      const e = (await db.entries.get('e1'))!
      await db.entries.put({ ...e, notes: 'edited on A', updatedAt: T + 2000 })
      await db.entries.put(entry('e9', 'de', 'Katze', { createdAt: T + 2000, updatedAt: T + 2000 }))
      // While A is pushing, device C adds a word.
      fake.beforeUpdateRef = async () => {
        const cur = JSON.parse(fake.files().get('ankii/entries.json')!) as Entry[]
        cur.push(entry('e7', 'ro', 'casă', { createdAt: T + 1500, updatedAt: T + 1500 }))
        await fake.pushDirect({ 'ankii/entries.json': serializeRecords(cur, (x) => x.id) }, 'device C')
      }
      await syncNow()
      expect(getSyncStatus().state).toBe('idle')
      expect(lastSyncResult()?.attempts).toBe(2)
      expect((await db.entries.get('e7'))?.lemma).toBe('casă')
    })
    const files = fake.files()
    const ids = JSON.parse(files.get('ankii/entries.json')!).map((e: Entry) => e.id)
    expect(ids).toEqual(['e1', 'e2', 'e7', 'e9'])
    expect(files.get('ankii/entries.json')).toContain('edited on A')
    expect(files.has('vault/Romanian/casă.md')).toBe(true)
    // never touches the user's own files
    expect(files.get('vault/My own note.md')).toBe('# mine')
    expect(files.get('vault/.obsidian/app.json')).toBe('{}')
    expect(files.get('vault/German/Katze.md')).toBe('# my own Katze note')
    expect(JSON.parse(files.get('ankii/vault-manifest.json')!).files).not.toContain('vault/German/Katze.md')

    await onDevice('B', async (db) => {
      await syncNow()
      expect((await db.entries.get('e1'))?.notes).toBe('edited on A')
      expect(await db.entries.count()).toBe(4)
    })
  })

  it('sync writes do not count as local changes; user writes do', async () => {
    await onDevice('A', async (db) => {
      startAutoSync() // installs table hooks on this database
      await syncNow()
      expect(hasPendingChanges()).toBe(false)
      await applyRemote({ ...emptyData(), entries: [entry('e20', 'en', 'remote word', { updatedAt: T + 5000 })] })
      expect(hasPendingChanges()).toBe(false)
      await db.entries.put(entry('e21', 'en', 'typed word', { updatedAt: T + 6000 }))
      expect(hasPendingChanges()).toBe(true)
      await syncNow()
      expect(hasPendingChanges()).toBe(false)
    })
  })

  it('reports errors with friendly messages and never throws', async () => {
    await onDevice('A', async () => {
      await saveSyncConfig({ ...config, token: 'wrong' })
      await expect(syncNow()).resolves.toBeUndefined()
      expect(getSyncStatus()).toMatchObject({ state: 'error' })
      expect(getSyncStatus().message).toMatch(/rejected the token/)

      await saveSyncConfig({ ...config, repo: 'missing' })
      await syncNow()
      expect(getSyncStatus().message).toMatch(/not found/)

      await saveSyncConfig(config)
      setSyncFetch(async () => {
        throw new TypeError('Failed to fetch')
      })
      await syncNow()
      expect(getSyncStatus()).toMatchObject({ state: 'error', offline: true })
      expect(getSyncStatus().message).toMatch(/offline/)
      setSyncFetch(fake.fetch)

      await syncNow()
      expect(getSyncStatus().state).toBe('idle')

      await disconnectSync()
      await syncNow()
      expect(getSyncStatus().state).toBe('off')
    })
  })

  it('tests the connection and warns about public repositories', async () => {
    const ok = await testConnection(config)
    expect(ok.warnings).toEqual([])
    fake.repoInfo.private = false
    const pub = await testConnection(config)
    expect(pub.warnings[0]).toMatch(/PUBLIC/)
    fake.repoInfo.private = true
    await expect(testConnection({ ...config, token: 'nope' })).rejects.toMatchObject({ kind: 'auth' })
  })
})
