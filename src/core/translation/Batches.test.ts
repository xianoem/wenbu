import { describe, expect, it } from '@effect/vitest'
import { defaultTranslationSettings } from '#contract/GameTranslation'
import {
  batchesOf,
  batchPrompt,
  keepsFormatting,
  parseNumberedReply,
  systemPrompt,
} from './Batches'

const settings = defaultTranslationSettings

const item = (id: string, src: string, context = 'Map001.json -> Show Text') => ({
  id,
  src,
  context,
  entryIds: [id],
})

const read = (text: string, batch: ReadonlyArray<ReturnType<typeof item>>, truncated = false) =>
  Object.fromEntries(parseNumberedReply({ text, truncated }, batch, settings))

describe('batchesOf', () => {
  const said = (page: number, index: number, src = 'あいうえおかきく') =>
    item(`Map001.json::/events/1/pages/${page}/list/${index}/parameters/0`, src)

  const idsOf = (batches: ReadonlyArray<ReadonlyArray<{ readonly id: string }>>) =>
    batches.map((batch) => batch.map(({ id }) => id))

  it('ends a batch at the last scene that fits', () => {
    const first = Array.from({ length: 7 }, (_, index) => said(0, index))
    const second = Array.from({ length: 6 }, (_, index) => said(1, index))

    expect(idsOf(batchesOf([...first, ...second], 40))).toEqual(idsOf([first, second]))
  })

  it('fills a batch when the last scene end would leave it half empty', () => {
    const first = Array.from({ length: 3 }, (_, index) => said(0, index))
    const second = Array.from({ length: 10 }, (_, index) => said(1, index))
    const all = [...first, ...second]

    expect(idsOf(batchesOf(all, 40))).toEqual(idsOf([all.slice(0, 10), all.slice(10)]))
  })

  it('never goes over the limit and keeps every line in order', () => {
    const all = Array.from({ length: 200 }, (_, index) => said(Math.floor(index / 7), index))
    const batches = batchesOf(all, 40)

    expect(batches.flat()).toEqual(all)
    expect(batches.every((batch) => batch.length <= 10)).toBe(true)
  })
})

describe('batchPrompt', () => {
  it('sends numbered lines with a short tag instead of the place in the files', () => {
    const prompt = batchPrompt(settings, [
      item('a', 'リナ「行こう」\n「早く！」'),
      item('b', '回復薬', 'Items.json -> [1].name'),
    ])

    expect(systemPrompt).toBe('You are a careful game localization assistant.')

    expect(prompt).toBe(
      [
        'Detect the language of the game text, then translate it into English.',
        'Each line is number|tag|text, in the order of the game. The tag says who speaks or what the text is, and is empty when that is not known.',
        'Reply with one line for each number, written as number|translation without the tag, and nothing else.',
        'Keep control codes (like \\C[2], \\N[1], \\cself[8] or the \\n<> around a name), placeholders (like %1) and line breaks. ⏎ is a line break inside a text.',
        '1||リナ「行こう」⏎「早く！」\n2|item name|回復薬',
      ].join('\n\n'),
    )
  })

  it('lets the model detect the source language and names the chosen target', () => {
    const prompt = batchPrompt({ ...settings, targetLanguage: 'Brazilian Portuguese' }, [
      item('a', 'こんにちは'),
    ])

    expect(prompt).toContain(
      'Detect the language of the game text, then translate it into Brazilian Portuguese.',
    )
  })

  it('shows earlier lines without a number and says not to translate them', () => {
    const line = item('b', 'もう帰ったよ。')
    const earlier = new Map([['b', [item('a', '姉さんは\nどこ？')]]])
    const prompt = batchPrompt(settings, [line], earlier)

    expect(prompt).toMatch(/\n-\|\|姉さんは⏎どこ？\n1\|\|もう帰ったよ。$/)
    expect(prompt).toContain('do not translate')
    expect(batchPrompt(settings, [line], new Map())).toBe(batchPrompt(settings, [line]))
  })

  it('leaves the codes at the edges of a line out and puts them back', () => {
    const line = item('a', '\\AA[1]\\F1[k1]おはよう。\\FH[OFF]')

    expect(batchPrompt(settings, [line])).toMatch(/\n1\|\|おはよう。$/)
    expect(read('1|Morning.', [line])).toEqual({ a: '\\AA[1]\\F1[k1]Morning.\\FH[OFF]' })
  })
})

describe('parseNumberedReply', () => {
  const batch = [item('a', 'はい'), item('b', '一行目\n二行目'), item('c', 'いいえ')]

  it('reads translations by number, ignoring anything around them', () => {
    expect(read('Sure!\n```\n1|Yes | sir\n2|One⏎Two\n3| No\n4|Extra\n```', batch)).toEqual({
      a: 'Yes | sir',
      b: 'One\nTwo',
      c: 'No',
    })
  })

  it('accepts a real line break only where the source has one', () => {
    expect(read('1|Yes\nstray\n2|One\nTwo\n3|No', batch)).toEqual({
      a: 'Yes',
      b: 'One\nTwo',
      c: 'No',
    })
  })

  it('ignores an earlier line the model repeated', () => {
    expect(read('-||Hey\n1|Yes\n2|One⏎Two\n-|Rina|Wait\n3|No', batch)).toEqual({
      a: 'Yes',
      b: 'One\nTwo',
      c: 'No',
    })
  })

  it('keeps every finished line of a reply that was cut off', () => {
    expect(read('1|Yes\n2|One⏎Tw', batch, true)).toEqual({ a: 'Yes' })
  })

  it('leaves out lines the model skipped or did not translate', () => {
    expect(read('1|はい\n2|\n3|No', batch)).toEqual({ c: 'No' })
    expect(read('I cannot help with that.', batch)).toEqual({})
  })

  it('drops a tag the model repeated', () => {
    const choice = item('a', 'はい', 'Map001.json -> events[1] -> Show Choices[0]')

    expect(read('1|choice|Yes', [choice])).toEqual({ a: 'Yes' })
    expect(read('1||Yes', [batch[0]!])).toEqual({ a: 'Yes' })
  })

  it('drops a speaker the model translated along with the line', () => {
    const said = item(
      'a',
      '行こう。',
      'common/1_会話.json -> commands[2] -> Show Text, said by エマ',
    )

    expect(read("1|Emma|Let's go.", [said])).toEqual({ a: "Let's go." })
  })

  it('keeps the space after a name the game fills in', () => {
    expect(read('1| cast Fire!', [item('a', '\\N[3]は火を唱えた！')])).toEqual({
      a: '\\N[3] cast Fire!',
    })

    expect(read('1| Morning.', [item('a', '\\F[m1h]おはよう。')])).toEqual({
      a: '\\F[m1h]Morning.',
    })
  })

  it('keeps Windows line breaks and leading spaces of the source', () => {
    expect(read('1| 　One⏎Two', [item('a', '　一\r\n二')])).toEqual({ a: ' 　One\r\nTwo' })
  })
})

describe('keepsFormatting', () => {
  it('tells a reply that lost a control code or placeholder', () => {
    const { formatting } = settings

    expect(keepsFormatting('\\C[16]色\\c[0]です', 'Color', formatting)).toBe(false)
    expect(keepsFormatting('%1を手に入れた', 'Got it', formatting)).toBe(false)
    expect(keepsFormatting('\\C[16]色\\c[0]', '\\C[16]Color\\c[0]', formatting)).toBe(true)
    expect(keepsFormatting('一行目\n二行目', 'One line', formatting)).toBe(true)
  })

  it('tells a reply that broke a name tag or a size code', () => {
    const { formatting } = settings

    expect(keepsFormatting('\\n<音声>「はい」', '\\nVoice: "Yes"', formatting)).toBe(false)
    expect(keepsFormatting('\\n<音声>「はい」', '\\n<Voice "Yes"', formatting)).toBe(false)
    expect(keepsFormatting('\\n<音声>「はい」', '\\n<Voice>"Yes"', formatting)).toBe(true)
    expect(keepsFormatting('\\n<\\v[2]>\\}「好き」', '\\n<\\v[2]>} "Love"', formatting)).toBe(false)
    expect(keepsFormatting('\\}「好き」', '\\}"Love"', formatting)).toBe(true)
  })

  it('accepts anything when broken formatting is allowed', () => {
    const formatting = { ...settings.formatting, rejectBrokenFormatting: false }

    expect(keepsFormatting('\\n<音声>「はい」', 'Voice: "Yes"', formatting)).toBe(true)
  })
})
