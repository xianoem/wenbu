import * as NodeServices from '@effect/platform-node/NodeServices'
import { expect, layer } from '@effect/vitest'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { defaultTranslationSettings } from '#contract/GameTranslation'
import { DiskSpace } from '../platform/DiskSpace'
import { GameData } from '../rpgmaker/GameData'
import { getAt, type RpgData } from '../rpgmaker/RpgData'
import { prepareEntries } from '../rpgmaker/TextEntries'
import { WolfTools } from './WolfTools'

const Json = Schema.fromJsonString(Schema.Unknown)

const message = (index: number, text: string) => ({
  code: 101,
  codeStr: 'Message',
  stringArgs: [text],
  index,
})

/** Sixty messages, so Wenbu can measure the window: twelve and fourteen ems wide, three lines. */
const mapDump = {
  events: [
    {
      id: 0,
      name: '',
      pages: [
        {
          id: 0,
          list: [
            message(0, '@10\n冬子：\n　　はい、お願いします。\n'),
            ...Array.from({ length: 59 }, (_, index) =>
              message(index + 1, `@1\n冬子：\n　　${'あ'.repeat(12)}\n　　${'い'.repeat(14)}`),
            ),
          ],
        },
      ],
    },
  ],
}

/**
 * Stands in for UberWolf, which skips an archive whose folder exists, and WolfTL, which reads the
 * maps it finds. The patched map file holds the JSON it was patched with.
 */
const FakeTools = Layer.effect(
  WolfTools,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const write = (target: string, text: string) =>
      fs
        .makeDirectory(path.dirname(target), { recursive: true })
        .pipe(Effect.andThen(fs.writeFileString(target, text)), Effect.orDie)

    const encode = (value: RpgData) => Effect.orDie(Schema.encodeEffect(Json)(value))

    return {
      unpack: Effect.fnUntraced(function* (program: string) {
        const data = path.join(path.dirname(program), 'Data')

        if (yield* fs.exists(data).pipe(Effect.orDie)) {
          return
        }

        yield* write(path.join(data, 'BasicData', 'Game.dat'), 'GAME')
        yield* write(path.join(data, 'MapData', 'Map001.mps'), 'MAP')
        yield* write(path.join(data, 'Picture', 'face.png'), 'PNG')
      }),
      dump: Effect.fnUntraced(function* (dataFolder: string, output: string) {
        const maps = yield* fs
          .readDirectory(path.join(dataFolder, 'MapData'))
          .pipe(Effect.orElseSucceed(() => []))

        for (const map of maps) {
          const file = map.replace('.mps', '.json')

          yield* write(path.join(output, 'dump', 'mps', file), yield* encode(mapDump))
        }

        yield* write(path.join(output, 'dump', 'db', 'DataBase.json'), '{"types":[]}')
      }),
      patch: Effect.fnUntraced(function* (_dataFolder: string, output: string) {
        const patched = yield* fs
          .readFileString(path.join(output, 'dump', 'mps', 'Map001.json'))
          .pipe(Effect.orDie)

        yield* write(path.join(output, 'patched', 'data', 'MapData', 'Map001.mps'), patched)
      }),
    }
  }),
)

const TestLayer = GameData.base.pipe(
  Layer.provide(FakeTools),
  Layer.provideMerge(DiskSpace.fixed(100 * 1024 ** 3)),
  Layer.provideMerge(NodeServices.layer),
)

const makeWolfGame = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: 'wenbu-wolf-' })

  yield* fs.writeFileString(path.join(folder, 'Game.exe'), 'MZ')
  yield* fs.writeFileString(path.join(folder, 'Data.wolf'), 'WOLF')

  return { folderPath: folder, engine: 'wolf-rpg' as const }
})

layer(TestLayer)('WOLF RPG game data', (it) => {
  it.effect('reads the text without changing what the game runs', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const gameData = yield* GameData
      const game = yield* makeWolfGame

      const first = (yield* gameData.originalLocations(game)).slice(0, 2)

      expect(first.map((found) => [found.context, found.value])).toEqual([
        ['mps/Map001.json -> events[0] pages[0] -> Speaker Name', '冬子'],
        [
          'mps/Map001.json -> events[0] pages[0] -> Show Text, said by 冬子',
          'はい、お願いします。',
        ],
      ])

      expect((yield* fs.readDirectory(game.folderPath)).toSorted()).toEqual([
        'Data.wenbu-original',
        'Data.wolf',
        'Game.exe',
      ])

      expect(yield* gameData.hasOriginals(game)).toBe(false)
    }).pipe(Effect.scoped),
  )

  it.effect('writes wrapped translations into loose files, then puts the archive back', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const gameData = yield* GameData
      const game = yield* makeWolfGame

      expect(yield* gameData.saveOriginals(game)).toBe('unpacked')
      expect(yield* fs.exists(path.join(game.folderPath, 'Data.wolf.wenbu-backup'))).toBe(true)
      expect(yield* fs.exists(path.join(game.folderPath, 'Data.wolf'))).toBe(false)

      const prepared = prepareEntries(
        yield* gameData.originalLocations(game),
        defaultTranslationSettings,
      )

      const translations: Record<string, string> = {
        冬子: 'Fuyuko',
        'はい、お願いします。': 'Yes, please take care of the luggage for me.',
      }

      const entries = prepared.entries.map((entry) => ({
        ...entry,
        dst: translations[entry.src] ?? '',
      }))

      const result = yield* gameData.writeTranslations(game, entries, defaultTranslationSettings)

      expect(result.written).toBe(61)

      const patched = yield* fs.readFileString(
        path.join(game.folderPath, 'Data', 'MapData', 'Map001.mps'),
      )

      // SAFETY: the fake patch writes the JSON Wenbu gave it.
      const map = (yield* Schema.decodeUnknownEffect(Json)(patched)) as RpgData

      expect(getAt(map, '/events/0/pages/0/list/0/stringArgs/0')).toBe(
        '@10\nFuyuko:\n　　Yes, please take care of the\n　　luggage for me.\n',
      )

      expect(getAt(map, '/events/0/pages/0/list/0/wenbu')).toBeUndefined()

      expect(yield* gameData.patchFiles(game, ['mps/Map001.json'])).toEqual([
        path.join(game.folderPath, 'Data', 'MapData', 'Map001.mps'),
      ])

      yield* gameData.restoreOriginals(game)
      yield* gameData.discardOriginals(game)

      expect((yield* fs.readDirectory(game.folderPath)).toSorted()).toEqual([
        'Data.wolf',
        'Game.exe',
      ])
    }).pipe(Effect.scoped),
  )

  it.effect('unpacks again after an unpack that was stopped halfway', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const gameData = yield* GameData
      const game = yield* makeWolfGame
      const original = path.join(game.folderPath, 'Data.wenbu-original')

      yield* fs.makeDirectory(path.join(game.folderPath, 'Data', 'BasicData'), { recursive: true })
      yield* fs.makeDirectory(original)
      yield* fs.writeFileString(path.join(original, 'unpacked.json'), '["Data"]')

      expect(yield* gameData.originalLocations(game)).toHaveLength(120)
      expect(yield* fs.exists(path.join(original, 'MapData', 'Map001.mps'))).toBe(true)
    }).pipe(Effect.scoped),
  )

  it.effect('refuses a game folder without maps instead of reading half of it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const gameData = yield* GameData
      const game = yield* makeWolfGame

      yield* fs.makeDirectory(path.join(game.folderPath, 'Data', 'BasicData'), { recursive: true })

      const error = yield* Effect.flip(gameData.originalLocations(game))

      expect(error.message).toBe("The game's data could not be found.")
    }).pipe(Effect.scoped),
  )

  const forgetMaps = Effect.fnUntraced(function* (folderPath: string) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const original = path.join(folderPath, 'Data.wenbu-original')

    yield* fs.remove(path.join(original, 'MapData'), { recursive: true })
    yield* fs.remove(path.join(original, 'dump', 'mps'), { recursive: true })
  })

  it.effect('adds the maps an earlier version left out of a translated game', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const gameData = yield* GameData
      const game = yield* makeWolfGame
      const original = path.join(game.folderPath, 'Data.wenbu-original')

      yield* gameData.saveOriginals(game)
      yield* forgetMaps(game.folderPath)
      yield* fs.writeFileString(path.join(game.folderPath, 'Data', 'BasicData', 'Game.dat'), 'EN')

      expect(yield* gameData.originalLocations(game)).toHaveLength(120)
      expect(yield* fs.readFileString(path.join(original, 'MapData', 'Map001.mps'))).toBe('MAP')
      expect(yield* fs.readFileString(path.join(original, 'BasicData', 'Game.dat'))).toBe('GAME')
    }).pipe(Effect.scoped),
  )

  it.effect('adds the maps an earlier version left out of a game not translated yet', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const gameData = yield* GameData
      const game = yield* makeWolfGame

      yield* gameData.originalLocations(game)
      yield* forgetMaps(game.folderPath)

      expect(yield* gameData.originalLocations(game)).toHaveLength(120)

      expect((yield* fs.readDirectory(game.folderPath)).toSorted()).toEqual([
        'Data.wenbu-original',
        'Data.wolf',
        'Game.exe',
      ])
    }).pipe(Effect.scoped),
  )

  it.effect('keeps the archive of an update installed over a translated game', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const gameData = yield* GameData
      const game = yield* makeWolfGame
      const archive = path.join(game.folderPath, 'Data.wolf')

      yield* gameData.saveOriginals(game)
      yield* gameData.restoreOriginals(game)
      yield* gameData.restoreArchives(game)

      expect(yield* fs.readFileString(archive)).toBe('WOLF')

      expect((yield* fs.readDirectory(game.folderPath)).toSorted()).toEqual([
        'Data.wenbu-original',
        'Data.wolf',
        'Game.exe',
      ])

      yield* fs.writeFileString(archive, 'WOLF 1.1')
      yield* gameData.discardOriginals(game)

      expect(yield* fs.readFileString(archive)).toBe('WOLF 1.1')
      expect(yield* gameData.saveOriginals(game)).toBe('unpacked')
      expect(yield* fs.readFileString(`${archive}.wenbu-backup`)).toBe('WOLF 1.1')
    }).pipe(Effect.scoped),
  )
})
