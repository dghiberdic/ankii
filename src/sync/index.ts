// STUB — owned by the Sync agent. Contract: keep these signatures.
import { useState } from 'preact/hooks'

export interface SyncStatus {
  state: 'off' | 'idle' | 'syncing' | 'error'
  lastSyncAt?: number
  message?: string
}

export function useSyncStatus(): SyncStatus {
  const [s] = useState<SyncStatus>({ state: 'off' })
  return s
}

export async function syncNow(_opts: { reason?: string } = {}): Promise<void> {}

/** Called once from main.tsx: sync on start, when coming online, and after changes. */
export function startAutoSync(): void {}
