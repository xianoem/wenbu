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
