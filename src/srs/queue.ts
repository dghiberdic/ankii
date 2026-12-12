// STUB — owned by the Study agent. Contract: keep these signatures.
export interface DueSummary {
  /** Review cards due now (state != new). */
  due: number
  /** New cards available today (respecting the daily new limit). */
  newToday: number
  /** All active cards. */
  total: number
}

export async function dueSummary(_setId?: string): Promise<DueSummary> {
  return { due: 0, newToday: 0, total: 0 }
}
