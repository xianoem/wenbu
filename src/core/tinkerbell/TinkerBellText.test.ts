import { describe, expect, it } from '@effect/vitest'
import { getAt, setAt } from '../rpgmaker/RpgData'
import { sceneScript } from './TestTinkerBellGame'
import { commandOf, readScript, textOf } from './TinkerBellScript'
import {
  isTinkerBellTextFile,
  scriptText,
  tinkerBellSpeakers,
  tinkerBellTextLocations,
  writeScriptText,
} from './TinkerBellText'

/** Two messages and a choice, the way the game's scripts lay them out. */
const records = readScript(sceneScript)

const file = 'scripts/0002'

const linesOf = (written: ReadonlyArray<Uint8Array>) =>
  written.map((record) => textOf(record)?.text ?? `#${commandOf(record)}`)

describe('script text', () => {
  it('offers each message whole, with its speaker apart, and each choice', () => {
    const locations = tinkerBellTextLocations(file, scriptText(records))

    expect(locations.map((found) => [found.context, found.value, found.coverage])).toEqual([
      [`${file} -> message[0] -> Speaker Name`, '弥生', ['speakerNames']],
      [
        `${file} -> message[0] -> Show Text, said by 弥生`,
        '「のどかも、いつまでもスマホいじってないで早くご飯食べちゃって」',
        ['messages'],
      ],
      [`${file} -> message[1] -> Show Text`, '食事を終えた夫が席を立つ。', ['messages']],
      [`${file} -> Show Choices[0]`, 'メッセージを送る', ['choices']],
    ])

    expect(locations.filter((found) => found.dialogue === true)).toHaveLength(3)
  })

  it('names who says each message for the glossary', () => {
    expect(tinkerBellSpeakers(file, scriptText(records))).toEqual([
      ['/messages/0/body', { name: '弥生' }],
    ])
  })

  it('knows its own files', () => {
    expect(isTinkerBellTextFile(file)).toBe(true)
    expect(isTinkerBellTextFile('Map001.json')).toBe(false)
  })
})

describe('writing script text', () => {
  it('leaves every record alone when nothing was translated', () => {
    expect(writeScriptText(records, scriptText(records))).toEqual(records)
  })

  it('wraps a translation over the message’s lines and empties the ones it does not need', () => {
    const data = scriptText(records)

    setAt(data, '/messages/0/speaker', 'Yayoi')
    setAt(data, '/messages/0/body', '"Nodoka, put the phone down and eat."')
    setAt(data, '/messages/2/body', 'Send a message')

    expect(linesOf(writeScriptText(records, data))).toEqual([
      '【Yayoi】\n',
      '#43',
      '"Nodoka, put the phone down and eat."\n',
      '',
      '#70',
      '　食事を終えた夫が席を立つ。\n',
      '#70',
      '#135',
      'Send a message\n',
      '#136',
    ])
  })

  it('puts the lines past the message’s own into its last line', () => {
    const data = scriptText(records)

    setAt(
      data,
      '/messages/1/body',
      'Having finished his meal, my husband got up from the table and left without a word.',
    )

    expect(linesOf(writeScriptText(records, data))[5]).toBe(
      'Having finished his meal, my husband got\nup from the table and left without a\nword.\n',
    )
  })

  it('keeps each text record’s id', () => {
    const data = scriptText(records)

    setAt(data, '/messages/1/body', 'He got up.')

    expect(textOf(writeScriptText(records, data)[5]!)?.id).toBe(200006)
    expect(getAt(data, '/messages/1/source')).toBe('食事を終えた夫が席を立つ。')
  })
})
