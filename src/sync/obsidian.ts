// STUB — owned by the Sync agent. Contract: keep this signature.

export interface VaultFile {
  /** Path relative to the vault root, e.g. "German/Haus.md" or "Sets/B1 Wohnen.md". */
  path: string
  content: string
}

/** Build one markdown note per word (plus set index notes) for Obsidian. */
export async function buildVaultFiles(): Promise<VaultFile[]> {
  return []
}
