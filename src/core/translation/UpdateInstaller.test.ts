import * as NodeServices from '@effect/platform-node/NodeServices'
import { expect, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Path, PlatformError } from 'effect'
import { zipSync } from 'fflate'
import { readZipIndex } from '../platform/ZipIndex'
import { installFiles } from './UpdateInstaller'

const locked = (method: string) =>
  PlatformError.badArgument({ module: 'FileSystem', method, description: 'The file is in use' })

const lockedFiles = (blocked: {
  readonly rename: (to: string) => boolean
  readonly copy: (to: string) => boolean
}) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (fs) => ({
      ...fs,
      rename: (from: string, to: string) =>
        blocked.rename(to) ? Effect.fail(locked('rename')) : fs.rename(from, to),
      copyFile: (from: string, to: string) =>
        blocked.copy(to) ? Effect.fail(locked('copyFile')) : fs.copyFile(from, to),
    })),
  ).pipe(Layer.provideMerge(NodeServices.layer))

const isGameFile = (name: string) => (file: string) =>
  file.endsWith(name) && !file.includes('.wenbu-updates')

const failedInstall = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'wenbu-update-' })
  const folder = path.join(root, 'game')
  const archive = path.join(root, 'update.zip')
  const encoder = new TextEncoder()

  yield* fs.makeDirectory(folder)
  yield* fs.writeFileString(path.join(folder, 'first.txt'), 'old first')
  yield* fs.writeFileString(path.join(folder, 'second.txt'), 'old second')

  yield* fs.writeFile(
    archive,
    zipSync({
      'first.txt': encoder.encode('new first'),
      'second.txt': encoder.encode('new second'),
    }),
  )

  const files = (yield* readZipIndex(archive)).map((entry) => ({ entry, path: entry.name }))

  const error = yield* Effect.flip(installFiles(folder, archive, files, 'stamp', () => Effect.void))

  const read = (...segments: ReadonlyArray<string>) =>
    fs.readFileString(path.join(folder, ...segments)).pipe(Effect.orElseSucceed(() => undefined))

  return {
    error,
    first: yield* read('first.txt'),
    second: yield* read('second.txt'),
    backup: yield* read('.wenbu-updates', 'stamp', 'old', 'second.txt'),
  }
})

it.effect('puts back the file whose replacement could not be moved in', () =>
  Effect.gen(function* () {
    const { first, second, backup } = yield* failedInstall

    expect([first, second, backup]).toEqual(['old first', 'old second', undefined])
  }).pipe(
    Effect.scoped,
    Effect.provide(lockedFiles({ rename: isGameFile('second.txt'), copy: () => false })),
  ),
)

it.effect('keeps the backup when a file cannot be put back', () =>
  Effect.gen(function* () {
    const { error, first, backup } = yield* failedInstall

    expect([first, backup]).toEqual(['old first', 'old second'])
    expect(error.message).toContain('.wenbu-updates')
  }).pipe(
    Effect.scoped,
    Effect.provide(
      lockedFiles({ rename: isGameFile('second.txt'), copy: isGameFile('second.txt') }),
    ),
  ),
)
