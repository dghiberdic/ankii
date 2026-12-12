import { useEffect, useState } from 'preact/hooks'

// Hash routing works on GitHub Pages and offline without server rewrites.

export interface Route {
  path: string
  parts: string[]
  query: URLSearchParams
}

export function parseHash(hash = location.hash): Route {
  const raw = hash.replace(/^#/, '') || '/'
  const [p, q = ''] = raw.split('?')
  const path = p.startsWith('/') ? p : `/${p}`
  return { path, parts: path.split('/').filter(Boolean).map(decodeURIComponent), query: new URLSearchParams(q) }
}

export function navigate(to: string, opts: { replace?: boolean } = {}) {
  const target = to.startsWith('#') ? to : `#${to}`
  if (opts.replace) {
    history.replaceState(null, '', target)
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  } else {
    location.hash = target
  }
}

export function back(fallback = '/') {
  if (history.length > 1) history.back()
  else navigate(fallback)
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseHash())
  useEffect(() => {
    const on = () => setRoute(parseHash())
    window.addEventListener('hashchange', on)
    return () => window.removeEventListener('hashchange', on)
  }, [])
  return route
}

export function href(path: string, query?: Record<string, string | undefined>): string {
  const q = query
    ? Object.entries(query)
        .filter(([, v]) => v !== undefined && v !== '')
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v as string)}`)
        .join('&')
    : ''
  return `#${path}${q ? `?${q}` : ''}`
}
