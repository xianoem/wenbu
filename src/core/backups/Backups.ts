import * as SqliteClient from '@effect/sql-sqlite-node/SqliteClient'
import { Config, DateTime, Duration, Effect, FileSystem, Layer, Path, Ref, Semaphore } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { type BackupSchedule, BackupsError, BackupsRpc } from '#contract/Backups'
import { DiskSpace } from '../platform/DiskSpace'
import {
  type BackupCause,
  databaseAt,
  databaseSize,
  listBackups,
  removeOldBackups,
  writeBackup,
} from './BackupFiles'
import { backupStore, type SavedBackups } from './BackupStore'
import { type BackupOptions, pendingRestore } from './PrepareDatabase'

// A little under the full time, so opening Wenbu slightly earlier than yesterday still counts.
const dueAfter: Record<Exclude<BackupSchedule, 'off'>, Duration.Duration> = {
  daily: Duration.hours(20),
  weekly: Duration.hours(6 * 24 + 20),
}

const notSaved = () =>
  new BackupsError({
    message: "The backup couldn't be saved. Check that the backup folder can be opened.",
  })

const notRead = () =>
  new BackupsError({ message: "That backup couldn't be copied. Check the backup folder." })

const damaged = () =>
  new BackupsError({ message: "That backup is damaged and can't be restored. Choose another one." })

const latestMigration = Effect.gen(function* () {
  const sql = yield* SqliteClient.SqliteClient

  const [row] = yield* sql<{ latest: number }>`
    SELECT max(migration_id) AS latest FROM effect_sql_migrations
  `

  return row?.latest ?? 0
})

const checkIntact = Effect.gen(function* () {
  const sql = yield* SqliteClient.SqliteClient
  const [row] = yield* sql<{ quick_check: string }>`PRAGMA quick_check(1)`

  if (row?.quick_check !== 'ok') {
    return yield* damaged()
  }
})

export const backupsRpc = (options: BackupOptions) =>
  BackupsRpc.toLayer(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const disk = yield* DiskSpace
      const store = yield* backupStore

      const services = yield* Effect.context<
        FileSystem.FileSystem | Path.Path | SqliteClient.SqliteClient
      >()

      const gate = yield* Semaphore.make(1)
      const problem = yield* Ref.make<string | undefined>(undefined)

      yield* store.set({ ...(yield* store.get), version: options.version })

      const settings = Effect.map(store.get, (saved) => ({
        schedule: saved.schedule,
        folder: saved.folder || options.defaultFolder,
      }))

      // A folder that isn't there yet, or is on an unplugged drive, has no backups to offer.
      const list = Effect.fnUntraced(function* (folder: string) {
        return yield* listBackups(folder).pipe(Effect.orElseSucceed(() => []))
      })

      const write = Effect.fnUntraced(function* (cause: BackupCause) {
        const { folder } = yield* settings

        yield* disk.ensure(folder, yield* Effect.orDie(databaseSize))

        return yield* writeBackup(folder, cause).pipe(
          Effect.tapError((error) => Effect.logError('Backing up failed', error)),
          Effect.mapError(() => notSaved()),
        )
      })

      const backUp = Effect.fnUntraced(function* (cause: BackupCause) {
        const backup = yield* write(cause)
        const { folder } = yield* settings

        yield* removeOldBackups(folder).pipe(
          Effect.catch((error) => Effect.logWarning('Removing old backups failed', error)),
        )

        yield* Ref.set(problem, undefined)

        return backup
      })

      const backUpWhenDue = Effect.gen(function* () {
        const { schedule, folder } = yield* settings

        if (schedule === 'off') {
          return
        }

        const [newest] = yield* list(folder)
        const now = DateTime.toEpochMillis(yield* DateTime.now)

        if (
          newest !== undefined &&
          now - DateTime.toEpochMillis(DateTime.makeUnsafe(newest.madeAt)) <
            Duration.toMillis(dueAfter[schedule])
        ) {
          return
        }

        yield* backUp({ reason: schedule }).pipe(
          Effect.catch((error) => Ref.set(problem, error.message)),
        )
      }).pipe(gate.withPermits(1))

      yield* backUpWhenDue.pipe(
        Effect.andThen(Effect.sleep('30 minutes')),
        Effect.forever,
        Effect.delay('1 minute'),
        Effect.provideContext(services),
        Effect.forkScoped,
      )

      /** The restored copy keeps the current backup settings, or later backups would go elsewhere. */
      const checkAndAdapt = Effect.fnUntraced(function* (current: number, saved: SavedBackups) {
        yield* checkIntact

        if ((yield* latestMigration) > current) {
          return yield* new BackupsError({
            message: 'That backup was made by a newer Wenbu. Update Wenbu, then restore it.',
          })
        }

        yield* Effect.gen(function* () {
          const copy = yield* backupStore

          yield* copy.set(saved)
        }).pipe(Effect.provide(KeyValueStore.layerSql({ table: 'settings' })))
      })

      const stage = Effect.fnUntraced(function* (name: string) {
        const { folder } = yield* settings
        const backup = (yield* list(folder)).find((candidate) => candidate.name === name)

        if (backup === undefined) {
          return yield* new BackupsError({ message: "That backup isn't there any more." })
        }

        yield* disk.ensure(options.filename, backup.sizeBytes)

        const pending = pendingRestore(options.filename)
        const partial = `${pending}.partial`
        const current = yield* Effect.orDie(latestMigration)
        const saved = yield* store.get

        yield* Effect.gen(function* () {
          yield* fs
            .copyFile(path.join(folder, name), partial)
            .pipe(Effect.mapError(() => notRead()))

          yield* checkAndAdapt(current, saved).pipe(
            Effect.provide(databaseAt(partial)),
            Effect.catchTag('SqlError', () => Effect.fail(damaged())),
          )

          // Older backups stay until the next one, so the restored backup is still there afterwards.
          yield* write({ reason: 'restore' })

          yield* fs.rename(partial, pending).pipe(Effect.mapError(() => notRead()))
        }).pipe(Effect.onError(() => Effect.ignore(fs.remove(partial, { force: true }))))
      })

      return BackupsRpc.of({
        getBackups: Effect.fn('Backups.get')(function* () {
          const current = yield* settings

          return {
            settings: current,
            backups: yield* list(current.folder),
            problem: yield* Ref.get(problem),
          }
        }, Effect.provideContext(services)),
        saveBackupSettings: Effect.fn('Backups.saveSettings')(function* (next) {
          const folder = next.folder === options.defaultFolder ? '' : next.folder

          yield* store.set({ schedule: next.schedule, folder, version: options.version })
          yield* Ref.set(problem, undefined)

          return next
        }),
        backUpNow: Effect.fn('Backups.backUpNow')(function* () {
          return yield* backUp({ reason: 'manual' }).pipe(gate.withPermits(1))
        }, Effect.provideContext(services)),
        restoreBackup: Effect.fn('Backups.restore')(function* ({ name }) {
          yield* stage(name).pipe(gate.withPermits(1))
        }, Effect.provideContext(services)),
      })
    }),
  )

export const backupOptions = Effect.gen(function* () {
  const path = yield* Path.Path
  const dataDir = yield* Config.String('WENBU_DATA_DIR')
  const documents = yield* Config.String('WENBU_DOCUMENTS_DIR').pipe(Config.withDefault(dataDir))
  const version = yield* Config.String('WENBU_APP_VERSION').pipe(Config.withDefault('0'))

  return {
    filename: path.join(dataDir, 'wenbu.sqlite'),
    defaultFolder: path.join(documents, 'Wenbu Backups'),
    version,
  }
})

export const BackupsRpcLive = Layer.unwrap(
  Effect.map(backupOptions, (options) => backupsRpc(options)),
)
