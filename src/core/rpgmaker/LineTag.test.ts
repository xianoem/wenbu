import { describe, expect, it } from '@effect/vitest'
import { lineTag, withoutEchoedTag } from './LineTag'

describe('lineTag', () => {
  it('leaves plain dialogue without a tag', () => {
    expect(lineTag('Map021.json -> events[91] pages[0] -> Show Text')).toBe('')
    expect(lineTag('CommonEvents.json -> [660] -> Scroll Text')).toBe('')
    expect(lineTag('mps/町.json -> events[1] pages[0] -> Message')).toBe('')
  })

  it('names who says a message', () => {
    expect(lineTag('scripts/0022 -> message[185] -> Show Text, said by 久')).toBe('久')

    expect(lineTag('common/386_会話.json -> commands[2] -> Show Text, said by 千|秋\n')).toBe(
      '千 秋',
    )
  })

  it('says what a short text is', () => {
    expect(lineTag('Map001.json -> events[1] pages[0] -> Show Choices[2]')).toBe('choice')
    expect(lineTag('CommonEvents.json -> [739] -> Speaker Name')).toBe('name')
    expect(lineTag('Map001.json -> events[1] pages[0] -> Change Nickname')).toBe('name')
    expect(lineTag('Map001.json -> displayName')).toBe('place name')
    expect(lineTag('MapInfos.json -> [4].name')).toBe('place name')
    expect(lineTag('Items.json -> [1].name')).toBe('item name')
    expect(lineTag('Skills.rvdata2 -> [12].description')).toBe('skill description')
    expect(lineTag('Skills.json -> [12].message2')).toBe('skill message')
    expect(lineTag('System.json -> gameTitle')).toBe('game title')
    expect(lineTag('System.json -> terms.commands[3]')).toBe('menu term')
    expect(lineTag('System.json -> terms.messages.actorDamage')).toBe('system message')
  })

  it('keeps the type and field of a WOLF database value', () => {
    expect(lineTag('db/DataBase.json -> 技能[3] ファイア Lv.2.説明[2行まで]')).toBe('技能 説明')
  })
})

describe('withoutEchoedTag', () => {
  const said = 'common/1_会話.json -> commands[2] -> Show Text, said by エマ'
  const name = 'common/1_会話.json -> commands[2] -> Speaker Name'
  const plain = 'common/1_会話.json -> commands[2] -> Show Text'

  it('drops the tag as it was sent, translated or after an empty one', () => {
    expect(withoutEchoedTag(said, '行こう。', "エマ|Let's go.")).toBe("Let's go.")
    expect(withoutEchoedTag(said, '行こう。', "Emma|Let's go.")).toBe("Let's go.")
    expect(withoutEchoedTag(said, '行こう。', "|Emma|Let's go.")).toBe("Let's go.")
    expect(withoutEchoedTag(name, 'エマ', 'name|Emma')).toBe('Emma')
  })

  it('keeps a name answered together with its original', () => {
    expect(withoutEchoedTag(name, '正宗', 'Masamune|正宗')).toBe('Masamune')
    expect(withoutEchoedTag(name, '店員', 'Clerk|')).toBe('Clerk')
  })

  it('leaves a pipe that belongs to the text', () => {
    expect(withoutEchoedTag(plain, 'はい', 'Yes | sir')).toBe('Yes | sir')
    expect(withoutEchoedTag(said, '上|下', 'Up|Down')).toBe('Up|Down')
    expect(withoutEchoedTag(said, '上|下', 'エマ|Up|Down')).toBe('Up|Down')
  })
})
