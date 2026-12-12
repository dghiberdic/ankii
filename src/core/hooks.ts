import { liveQuery } from 'dexie'
import { useEffect, useState } from 'preact/hooks'

/**
 * Subscribe to a Dexie query; re-renders whenever the tables it read change
 * (including changes from sync). Returns `undefined` until the first result.
 */
export function useLive<T>(query: () => Promise<T> | T, deps: unknown[] = []): T | undefined {
  const [value, setValue] = useState<T | undefined>(undefined)
  useEffect(() => {
    const sub = liveQuery(query).subscribe({
      next: (v) => setValue(() => v),
      error: (err) => console.error('liveQuery failed', err),
    })
    return () => sub.unsubscribe()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  return value
}
