// Two "devices" syncing through a real GitHub repository, on a throwaway branch
// that is deleted afterwards. The default branch only ever gets the README that
// the app itself would create on first sync.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { useDatabase } from '../../src/core/db'
import { addRelation, deleteEntry, findEntry, relationsOf, saveEntry } from '../../src/core/repo'
import { getSyncStatus, saveSyncConfig, setSyncFetch, syncNow } from '../../src/sync'
import { README } from '../../src/sync/layout'
import { utf8ToBase64 } from '../../src/sync/util'

const TOKEN = process.env.ANKII_LIVE_GH_TOKEN ?? ''
const [OWNER, REPO] = (process.env.ANKII_LIVE_GH_REPO ?? '/').split('/')
const BRANCH = `ankii-live-test-${Date.now().toString(36)}`
const API = `https://api.github.com/repos/${OWNER}/${REPO}`
const live = !!TOKEN && !!OWNER && !!REPO

async function gh(path: string, init: RequestInit = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

async function useDevice(name: string) {
  useDatabase(`live-${name}-${Math.random()}`)
  await saveSyncConfig({ owner: OWNER, repo: REPO, branch: BRANCH, token: TOKEN, writeVault: true, vaultDir: 'vault' })
}

async function sync() {
  await syncNow({ reason: 'live-test' })
  const st = getSyncStatus()
  if (st.state === 'error') throw new Error(`sync failed: ${st.message}`)
}

describe.skipIf(!live)('live GitHub sync', () => {
  beforeAll(async () => {
    setSyncFetch((u, i) => fetch(u, i))
    // Make sure the repository has a default branch (the app does the same on first sync).
    let main = await gh('/git/ref/heads/main')
    if (main.status === 409 || main.status === 404) {
      const put = await gh('/contents/README.md', {
        method: 'PUT',
        body: JSON.stringify({ message: 'Initialise ankii data repository', content: utf8ToBase64(README), branch: 'main' }),
      })
      expect([200, 201]).toContain(put.status)
      main = await gh('/git/ref/heads/main')
    }
    expect(main.status).toBe(200)
    const created = await gh('/git/refs', {
      method: 'POST',
      body: JSON.stringify({ ref: `refs/heads/${BRANCH}`, sha: main.body.object.sha }),
    })
    expect(created.status).toBe(201)
  })

  afterAll(async () => {
    if (live) await gh(`/git/refs/heads/${BRANCH}`, { method: 'DELETE' })
  })

  it('syncs words, links, deletions and Obsidian notes between two devices', async () => {
    // Device A adds words.
    await useDevice('A')
    const haus = await saveEntry({ lang: 'de', lemma: 'Haus', pos: 'noun', grammar: { article: 'das', plural: 'Häuser' } })
    await addRelation(haus.id, 'translation', 'ro', 'casă')
    await addRelation(haus.id, 'translation', 'en', 'house')
    const tara = await saveEntry({ lang: 'ro', lemma: 'ţară' })
    await sync()

    // The branch now holds data files and vault notes.
    const tree = await gh(`/git/trees/${BRANCH}?recursive=1`)
    const paths: string[] = tree.body.tree.map((t: { path: string }) => t.path)
    expect(paths).toContain('ankii/entries.json')
    expect(paths.some((p) => p.startsWith('vault/') && p.includes('Haus'))).toBe(true)

    // Device B pulls everything, edits, deletes, adds.
    await useDevice('B')
    await sync()
    const hausB = await findEntry('de', 'Haus')
    expect(hausB?.grammar.plural).toBe('Häuser')
    expect((await relationsOf(hausB!.id)).map((r) => r.other.lemma).sort()).toEqual(['casă', 'house'])
    await saveEntry({ ...hausB!, notes: 'edited on B' })
    await deleteEntry(tara.id)
    await saveEntry({ lang: 'ro', lemma: 'casă' })
    await sync()

    // Device A gets B's changes; the stub link resolves to the new entry.
    await useDevice('A2')
    await sync()
    expect((await findEntry('de', 'Haus'))?.notes).toBe('edited on B')
    expect(await findEntry('ro', 'țară')).toBeUndefined()
    const casa = await findEntry('ro', 'casă')
    expect(casa).toBeTruthy()
    const fromCasa = await relationsOf(casa!.id)
    expect(fromCasa.map((r) => r.other.lemma)).toContain('Haus')

    const tree2 = await gh(`/git/trees/${BRANCH}?recursive=1`)
    const paths2: string[] = tree2.body.tree.map((t: { path: string }) => t.path)
    expect(paths2.some((p) => p.includes('țară'))).toBe(false) // deleted word's note removed
  })
})
