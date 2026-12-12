// Small, safe markdown renderer for Claude answers and notes. Everything is
// escaped first; only a fixed set of constructs becomes markup. No raw HTML.

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function inline(s: string): string {
  let out = esc(s)
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>')
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  out = out.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
  out = out.replace(/(^|\W)_([^_\s][^_]*)_(?=\W|$)/g, '$1<em>$2</em>')
  // [[wikilinks]] -> internal search links
  out = out.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, target: string, label?: string) => {
    const t = target.trim()
    return `<a href="#/words?q=${encodeURIComponent(t)}">${label ?? t}</a>`
  })
  // [text](https://...) only for http(s)
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
  return out
}

export function markdownToHtml(src: string): string {
  const lines = (src ?? '').replace(/\r\n?/g, '\n').split('\n')
  const html: string[] = []
  let list: 'ul' | 'ol' | null = null
  let para: string[] = []
  let inCode = false
  let code: string[] = []
  let table: string[][] = []

  const flushPara = () => {
    if (para.length) {
      html.push(`<p>${para.map(inline).join('<br>')}</p>`)
      para = []
    }
  }
  const closeList = () => {
    if (list) {
      html.push(`</${list}>`)
      list = null
    }
  }
  const flushTable = () => {
    if (!table.length) return
    const rows = table.filter((r) => !r.every((c) => /^:?-{2,}:?$/.test(c.trim())))
    const [head, ...body] = rows
    html.push('<table><thead><tr>' + head.map((c) => `<th>${inline(c.trim())}</th>`).join('') + '</tr></thead><tbody>')
    for (const r of body) html.push('<tr>' + r.map((c) => `<td>${inline(c.trim())}</td>`).join('') + '</tr>')
    html.push('</tbody></table>')
    table = []
  }

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      if (inCode) {
        html.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`)
        code = []
        inCode = false
      } else {
        flushPara()
        closeList()
        flushTable()
        inCode = true
      }
      continue
    }
    if (inCode) {
      code.push(line)
      continue
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flushPara()
      closeList()
      table.push(line.trim().slice(1, -1).split('|'))
      continue
    } else flushTable()

    const h = line.match(/^(#{1,6})\s+(.*)$/)
    if (h) {
      flushPara()
      closeList()
      const level = Math.min(4, h[1].length + 1)
      html.push(`<h${level}>${inline(h[2])}</h${level}>`)
      continue
    }
    const ul = line.match(/^\s*[-*•]\s+(.*)$/)
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/)
    if (ul || ol) {
      flushPara()
      const kind = ul ? 'ul' : 'ol'
      if (list !== kind) {
        closeList()
        html.push(`<${kind}>`)
        list = kind
      }
      html.push(`<li>${inline((ul ?? ol)![1])}</li>`)
      continue
    }
    const bq = line.match(/^>\s?(.*)$/)
    if (bq) {
      flushPara()
      closeList()
      html.push(`<blockquote>${inline(bq[1])}</blockquote>`)
      continue
    }
    if (!line.trim()) {
      flushPara()
      closeList()
      continue
    }
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) {
      flushPara()
      closeList()
      html.push('<hr>')
      continue
    }
    closeList()
    para.push(line)
  }
  if (inCode) html.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`)
  flushPara()
  closeList()
  flushTable()
  return html.join('\n')
}

export function Markdown({ text, class: cls }: { text: string; class?: string }) {
  return <div class={`md ${cls ?? ''}`} dangerouslySetInnerHTML={{ __html: markdownToHtml(text) }} />
}
