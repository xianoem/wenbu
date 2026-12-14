import { Predicate } from 'effect'
import type { CoverageKey } from '#contract/GameTranslation'
import { speakerMark, tinkerBellWindow, wrapMessage } from '#contract/TextFit'
import {
  getAt,
  isDataArray,
  isDataObject,
  pointerOf,
  type RpgData,
  type RpgDataObject,
} from '../rpgmaker/RpgData'
import type { TextLocation } from '../rpgmaker/TextLocations'
import { commandOf, textOf, textRecord } from './TinkerBellScript'

/** Waits for a click; it ends every message. */
const waitForClick = 70

/** Start one line of a choice: in a scene, and in the game's own menus. */
const choiceCommands = new Set([41, 135])

const speakerLine = /^【([^】]+)】\n?$/

/** Joins a message's lines into one text: Japanese breaks lines anywhere and indents them. */
const joinLines = (lines: ReadonlyArray<string>) =>
  lines.map((line) => line.replace(/\n$/, '').replace(/^[　 ]+/, '')).join('')

interface Message {
  readonly records: Array<number>
  readonly choice: boolean
}

const messagesOf = (records: ReadonlyArray<Uint8Array>) => {
  const messages: Array<Message> = []
  let open: Message | undefined

  for (const [index, record] of records.entries()) {
    if (commandOf(record) === waitForClick) {
      open = undefined
      continue
    }

    if (textOf(record) === undefined) {
      continue
    }

    const before = index > 0 ? commandOf(records[index - 1]!) : undefined

    if (before !== undefined && choiceCommands.has(before)) {
      messages.push({ records: [index], choice: true })
      continue
    }

    if (open === undefined) {
      open = { records: [], choice: false }
      messages.push(open)
    }

    open.records.push(index)
  }

  return messages
}

const lineAt = (records: ReadonlyArray<Uint8Array>, index: number) =>
  textOf(records[index]!)?.text ?? ''

/**
 * The text of one script as data Wenbu can translate: each message's speaker and its lines
 * joined into one body, and each choice. `source` keeps what the game says, so only changed
 * text is written back.
 */
export const scriptText = (records: ReadonlyArray<Uint8Array>): RpgDataObject => ({
  messages: messagesOf(records).map((message) => {
    const [first, ...rest] = message.records
    const name = speakerLine.exec(lineAt(records, first!))?.[1]

    if (message.choice || name === undefined || rest.length === 0) {
      const body = joinLines(message.records.map((index) => lineAt(records, index)))

      return {
        records: message.records,
        body,
        source: body,
        ...(message.choice ? { choice: true } : {}),
      }
    }

    const body = joinLines(rest.map((index) => lineAt(records, index)))

    return {
      records: rest,
      body,
      source: body,
      speakerRecord: first!,
      speaker: name,
      speakerSource: name,
    }
  }),
})

const stringOf = (value: RpgData | undefined) => (Predicate.isString(value) ? value : '')

const messagesIn = (data: RpgData) => {
  const messages = isDataObject(data) ? data['messages'] : undefined

  return isDataArray(messages) ? messages.filter((message) => isDataObject(message)) : []
}

const location = (
  file: string,
  segments: ReadonlyArray<string | number>,
  context: string,
  value: string,
  coverage: CoverageKey,
  dialogue: boolean,
): TextLocation => ({
  file,
  pointer: pointerOf(...segments),
  context,
  value,
  coverage: [coverage],
  ...(dialogue ? { dialogue } : {}),
})

export const isTinkerBellTextFile = (file: string) => file.startsWith('scripts/')

export const tinkerBellTextLocations = (
  file: string,
  data: RpgData,
): ReadonlyArray<TextLocation> => {
  let choices = 0

  return messagesIn(data).flatMap((message, index) => {
    const body = stringOf(message['body'])

    if (message['choice'] === true) {
      const slot = choices++

      return [
        location(
          file,
          ['messages', index, 'body'],
          `${file} -> Show Choices[${slot}]`,
          body,
          'choices',
          true,
        ),
      ]
    }

    const speaker = stringOf(message['speaker'])
    const place = `${file} -> message[${index}]`
    const said = speaker === '' ? '' : `${speakerMark}${speaker}`

    return [
      ...(speaker === ''
        ? []
        : [
            location(
              file,
              ['messages', index, 'speaker'],
              `${place} -> Speaker Name`,
              speaker,
              'speakerNames',
              false,
            ),
          ]),
      location(
        file,
        ['messages', index, 'body'],
        `${place} -> Show Text${said}`,
        body,
        'messages',
        true,
      ),
    ]
  })
}

/** Who says each message, by the place of its body. */
export const tinkerBellSpeakers = (file: string, data: RpgData) =>
  isTinkerBellTextFile(file)
    ? messagesIn(data).flatMap((message, index) => {
        const name = stringOf(message['speakerSource'])

        return name === '' ? [] : [[pointerOf('messages', index, 'body'), { name }] as const]
      })
    : []

const indicesOf = (value: RpgData | undefined) =>
  isDataArray(value) ? value.filter((index) => Predicate.isNumber(index)) : []

/** Spreads wrapped lines over a message's records: one each, the rest in the last, or none. */
const spread = (lines: ReadonlyArray<string>, slots: number) =>
  Array.from({ length: slots }, (_, slot) => {
    const taken = slot === slots - 1 ? lines.slice(slot) : lines.slice(slot, slot + 1)

    return taken.length === 0 ? '' : `${taken.join('\n')}\n`
  })

const rewrite = (records: Array<Uint8Array>, index: number, line: string) => {
  const found = textOf(records[index]!)

  if (found !== undefined) {
    records[index] = textRecord(found.id, line)
  }
}

/**
 * The script's records with its changed text written in. A translated body is wrapped to the
 * message window and spread over the message's own records, so the script keeps its length.
 */
export const writeScriptText = (records: ReadonlyArray<Uint8Array>, data: RpgData) => {
  const written = [...records]

  for (const message of messagesIn(data)) {
    const body = stringOf(message['body'])
    const slots = indicesOf(message['records'])
    const speaker = stringOf(message['speaker'])
    const speakerRecord = getAt(message, '/speakerRecord')

    if (Predicate.isNumber(speakerRecord) && speaker !== stringOf(message['speakerSource'])) {
      rewrite(written, speakerRecord, `【${speaker}】\n`)
    }

    if (body === stringOf(message['source']) || slots.length === 0) {
      continue
    }

    if (message['choice'] === true) {
      rewrite(written, slots[0]!, `${body.replace(/\s*\n\s*/g, ' ').trim()}\n`)
      continue
    }

    const lines = wrapMessage(body, tinkerBellWindow, speaker !== '', 'tinkerbell')

    for (const [slot, line] of spread(lines, slots.length).entries()) {
      rewrite(written, slots[slot]!, line)
    }
  }

  return written
}
