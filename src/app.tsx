import { useEffect } from 'preact/hooks'
import { getSettings } from './core/settings'
import { useRoute, type Route } from './router'
import { AskScreen } from './screens/Ask'
import { HomeScreen } from './screens/Home'
import { ImportExportScreen } from './screens/ImportExport'
import { SetDetailScreen, SetsScreen } from './screens/Sets'
import { SettingsScreen } from './screens/Settings'
import { StudyScreen } from './screens/Study'
import { WordDetailScreen } from './screens/WordDetail'
import { WordEditScreen } from './screens/WordEdit'
import { WordsScreen } from './screens/Words'
import { applyTheme } from './theme'
import { Icon, Toasts } from './ui/components'

function screenFor(route: Route) {
  const [a, b, c] = route.parts
  switch (a) {
    case undefined:
      return <HomeScreen />
    case 'words':
      return b === 'new' ? <WordEditScreen route={route} /> : <WordsScreen route={route} key={route.query.toString()} />
    case 'word':
      return c === 'edit' ? <WordEditScreen route={route} key={`e-${b}`} /> : <WordDetailScreen route={route} key={b} />
    case 'sets':
      return b ? <SetDetailScreen route={route} key={b} /> : <SetsScreen />
    case 'study':
      return <StudyScreen route={route} key={route.query.toString()} />
    case 'ask':
      return <AskScreen route={route} />
    case 'import':
    case 'export':
      // Keyed by tab so #/import?tab=export opens Export even when Import is already showing.
      return <ImportExportScreen route={route} key={a === 'export' || route.query.get('tab') === 'export' ? 'export' : 'import'} />
    case 'settings':
      return <SettingsScreen />
    default:
      return <HomeScreen />
  }
}

const TABS = [
  { path: '/', match: [undefined], icon: 'today', label: 'Today' },
  { path: '/words', match: ['words', 'word'], icon: 'words', label: 'Words' },
  { path: '/sets', match: ['sets', 'study'], icon: 'sets', label: 'Sets' },
  { path: '/ask', match: ['ask'], icon: 'ask', label: 'Ask' },
  { path: '/settings', match: ['settings', 'import', 'export'], icon: 'settings', label: 'Settings' },
]

export function App() {
  const route = useRoute()
  useEffect(() => {
    getSettings().then((s) => applyTheme(s.theme))
  }, [])
  useEffect(() => {
    window.scrollTo(0, 0)
  }, [route.path])

  const studying = route.parts[0] === 'study'
  return (
    <div class="app">
      {screenFor(route)}
      {!studying && (
        <nav class="tabbar" aria-label="Main">
          {TABS.map((t) => (
            <a
              class={`tab ${t.match.includes(route.parts[0] as never) ? 'active' : ''}`}
              href={`#${t.path}`}
              aria-current={t.match.includes(route.parts[0] as never) ? 'page' : undefined}
            >
              <Icon name={t.icon} />
              {t.label}
            </a>
          ))}
        </nav>
      )}
      <Toasts />
    </div>
  )
}
