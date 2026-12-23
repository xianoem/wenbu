import { Effect, FileSystem, Layer, Schedule } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { compareVersions } from '#contract/Updates'
import { databaseAt, removeOldBackups, writeBackup } from './BackupFiles'
import { backupStore } from './BackupStore'

export interface BackupOptions {
  readonly filename: string
  readonly defaultFolder: string
  readonly version: string
}

export const pendingRestore = (filename: string) => `${filename}.restore`

// The Wenbu that asked for the restore may hold the files for a moment after the new one starts.
const whileStillOpen = { schedule: Schedule.spaced('250 millis'), times: 40 }

const finishRestore = Effect.fn('PrepareDatabase.finishRestore')(function* (filename: string) {
  const fs = yield* FileSystem.FileSystem
  const pending = pendingRestore(filename)

  if (!(yield* fs.exists(pending))) {
    return
  }

  yield* Effect.gen(function* () {
    // A log left by the replaced database would be replayed into the restored one.
    yield* fs.remove(`${filename}-wal`, { force: true })
    yield* fs.remove(`${filename}-shm`, { force: true })
    yield* fs.rename(pending, filename)
  }).pipe(Effect.retry(whileStillOpen))

  yield* Effect.logInfo('Restored a backup')
})

const backUpBeforeUpdate = Effect.fn('PrepareDatabase.backUpBeforeUpdate')(function* (
  options: BackupOptions,
) {
  const store = yield* backupStore
  const saved = yield* store.get

  if (compareVersions(options.version, saved.version) <= 0) {
    return
  }

  if (saved.schedule !== 'off') {
    const folder = saved.folder || options.defaultFolder
    const version = /\d+(\.\d+)*/.exec(options.version)?.[0] ?? '0'

    yield* writeBackup(folder, { reason: 'update', version }).pipe(
      Effect.andThen(removeOldBackups(folder)),
      Effect.catch((error) => Effect.logError('Backing up before an update failed', error)),
    )
  }

  yield* store.set({ ...saved, version: options.version })
})

/** Runs before the database opens: a restore replaces its file, and an update changes its tables. */
export const prepareDatabase = Effect.fn('prepareDatabase')(function* (options: BackupOptions) {
  const fs = yield* FileSystem.FileSystem

  yield* finishRestore(options.filename)

  if (yield* fs.exists(options.filename)) {
    yield* backUpBeforeUpdate(options).pipe(
      Effect.provide(
        KeyValueStore.layerSql({ table: 'settings' }).pipe(
          Layer.provideMerge(databaseAt(options.filename)),
        ),
      ),
    )
  }
})
