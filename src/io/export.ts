// Exporters: Anki notes (TSV with headers), CSV for spreadsheets, Obsidian
// vault (.zip or straight into a folder) and the JSON backup (see backup.ts).
// Plus file delivery that works in an iOS Home Screen app.
import { strToU8, zipSync } from 'fflate'
import Papa from 'papaparse'
import { db } from '../core/db'
import { displayForm } from '../core/normalize'
import { LANGS, type Entry, type Lang, type Relation, type RelationType } from '../core/types'
import { buildVaultFiles, type VaultFile } from '../sync/obsidian'
import { exportBackup, selectEntries, type ExportFilter } from './backup'

export { exportBackup, parseBackup, restoreBackup, selectEntries, isBackup } from './backup'
export type { Backup, ExportFilter, RestoreSummary } from './backup'

// ---------------------------------------------------------------------------
// Links

interface LinkIndex {
  /** Words linked to an entry by a relation type, seen from that entry (both directions for symmetric types). */
  linked(e: Entry, type: RelationType): { lang: Lang; lemma: string }[]
}

async function linkIndex(): Promise<LinkIndex> {
  const [entries, relations] = await Promise.all([db.entries.toArray(), db.relations.toArray()])
  const byId = new Map(entries.filter((e) => !e.deleted).map((e) => [e.id, e]))
  const out = new Map<string, Relation[]>()
  const inc = new Map<string, Relation[]>()
  relations.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  for (const r of relations) {
    if (r.deleted) continue
    ;(out.get(r.fromId) ?? out.set(r.fromId, []).get(r.fromId)!).push(r)
    if (r.toId) (inc.get(r.toId) ?? inc.set(r.toId, []).get(r.toId)!).push(r)
  }
  return {
    linked(e, type) {
      const res: { lang: Lang; lemma: string }[] = []
      const push = (lang: Lang, lemma: string) => {
        if (!res.some((x) => x.lang === lang && x.lemma === lemma)) res.push({ lang, lemma })
      }
      for (const r of out.get(e.id) ?? []) {
        if (r.type !== type) continue
        const t = r.toId ? byId.get(r.toId) : undefined
        if (t) push(t.lang, displayForm(t))
        else push(r.toLang, r.toLemma)
      }
      if (type !== 'derived') {
        for (const r of inc.get(e.id) ?? []) {
          if (r.type !== type) continue
          const f = byId.get(r.fromId)
          if (f) push(f.lang, displayForm(f))
        }
      }
      return res
    },
  }
}

/** Same summary as the word page: "noun · neuter · pl. Häuser". */
export function grammarLine(e: Pick<Entry, 'pos' | 'grammar'>): string {
  const g = e.grammar ?? {}
  const parts: string[] = []
  if (e.pos) parts.push(e.pos)
  if (g.gender) parts.push({ m: 'masculine', f: 'feminine', n: 'neuter' }[g.gender] ?? g.gender)
  if (g.plural) parts.push(`pl. ${g.plural}`)
  if (g.genitive) parts.push(`gen. ${g.genitive}`)
  if (g.definite) parts.push(`def. ${g.definite}`)
  if (g.verbForms) parts.push(g.verbForms)
  if (g.separable) parts.push('separable')
  if (g.governs) parts.push(g.governs)
  if (g.note) parts.push(g.note)
  return parts.join(' · ')
}

function firstExample(e: Entry): string {
  for (const s of e.senses) if (s.examples[0]?.text) return s.examples[0].text
  return ''
}

function definitions(e: Entry): string[] {
  return e.senses.map((s) => s.def.trim()).filter(Boolean)
}

// ---------------------------------------------------------------------------
// Anki

function escHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\t/g, ' ')
    .replace(/\r?\n/g, '<br>')
}

function ankiField(s: string): string {
  // Already HTML-escaped (no raw quotes or tabs); guard against stray line breaks.
  return s.replace(/[\t\r\n]/g, ' ')
}

export interface AnkiOptions extends ExportFilter {
  /** Deck name; defaults to the set name, else "ankii". */
  deck?: string
}

/**
 * Anki "Notes in Plain Text" file: tab-separated, HTML fields, Basic (and reversed card).
 * Column 4 is the ankii word id used as Anki's GUID, so importing a newer export
 * updates the existing notes instead of duplicating them.
 */
export async function exportAnki(opts: AnkiOptions = {}): Promise<{ text: string; count: number; deck: string }> {
  const entries = await selectEntries(opts)
  const links = await linkIndex()
  const set = opts.setId ? await db.sets.get(opts.setId) : undefined
  const deck = (opts.deck || set?.name || 'ankii').replace(/[\t\r\n]/g, ' ').trim()
  const lines = [
    '#separator:tab',
    '#html:true',
    '#notetype:Basic (and reversed card)',
    `#deck:${deck}`,
    '#tags column:3',
    '#guid column:4',
  ]
  for (const e of entries) {
    const gl = grammarLine(e)
    const front = escHtml(displayForm(e)) + (gl ? `<br><small>${escHtml(gl)}</small>` : '')
    const tr = links.linked(e, 'translation')
    const langs = LANGS.filter((l) => tr.some((t) => t.lang === l))
    const trLines = langs.map((l) => {
      const words = tr.filter((t) => t.lang === l).map((t) => escHtml(t.lemma)).join(', ')
      return langs.length > 1 ? `<small>${l.toUpperCase()}</small> ${words}` : words
    })
    const back: string[] = []
    if (trLines.length) back.push(trLines.join('<br>'))
    const defs = definitions(e)
    if (defs.length) back.push(defs.map(escHtml).join('<br>'))
    const ex = firstExample(e)
    if (ex) back.push(`<i>${escHtml(ex)}</i>`)
    const tags = [...e.tags.map((t) => t.replace(/\s+/g, '_')), `ankii::${e.lang}`].join(' ')
    lines.push([front, back.join('<br><br>'), tags, e.id].map(ankiField).join('\t'))
  }
  return { text: lines.join('\n') + '\n', count: entries.length, deck }
}

// ---------------------------------------------------------------------------
// CSV

export const CSV_COLUMNS = [
  'lang',
  'word',
  'article/gender',
  'plural',
  'pos',
  'translations_en',
  'translations_ro',
  'translations_de',
  'definition',
  'example',
  'synonyms',
  'antonyms',
  'tags',
] as const

/** One row per word, UTF-8 with BOM so Excel shows ș ț ä ö ü correctly. Re-importable. */
export async function exportCsv(filter: ExportFilter = {}): Promise<{ text: string; count: number }> {
  const entries = await selectEntries(filter)
  const links = await linkIndex()
  const data = entries.map((e) => {
    const tr = links.linked(e, 'translation')
    const trOf = (l: Lang) =>
      tr
        .filter((t) => t.lang === l)
        .map((t) => t.lemma)
        .join('; ')
    const g = e.grammar ?? {}
    return [
      e.lang,
      e.lemma,
      e.lang === 'de' && g.article ? g.article : g.gender || g.article || '',
      g.plural ?? '',
      e.pos ?? '',
      trOf('en'),
      trOf('ro'),
      trOf('de'),
      definitions(e).join(' | '),
      firstExample(e),
      links
        .linked(e, 'synonym')
        .map((x) => x.lemma)
        .join('; '),
      links
        .linked(e, 'antonym')
        .map((x) => x.lemma)
        .join('; '),
      e.tags.join(', '),
    ]
  })
  const text = '﻿' + Papa.unparse({ fields: [...CSV_COLUMNS], data }, { newline: '\r\n' }) + '\r\n'
  return { text, count: entries.length }
}

// ---------------------------------------------------------------------------
// JSON backup

export async function exportBackupJson(filter: ExportFilter = {}): Promise<{ text: string; count: number }> {
  const b = await exportBackup(filter)
  return { text: JSON.stringify(b), count: b.entries.filter((e) => !e.deleted).length }
}

// ---------------------------------------------------------------------------
// Obsidian

export async function exportObsidianZip(): Promise<{ data: Uint8Array; count: number }> {
  const files = await buildVaultFiles()
  const tree: Record<string, Uint8Array> = {}
  for (const f of files) tree[f.path.replace(/^\/+/, '')] = strToU8(f.content)
  return { data: zipSync(tree, { level: 6 }), count: files.length }
}

type DirPicker = (opts?: { id?: string; mode?: 'read' | 'readwrite' }) => Promise<FileSystemDirectoryHandle>

/** Desktop Chrome/Edge can write straight into a folder; iOS Safari and Firefox can't. */
export function canWriteDirectory(): boolean {
  return typeof window !== 'undefined' && typeof (window as unknown as { showDirectoryPicker?: DirPicker }).showDirectoryPicker === 'function'
}

export async function writeFilesToDirectory(dir: FileSystemDirectoryHandle, files: VaultFile[]): Promise<number> {
  let n = 0
  for (const f of files) {
    const parts = f.path.split('/').filter((p) => p && p !== '.' && p !== '..')
    const name = parts.pop()
    if (!name) continue
    let d = dir
    for (const p of parts) d = await d.getDirectoryHandle(p, { create: true })
    const fh = await d.getFileHandle(name, { create: true })
    const w = await fh.createWritable()
    await w.write(f.content)
    await w.close()
    n++
  }
  return n
}

/** Ask for the vault folder and write every note into it. Returns the number of files written. */
export async function writeVaultToFolder(): Promise<number> {
  const picker = (window as unknown as { showDirectoryPicker?: DirPicker }).showDirectoryPicker
  if (!picker) throw new Error('This browser cannot write to folders. Download the .zip instead.')
  const dir = await picker({ id: 'ankii-vault', mode: 'readwrite' })
  return writeFilesToDirectory(dir, await buildVaultFiles())
}

// ---------------------------------------------------------------------------
// Delivering files

export function dateStamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export function safeFileName(s: string): string {
  return (
    s
      .normalize('NFC')
      .replace(/[\\/:*?"<>|#\u0000-\u001f]+/g, '-')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'ankii'
  )
}

function isIosLike(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  const touchMac = navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1
  const standalone =
    (navigator as unknown as { standalone?: boolean }).standalone === true ||
    (typeof matchMedia === 'function' && matchMedia('(display-mode: standalone)').matches && (navigator.maxTouchPoints ?? 0) > 0)
  return /iPad|iPhone|iPod/.test(ua) || touchMac || standalone
}

export interface DeliverResult {
  /**
   * shared: handed to the share sheet; downloaded: normal download started;
   * cancelled: user closed the share sheet; needs-tap: the share sheet refused because
   * preparing the file took too long after the tap — call shareFile(file) from a new tap.
   */
  how: 'shared' | 'downloaded' | 'cancelled' | 'needs-tap'
  /** Object URL of the file for a manual "tap to open" link (download fallback). */
  url?: string
  file?: File
}

function canShareFile(file: File): boolean {
  try {
    return typeof navigator !== 'undefined' && typeof navigator.share === 'function' && !!navigator.canShare?.({ files: [file] })
  } catch {
    return false
  }
}

/** Open the share sheet for a file (must run directly inside a tap handler). */
export async function shareFile(file: File): Promise<DeliverResult> {
  try {
    await navigator.share({ files: [file] })
    return { how: 'shared' }
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') return { how: 'cancelled' }
    throw e
  }
}

/**
 * Hand a file to the user. On iPhone/iPad (and touch Home Screen apps) `<a download>`
 * of a blob is unreliable in standalone mode (WebKit bug 290847), so use the share
 * sheet when it accepts files ("Save to Files", AirDrop, Mail…). Elsewhere: a normal download.
 */
export async function deliverFile(name: string, data: BlobPart, mime: string): Promise<DeliverResult> {
  const file = new File([data], name, { type: mime })
  if (isIosLike() && canShareFile(file)) {
    try {
      return await shareFile(file)
    } catch (e) {
      if (e instanceof DOMException && e.name === 'NotAllowedError') return { how: 'needs-tap', file }
      // Anything else: fall back to a download link.
    }
  }
  const url = URL.createObjectURL(file)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.rel = 'noopener'
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 5 * 60_000)
  return { how: 'downloaded', url }
}
