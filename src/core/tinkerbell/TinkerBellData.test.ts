import * as NodeServices from '@effect/platform-node/NodeServices'
import { expect, layer } from '@effect/vitest'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { defaultTranslationSettings } from '#contract/GameTranslation'
import { DiskSpace } from '../platform/DiskSpace'
import { GameData } from '../rpgmaker/GameData'
import { prepareEntries } from '../rpgmaker/TextEntries'
import { flagTable, makeTinkerBellGame } from './TestTinkerBellGame'
import { readTinkerBellArchive } from './TinkerBellArchive'
import { readScript, textOf } from './TinkerBellScript'

const TestLayer = GameData.layer.pipe(
  Layer.provideMerge(DiskSpace.fixed(100 * 1024 ** 3)),
  Layer.provideMerge(NodeServices.layer),
)

const translations: Record<string, string> = {
  弥生: 'Yayoi',
  '「のどかも、いつまでもスマホいじってないで早くご飯食べちゃって」':
    '"Nodoka, put the phone down and eat."',
  メッセージを送る: 'Send a message',
}

const makeGame = Effect.map(makeTinkerBellGame, (folder) => ({
  folderPath: folder,
  engine: 'tinkerbell' as const,
}))

layer(TestLayer)('TinkerBell game data', (it) => {
  it.effect('reads messages, speakers and choices without changing the game', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const gameData = yield* GameData
      const game = yield* makeGame

      const found = yield* gameData.originalLocations(game)

      expect(found.map((location) => location.value)).toEqual([
        '弥生',
        '「のどかも、いつまでもスマホいじってないで早くご飯食べちゃって」',
        '食事を終えた夫が席を立つ。',
        'メッセージを送る',
      ])

      expect(yield* gameData.hasOriginals(game)).toBe(false)
      expect(yield* fs.readDirectory(game.folderPath)).toHaveLength(3)
    }).pipe(Effect.scoped),
  )

  it.effect('writes translations into the archive and puts the original back', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const gameData = yield* GameData
      const game = yield* makeGame
      const archive = path.join(game.folderPath, 'Arc04.dat')
      const original = yield* fs.readFile(archive)

      expect(yield* gameData.saveOriginals(game)).toBe('saved')
      expect(yield* gameData.saveOriginals(game)).toBe('kept')

      const prepared = prepareEntries(
        yield* gameData.originalLocations(game),
        defaultTranslationSettings,
      )

      const entries = prepared.entries.map((entry) => ({
        ...entry,
        dst: translations[entry.src] ?? '',
      }))

      const result = yield* gameData.writeTranslations(game, entries, defaultTranslationSettings)

      expect(result.written).toBe(3)

      const entriesOf = Effect.gen(function* () {
        const index = yield* fs.readFile(path.join(game.folderPath, 'Arc01.dat'))

        return readTinkerBellArchive(index, yield* fs.readFile(archive))
      })

      const [script, table] = yield* entriesOf

      expect(readScript(script!.contents()).map((record) => textOf(record)?.text)).toEqual([
        '【Yayoi】\n',
        undefined,
        '"Nodoka, put the phone down and eat."\n',
        '',
        undefined,
        '　食事を終えた夫が席を立つ。\n',
        undefined,
        undefined,
        'Send a message\n',
        undefined,
      ])

      expect(table!.contents()).toEqual(flagTable)

      const hashes = yield* gameData.dataHashes(game)

      expect([...hashes.keys()]).toEqual(['Arc01.dat', 'Arc04.dat'])

      expect(hashes.get('Arc04.dat')).not.toBe(
        (yield* gameData.originalHashes(game)).get('Arc04.dat'),
      )

      // The translated archive is what Wenbu reads as the game's current text.
      expect((yield* gameData.locations(game))[0]?.value).toBe('Yayoi')

      expect(yield* gameData.restoreOriginals(game)).toBe(true)
      yield* gameData.discardOriginals(game)

      expect(yield* fs.readFile(archive)).toEqual(original)

      expect((yield* fs.readDirectory(game.folderPath)).toSorted()).toEqual([
        'Arc01.dat',
        'Arc04.dat',
        'パートの奥さん.exe',
      ])
    }).pipe(Effect.scoped),
  )
})
