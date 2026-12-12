export type Theme = 'auto' | 'light' | 'dark'

let media: MediaQueryList | null = null

export function applyTheme(theme: Theme) {
  const root = document.documentElement
  const resolve = () => {
    const dark = theme === 'dark' || (theme === 'auto' && !!media?.matches)
    root.dataset.theme = dark ? 'dark' : 'light'
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#121412' : '#1f6f5c')
  }
  if (!media && typeof matchMedia === 'function') {
    media = matchMedia('(prefers-color-scheme: dark)')
    media.addEventListener?.('change', resolve)
  }
  resolve()
}
