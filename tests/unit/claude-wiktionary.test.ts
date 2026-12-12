import { describe, expect, it, vi } from 'vitest'
import {
  cleanWikitext,
  extractEtymology,
  fetchWiktionary,
  groundingText,
  parseRestDefinitions,
  stripHtml,
  wiktionaryTitle,
} from '../../src/claude/wiktionary'

const REST = {
  en: [{ partOfSpeech: 'Noun', language: 'English', definitions: [{ definition: 'A <a href="/wiki/hut">hut</a>.' }] }],
  de: [
    {
      partOfSpeech: 'Noun',
      language: 'German',
      definitions: [
        {
          definition: '<a rel="mw:WikiLink" href="/wiki/house">house</a> <span class="gloss">(building)</span>&nbsp;&amp; home',
          parsedExamples: [{ example: 'Das <b>Haus</b> ist groß.', translation: 'The house is big.' }],
        },
        { definition: '<i>(figuratively)</i> household', examples: ['Das ganze <b>Haus</b> schlief.'] },
        { definition: '' },
      ],
    },
  ],
}

const WIKITEXT = `==English==
===Etymology===
From {{inh|en|enm|hous}}.

==German==
{{wp}}

===Etymology===
From {{inh|de|gmh|hūs}}, from {{inh|de|goh|hūs}}, from {{inh|de|gem-pro|*hūsą}}. Cognate with {{cog|en|house}} and {{cog|nl|huis}}.<ref>Kluge</ref>
<!-- comment -->

===Pronunciation===
* {{IPA|de|/haʊ̯s/}}

===Noun===
{{de-noun|n,es|Häuser}}

==Low German==
===Etymology===
Something else.
`

const RO_WIKITEXT = `==Romanian==
===Etymology 1===
Uncertain; possibly from {{der|ro|la|casa||hut}}.

====Noun====
...

===Etymology 2===
{{unk|ro}}.
`

describe('wiktionary parsing', () => {
  it('strips HTML and decodes entities', () => {
    expect(stripHtml('<b>a</b>&nbsp;&amp;<br/>b &#x219; <sup class="reference">[1]</sup>')).toBe('a & b ș')
  })

  it('picks the section for the entry language and compacts definitions + examples', () => {
    const out = parseRestDefinitions(REST, 'de')!
    expect(out).toContain('Noun:')
    expect(out).toContain('1. house (building) & home')
    expect(out).toContain('e.g. Das Haus ist groß. — The house is big.')
    expect(out).toContain('2. (figuratively) household')
    expect(out).toContain('e.g. Das ganze Haus schlief.')
    expect(out).not.toContain('hut')
    expect(out).not.toMatch(/<|>/)
  })

  it('returns null when the language has no section', () => {
    expect(parseRestDefinitions(REST, 'ro')).toBeNull()
    expect(parseRestDefinitions(null, 'de')).toBeNull()
  })

  it('extracts the etymology of the right language section and renders templates', () => {
    const ety = extractEtymology(WIKITEXT, 'de')!
    expect(ety).toContain('Middle High German hūs')
    expect(ety).toContain('Old High German hūs')
    expect(ety).toContain('Proto-Germanic *hūsą')
    expect(ety).toContain('English house')
    expect(ety).not.toContain('Kluge')
    expect(ety).not.toContain('comment')
    expect(ety).not.toContain('Something else')
    expect(ety).not.toContain('IPA')
    expect(extractEtymology(WIKITEXT, 'en')).toContain('Middle English hous')
  })

  it('handles numbered etymologies and unknown origin', () => {
    const ety = extractEtymology(RO_WIKITEXT, 'ro')!
    expect(ety).toContain('Etymology 1: Uncertain; possibly from Latin casa (“hut”)')
    expect(ety).toContain('Etymology 2: of uncertain origin')
    expect(extractEtymology(RO_WIKITEXT, 'de')).toBeNull()
  })

  it('cleans links and nested templates', () => {
    expect(cleanWikitext("[[Haus|house]] and '''bold''' {{m|en|{{l|en|x}}}}")).toBe('house and bold x')
  })

  it('builds page titles without articles / infinitive markers', () => {
    expect(wiktionaryTitle('das Haus', 'de')).toBe('Haus')
    expect(wiktionaryTitle('a lucra', 'ro')).toBe('lucra')
    expect(wiktionaryTitle('to give up', 'en')).toBe('give_up')
  })
})

function jsonResponse(body: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 404, json: async () => body } as Response
}

describe('fetchWiktionary', () => {
  it('combines definitions and etymology', async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      url.includes('rest_v1') ? jsonResponse(REST) : jsonResponse({ parse: { wikitext: WIKITEXT } }),
    )
    const r = await fetchWiktionary('de', 'das Haus', { fetchImpl })
    expect(r?.title).toBe('Haus')
    expect(r?.definitions).toContain('house')
    expect(r?.etymology).toContain('Middle High German')
    expect(fetchImpl.mock.calls[0][0]).toContain('/page/definition/Haus')
    expect(groundingText(r)).toMatch(/Definitions:[\s\S]*Etymology:/)
  })

  it('retries with flipped capitalisation, then gives up with null', async () => {
    const fetchImpl = vi.fn(async (_url: string) => jsonResponse({}, false))
    expect(await fetchWiktionary('de', 'haus', { fetchImpl })).toBeNull()
    expect(fetchImpl.mock.calls.map((c) => c[0]).some((u) => u.includes('/definition/Haus'))).toBe(true)
  })

  it('returns null on network errors and on timeout', async () => {
    expect(await fetchWiktionary('en', 'house', { fetchImpl: async () => Promise.reject(new TypeError('offline')) })).toBeNull()
    const hang = (_u: string, init?: RequestInit) =>
      new Promise<Response>((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new DOMException('x', 'AbortError'))))
    expect(await fetchWiktionary('en', 'house', { fetchImpl: hang, timeoutMs: 30 })).toBeNull()
  })
})
