import { describe, expect, it } from '@effect/vitest'
import { getAt, type RpgData, setAt } from '../rpgmaker/RpgData'
import {
  decodeWolfData,
  encodeWolfData,
  wolfProtectedText,
  wolfTextLocations,
  wolfWindowOf,
} from './WolfText'

const command = (
  code: number,
  stringArgs: ReadonlyArray<string>,
  index: number,
  intArgs: ReadonlyArray<number> = [0],
) => ({
  code,
  codeStr: 'Command',
  stringArgs: [...stringArgs],
  intArgs: [...intArgs],
  index,
})

const map = (...list: ReadonlyArray<ReturnType<typeof command>>) => ({
  events: [{ id: 0, name: '', pages: [{ id: 0, list: [...list] }] }],
})

const decoded = (value: RpgData) => decodeWolfData(structuredClone(value))

describe('wolfTextLocations', () => {
  it('offers a message’s speaker and body apart, and each choice', () => {
    const data = decoded(
      map(
        command(101, ['@10\n冬子：\n　　はい、お願いします。\n'], 0),
        command(102, ['はい', 'いいえ'], 1),
        command(300, ['冬子_会話'], 2),
      ),
    )

    const found = wolfTextLocations('mps/Map001.json', data).map((location) => ({
      pointer: location.pointer,
      value: location.value,
      context: location.context,
      coverage: location.coverage,
    }))

    expect(found).toEqual([
      {
        pointer: '/events/0/pages/0/list/0/wenbu/speaker',
        value: '冬子',
        context: 'mps/Map001.json -> events[0] pages[0] -> Speaker Name',
        coverage: ['speakerNames', 'mapEvents'],
      },
      {
        pointer: '/events/0/pages/0/list/0/wenbu/body',
        value: 'はい、お願いします。',
        context: 'mps/Map001.json -> events[0] pages[0] -> Show Text, said by 冬子',
        coverage: ['messages', 'mapEvents'],
      },
      {
        pointer: '/events/0/pages/0/list/1/stringArgs/0',
        value: 'はい',
        context: 'mps/Map001.json -> events[0] pages[0] -> Show Choices[0]',
        coverage: ['choices', 'mapEvents'],
      },
      {
        pointer: '/events/0/pages/0/list/1/stringArgs/1',
        value: 'いいえ',
        context: 'mps/Map001.json -> events[0] pages[0] -> Show Choices[1]',
        coverage: ['choices', 'mapEvents'],
      },
    ])
  })

  it('reads common events and the database fields players see', () => {
    const common = decoded({
      id: 3,
      name: '会話',
      description: '',
      commands: [command(101, ['@1\n　　扉が開いた。'], 0)],
    })

    const database = decoded({
      types: [
        {
          name: 'アイテム',
          description: '',
          fields: [],
          data: [
            {
              name: '薬草',
              data: [
                { name: 'アイテム名', value: '薬草' },
                { name: '説明文[2行まで可]', value: 'HPを回復する\r\n' },
                { name: '効果', value: 3 },
                { name: '画像', value: 'Picture/薬草.png' },
              ],
            },
          ],
        },
        { name: '敵行動AI', description: '', fields: [], data: [{ name: '', data: [] }] },
      ],
    })

    expect(
      wolfTextLocations('common/3_会話.json', common).map((location) => location.context),
    ).toEqual(['common/3_会話.json -> commands[0] -> Show Text'])

    expect(
      wolfTextLocations('db/DataBase.json', database).map((location) => [
        location.value,
        location.coverage,
      ]),
    ).toEqual([
      ['薬草', ['items']],
      ['HPを回復する\n', ['items']],
    ])
  })
})

describe('text outside messages', () => {
  const textOf = (file: string, data: RpgData) =>
    wolfTextLocations(file, decoded(data)).map((found) => [
      found.context.split(' -> ').at(-1),
      found.value,
    ])

  it('offers text pictures, strings and database text that events set', () => {
    const data = map(
      command(150, ['\\f[20]仲間'], 0, [4128]),
      command(150, ['Picture/扉.png'], 1, [4096]),
      command(150, ['<SQUARE>枠'], 2, [48]),
      command(122, ['駅の治安が悪化した。'], 3, [1600005, 0]),
      command(122, ['Picture/顔_'], 4, [1600005, 0]),
      command(122, ['debug'], 5, [1600005, 0]),
      command(250, ['何もしない', '一時DB', '', '項目文'], 6, [19, 0, 0]),
      command(250, ['', 'アイテム', '', 'アイテム名'], 7, [2, 0, 0]),
    )

    expect(textOf('mps/Map001.json', data)).toEqual([
      ['Text Picture', '\\f[20]仲間'],
      ['Set String', '駅の治安が悪化した。'],
      ['Set Database Text', '何もしない'],
    ])
  })

  it('offers text handed to a common event, but not the event’s name or a file', () => {
    const data = map(
      command(300, ['ミニウィンドウ表示', '誰が\\cself[9]を', '使用しますか？'], 0),
      command(300, ['画像表示', '14-r1(差分4まで).png'], 1),
      command(210, ['', '外すことができません'], 2),
    )

    expect(textOf('mps/Map001.json', data)).toEqual([
      ['Event Text[1]', '誰が\\cself[9]を'],
      ['Event Text[2]', '使用しますか？'],
      ['Event Text[1]', '外すことができません'],
    ])
  })

  it('splits a message handed to a common event', () => {
    const data = map(
      command(300, ['進入禁止', '@10\r\n遥香：\r\n　　こっちじゃない。\r\n　　北へ。'], 0),
    )

    expect(textOf('mps/Map001.json', data)).toEqual([
      ['Speaker Name', '遥香'],
      ['Show Text, said by 遥香', 'こっちじゃない。\n北へ。'],
    ])
  })

  it('reads types the game added and the changeable database, but not system values', () => {
    const type = (name: string, value: string | number) => ({
      name,
      fields: [],
      data: [{ name: '', data: [{ name: '文字列', value }] }],
    })

    const data = {
      types: [
        type('近況文章', '時間が止まった。'),
        type('近況文章', 'ON'),
        type('戦闘の背景', 'BattleField/草原.png'),
        type('基本ｼｽﾃﾑ用変数', 'この値は再セットされます'),
        type('×主人公一時DB', '一時'),
      ],
    }

    for (const file of ['db/DataBase.json', 'db/CDataBase.json']) {
      expect(textOf(file, data).map(([, value]) => value)).toEqual(['時間が止まった。'])
    }

    expect(textOf('db/SysDatabase.json', data)).toEqual([])
  })
})

describe('encodeWolfData', () => {
  it('writes untouched data back as it was read', () => {
    const original = map(command(101, ['@10\n冬子：\n　　はい。\n'], 0))

    expect(encodeWolfData(decoded(original))).toEqual(original)
  })

  it('wraps a translated body to the measured window under its speaker', () => {
    const data = decoded(map(command(101, ['@10\n冬子：\n　　はい、お願いします。\n'], 0)))

    setAt(data, '/events/0/pages/0/list/0/wenbu/speaker', 'Fuyuko')
    setAt(data, '/events/0/pages/0/list/0/wenbu/body', 'Yes, please take care of it for me.')

    const written = encodeWolfData(data, { width: 12, lines: 4 })

    expect(getAt(written, '/events/0/pages/0/list/0/stringArgs/0')).toBe(
      '@10\nFuyuko:\n　　Yes, please take care of\n　　it for me.\n',
    )

    expect(getAt(written, '/events/0/pages/0/list/0/wenbu')).toBeUndefined()
  })

  it('writes a message back into the common event call it came from', () => {
    const original = map(
      command(300, ['進入禁止', '@10\r\n遥香：\r\n　　こっちじゃない。\r\n　　北へ。'], 0),
    )

    const data = decoded(original)

    expect(encodeWolfData(data)).toEqual(original)

    setAt(data, '/events/0/pages/0/list/0/wenbu/speaker', 'Haruka')
    setAt(data, '/events/0/pages/0/list/0/wenbu/body', 'Not this way. Go north.')

    expect(
      getAt(encodeWolfData(data, { width: 8, lines: 4 }), '/events/0/pages/0/list/0/stringArgs'),
    ).toEqual(['進入禁止', '@10\r\nHaruka:\r\n　　Not this way. Go\r\n　　north.'])
  })

  it('puts the game’s own line endings back into database text', () => {
    const data = decoded({
      types: [
        {
          name: 'アイテム',
          fields: [],
          data: [{ name: '薬草', data: [{ name: '説明', value: 'HPを回復する\r\n効果小' }] }],
        },
      ],
    })

    setAt(data, '/types/0/data/0/data/0/value', 'Restores HP\nA little')

    expect(getAt(encodeWolfData(data), '/types/0/data/0/data/0/value')).toBe(
      'Restores HP\r\nA little',
    )
  })
})

describe('wolfProtectedText', () => {
  it('keeps names the events look things up by', () => {
    const protection = wolfProtectedText([
      ['common/12_冬子_会話.json', decoded({ id: 12, name: '冬子_会話', commands: [] })],
      [
        'mps/Map001.json',
        decoded(
          map(
            command(300, ['冬子_会話'], 0),
            command(112, ['薬草'], 1),
            command(150, ['Picture/扉.png'], 2),
            command(300, ['\\cself[5]'], 3),
          ),
        ),
      ],
    ])

    expect([...protection.codeNames].toSorted()).toEqual(['冬子_会話', '薬草'])
    expect([...protection.assetNames]).toEqual(['扉'])
  })

  it('protects a database name handed to an event, but not other text', () => {
    const protection = wolfProtectedText([
      [
        'mps/Map001.json',
        decoded(map(command(300, ['アイテム増減', '薬草', '使用しますか？'], 0))),
      ],
      [
        'db/DataBase.json',
        decoded({
          types: [
            { name: 'アイテム', data: [{ name: '薬草', data: [{ name: '説明', value: '' }] }] },
          ],
        }),
      ],
    ])

    expect(protection.codeNames.has('薬草')).toBe(true)
    expect(protection.codeNames.has('使用しますか？')).toBe(false)
  })

  it('protects a record a command names, but not the type and field beside it', () => {
    const protection = wolfProtectedText([
      [
        'mps/Map001.json',
        decoded(map(command(250, ['何もしない', 'アイテム', '薬草', 'アイテム名'], 0))),
      ],
    ])

    expect([...protection.codeNames]).toEqual(['薬草'])
  })

  it('protects labels and events only when a command reads their name from a value', () => {
    const labels = [command(212, ['セーブ'], 0), command(213, ['セーブ'], 1)]

    const namesOf = (...list: ReadonlyArray<ReturnType<typeof command>>) => [
      ...wolfProtectedText([['mps/Map001.json', decoded(map(...list))]]).codeNames,
    ]

    expect(namesOf(...labels, command(300, ['ロード'], 2))).toEqual([])
    expect(namesOf(...labels, command(213, ['\\cself[5]'], 2))).toEqual(['セーブ'])
  })
})

describe('wolfWindowOf', () => {
  it('measures the window from the messages', () => {
    const list = Array.from({ length: 60 }, (_, index) =>
      command(101, [`@1\n冬子：\n　　${'あ'.repeat(10)}\n　　${'い'.repeat(14)}`], index),
    )

    expect(wolfWindowOf(wolfTextLocations('mps/Map001.json', decoded(map(...list))))).toEqual({
      width: 14,
      lines: 3,
    })
  })
})
