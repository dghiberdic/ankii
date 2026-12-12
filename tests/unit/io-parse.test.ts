import { describe, expect, it } from 'vitest'
import {
  conversionPrompt,
  decodeBytes,
  defaultLangs,
  guessMapping,
  parseText,
  sniff,
  splitGerman,
  stripHtml,
  toDrafts,
} from '../../src/io/parse'

describe('format sniffing', () => {
  it('detects an empty input', () => {
    expect(sniff('  \n ').kind).toBe('empty')
  })

  it('detects an ankii backup', () => {
    const d = sniff(JSON.stringify({ format: 'ankii-backup', version: 1, entries: [], relations: [], sets: [] }))
    expect(d.kind).toBe('backup')
    expect(d.backup?.format).toBe('ankii-backup')
  })

  it('detects one word per line', () => {
    const d = sniff('Hund\nKatze\nder Baum\n')
    expect(d.kind).toBe('list')
    expect(d.rows).toEqual([['Hund'], ['Katze'], ['der Baum']])
    const drafts = toDrafts(d, { wordLang: 'de', transLang: 'en' })
    expect(drafts.map((x) => x.lemma)).toEqual(['Hund', 'Katze', 'Baum'])
    expect(drafts[2].grammar).toMatchObject({ article: 'der', gender: 'm' })
  })

  it('reads German noun lists with plural notation as a list, not as comma pairs', () => {
    const d = sniff('der Hund, -e\ndie Katze, -n\ndas Haus, ¨-er\nTisch, der')
    expect(d.kind).toBe('list')
    const drafts = toDrafts(d, { wordLang: 'de', transLang: 'en' })
    expect(drafts.map((x) => [x.lemma, x.grammar?.article, x.grammar?.plural])).toEqual([
      ['Hund', 'der', 'Hunde'],
      ['Katze', 'die', 'Katzen'],
      ['Haus', 'das', 'Häuser'],
      ['Tisch', 'der', undefined],
    ])
  })

  it('splits a single comma line into a list', () => {
    const d = sniff('casă, masă, scaun')
    expect(d.kind).toBe('list')
    expect(d.rows.map((r) => r[0])).toEqual(['casă', 'masă', 'scaun'])
  })

  it.each([
    ['tab', 'Hund\tdog\nKatze\tcat\nBaum\ttree', '\t'],
    ['semicolon', 'Hund;dog\nKatze;cat\nBaum;tree', ';'],
    ['comma', 'Hund,dog\nKatze,cat\nBaum,tree', ','],
    ['dash', 'Hund - dog\nKatze - cat\nBaum - tree', ' - '],
    ['en dash', 'Hund – dog\nKatze – cat\nBaum – tree', ' – '],
    ['equals', 'Hund = dog\nKatze = cat\nBaum = tree', ' = '],
    ['colon', 'Hund: dog\nKatze: cat\nBaum: tree', ': '],
  ])('detects %s-separated pairs', (_name, text, delim) => {
    const d = sniff(text)
    expect(d.kind).toBe('pairs')
    expect(d.delimiter).toBe(delim)
    const drafts = toDrafts(d, { wordLang: 'de', transLang: 'en' })
    expect(drafts).toHaveLength(3)
    expect(drafts[0]).toMatchObject({ lang: 'de', lemma: 'Hund', translations: [{ lang: 'en', lemma: 'dog' }] })
  })

  it('keeps commas inside translations of dash pairs and splits them into several translations', () => {
    const d = sniff('Haus - house, home\nKatze - cat')
    const drafts = toDrafts(d, { wordLang: 'de', transLang: 'en' })
    expect(drafts[0].translations.map((t) => t.lemma)).toEqual(['house', 'home'])
  })

  it('reads comma pairs whose translations contain commas (inconsistent columns) as pairs', () => {
    const d = sniff('Haus, house, home\nKatze, cat\nHund, dog\nBaum, tree, wood')
    expect(d.kind).toBe('pairs')
    const drafts = toDrafts(d, { wordLang: 'de', transLang: 'en' })
    expect(drafts[0].translations.map((t) => t.lemma)).toEqual(['house', 'home'])
    expect(drafts[3].translations.map((t) => t.lemma)).toEqual(['tree', 'wood'])
  })

  it('treats a long "translation" as a definition', () => {
    const d = sniff('serendipity\tthe occurrence of events by chance in a happy or beneficial way\nluck\tnoroc')
    const drafts = toDrafts(d, { wordLang: 'en', transLang: 'ro' })
    expect(drafts[0].translations).toEqual([])
    expect(drafts[0].definition).toMatch(/occurrence of events/)
    expect(drafts[1].translations).toEqual([{ lang: 'ro', lemma: 'noroc' }])
  })
})

describe('Quizlet exports', () => {
  it('default: tab between term and definition, newline between rows', () => {
    const d = sniff('der Hund\tdog\ndie Katze\tcat\n')
    expect(d.kind).toBe('pairs')
    const drafts = toDrafts(d, { wordLang: 'de', transLang: 'en' })
    expect(drafts[1]).toMatchObject({ lemma: 'Katze', grammar: { article: 'die', gender: 'f' }, pos: 'noun' })
  })

  it('auto-detects ";" between rows on a single line', () => {
    const d = sniff('Hund\tdog;Katze\tcat;Baum\ttree')
    expect(d.rowSeparator).toBe(';')
    expect(d.rows).toEqual([
      ['Hund', 'dog'],
      ['Katze', 'cat'],
      ['Baum', 'tree'],
    ])
  })

  it('custom separators (e.g. "=" between, "|" rows) with multi-line definitions', () => {
    const d = sniff('casă=house\nhome|masă=table|scaun=chair', { delimiter: '=', rowSeparator: '|' })
    expect(d.rows).toEqual([
      ['casă', 'house\nhome'],
      ['masă', 'table'],
      ['scaun', 'chair'],
    ])
    const drafts = toDrafts(d, { wordLang: 'ro', transLang: 'en' })
    expect(drafts[0].translations.map((t) => t.lemma)).toEqual(['house'])
    expect(drafts[0].definition).toBe('home')
  })
})

describe('Anki text files', () => {
  const file = [
    '#separator:tab',
    '#html:true',
    '#tags:b1 wohnen',
    '#deck:German::B1',
    '#notetype column:1',
    '#tags column:4',
    'Basic\t"das Haus<br><small>noun</small>"\t"house&nbsp;/ home<div>a building to live in</div>"\tlesson1',
    'Basic\tdie Küche\t"kitchen ""cuisine"""\t',
    'Basic\t"Tisch,\tder"\ttable [sound:tisch.mp3]\t',
  ].join('\n')

  it('reads headers, quoting and HTML', () => {
    const d = sniff(file)
    expect(d.kind).toBe('anki')
    expect(d.html).toBe(true)
    expect(d.deck).toBe('German::B1')
    expect(d.tags).toEqual(['b1', 'wohnen'])
    expect(d.mapping).toEqual(['ignore', 'word', 'translation', 'tags'])
    expect(d.rows[1][2]).toBe('kitchen "cuisine"')
    expect(d.rows[2][1]).toBe('Tisch,\tder')
  })

  it('converts to drafts', () => {
    const drafts = toDrafts(sniff(file), { wordLang: 'de', transLang: 'en' })
    expect(drafts).toHaveLength(3)
    expect(drafts[0]).toMatchObject({
      lang: 'de',
      lemma: 'Haus',
      pos: 'noun',
      grammar: { article: 'das', gender: 'n' },
      translations: [
        { lang: 'en', lemma: 'house' },
        { lang: 'en', lemma: 'home' },
      ],
      definition: 'a building to live in',
      tags: ['b1', 'wohnen', 'lesson1'],
    })
    expect(drafts[1].translations.map((t) => t.lemma)).toEqual(['kitchen "cuisine"'])
    expect(drafts[2]).toMatchObject({ lemma: 'Tisch', grammar: { article: 'der' } })
    expect(drafts[2].translations).toEqual([{ lang: 'en', lemma: 'table' }])
  })

  it('handles named separators and #columns', () => {
    const d = sniff('#separator:Semicolon\n#columns:German;English;Example\nHund;dog;Der Hund bellt.\n')
    expect(d.kind).toBe('anki')
    expect(d.delimiter).toBe(';')
    expect(d.mapping).toEqual(['word', 'translation_en', 'example'])
    expect(d.wordLang).toBe('de')
  })

  it('strips HTML', () => {
    expect(stripHtml('a<br>b<br/>c &amp; d&#39;s &#x219; <b>bold</b>')).toBe('a\nb\nc & d\'s ș bold')
    expect(stripHtml('<div>one</div><div>two</div>')).toBe('one\ntwo')
  })
})

describe('CSV with header', () => {
  it('maps known headers and language columns', () => {
    const g = guessMapping(['Term', 'Definition', 'Example sentence', 'Part of speech', 'Article', 'Plural', 'Tags', 'Foo'])
    expect(g.mapping).toEqual(['word', 'definition', 'example', 'pos', 'gender', 'plural', 'tags', 'ignore'])
    expect(guessMapping(['German', 'English', 'Romanian']).mapping).toEqual(['word', 'translation_en', 'translation_ro'])
    expect(guessMapping(['lang', 'word', 'article/gender', 'translations_en', 'translations_ro']).mapping).toEqual([
      'lang',
      'word',
      'gender',
      'translation_en',
      'translation_ro',
    ])
  })

  it('parses a spreadsheet export with quotes and language column', () => {
    const csv = [
      '﻿lang,word,article/gender,plural,pos,translations_en,translations_ro,definition,example,tags',
      'de,Haus,das,Häuser,noun,"house; home",casă,,"Das Haus ist groß.","b1, wohnen"',
      'ro,a merge,,,verb,to go,,"a se deplasa, a umbla",,',
      'en,dog,,,noun,,câine,,,',
    ].join('\r\n')
    const d = sniff(csv)
    expect(d.kind).toBe('table')
    expect(d.hasHeader).toBe(true)
    const drafts = toDrafts(d, { wordLang: 'en', transLang: 'en' })
    expect(drafts[0]).toMatchObject({
      lang: 'de',
      lemma: 'Haus',
      pos: 'noun',
      grammar: { article: 'das', gender: 'n', plural: 'Häuser' },
      example: 'Das Haus ist groß.',
      tags: ['b1', 'wohnen'],
    })
    expect(drafts[0].translations).toEqual([
      { lang: 'en', lemma: 'house' },
      { lang: 'en', lemma: 'home' },
      { lang: 'ro', lemma: 'casă' },
    ])
    expect(drafts[1]).toMatchObject({ lang: 'ro', lemma: 'a merge', pos: 'verb', definition: 'a se deplasa, a umbla' })
    expect(drafts[2]).toMatchObject({ lang: 'en', lemma: 'dog', translations: [{ lang: 'ro', lemma: 'câine' }] })
  })

  it('lets the user override the mapping', () => {
    const d = sniff('front,back\nHund,a domestic animal\n')
    const drafts = toDrafts(d, { wordLang: 'de', transLang: 'en', mapping: ['word', 'definition'] })
    expect(drafts[0]).toMatchObject({ lemma: 'Hund', definition: 'a domestic animal', translations: [] })
  })

  it('LingQ / Mochi style headers', () => {
    const d = sniff('Term,Hint,Fragment,Tags\nHaus,house,Das Haus ist alt.,a1\n')
    expect(d.mapping).toEqual(['word', 'translation', 'example', 'tags'])
  })

  it('reads JSON arrays (e.g. from an AI chat)', () => {
    const d = sniff(JSON.stringify([{ word: 'Hund', translation: 'dog', article: 'der' }, { word: 'Katze', translation: 'cat' }]))
    expect(d.kind).toBe('json')
    const drafts = toDrafts(d, { wordLang: 'de', transLang: 'en' })
    expect(drafts[0]).toMatchObject({ lemma: 'Hund', grammar: { article: 'der' }, translations: [{ lang: 'en', lemma: 'dog' }] })
  })

  it('reads the AI-chat conversion table', () => {
    expect(conversionPrompt('de', 'en')).toContain('translation_en')
    const tsv = 'lang\tword\tarticle\tplural\tpos\ttranslation_en\ttranslation_ro\ttranslation_de\tdefinition\texample\ttags\nde\tHund\tder\tHunde\tnoun\tdog\tcâine\t\t\t\t\n'
    const { drafts } = parseText(tsv, { wordLang: 'de', transLang: 'en' })
    expect(drafts[0]).toMatchObject({
      lang: 'de',
      lemma: 'Hund',
      grammar: { article: 'der', gender: 'm', plural: 'Hunde' },
      translations: [
        { lang: 'en', lemma: 'dog' },
        { lang: 'ro', lemma: 'câine' },
      ],
    })
  })
})

describe('normalisation', () => {
  it('fixes Romanian cedilla letters', () => {
    const drafts = toDrafts(sniff('ţară\tcountry\nşcoală\tschool'), { wordLang: 'ro', transLang: 'en' })
    expect(drafts.map((d) => d.lemma)).toEqual(['țară', 'școală'])
    const back = toDrafts(sniff('country\tţară'), { wordLang: 'en', transLang: 'ro' })
    expect(back[0].translations[0].lemma).toBe('țară')
  })

  it('extracts German articles and plurals', () => {
    expect(splitGerman('der Hund')).toEqual({ lemma: 'Hund', article: 'der', gender: 'm', plural: undefined })
    expect(splitGerman('Hund, der')).toMatchObject({ lemma: 'Hund', article: 'der' })
    expect(splitGerman('Tür (die)')).toMatchObject({ lemma: 'Tür', article: 'die', gender: 'f' })
    expect(splitGerman('der Hund, -e')).toMatchObject({ lemma: 'Hund', plural: 'Hunde' })
    expect(splitGerman('das Haus, ¨-er')).toMatchObject({ lemma: 'Haus', plural: 'Häuser' })
    expect(splitGerman('die Mutter, ¨')).toMatchObject({ lemma: 'Mutter', plural: 'Mütter' })
    expect(splitGerman('der Lehrer, -')).toMatchObject({ lemma: 'Lehrer', plural: 'Lehrer' })
    expect(splitGerman('die Katze (-n)')).toMatchObject({ lemma: 'Katze', plural: 'Katzen' })
    expect(splitGerman('gehen')).toEqual({ lemma: 'gehen' })
    // German translations lose their article so links resolve to the noun.
    const d = toDrafts(sniff('house\tdas Haus'), { wordLang: 'en', transLang: 'de' })
    expect(d[0].translations).toEqual([{ lang: 'de', lemma: 'Haus' }])
  })

  it('decodes legacy encodings', () => {
    // "școală" in Windows-1250 with cedilla: ş = 0xBA
    const bytes = new Uint8Array([0xba, 0x63, 0x6f, 0x61, 0x6c, 0xe3])
    expect(decodeBytes(bytes)).toBe('şcoală')
    const utf8 = new TextEncoder().encode('﻿Häuser')
    expect(decodeBytes(utf8)).toBe('Häuser')
  })

  it('picks default languages', () => {
    expect(defaultLangs(sniff('German,English\nHund,dog\nKatze,cat'), 'en')).toEqual({ wordLang: 'de', transLang: 'en' })
    expect(defaultLangs(sniff('Hund\tdog\nKatze\tcat'), 'ro')).toEqual({ wordLang: 'en', transLang: 'ro' })
  })
})
