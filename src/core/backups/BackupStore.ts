import { Effect, Schema } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { BackupSchedule } from '#contract/Backups'
import * as SettingsStore from '../platform/SettingsStore'

const SavedBackups = Schema.Struct({
  schedule: BackupSchedule,
  /** Empty while backups go to the default folder. */
  folder: Schema.String,
  /** The version that last opened the database. Empty when none has said so. */
  version: Schema.String,
})

export type SavedBackups = typeof SavedBackups.Type

const key = 'backups'

export const backupStore = Effect.gen(function* () {
  const store = SettingsStore.make(yield* KeyValueStore.KeyValueStore, SavedBackups, {
    schedule: 'daily',
    folder: '',
    version: '',
  })

  return {
    get: Effect.orDie(store.get(key)),
    set: (saved: SavedBackups) => Effect.orDie(store.set(key, saved)),
  }
})
