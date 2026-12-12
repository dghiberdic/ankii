import type { Lang } from './core/types'

const LOCALES: Record<Lang, string[]> = {
  en: ['en-GB', 'en-US', 'en'],
  de: ['de-DE', 'de-AT', 'de-CH', 'de'],
  ro: ['ro-RO', 'ro'],
}

function voices(): SpeechSynthesisVoice[] {
  try {
    return window.speechSynthesis?.getVoices() ?? []
  } catch {
    return []
  }
}

export function voiceFor(lang: Lang): SpeechSynthesisVoice | undefined {
  const all = voices()
  for (const loc of LOCALES[lang]) {
    const exact = all.filter((v) => v.lang.replace('_', '-').toLowerCase() === loc.toLowerCase())
    const pick = exact.find((v) => /enhanced|premium|neural|natural/i.test(v.name)) ?? exact[0]
    if (pick) return pick
  }
  return all.find((v) => v.lang.toLowerCase().startsWith(lang))
}

export function canSpeak(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window
}

/** Speak text in the given language. Returns false if no voice could be used. */
export function speak(text: string, lang: Lang): boolean {
  if (!canSpeak() || !text) return false
  const synth = window.speechSynthesis
  synth.cancel()
  const u = new SpeechSynthesisUtterance(text)
  const v = voiceFor(lang)
  if (v) u.voice = v
  u.lang = v?.lang ?? LOCALES[lang][0]
  u.rate = 0.92
  synth.speak(u)
  return true
}

// Voices load asynchronously in some browsers.
if (canSpeak()) {
  try {
    window.speechSynthesis.getVoices()
    window.speechSynthesis.addEventListener?.('voiceschanged', () => void 0)
  } catch {
    /* ignore */
  }
}
