import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

const h = vi.hoisted(() => ({ stream: vi.fn(), create: vi.fn(), ctor: vi.fn() }))
vi.mock('@anthropic-ai/sdk', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@anthropic-ai/sdk')>()
  class FakeAnthropic {
    beta = { messages: { stream: h.stream, create: h.create } }
    constructor(opts: unknown) {
      h.ctor(opts)
    }
  }
  return { ...orig, default: FakeAnthropic }
})

import { APIConnectionError, APIError, APIUserAbortError, AuthenticationError, RateLimitError } from '@anthropic-ai/sdk'
import {
  ClaudeError,
  buildParams,
  callStructured,
  claudeConfig,
  saveApiKey,
  streamRequest,
  supportsFallbacks,
  testApiKey,
  textOf,
  toClaudeError,
} from '../../src/claude/client'
import { getLocal, useDatabase } from '../../src/core/db'
import { setSetting } from '../../src/core/settings'

type Ev = Record<string, unknown>
function fakeStream(events: Ev[], final: Ev) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const e of events) yield e
    },
    finalMessage: async () => final,
  }
}
function textEvents(...parts: string[]): Ev[] {
  return [
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ...parts.map((p) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: p } })),
  ]
}
function msg(content: Ev[], stop = 'end_turn', extra: Ev = {}): Ev {
  return { model: 'claude-opus-5-5', content, stop_reason: stop, stop_details: null, ...extra }
}

let dbn = 0
beforeEach(async () => {
  useDatabase(`claude-client-${++dbn}`)
  h.stream.mockReset()
  h.create.mockReset()
  h.ctor.mockReset()
  vi.unstubAllGlobals()
})

describe('buildParams', () => {
  const base = { effort: 'medium' as const, maxTokens: 1000, messages: [{ role: 'user' as const, content: 'hi' }] }

  it('opts into server-side fallbacks for Opus and Sonnet, not Haiku', () => {
    for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5']) {
      const p = buildParams({ ...base, model })
      expect(p.betas).toEqual(['server-side-fallback-2026-07-01'])
      expect(p.fallbacks).toBe('default')
    }
    const hk = buildParams({ ...base, model: 'claude-haiku-5-5' })
    expect(hk.betas).toBeUndefined()
    expect(hk.fallbacks).toBeUndefined()
    expect(supportsFallbacks('claude-haiku-5-5')).toBe(false)
  })

  it('sets model, effort and max_tokens; never sends thinking/temperature', () => {
    const p = buildParams({ ...base, model: 'claude-opus-5-5', effort: 'high' })
    expect(p.model).toBe('claude-opus-5-5')
    expect(p.max_tokens).toBe(1000)
    expect(p.output_config).toEqual({ effort: 'high' })
    expect(p).not.toHaveProperty('thinking')
    expect(p).not.toHaveProperty('temperature')
    expect(p).not.toHaveProperty('system')
  })

  it('puts cache_control on the last system block by default, or where asked', () => {
    const p = buildParams({ ...base, model: 'claude-opus-5-5', system: [{ text: 'A' }, { text: 'B' }] })
    expect(p.system).toEqual([
      { type: 'text', text: 'A' },
      { type: 'text', text: 'B', cache_control: { type: 'ephemeral' } },
    ])
    const q = buildParams({ ...base, model: 'claude-opus-5-5', system: [{ text: 'A', cache: true }, { text: 'B' }, { text: '  ' }] })
    expect(q.system).toEqual([
      { type: 'text', text: 'A', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'B' },
    ])
  })

  it('caches the conversation prefix on the last block of the last message', () => {
    const p = buildParams({
      ...base,
      model: 'claude-opus-5-5',
      cacheMessages: true,
      messages: [
        { role: 'user', content: 'one' },
        { role: 'assistant', content: 'two' },
        { role: 'user', content: [{ type: 'text', text: 'ctx' }, { type: 'text', text: 'three' }] },
      ],
    })
    expect(p.messages[0]).toEqual({ role: 'user', content: 'one' })
    expect(p.messages[2].content).toEqual([
      { type: 'text', text: 'ctx' },
      { type: 'text', text: 'three', cache_control: { type: 'ephemeral' } },
    ])
  })

  it('adds a JSON schema output format next to effort', () => {
    const p = buildParams({ ...base, model: 'claude-haiku-5-5', schema: { type: 'object' } })
    expect(p.output_config).toEqual({ effort: 'medium', format: { type: 'json_schema', schema: { type: 'object' } } })
  })
})

describe('error mapping', () => {
  const H = new Headers()
  it.each([
    [new AuthenticationError(401, { error: { message: 'invalid x-api-key' } }, 'x', H), 'auth', false],
    [new RateLimitError(429, undefined, 'x', H), 'rate', true],
    [APIError.generate(529, { error: { type: 'overloaded_error', message: 'Overloaded' } }, 'x', H), 'overloaded', true],
    [APIError.generate(500, undefined, 'x', H), 'server', true],
    [APIError.generate(400, { error: { message: 'Your credit balance is too low' } }, 'x', H), 'billing', false],
    [APIError.generate(400, { error: { message: 'max_tokens: bad' } }, 'x', H), 'bad_request', false],
    [APIError.generate(404, undefined, 'x', H), 'bad_request', false],
    [new APIConnectionError({ message: 'fetch failed' }), 'network', true],
    [new APIUserAbortError(), 'aborted', true],
    [new Error('weird'), 'unknown', true],
  ])('%#', (err, kind, retryable) => {
    const e = toClaudeError(err)
    expect(e).toBeInstanceOf(ClaudeError)
    expect(e.kind).toBe(kind)
    expect(e.retryable).toBe(retryable)
    expect(e.message.length).toBeGreaterThan(3)
  })

  it('reports offline when the browser says so', () => {
    vi.stubGlobal('navigator', { onLine: false })
    expect(toClaudeError(new APIConnectionError({ message: 'fetch failed' })).kind).toBe('offline')
  })
})

describe('config and key', () => {
  it('requires a key and stores it device-locally under anthropicKey', async () => {
    await expect(claudeConfig()).rejects.toMatchObject({ kind: 'nokey' })
    await saveApiKey('  sk-ant-test  ')
    expect(await getLocal('anthropicKey', '')).toBe('sk-ant-test')
    await setSetting('claudeModel', 'claude-sonnet-5-5')
    await setSetting('claudeEffort', 'low')
    const cfg = await claudeConfig()
    expect(cfg.model).toBe('claude-sonnet-5-5')
    expect(cfg.effort).toBe('low')
    expect(h.ctor).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'sk-ant-test', dangerouslyAllowBrowser: true }))
  })

  it('fails fast when offline', async () => {
    await saveApiKey('sk-x')
    vi.stubGlobal('navigator', { onLine: false })
    await expect(claudeConfig()).rejects.toMatchObject({ kind: 'offline' })
  })

  it('tests a key with a tiny low-effort request', async () => {
    h.create.mockResolvedValue(msg([{ type: 'text', text: 'ok' }]))
    expect(await testApiKey('sk-new', 'claude-haiku-5-5')).toBe('claude-opus-5-5')
    const p = h.create.mock.calls[0][0]
    expect(p.model).toBe('claude-haiku-5-5')
    expect(p.max_tokens).toBeLessThanOrEqual(64)
    expect(p.output_config).toEqual({ effort: 'low' })
    h.create.mockRejectedValue(new AuthenticationError(401, undefined, 'bad', new Headers()))
    await expect(testApiKey('sk-bad')).rejects.toMatchObject({ kind: 'auth' })
  })
})

describe('streaming and structured output', () => {
  const client = () => ({ beta: { messages: { stream: h.stream, create: h.create } } }) as never

  it('streams text deltas and returns the final text', async () => {
    h.stream.mockReturnValue(fakeStream(textEvents('Hal', 'lo'), msg([{ type: 'text', text: 'Hallo' }])))
    const seen: string[] = []
    const r = await streamRequest(client(), buildParams({ model: 'claude-opus-5-5', effort: 'low', maxTokens: 10, messages: [] }), {
      onText: (t) => seen.push(t),
    })
    expect(seen).toEqual(['Hal', 'Hallo'])
    expect(r.text).toBe('Hallo')
  })

  it('drops the declined partial answer at a fallback boundary', async () => {
    const events: Ev[] = [
      ...textEvents('bad start'),
      { type: 'content_block_start', index: 1, content_block: { type: 'fallback', from: {}, to: {}, trigger: {} } },
      { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'good' } },
    ]
    const final = msg([{ type: 'text', text: 'bad start' }, { type: 'fallback' }, { type: 'text', text: 'good' }])
    h.stream.mockReturnValue(fakeStream(events, final))
    const seen: string[] = []
    const r = await streamRequest(client(), {} as never, { onText: (t) => seen.push(t) })
    expect(seen).toEqual(['bad start', '', 'good'])
    expect(r.text).toBe('good')
    expect(textOf(final as never)).toBe('good')
  })

  it('turns a refusal into a ClaudeError with category and partial text', async () => {
    h.stream.mockReturnValue(
      fakeStream(textEvents('Part'), msg([{ type: 'text', text: 'Part' }], 'refusal', { stop_details: { type: 'refusal', category: 'cyber', explanation: null } })),
    )
    const err = await streamRequest(client(), {} as never).catch((e) => e)
    expect(err).toBeInstanceOf(ClaudeError)
    expect(err.kind).toBe('refusal')
    expect(err.category).toBe('cyber')
    expect(err.partial).toBe('Part')
  })

  it('keeps partial text when the stream is aborted', async () => {
    h.stream.mockReturnValue({
      async *[Symbol.asyncIterator]() {
        yield* textEvents('half')
        throw new APIUserAbortError()
      },
      finalMessage: async () => ({}),
    })
    const err = await streamRequest(client(), {} as never).catch((e) => e)
    expect(err.kind).toBe('aborted')
    expect(err.partial).toBe('half')
  })

  const S = z.object({ word: z.string(), n: z.number() })

  it('validates structured output against the zod schema', async () => {
    await saveApiKey('sk-x')
    h.stream.mockReturnValue(fakeStream([], msg([{ type: 'text', text: '{"word":"Haus","n":2}' }])))
    const r = await callStructured(S, { system: [{ text: 'sys' }], user: 'go', maxTokens: 500 })
    expect(r).toEqual({ word: 'Haus', n: 2 })
    const p = h.stream.mock.calls[0][0]
    expect(p.output_config.format.type).toBe('json_schema')
    expect(p.output_config.format.schema.properties.word).toEqual({ type: 'string' })
    expect(p.output_config.effort).toBe('medium')
    expect(p.model).toBe('claude-opus-5-5')
    expect(p.fallbacks).toBe('default')
    expect(p.system[0].cache_control).toEqual({ type: 'ephemeral' })
  })

  it('reports truncated and malformed structured output', async () => {
    await saveApiKey('sk-x')
    h.stream.mockReturnValueOnce(fakeStream([], msg([{ type: 'text', text: '{"word":' }], 'max_tokens')))
    await expect(callStructured(S, { system: [], user: 'go', maxTokens: 5 })).rejects.toMatchObject({ kind: 'truncated' })
    h.stream.mockReturnValueOnce(fakeStream([], msg([{ type: 'text', text: '{"word":1}' }])))
    await expect(callStructured(S, { system: [], user: 'go', maxTokens: 5 })).rejects.toMatchObject({ kind: 'parse' })
  })
})
