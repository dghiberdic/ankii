// STUB — owned by the Import/Export agent. Route: #/import  (tabs: import | export)
import { TopBar } from '../ui/components'
import type { Route } from '../router'

export function ImportExportScreen(_props: { route: Route }) {
  return (
    <>
      <TopBar title="Import & export" backTo="/settings" />
      <main class="content">Coming soon.</main>
    </>
  )
}
