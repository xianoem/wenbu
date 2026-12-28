import { speakerMark } from '#contract/TextFit'

const recordNouns: Record<string, string> = {
  Actors: 'character',
  Armors: 'armor',
  Classes: 'class',
  Enemies: 'enemy',
  Items: 'item',
  MapInfos: 'place',
  Skills: 'skill',
  States: 'status',
  Weapons: 'weapon',
}

const commandTags: Record<string, string> = {
  'Show Choices': 'choice',
  'Speaker Name': 'name',
  'Change Name': 'name',
  'Change Nickname': 'name',
  'Change Profile': 'profile',
  'Text Picture': 'text on screen',
  'Set String': 'text on screen',
  'Set Database Text': 'text on screen',
  'Event Text': 'text on screen',
}

const systemTags: Record<string, string> = {
  gameTitle: 'game title',
  game_title: 'game title',
  currencyUnit: 'currency',
  currency_unit: 'currency',
}

const systemTag = (place: string) =>
  systemTags[place] ?? (place.startsWith('terms.messages.') ? 'system message' : 'menu term')

const oneField = (text: string) => text.replace(/[|\r\n]+/g, ' ').trim()

/** Says in a word or two who speaks a line or what it is; empty for plain dialogue. */
export const lineTag = (context: string) => {
  const said = context.indexOf(speakerMark)

  if (said !== -1) {
    return oneField(context.slice(said + speakerMark.length))
  }

  const parts = context.split(' -> ')
  const file = (parts[0] ?? '').replace(/\.\w+$/, '')
  const place = parts.at(-1) ?? ''

  if (file === 'System') {
    return systemTag(place)
  }

  if (/^display_?name$/i.test(place)) {
    return 'place name'
  }

  const noun = recordNouns[file]
  const field = /^\[\d+\]\.([a-z]+)\d*$/i.exec(place)?.[1]

  if (noun !== undefined && field !== undefined) {
    return `${noun} ${field}`
  }

  const wolfValue = /^(.+?)\[\d+\] .*?\.([^.[]*)(?:\[[^\]]*\])?$/s.exec(place)

  if (wolfValue !== null) {
    return oneField(`${wolfValue[1]} ${wolfValue[2]}`)
  }

  return commandTags[place.replace(/\[\d+\]$/, '')] ?? ''
}

const pipe = /[|｜]/

/**
 * Drops the tag a model repeated before its translation, as it was sent or translated too. Some
 * models answer a name with its original after the pipe, so the name before it is kept.
 */
export const withoutEchoedTag = (context: string, source: string, reply: string) => {
  const tag = lineTag(context)

  if (tag === '' || pipe.test(source)) {
    return reply.startsWith(`${tag}|`) ? reply.slice(tag.length + 1) : reply
  }

  const text = reply.replace(/^\s*\|/, '')
  const at = text.indexOf('|')
  const rest = text.slice(at + 1)

  if (at === -1) {
    return text
  }

  return rest.trim() === '' || rest.trim() === source.trim() ? text.slice(0, at) : rest
}
