// Shared e2e helpers: word creation, Claude API key, and network fakes for
// the Anthropic Messages API and the GitHub REST API (never the real services).
import { createHash } from 'node:crypto'
import { test as base, expect, type Page, type Request, type Route } from '@playwright/test'

export { expect }

export const FAKE_KEY = 'sk-ant-api03-e2e-fake-key-not-real'
export const FAKE_GH_TOKEN = 'github_pat_e2e_fake_token_not_real'

const EXTERNAL_APIS = /^https:\/\/(api\.anthropic\.com|api\.github\.com|[a-z-]+\.wiktionary\.org)\//

/**
 * `test` for specs that talk to (fake) external services. The PWA service worker
 * is blocked, because requests it forwards bypass page.route (WebKit sent them
 * straight to the real API), and anything not mocked by a test is aborted:
 * the real Claude, GitHub or Wiktionary services are never reached.
 */
export const test = base.extend<{ noRealNetwork: void }>({
  serviceWorkers: 'block',
  noRealNetwork: [
    async ({ context }, use) => {
      await context.route(EXTERNAL_APIS, (route) => route.abort('blockedbyclient'))
      await use()
    },
    { auto: true },
  ],
})

// ---------------------------------------------------------------------------
// App helpers

export async function quickAdd(page: Page, lang: 'EN' | 'RO' | 'DE', word: string) {
  await page.goto('./#/')
  const form = page.getByTestId('quick-add')
  await form.getByRole('radio', { name: lang }).click()
  await form.getByLabel('New word').fill(word)
  await form.getByRole('button', { name: 'Add word' }).click()
  await expect(page.getByTestId('word-title')).toBeVisible()
}

/** Store a (fake) Claude API key through Settings → Claude → Save. */
export async function saveClaudeKey(page: Page, key = FAKE_KEY) {
  await page.goto('./#/settings')
  const s = page.getByTestId('claude-settings')
  await s.getByTestId('claude-key').fill(key)
  await s.getByTestId('claude-key-save').click()
  await expect(s.getByText('Key saved on this device.')).toBeVisible()
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'access-control-expose-headers': '*',
  'access-control-max-age': '600',
}

async function preflight(route: Route, req: Request): Promise<boolean> {
  if (req.method() !== 'OPTIONS') return false
  const asked = (await req.allHeaders())['access-control-request-headers'] ?? '*'
  await route.fulfill({ status: 204, headers: { ...CORS, 'access-control-allow-headers': asked } })
  return true
}

// ---------------------------------------------------------------------------
// Claude (Anthropic Messages API) fake

export interface ClaudeCall {
  url: string
  headers: Record<string, string>
  body: Record<string, any>
  /** 'enrich' | 'extract' (structured output) or 'chat' / 'test'. */
  kind: 'enrich' | 'extract' | 'chat' | 'test'
}

export type ClaudeReply =
  | { stream: string[]; stopReason?: string; stopDetails?: unknown; model?: string }
  | { json: unknown }
  | { status: number; errorType: string; message: string }
  | { hang: true }

export function sseEvents(chunks: string[], opts: { stopReason?: string; stopDetails?: unknown; model?: string } = {}): string {
  const model = opts.model ?? 'claude-opus-5-5'
  const ev = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`
  const usage = { input_tokens: 42, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
  let out = ev('message_start', {
    type: 'message_start',
    message: {
      id: 'msg_e2e_0001',
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage,
    },
  })
  out += ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  for (const c of chunks) {
    out += ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: c } })
  }
  out += ev('content_block_stop', { type: 'content_block_stop', index: 0 })
  out += ev('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: opts.stopReason ?? 'end_turn', stop_sequence: null, ...(opts.stopDetails ? { stop_details: opts.stopDetails } : {}) },
    usage: { output_tokens: 17 },
  })
  out += ev('message_stop', { type: 'message_stop' })
  return out
}

export function jsonMessage(text: string, model = 'claude-opus-5-5') {
  return {
    id: 'msg_e2e_test',
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 2 },
  }
}

function classify(body: Record<string, any>): ClaudeCall['kind'] {
  const schema = body?.output_config?.format?.schema
  if (schema) {
    const props = schema.properties ?? {}
    return 'entries' in props ? 'extract' : 'enrich'
  }
  return body?.stream ? 'chat' : 'test'
}

/**
 * Route https://api.anthropic.com/v1/messages*. `reply` decides the answer per call.
 * Also blocks Wiktionary (enrich grounding fails soft without it).
 */
export async function mockClaude(page: Page, reply: (call: ClaudeCall) => ClaudeReply): Promise<ClaudeCall[]> {
  const calls: ClaudeCall[] = []
  await page.route('https://en.wiktionary.org/**', (route) => route.fulfill({ status: 404, headers: CORS, body: '{}' }))
  await page.route('https://api.anthropic.com/v1/messages*', async (route, req) => {
    if (await preflight(route, req)) return
    const body = (req.postDataJSON() ?? {}) as Record<string, any>
    const call: ClaudeCall = { url: req.url(), headers: await req.allHeaders(), body, kind: classify(body) }
    calls.push(call)
    const r = reply(call)
    if ('hang' in r) return // never answered: the client has to abort
    if ('json' in r) {
      await route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify(r.json) })
      return
    }
    if ('status' in r) {
      await route.fulfill({
        status: r.status,
        headers: { ...CORS, 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'error', error: { type: r.errorType, message: r.message } }),
      })
      return
    }
    await route.fulfill({
      status: 200,
      headers: { ...CORS, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' },
      body: sseEvents(r.stream, r),
    })
  })
  return calls
}

/** Common assertions on any request the app sends to the Messages API. */
export function expectClaudeRequestBasics(call: ClaudeCall, opts: { effort?: string; model?: string } = {}) {
  expect(call.url).toContain('https://api.anthropic.com/v1/messages')
  // SDK 1.x sends the API key as a bearer token; older SDKs used x-api-key. Either way it must be the key entered.
  const sentKey = call.headers['x-api-key'] ?? call.headers['authorization']?.replace(/^Bearer /, '')
  expect(sentKey).toBe(FAKE_KEY)
  expect(call.headers['anthropic-dangerous-direct-browser-access']).toBe('true')
  expect(call.body.model).toBe(opts.model ?? 'claude-opus-5-5')
  expect(call.body.output_config?.effort).toBe(opts.effort ?? 'medium')
  // Opus gets the server-side refusal fallback beta.
  expect(call.headers['anthropic-beta'] ?? '').toContain('server-side-fallback-2026-07-01')
  expect(call.body.fallbacks).toBe('default')
  expect(call.body.betas).toBeUndefined()
}

// ---------------------------------------------------------------------------
// GitHub fake (port of the in-memory fake in tests/unit/sync-roundtrip.test.ts)

function sha1(s: string | Buffer): string {
  return createHash('sha1').update(s).digest('hex')
}
function gitBlobSha(content: string): string {
  const buf = Buffer.from(content, 'utf8')
  return sha1(Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf]))
}

export class FakeGitHub {
  blobs = new Map<string, string>()
  trees = new Map<string, Map<string, string>>()
  commits = new Map<string, { tree: string; parents: string[]; message: string }>()
  refs = new Map<string, string>()
  repoInfo: { full_name: string; private: boolean; default_branch: string; permissions: { push: boolean } }
  log: string[] = []
  /** When set, every request answers with this status (e.g. 401). */
  failWith: number | null = null
  private seq = 0
  readonly base: string

  constructor(
    readonly owner: string,
    readonly repo: string,
    readonly token = FAKE_GH_TOKEN,
  ) {
    this.base = `https://api.github.com/repos/${owner}/${repo}`
    this.repoInfo = { full_name: `${owner}/${repo}`, private: true, default_branch: 'main', permissions: { push: true } }
  }

  async install(page: Page) {
    await page.route('https://api.github.com/**', async (route, req) => {
      if (await preflight(route, req)) return
      const headers = await req.allHeaders()
      const r = this.handle(req.method(), req.url(), headers['authorization'] ?? '', req.postData())
      await route.fulfill({
        status: r.status,
        headers: { ...CORS, 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(r.body),
      })
    })
  }

  handle(method: string, url: string, auth: string, rawBody: string | null): { status: number; body: unknown } {
    const json = (status: number, body: unknown) => ({ status, body })
    const body = rawBody ? JSON.parse(rawBody) : undefined
    this.log.push(`${method} ${url.replace(this.base, '')}`)
    if (this.failWith) return json(this.failWith, { message: this.failWith === 401 ? 'Bad credentials' : 'Error' })
    if (auth !== `Bearer ${this.token}`) return json(401, { message: 'Bad credentials' })
    if (!url.startsWith(this.base)) return json(404, { message: 'Not Found' })
    const path = url.slice(this.base.length)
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
      return json(200, { sha: m[1], encoding: 'base64', content: Buffer.from(c, 'utf8').toString('base64') })
    }
    if (method === 'POST' && path === '/git/trees') {
      const base = this.trees.get(body.base_tree)
      if (!base) return json(422, { message: 'Invalid tree' })
      const next = new Map(base)
      for (const item of body.tree as { path: string; content?: string; sha?: string | null }[]) {
        if (item.sha === null) next.delete(item.path)
        else next.set(item.path, this.putBlob(item.content!))
      }
      return json(201, { sha: this.putTree(next) })
    }
    if (method === 'POST' && path === '/git/commits') {
      return json(201, { sha: this.putCommit(body.tree, body.parents, body.message) })
    }
    if (method === 'PATCH' && (m = /^\/git\/refs\/heads\/(.+)$/.exec(path))) {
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
      const content = Buffer.from(body.content, 'base64').toString('utf8')
      const tree = new Map([[decodeURIComponent(m[1]), this.putBlob(content)]])
      const commit = this.putCommit(this.putTree(tree), [], body.message)
      this.refs.set(this.repoInfo.default_branch, commit)
      return json(201, { commit: { sha: commit } })
    }
    return json(404, { message: `fake: no route for ${method} ${path}` })
  }

  putBlob(content: string) {
    const sha = gitBlobSha(content)
    this.blobs.set(sha, content)
    return sha
  }
  putTree(files: Map<string, string>) {
    const sha = sha1('tree' + JSON.stringify([...files].sort()))
    this.trees.set(sha, files)
    return sha
  }
  putCommit(tree: string, parents: string[], message: string) {
    const sha = sha1(`commit ${tree} ${parents.join(',')} ${message} ${this.seq++}`)
    this.commits.set(sha, { tree, parents, message })
    return sha
  }

  /** Files at the head of main: path -> content. */
  files(): Map<string, string> {
    const head = this.refs.get('main')
    if (!head) return new Map()
    const t = this.trees.get(this.commits.get(head)!.tree)!
    return new Map([...t].map(([p, sha]) => [p, this.blobs.get(sha)!]))
  }
}
