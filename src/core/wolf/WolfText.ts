import { Predicate } from 'effect'
import type { GlossaryEntryKind } from '#contract/GameGlossary'
import type { CoverageKey } from '#contract/GameTranslation'
import type { MessageWindow } from '#contract/Library'
import { messageWindowOf, speakerMark, wrapMessage } from '#contract/TextFit'
import { assetNameOf, type ProtectedText } from '../rpgmaker/ProtectedText'
import {
  isDataArray,
  isDataObject,
  pointerOf,
  type RpgData,
  type RpgDataObject,
} from '../rpgmaker/RpgData'
import type { TextLocation } from '../rpgmaker/TextLocations'
import { composeMessage, parseMessage, type WolfMessage } from './WolfMessage'

const message = 101
const choices = 102

const setString = 122

const picture = 150

const setDatabase = 250

const jumpToLabel = 213

const callEvent = 210

const callEventByName = 300

/** Commands that hand texts to a common event, after the event's name. */
const callCodes = new Set([callEvent, callEventByName])

/** Where a message keeps its parts while Wenbu works on it; never written to the game. */
const partsKey = 'wenbu'

/** Marks a database value whose lines ended with `\r\n` in the game. */
const crlfKey = 'wenbuCrlf'

/** The database types players read, by their default WOLF names. */
const databaseTypes: ReadonlyArray<readonly [string, CoverageKey]> = [
  ['技能', 'skills'],
  ['アイテム', 'items'],
  ['武器', 'weapons'],
  ['防具', 'armors'],
  ['状態設定', 'states'],
  ['敵ｷｬﾗ個体ﾃﾞｰﾀ', 'enemies'],
  ['敵キャラ個体データ', 'enemies'],
  ['戦闘コマンド', 'systemTerms'],
  ['属性名の設定', 'systemTerms'],
  ['装備タイプ', 'systemTerms'],
  ['用語設定', 'systemTerms'],
]

/** The game's own working values, which hold notes and settings instead of text players read. */
const systemType = /^(?:×|基本(?:ｼｽﾃﾑ|システム))/

/** The database players' text is in, and the one that changes as they play. */
const databaseFiles = new Set(['db/DataBase.json', 'db/CDataBase.json'])

/** Compares a text, so the text must not change. */
const compareString = 112

const labelCodes = new Set([212, jumpToLabel])

const entriesOf = (value: RpgData | undefined) =>
  isDataArray(value) ? value.map((item, index) => [index, item] as const) : []

const stringArgsOf = (command: RpgData | undefined) => {
  const args = isDataObject(command) ? command['stringArgs'] : undefined

  return isDataArray(args) ? args : []
}

const codeOf = (command: RpgData | undefined) =>
  isDataObject(command) && Predicate.isNumber(command['code']) ? command['code'] : undefined

const isPath = (text: string) => /[\\/]/.test(text) && /\.[A-Za-z0-9]{2,4}$/.test(text)

const isAsset = (text: string) =>
  /\.(?:png|jpe?g|bmp|gif|webp|mp4|avi|ogg|mp3|wav|mid|txt|csv|dat)$/i.test(text)

const hasCjk = (text: string) => /[぀-ヿ㐀-鿿]/.test(text)

/** Events also build file names out of strings, like `Picture/顔_` before a number. */
const isShownText = (text: RpgData | undefined) =>
  Predicate.isString(text) &&
  hasCjk(text) &&
  !isPath(text) &&
  !isAsset(text) &&
  !/^[A-Za-z_]+\//.test(text)

/** A picture command shows a file, a text or a window; bits 4 to 7 of its first number say which. */
const isTextPicture = (command: RpgDataObject) => {
  const args = command['intArgs']
  const options = isDataArray(args) ? args[0] : undefined

  return Predicate.isNumber(options) && (options & 0xf) === 0 && ((options >> 4) & 0xf) === 2
}

/** Says which text on screen a command holds besides messages and choices. */
const shownTextOf = (command: RpgDataObject) => {
  const code = codeOf(command)

  if (code === picture) {
    return isTextPicture(command) ? 'Text Picture' : undefined
  }

  if (code === setString) {
    return 'Set String'
  }

  return code === setDatabase ? 'Set Database Text' : undefined
}

interface CommandList {
  readonly list: RpgData | undefined
  readonly base: ReadonlyArray<string | number>
  readonly context: string
  readonly place: CoverageKey
}

const commandLists = (file: string, data: RpgData): ReadonlyArray<CommandList> => {
  if (!isDataObject(data)) {
    return []
  }

  if (isDataArray(data['commands'])) {
    return [{ list: data['commands'], base: ['commands'], context: file, place: 'commonEvents' }]
  }

  return entriesOf(data['events']).flatMap(([eventIndex, event]) =>
    entriesOf(isDataObject(event) ? event['pages'] : undefined).map(([pageIndex, page]) => ({
      list: isDataObject(page) ? page['list'] : undefined,
      base: ['events', eventIndex, 'pages', pageIndex, 'list'],
      context: `${file} -> events[${eventIndex}] pages[${pageIndex}]`,
      place: 'mapEvents' as const,
    })),
  )
}

const listContext = (lists: CommandList, index: number) =>
  lists.base[0] === 'commands' ? `${lists.context} -> commands[${index}]` : lists.context

const isTypedDatabase = (data: RpgData) => isDataObject(data) && isDataArray(data['types'])

const fieldsOf = (data: RpgData) =>
  entriesOf(isDataObject(data) ? data['types'] : undefined).flatMap(([typeIndex, type]) =>
    entriesOf(isDataObject(type) ? type['data'] : undefined).flatMap(([recordIndex, record]) =>
      entriesOf(isDataObject(record) ? record['data'] : undefined).map(([fieldIndex, field]) => ({
        type,
        record,
        field,
        pointer: ['types', typeIndex, 'data', recordIndex, 'data', fieldIndex, 'value'] as const,
      })),
    ),
  )

const typeName = (type: RpgData) =>
  isDataObject(type) && Predicate.isString(type['name'])
    ? type['name'].replace(/^[\s　┣┗┃\-ー]+/, '')
    : ''

const coverageOf = (type: RpgData) =>
  databaseTypes.find(([name]) => typeName(type).startsWith(name))?.[1]

/** Which text of a command is a message: its own, or one it hands to an event with a face code. */
const messageSlotOf = (command: RpgData) => {
  const code = codeOf(command)

  if (code === message) {
    return 0
  }

  return code !== undefined && callCodes.has(code)
    ? stringArgsOf(command).findIndex(
        (text, slot) => slot > 0 && Predicate.isString(text) && /^@\d+\r?\n/.test(text),
      )
    : -1
}

/** Adds a message's parts beside its text, and evens out database line endings. */
export const decodeWolfData = (data: RpgData): RpgData => {
  for (const lists of commandLists('', data)) {
    for (const [, command] of entriesOf(lists.list)) {
      const slot = messageSlotOf(command)
      const text = stringArgsOf(command)[slot]

      if (!Predicate.isString(text) || !isDataObject(command)) {
        continue
      }

      const crlf = text.includes('\r\n')
      const parts = parseMessage(crlf ? text.replaceAll('\r\n', '\n') : text)

      if (parts !== undefined) {
        command[partsKey] = { ...parts, source: parts.body, slot, crlf }
      }
    }
  }

  if (isTypedDatabase(data)) {
    for (const { field } of fieldsOf(data)) {
      if (isDataObject(field) && Predicate.isString(field['value'])) {
        if (field['value'].includes('\r\n')) {
          field['value'] = field['value'].replaceAll('\r\n', '\n')
          field[crlfKey] = true
        }
      }
    }
  }

  return data
}

const partsOf = (command: RpgDataObject) => {
  const parts = command[partsKey]

  if (!isDataObject(parts)) {
    return undefined
  }

  const text = (key: string) => (Predicate.isString(parts[key]) ? parts[key] : '')

  return {
    message: {
      head: text('head'),
      before: text('before'),
      speaker: text('speaker'),
      after: text('after'),
      indent: text('indent'),
      body: text('body'),
      tail: text('tail'),
    } satisfies WolfMessage,
    source: text('source'),
    slot: Predicate.isNumber(parts['slot']) ? parts['slot'] : 0,
    crlf: parts['crlf'] === true,
  }
}

const composed = (command: RpgDataObject, window: MessageWindow | undefined) => {
  const parts = partsOf(command)

  if (parts === undefined) {
    return undefined
  }

  const { message: found, source, slot, crlf } = parts

  const lines =
    found.body === source || window === undefined
      ? undefined
      : wrapMessage(found.body, window, found.speaker !== '')

  const text = composeMessage(found, lines)

  return { slot, text: crlf ? text.replaceAll('\n', '\r\n') : text }
}

/** Writes message parts back into their text, wrapping translated bodies to `window`. */
export const encodeWolfData = (data: RpgData, window?: MessageWindow): RpgData => {
  const copy = structuredClone(data)

  for (const lists of commandLists('', copy)) {
    for (const [, command] of entriesOf(lists.list)) {
      if (!isDataObject(command)) {
        continue
      }

      const written = composed(command, window)
      const args = stringArgsOf(command)

      if (written !== undefined && written.slot < args.length) {
        args[written.slot] = written.text
      }

      delete command[partsKey]
    }
  }

  if (isTypedDatabase(copy)) {
    for (const { field } of fieldsOf(copy)) {
      if (isDataObject(field) && field[crlfKey] === true) {
        if (Predicate.isString(field['value'])) {
          field['value'] = field['value'].replaceAll('\n', '\r\n')
        }

        delete field[crlfKey]
      }
    }
  }

  return copy
}

const location = (
  file: string,
  segments: ReadonlyArray<string | number>,
  context: string,
  value: RpgData | undefined,
  coverage: ReadonlyArray<CoverageKey>,
  dialogue = false,
): TextLocation => ({
  file,
  pointer: pointerOf(...segments),
  context,
  value,
  coverage,
  ...(dialogue ? { dialogue } : {}),
})

const messageLocations = (
  file: string,
  command: RpgDataObject,
  at: ReadonlyArray<string | number>,
  context: string,
  place: CoverageKey,
) => {
  const parts = partsOf(command)

  if (parts === undefined) {
    // A message Wenbu could not split is offered whole, and its place keeps it out of wrapping.
    return [
      location(
        file,
        [...at, 'stringArgs', 0],
        `${context} -> Message`,
        stringArgsOf(command)[0],
        ['messages', place],
        true,
      ),
    ]
  }

  const { speaker, body } = parts.message
  const said = speaker === '' ? '' : `${speakerMark}${speaker}`

  return [
    ...(speaker === ''
      ? []
      : [
          location(file, [...at, partsKey, 'speaker'], `${context} -> Speaker Name`, speaker, [
            'speakerNames',
            place,
          ]),
        ]),
    location(
      file,
      [...at, partsKey, 'body'],
      `${context} -> Show Text${said}`,
      body,
      ['messages', place],
      true,
    ),
  ]
}

const callLocations = (
  file: string,
  command: RpgDataObject,
  at: ReadonlyArray<string | number>,
  context: string,
  place: CoverageKey,
) => {
  const messageSlot = partsOf(command)?.slot

  return stringArgsOf(command).flatMap((text, slot) => {
    if (slot === messageSlot) {
      return messageLocations(file, command, at, context, place)
    }

    return slot === 0 || !isShownText(text)
      ? []
      : [
          location(file, [...at, 'stringArgs', slot], `${context} -> Event Text[${slot}]`, text, [
            'systemTerms',
            place,
          ]),
        ]
  })
}

const eventLocations = (file: string, data: RpgData) =>
  commandLists(file, data).flatMap((lists) =>
    entriesOf(lists.list).flatMap(([index, command]) => {
      const at = [...lists.base, index]
      const context = listContext(lists, index)

      if (!isDataObject(command)) {
        return []
      }

      if (codeOf(command) === message) {
        return messageLocations(file, command, at, context, lists.place)
      }

      if (codeOf(command) === choices) {
        return stringArgsOf(command).map((choice, slot) =>
          location(
            file,
            [...at, 'stringArgs', slot],
            `${context} -> Show Choices[${slot}]`,
            choice,
            ['choices', lists.place],
            true,
          ),
        )
      }

      if (callCodes.has(codeOf(command) ?? 0)) {
        return callLocations(file, command, at, context, lists.place)
      }

      const kind = shownTextOf(command)
      const [text] = stringArgsOf(command)

      return kind === undefined || !isShownText(text)
        ? []
        : [
            location(file, [...at, 'stringArgs', 0], `${context} -> ${kind}`, text, [
              'systemTerms',
              lists.place,
            ]),
          ]
    }),
  )

const fieldName = (field: RpgData) =>
  isDataObject(field) && Predicate.isString(field['name']) ? field['name'] : ''

const recordName = (record: RpgData) =>
  isDataObject(record) && Predicate.isString(record['name']) ? record['name'] : ''

const databaseLocations = (file: string, data: RpgData) =>
  fieldsOf(data).flatMap(({ type, record, field, pointer }) => {
    const known = file === 'db/DataBase.json' ? coverageOf(type) : undefined
    const value = isDataObject(field) ? field['value'] : undefined

    if (!Predicate.isString(value) || isPath(value)) {
      return []
    }

    // Games add types of their own, whose other values can be settings.
    if (known === undefined && (!isShownText(value) || systemType.test(typeName(type)))) {
      return []
    }

    const coverage = known ?? 'systemTerms'

    const context = `${file} -> ${typeName(type)}[${pointer[3]}] ${recordName(record)}.${fieldName(field)}`

    return [location(file, pointer, context, value, [coverage])]
  })

/** The text of one WolfTL dump file that players can read. */
export const wolfTextLocations = (file: string, data: RpgData): ReadonlyArray<TextLocation> => {
  if (databaseFiles.has(file)) {
    return databaseLocations(file, data)
  }

  return /^(?:mps|common)\//.test(file) ? eventLocations(file, data) : []
}

const commonEventName = (file: string) => /^common\/\d+_(.+)\.json$/.exec(file)?.[1]

/** Names that events look things up by, and the files the game draws or plays. */
export const wolfProtectedText = (
  files: ReadonlyArray<readonly [string, RpgData]>,
): ProtectedText => {
  const codeNames = new Set<string>()
  const labels = new Set<string>()
  const eventNames = new Set<string>()
  const assetNames = new Set<string>()
  const handedTexts = new Set<string>()
  const databaseNames = new Set<string>()
  let jumpsByValue = false
  let callsByValue = false

  for (const [file, data] of files) {
    const eventName = commonEventName(file)

    if (eventName !== undefined && hasCjk(eventName)) {
      eventNames.add(eventName)
    }

    for (const { type, record, field } of isTypedDatabase(data) ? fieldsOf(data) : []) {
      for (const name of [typeName(type), recordName(record), fieldName(field)]) {
        databaseNames.add(name.trim())
      }
    }

    for (const lists of commandLists(file, data)) {
      for (const [, command] of entriesOf(lists.list)) {
        const code = codeOf(command)

        for (const [slot, arg] of stringArgsOf(command).entries()) {
          if (!Predicate.isString(arg)) {
            continue
          }

          if (isPath(arg)) {
            assetNames.add(assetNameOf(arg))
            continue
          }

          if (code === jumpToLabel && arg.startsWith('\\')) {
            jumpsByValue = true
          }

          if (code === callEventByName && slot === 0) {
            callsByValue ||= arg.startsWith('\\')

            if (hasCjk(arg)) {
              eventNames.add(arg.trim())
            }

            continue
          }

          if (code === undefined || !hasCjk(arg)) {
            continue
          }

          if (labelCodes.has(code)) {
            labels.add(arg.trim())
          }

          if (callCodes.has(code) && slot > 0) {
            handedTexts.add(arg.trim())
          }

          // A database command names its type, record and field; only a record's name is also a value.
          if (code === compareString || (code === setDatabase && slot === 2)) {
            codeNames.add(arg.trim())
          }
        }
      }
    }
  }

  // An event handed a database name probably looks it up; any other text it is handed is shown.
  const lookedUp = [...handedTexts].filter((text) => databaseNames.has(text))

  // A label or event is only looked up by a value when a command reads its name from one.
  return {
    codeNames: new Set([
      ...codeNames,
      ...lookedUp,
      ...(jumpsByValue ? labels : []),
      ...(callsByValue ? eventNames : []),
    ]),
    assetNames,
  }
}

/** Measures a game's message window from the bodies of its original messages. */
export const wolfWindowOf = (locations: ReadonlyArray<TextLocation>) =>
  messageWindowOf(
    locations.flatMap((found) =>
      found.context.includes(' -> Show Text') && Predicate.isString(found.value)
        ? [{ body: found.value, named: found.context.includes(speakerMark) }]
        : [],
    ),
    'wolf-rpg',
  )

/** WolfTL dump files that hold the game's dialogue or its database names. */
export const isWolfTextFile = (file: string) =>
  /^(?:mps|common)\/.+\.json$/.test(file) || databaseFiles.has(file)

/** Who says each message, by the place of its body, read from the speaker line above it. */
export const wolfSpeakers = (file: string, data: RpgData) =>
  wolfTextLocations(file, data).flatMap((found) => {
    const at = found.context.indexOf(speakerMark)

    return at === -1
      ? []
      : [[found.pointer, { name: found.context.slice(at + speakerMark.length) }] as const]
  })

const nameKinds: Partial<Record<CoverageKey, GlossaryEntryKind>> = {
  items: 'item',
  weapons: 'item',
  armors: 'item',
  skills: 'skill',
  enemies: 'other',
  states: 'other',
}

/** The names of the database's items, skills, enemies and states. */
export const wolfDatabaseNames = (file: string, data: RpgData) => {
  if (file !== 'db/DataBase.json' || !isDataObject(data)) {
    return []
  }

  return entriesOf(data['types']).flatMap(([, type]) => {
    const coverage = coverageOf(type)
    const kind = coverage === undefined ? undefined : nameKinds[coverage]

    if (kind === undefined || !isDataObject(type)) {
      return []
    }

    return entriesOf(type['data']).flatMap(([, record]) => {
      const name = recordName(record).trim()

      return name === '' ? [] : [{ kind, name }]
    })
  })
}
