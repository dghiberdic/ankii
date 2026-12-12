// Small helpers shared by the sync engine and the Obsidian exporter.

/** JSON.stringify with object keys sorted, so equal data always gives equal text. Drops undefined like JSON. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value))
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : sortKeys(x)))
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(v as object).sort()) {
      const x = (v as Record<string, unknown>)[k]
      if (x !== undefined) out[k] = sortKeys(x)
    }
    return out
  }
  return v
}

/** Codepoint comparison: identical on every browser (localeCompare is not). */
export function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

const enc = new TextEncoder()
const dec = new TextDecoder()

export function utf8ToBase64(s: string): string {
  const bytes = enc.encode(s)
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(bin)
}

export function base64ToUtf8(b64: string): string {
  const bin = atob(b64.replace(/\s+/g, ''))
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return dec.decode(bytes)
}

function hex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('')
}

export async function sha1Hex(s: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-1', enc.encode(s)))
}

/** The sha git gives a file with this content (sha1 of "blob <len>\0<bytes>"). */
export async function gitBlobSha(content: string): Promise<string> {
  const body = enc.encode(content)
  const head = enc.encode(`blob ${body.length}\0`)
  const all = new Uint8Array(head.length + body.length)
  all.set(head, 0)
  all.set(body, head.length)
  return hex(await crypto.subtle.digest('SHA-1', all))
}
