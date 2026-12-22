import { Crypto, Effect, FileSystem, Path, type PlatformError, Semaphore } from 'effect'
import { Hex } from 'effect/encoding'
import type { TranslationSettings } from '#contract/GameTranslation'
import { DiskSpace } from '../platform/DiskSpace'
import { type ApplySkipReason, applyTranslations } from '../rpgmaker/ApplyTranslations'
import { GameDataError } from '../rpgmaker/GameDataError'
import { noProtectedText } from '../rpgmaker/ProtectedText'
import type { RpgData } from '../rpgmaker/RpgData'
import type { TextEntry } from '../rpgmaker/TextEntries'
import type { TextLocation } from '../rpgmaker/TextLocations'
import { readTinkerBellArchive, writeTinkerBellArchive } from './TinkerBellArchive'
import { readScript, writeScript } from './TinkerBellScript'
import { scriptText, tinkerBellTextLocations, writeScriptText } from './TinkerBellText'

export interface TinkerBellGame {
  readonly folderPath: string
}

/** The index and data archive that hold the game's scripts. */
export const indexFile = 'Arc01.dat'

export const scriptArchive = 'Arc04.dat'

const archiveFiles = [indexFile, scriptArchive] as const

const scriptType = 'a'

const newSuffix = '.wenbu-new'

const fileOf = (id: number) => `scripts/${String(id).padStart(4, '0')}`

const failWith = (message: string) => () => new GameDataError({ message })

/**
 * TinkerBell games read their scripts from `Arc04.dat`, listed by `Arc01.dat`. Translating one
 * keeps both in `Arc.wenbu-original` and writes them again with the translated scripts.
 */
export const makeTinkerBellData = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const crypto = yield* Crypto.Crypto
  const disk = yield* DiskSpace
  const lock = yield* Semaphore.make(1)

  const locked = <A, E, R>(effect: Effect.Effect<A, E, R>) => lock.withPermits(1)(effect)

  const exists = (target: string) => fs.exists(target).pipe(Effect.orElseSucceed(() => false))

  const fail = (message: string) => Effect.mapError(failWith(message))

  const failWrite =
    (target: string, message: string) =>
    <A, R>(effect: Effect.Effect<A, PlatformError.PlatformError, R>) =>
      effect.pipe(
        disk.refine(target),
        Effect.catchTag('PlatformError', () => Effect.fail(new GameDataError({ message }))),
      )

  const originalOf = (game: TinkerBellGame) => path.join(game.folderPath, 'Arc.wenbu-original')

  const hasOriginals = Effect.fn('TinkerBellData.hasOriginals')(function* (game: TinkerBellGame) {
    for (const file of archiveFiles) {
      if (!(yield* exists(path.join(originalOf(game), file)))) {
        return false
      }
    }

    return true
  })

  /** Where the game's untranslated archives are: the saved copy once there is one. */
  const sourceOf = Effect.fnUntraced(function* (game: TinkerBellGame) {
    return (yield* hasOriginals(game)) ? originalOf(game) : game.folderPath
  })

  const readArchive = Effect.fnUntraced(function* (folder: string) {
    const index = yield* fs
      .readFile(path.join(folder, indexFile))
      .pipe(fail(`${indexFile} could not be read.`))

    const data = yield* fs
      .readFile(path.join(folder, scriptArchive))
      .pipe(fail(`${scriptArchive} could not be read.`))

    return yield* Effect.try({
      try: () => readTinkerBellArchive(index, data),
      catch: failWith(`${indexFile} and ${scriptArchive} are not a readable TinkerBell archive.`),
    })
  })

  const scriptsIn = Effect.fnUntraced(function* (folder: string) {
    const entries = yield* readArchive(folder)

    const scripts = yield* Effect.forEach(
      entries.filter((entry) => entry.type === scriptType),
      (entry) =>
        Effect.try({
          try: () => ({
            file: fileOf(entry.id),
            id: entry.id,
            records: readScript(entry.contents()),
          }),
          catch: failWith(`Script ${entry.id} in ${scriptArchive} is damaged.`),
        }),
    )

    return { entries, scripts }
  })

  const locationsIn = Effect.fnUntraced(function* (folder: string) {
    const { scripts } = yield* scriptsIn(folder)
    const found: Array<TextLocation> = []

    for (const script of scripts) {
      found.push(...tinkerBellTextLocations(script.file, scriptText(script.records)))
    }

    return found
  })

  const locations = Effect.fn('TinkerBellData.locations')(function* (game: TinkerBellGame) {
    return yield* locationsIn(game.folderPath)
  })

  const originalLocations = Effect.fn('TinkerBellData.originalLocations')(function* (
    game: TinkerBellGame,
  ) {
    return yield* locationsIn(yield* sourceOf(game))
  })

  const forEachOriginal = Effect.fn('TinkerBellData.forEachOriginal')(function* <E, R>(
    game: TinkerBellGame,
    accept: (file: string) => boolean,
    visit: (file: string, data: RpgData) => Effect.Effect<void, E, R>,
  ) {
    const { scripts } = yield* scriptsIn(yield* sourceOf(game))

    for (const script of scripts.filter((found) => accept(found.file))) {
      yield* visit(script.file, scriptText(script.records))
    }
  })

  const originalStamp = Effect.fn('TinkerBellData.originalStamp')(function* (game: TinkerBellGame) {
    const folder = yield* sourceOf(game)
    const parts: Array<string> = []

    for (const file of archiveFiles) {
      const info = yield* fs.stat(path.join(folder, file)).pipe(fail(`${file} could not be read.`))

      parts.push(`${file}:${info.size}`)
    }

    return parts.join('|')
  })

  const copyArchives = Effect.fnUntraced(function* (from: string, to: string, message: string) {
    yield* fs.makeDirectory(to, { recursive: true }).pipe(failWrite(to, message))

    for (const file of archiveFiles) {
      yield* fs
        .copy(path.join(from, file), path.join(to, file), { overwrite: true })
        .pipe(failWrite(to, message))
    }
  })

  const saveOriginals = Effect.fn('TinkerBellData.saveOriginals')(function* (game: TinkerBellGame) {
    return yield* locked(
      Effect.gen(function* () {
        if (yield* hasOriginals(game)) {
          return 'kept' as const
        }

        yield* readArchive(game.folderPath)

        const original = originalOf(game)
        const partial = `${original}.partial`
        const message = 'The original game files could not be saved.'

        yield* copyArchives(game.folderPath, partial, message)

        yield* fs
          .remove(original, { recursive: true, force: true })
          .pipe(Effect.andThen(fs.rename(partial, original)), failWrite(original, message))

        return 'saved' as const
      }),
    )
  })

  const restoreOriginals = Effect.fn('TinkerBellData.restoreOriginals')(function* (
    game: TinkerBellGame,
  ) {
    return yield* locked(
      Effect.gen(function* () {
        if (!(yield* hasOriginals(game))) {
          return false
        }

        yield* copyArchives(
          originalOf(game),
          game.folderPath,
          "The game's original files could not be put back. Close the game and try again.",
        )

        return true
      }),
    )
  })

  const discardOriginals = Effect.fn('TinkerBellData.discardOriginals')(function* (
    game: TinkerBellGame,
  ) {
    yield* locked(
      fs
        .remove(originalOf(game), { recursive: true, force: true })
        .pipe(fail('The saved original files could not be removed.')),
    )
  })

  const hashesIn = Effect.fnUntraced(function* (folder: string) {
    const hashes = new Map<string, string>()

    for (const file of archiveFiles) {
      const target = path.join(folder, file)

      if (!(yield* exists(target))) {
        continue
      }

      const bytes = yield* fs.readFile(target).pipe(fail(`${file} could not be read.`))
      const digest = yield* Effect.orDie(crypto.digest('SHA-256', bytes))

      hashes.set(file, Hex.encode(digest))
    }

    return hashes
  })

  const dataHashes = Effect.fn('TinkerBellData.dataHashes')(function* (game: TinkerBellGame) {
    return yield* hashesIn(game.folderPath)
  })

  const originalHashes = Effect.fn('TinkerBellData.originalHashes')(function* (
    game: TinkerBellGame,
  ) {
    return (yield* hasOriginals(game)) ? yield* hashesIn(originalOf(game)) : new Map()
  })

  /** The saved copy, the archives written beside the game's and the game's own. */
  const spaceToTranslate = Effect.fn('TinkerBellData.spaceToTranslate')(function* (
    game: TinkerBellGame,
  ) {
    let archived = 0

    for (const file of archiveFiles) {
      const info = yield* fs
        .stat(path.join(game.folderPath, file))
        .pipe(fail('The game data could not be read.'))

      archived += Number(info.size)
    }

    return archived * 3 + 16 * 1024 ** 2
  })

  /** Writes the files beside their targets, then moves them over, so the game never sees half. */
  const replaceFiles = Effect.fnUntraced(function* (
    files: ReadonlyArray<readonly [string, Uint8Array]>,
  ) {
    for (const [target, bytes] of files) {
      yield* fs
        .writeFile(`${target}${newSuffix}`, bytes)
        .pipe(failWrite(target, `${path.basename(target)} could not be written.`))
    }

    for (const [target] of files) {
      yield* fs
        .rename(`${target}${newSuffix}`, target)
        .pipe(fail(`${path.basename(target)} could not be replaced. Close the game and try again.`))
    }
  })

  /**
   * Writes the translations into the original scripts, wrapping each translated message to the
   * game's window, then writes the archive and its index into the game.
   */
  const writeTranslations = Effect.fn('TinkerBellData.writeTranslations')(function* (
    game: TinkerBellGame,
    entries: ReadonlyArray<TextEntry>,
    settings: TranslationSettings,
  ) {
    return yield* locked(
      Effect.gen(function* () {
        const { entries: archived, scripts } = yield* scriptsIn(yield* sourceOf(game))
        const byFile = new Map(scripts.map((script) => [script.file, script]))

        // Wenbu lays every translated message out again, so the model's line breaks are a hint.
        const { maxLineLength: _ignored, ...formatting } = settings.formatting

        const tinkerBellSettings = {
          ...settings,
          formatting: { ...formatting, preserveLineBreaks: false },
        }

        const replaced = new Map<number, Uint8Array>()
        const skipped = new Map<ApplySkipReason, number>()
        const skippedIds = new Map<string, ApplySkipReason>()
        let written = 0
        let unchanged = 0

        const skip = (entryId: string, reason: ApplySkipReason) => {
          skipped.set(reason, (skipped.get(reason) ?? 0) + 1)
          skippedIds.set(entryId, reason)
        }

        for (const [file, fileEntries] of Map.groupBy(entries, (entry) => entry.file)) {
          const script = byFile.get(file)

          if (script === undefined) {
            for (const entry of fileEntries.filter((found) => found.dst !== '')) {
              skip(entry.id, 'missing-location')
            }

            continue
          }

          const data = scriptText(script.records)
          const result = applyTranslations(data, fileEntries, tinkerBellSettings)

          written += result.written
          unchanged += result.unchanged

          for (const found of result.skipped) {
            skip(found.entryId, found.reason)
          }

          if (result.written > 0) {
            replaced.set(script.id, writeScript(writeScriptText(script.records, data)))
          }
        }

        const archive = writeTinkerBellArchive(archived, replaced)

        yield* replaceFiles([
          [path.join(game.folderPath, scriptArchive), archive.data],
          [path.join(game.folderPath, indexFile), archive.index],
        ])

        return { written, unchanged, skipped, skippedIds }
      }),
    )
  })

  return {
    dataPathOf: (game: TinkerBellGame) => game.folderPath,
    spaceToTranslate,
    locations,
    originalLocations,
    forEachOriginal,
    originalStamp,
    protectedText: (_game: TinkerBellGame) => Effect.succeed(noProtectedText),
    hasOriginals,
    saveOriginals,
    restoreOriginals,
    restoreArchives: (_game: TinkerBellGame) => Effect.void,
    discardOriginals,
    dataHashes,
    originalHashes,
    hasArchivedOriginals: (_game: TinkerBellGame) => Effect.succeed(false),
    patchFiles: (game: TinkerBellGame, written: ReadonlyArray<string>) =>
      Effect.succeed(written.map((file) => path.join(game.folderPath, file))),
    hasNewArchive: (_game: TinkerBellGame) => Effect.succeed(false),
    writeTranslations,
  }
})
