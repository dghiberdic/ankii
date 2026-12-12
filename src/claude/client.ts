// Claude API access straight from the browser (no backend). The API key lives
// only in this device's local table (never synced); every phone/PC needs its own.
import Anthropic, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
  AuthenticationError,
  BadRequestError,
  ContentTooLargeError,
  NotFoundError,
  OverloadedError,
  PaymentRequiredError,
  PermissionDeniedError,
  RateLimitError,
} from '@anthropic-ai/sdk'
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod'
import type {
  BetaMessage,
  BetaMessageParam,
  BetaTextBlockParam,
  MessageCreateParamsNonStreaming,
} from '@anthropic-ai/sdk/resources/beta/messages/messages'
import type { z } from 'zod'
import { getLocal, setLocal } from '../core/db'
import { getSettings } from '../core/settings'

export type { BetaMessageParam }

// ---------------------------------------------------------------------------
// Models, effort, key storage

export interface ModelOption {
  id: string
  label: string
  /** Rough price note for the settings screen. */
  price: string
  note: string
}

export const MODELS: ModelOption[] = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', price: '$4 / $20 per million tokens (in / out)', note: 'Best quality (default)' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', price: '$2 / $10 per million tokens', note: 'About half the price, very good' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', price: '$0.10 / $0.50 per million tokens', note: 'Cheapest and fastest, less careful' },
]
export const DEFAULT_MODEL = MODELS[0].id

export type Effort = 'low' | 'medium' | 'high'
export const EFFORTS: { value: Effort; label: string; hint: string }[] = [
  { value: 'low', label: 'Low', hint: 'Fastest and cheapest' },
  { value: 'medium', label: 'Medium', hint: 'Balanced (recommended)' },
  { value: 'high', label: 'High', hint: 'Thinks longer, costs more' },
]

/** Device-local key name. Other screens check `getLocal('anthropicKey')`. */
export const KEY_STORAGE = 'anthropicKey'

export async function getApiKey(): Promise<string> {
  return ((await getLocal<string>(KEY_STORAGE, '')) ?? '').trim()
}

export async function saveApiKey(key: string): Promise<void> {
  await setLocal(KEY_STORAGE, key.trim())
  cachedClient = null
}

export async function hasApiKey(): Promise<boolean> {
  return !!(await getApiKey())
}

/** Server-side refusal fallbacks exist for Opus 5.5 and Sonnet 5.5; Haiku 5.5 has none. */
export function supportsFallbacks(model: string): boolean {
  return /^claude-(opus|sonnet|fable)-/.test(model)
}

export const FALLBACK_BETA = 'server-side-fallback-2026-07-01'

// ---------------------------------------------------------------------------
// Errors

export type ClaudeErrorKind =
  | 'nokey'
  | 'offline'
  | 'network'
  | 'auth'
  | 'billing'
  | 'rate'
  | 'overloaded'
  | 'server'
  | 'bad_request'
  | 'too_large'
  | 'refusal'
  | 'truncated'
  | 'parse'
  | 'aborted'
  | 'unknown'

export class ClaudeError extends Error {
  readonly kind: ClaudeErrorKind
  /** Worth offering a "Try again" button. */
  readonly retryable: boolean
  /** Refusals: policy category from stop_details. */
  readonly category?: string | null
  /** Partial text produced before the failure (streaming). */
  partial?: string
  constructor(kind: ClaudeErrorKind, message: string, opts: { retryable?: boolean; category?: string | null; cause?: unknown } = {}) {
    super(message)
    this.name = 'ClaudeError'
    this.kind = kind
    this.retryable = opts.retryable ?? ['offline', 'network', 'rate', 'overloaded', 'server', 'truncated', 'parse', 'unknown'].includes(kind)
    this.category = opts.category
    if (opts.cause !== undefined) (this as { cause?: unknown }).cause = opts.cause
  }
}

function isOffline(): boolean {
  return typeof navigator !== 'undefined' && (navigator as Navigator).onLine === false
}

function apiErrorDetail(e: APIError): string {
  const body = e.error as { error?: { message?: string } } | undefined
  return body?.error?.message ?? e.message ?? ''
}

/** Turn anything thrown by the SDK (or by us) into a ClaudeError with a friendly message. */
export function toClaudeError(e: unknown): ClaudeError {
  if (e instanceof ClaudeError) return e
  if (e instanceof APIUserAbortError || (e instanceof Error && e.name === 'AbortError')) {
    return new ClaudeError('aborted', 'Stopped.', { retryable: true, cause: e })
  }
  if (e instanceof APIConnectionTimeoutError) {
    return new ClaudeError('network', 'Claude took too long to answer. Try again.', { cause: e })
  }
  if (e instanceof APIConnectionError) {
    if (isOffline()) return new ClaudeError('offline', "You're offline. Claude needs an internet connection.", { cause: e })
    return new ClaudeError('network', "Couldn't reach Claude. Check your internet connection and try again.", { cause: e })
  }
  if (e instanceof AuthenticationError) {
    return new ClaudeError('auth', 'Claude rejected the API key. Check it in Settings → Claude.', { retryable: false, cause: e })
  }
  if (e instanceof PermissionDeniedError) {
    return new ClaudeError('auth', "This API key isn't allowed to do that (check its workspace or model access).", {
      retryable: false,
      cause: e,
    })
  }
  if (e instanceof PaymentRequiredError) {
    return new ClaudeError('billing', 'Your Claude account is out of credit. Add credit at platform.claude.com.', {
      retryable: false,
      cause: e,
    })
  }
  if (e instanceof NotFoundError) {
    return new ClaudeError('bad_request', 'That Claude model is not available to this key. Pick another model in Settings → Claude.', {
      retryable: false,
      cause: e,
    })
  }
  if (e instanceof RateLimitError) {
    return new ClaudeError('rate', 'Rate or spend limit reached. Wait a minute, or check your limits at platform.claude.com.', {
      cause: e,
    })
  }
  if (e instanceof ContentTooLargeError) {
    return new ClaudeError('too_large', 'That is too much text for one request. Try a shorter piece.', { retryable: false, cause: e })
  }
  if (e instanceof OverloadedError || (e instanceof APIError && e.status === 529)) {
    return new ClaudeError('overloaded', 'Claude is overloaded right now. Try again in a moment.', { cause: e })
  }
  if (e instanceof BadRequestError) {
    const detail = apiErrorDetail(e)
    if (/credit balance/i.test(detail)) {
      return new ClaudeError('billing', 'Your Claude credit balance is too low. Add credit at platform.claude.com.', {
        retryable: false,
        cause: e,
      })
    }
    return new ClaudeError('bad_request', `Claude couldn't handle the request: ${detail}`, { retryable: false, cause: e })
  }
  if (e instanceof APIError && typeof e.status === 'number' && e.status >= 500) {
    return new ClaudeError('server', `Claude had a server problem (${e.status}). Try again in a moment.`, { cause: e })
  }
  if (e instanceof APIError) {
    return new ClaudeError('unknown', `Claude error${e.status ? ` ${e.status}` : ''}: ${apiErrorDetail(e)}`, { cause: e })
  }
  if (isOffline()) return new ClaudeError('offline', "You're offline. Claude needs an internet connection.", { cause: e })
  return new ClaudeError('unknown', e instanceof Error ? e.message : String(e), { cause: e })
}

function refusalError(msg: BetaMessage, partial?: string): ClaudeError {
  const d = msg.stop_details as { category?: string | null; explanation?: string | null } | null | undefined
  const why = d?.explanation ? ` (${d.explanation})` : ''
  const err = new ClaudeError('refusal', `Claude declined to answer this${why}. Try rephrasing.`, {
    retryable: true,
    category: d?.category ?? null,
  })
  if (partial) err.partial = partial
  return err
}

// ---------------------------------------------------------------------------
// Client + request building

let cachedClient: { key: string; client: Anthropic } | null = null

export function makeClient(apiKey: string): Anthropic {
  if (cachedClient?.key === apiKey) return cachedClient.client
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 2 })
  cachedClient = { key: apiKey, client }
  return client
}

export interface ClaudeConfig {
  client: Anthropic
  model: string
  effort: Effort
}

/** Reads the device key and the synced model/effort settings. Throws a friendly error without a key. */
export async function claudeConfig(): Promise<ClaudeConfig> {
  const key = await getApiKey()
  if (!key) throw new ClaudeError('nokey', 'Add your Claude API key in Settings → Claude first.', { retryable: false })
  if (isOffline()) throw new ClaudeError('offline', "You're offline. Claude needs an internet connection.")
  const s = await getSettings()
  const model = MODELS.some((m) => m.id === s.claudeModel) ? s.claudeModel : s.claudeModel?.startsWith('claude-') ? s.claudeModel : DEFAULT_MODEL
  const effort: Effort = (['low', 'medium', 'high'] as const).includes(s.claudeEffort) ? s.claudeEffort : 'medium'
  return { client: makeClient(key), model, effort }
}

export interface SystemPart {
  text: string
  /** Put a cache breakpoint after this block. */
  cache?: boolean
}

export interface BuildOptions {
  model: string
  effort: Effort
  maxTokens: number
  /** Stable content first. If no part sets `cache`, the last part gets the breakpoint. */
  system?: SystemPart[]
  messages: BetaMessageParam[]
  /** JSON schema for structured output. */
  schema?: Record<string, unknown>
  /** Also cache the conversation prefix (breakpoint on the last block of the last message). */
  cacheMessages?: boolean
}

/**
 * The single place that shapes a Messages request: model, effort, server-side
 * refusal fallbacks (Opus/Sonnet only), prompt-cache breakpoints and structured output.
 * No temperature/top_p, no thinking param (Opus 5.5 always thinks; effort controls depth), no prefill.
 */
export function buildParams(o: BuildOptions): MessageCreateParamsNonStreaming {
  const parts = (o.system ?? []).filter((p) => p.text.trim())
  const anyCache = parts.some((p) => p.cache)
  const system: BetaTextBlockParam[] = parts.map((p, i) => {
    const block: BetaTextBlockParam = { type: 'text', text: p.text }
    if (p.cache || (!anyCache && i === parts.length - 1)) block.cache_control = { type: 'ephemeral' }
    return block
  })

  let messages = o.messages
  if (o.cacheMessages && messages.length) {
    const last = messages[messages.length - 1]
    const blocks: BetaTextBlockParam[] =
      typeof last.content === 'string'
        ? [{ type: 'text', text: last.content }]
        : (last.content as BetaTextBlockParam[]).map((b) => ({ ...b }))
    if (blocks.length) blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: { type: 'ephemeral' } }
    messages = [...messages.slice(0, -1), { ...last, content: blocks }]
  }

  const params: MessageCreateParamsNonStreaming = {
    model: o.model,
    max_tokens: o.maxTokens,
    messages,
    output_config: {
      effort: o.effort,
      ...(o.schema ? { format: { type: 'json_schema', schema: o.schema } } : {}),
    },
  }
  if (system.length) params.system = system
  if (supportsFallbacks(o.model)) {
    params.betas = [FALLBACK_BETA]
    params.fallbacks = 'default'
  }
  return params
}

/** Text of a response; with server-side fallback only the part after the last fallback boundary counts. */
export function textOf(msg: Pick<BetaMessage, 'content'>): string {
  let start = 0
  msg.content.forEach((b, i) => {
    if (b.type === 'fallback') start = i + 1
  })
  return msg.content
    .slice(start)
    .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('')
}

// ---------------------------------------------------------------------------
// Calls

export interface StreamResult {
  text: string
  stopReason: string | null
  message: BetaMessage
}

/**
 * Stream a request. `onText` receives the whole text so far (it may shrink once
 * if a fallback model takes over mid-answer). Throws ClaudeError; on refusal or
 * abort the error carries `partial`.
 */
export async function streamRequest(
  client: Anthropic,
  params: MessageCreateParamsNonStreaming,
  opts: { signal?: AbortSignal; onText?: (text: string) => void } = {},
): Promise<StreamResult> {
  let text = ''
  try {
    const stream = client.beta.messages.stream(params, { signal: opts.signal })
    for await (const ev of stream) {
      if (ev.type === 'content_block_start' && ev.content_block.type === 'fallback') {
        // A different model continues from here; the declined partial answer is discarded.
        text = ''
        opts.onText?.(text)
      } else if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
        text += ev.delta.text
        opts.onText?.(text)
      }
    }
    const message = (await stream.finalMessage()) as BetaMessage
    if (message.stop_reason === 'refusal') throw refusalError(message, text)
    return { text: textOf(message) || text, stopReason: message.stop_reason, message }
  } catch (e) {
    const err = toClaudeError(e)
    if (err.partial === undefined && text) err.partial = text
    throw err
  }
}

/**
 * Structured output: JSON constrained to the zod schema, validated on return.
 * Streams under the hood so large max_tokens never hits HTTP timeouts.
 */
export async function callStructured<S extends z.ZodType>(
  schema: S,
  o: { system: SystemPart[]; user: string; maxTokens: number; signal?: AbortSignal; config?: ClaudeConfig },
): Promise<z.infer<S>> {
  const cfg = o.config ?? (await claudeConfig())
  const fmt = betaZodOutputFormat(schema)
  const params = buildParams({
    model: cfg.model,
    effort: cfg.effort,
    maxTokens: o.maxTokens,
    system: o.system,
    messages: [{ role: 'user', content: o.user }],
    schema: fmt.schema as Record<string, unknown>,
  })
  const res = await streamRequest(cfg.client, params, { signal: o.signal })
  if (res.stopReason === 'max_tokens') {
    throw new ClaudeError('truncated', 'The answer was too long and got cut off. Try a smaller piece.', { retryable: true })
  }
  let json: unknown
  try {
    json = JSON.parse(res.text)
  } catch {
    throw new ClaudeError('parse', "Claude's answer wasn't valid JSON. Try again.")
  }
  const parsed = schema.safeParse(json)
  if (!parsed.success) throw new ClaudeError('parse', "Claude's answer didn't have the expected shape. Try again.")
  return parsed.data
}

/** Tiny request to check a key (and model access). Returns the model that answered. */
export async function testApiKey(key: string, model?: string): Promise<string> {
  const k = key.trim()
  if (!k) throw new ClaudeError('nokey', 'Paste a key first.', { retryable: false })
  if (isOffline()) throw new ClaudeError('offline', "You're offline. Claude needs an internet connection.")
  const s = await getSettings()
  const client = new Anthropic({ apiKey: k, dangerouslyAllowBrowser: true, maxRetries: 1 })
  const params = buildParams({
    model: model ?? s.claudeModel ?? DEFAULT_MODEL,
    effort: 'low',
    maxTokens: 64,
    messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
  })
  try {
    const msg = (await client.beta.messages.create(params)) as BetaMessage
    return msg.model
  } catch (e) {
    throw toClaudeError(e)
  }
}
