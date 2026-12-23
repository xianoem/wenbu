import * as SqliteClient from '@effect/sql-sqlite-node/SqliteClient'
import { DateTime, Effect, FileSystem, Path, Schema } from 'effect'
import { type Backup, BackupReason, keptBackups } from '#contract/Backups'

const extension = '.sqlite'

const partialExtension = `${extension}.partial`

const namePattern =
  /^Wenbu (\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z ([a-z]+)(?:-(\d+(?:\.\d+)*))?$/

const isReason = Schema.is(BackupReason)

export interface BackupCause {
  readonly reason: BackupReason
  readonly version?: string
}

const nameOf = (madeAt: DateTime.DateTime, cause: BackupCause) => {
  const time = DateTime.formatIso(madeAt).slice(0, 19).replaceAll(':', '-')
  const version = cause.version === undefined ? '' : `-${cause.version}`

  return `Wenbu ${time}Z ${cause.reason}${version}`
}

const parseName = (name: string): Omit<Backup, 'sizeBytes'> | undefined => {
  const [, day, hours, minutes, seconds, reason, version] =
    namePattern.exec(name.slice(0, -extension.length)) ?? []

  if (!name.endsWith(extension) || !isReason(reason)) {
    return undefined
  }

  return {
    name,
    madeAt: `${day}T${hours}:${minutes}:${seconds}.000Z`,
    reason,
    ...(version === undefined ? {} : { version }),
  }
}

export const databaseAt = (filename: string) => SqliteClient.layer({ filename, disableWAL: true })

/** Newest first. */
export const listBackups = Effect.fnUntraced(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const names = yield* fs.readDirectory(folder)
  const backups: Array<Backup> = []

  for (const name of names.toSorted().toReversed()) {
    const parsed = parseName(name)

    if (parsed !== undefined) {
      const info = yield* fs.stat(path.join(folder, name))

      backups.push({ ...parsed, sizeBytes: Number(info.size) })
    }
  }

  return backups
})

export const databaseSize = Effect.gen(function* () {
  const sql = yield* SqliteClient.SqliteClient

  const [row] = yield* sql<{ size: number }>`
    SELECT page_count * page_size AS size FROM pragma_page_count(), pragma_page_size()
  `

  return row?.size ?? 0
})

/** The copy takes its final name only once it is complete, so a listed backup is never half written. */
export const writeBackup = Effect.fn('BackupFiles.write')(function* (
  folder: string,
  cause: BackupCause,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const sql = yield* SqliteClient.SqliteClient
  const madeAt = yield* DateTime.now
  const name = nameOf(madeAt, cause)
  const partial = path.join(folder, `${name}${partialExtension}`)
  const file = path.join(folder, `${name}${extension}`)

  yield* fs.makeDirectory(folder, { recursive: true })

  yield* Effect.gen(function* () {
    yield* sql.backup(partial)

    // The copy inherits write-ahead logging, which would leave extra files beside it when opened.
    yield* Effect.gen(function* () {
      const copy = yield* SqliteClient.SqliteClient

      yield* copy`PRAGMA journal_mode = DELETE`
    }).pipe(Effect.provide(databaseAt(partial)))

    yield* fs.rename(partial, file)
  }).pipe(Effect.onError(() => Effect.ignore(fs.remove(partial, { force: true }))))

  const info = yield* fs.stat(file)

  const backup: Backup = {
    name: `${name}${extension}`,
    madeAt: `${DateTime.formatIso(madeAt).slice(0, 19)}.000Z`,
    ...cause,
    sizeBytes: Number(info.size),
  }

  yield* Effect.logInfo('Backed up').pipe(
    Effect.annotateLogs({ reason: cause.reason, sizeBytes: backup.sizeBytes }),
  )

  return backup
})

export const removeOldBackups = Effect.fn('BackupFiles.removeOld')(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const old = (yield* listBackups(folder)).slice(keptBackups).map((backup) => backup.name)

  const unfinished = (yield* fs.readDirectory(folder)).filter(
    (name) => name.startsWith('Wenbu ') && name.endsWith(partialExtension),
  )

  yield* Effect.forEach([...old, ...unfinished], (name) => fs.remove(path.join(folder, name)), {
    discard: true,
  })
})
