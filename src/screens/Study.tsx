// STUB — owned by the Study agent.
// Route: #/study?set=<setId|''>&mode=srs|linear|shuffle|cram&dirs=recog,prod&style=flip|type|choice
import { TopBar } from '../ui/components'
import type { Route } from '../router'

export function StudyScreen(_props: { route: Route }) {
  return (
    <>
      <TopBar title="Study" backTo="/" />
      <main class="content">Study coming soon.</main>
    </>
  )
}
