import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { NotEnoughSpace } from './Storage'

export const keptBackups = 5

export const BackupSchedule = Schema.Literals(['off', 'daily', 'weekly'])

export type BackupSchedule = typeof BackupSchedule.Type

export const BackupReason = Schema.Literals(['manual', 'daily', 'weekly', 'update', 'restore'])

export type BackupReason = typeof BackupReason.Type

export const Backup = Schema.Struct({
  name: Schema.String,
  madeAt: Schema.String,
  reason: BackupReason,
  /** The version Wenbu was updating to, for a backup made before an update. */
  version: Schema.optional(Schema.String),
  sizeBytes: Schema.Number,
})

export type Backup = typeof Backup.Type

export const BackupSettings = Schema.Struct({
  schedule: BackupSchedule,
  folder: Schema.String,
})

export type BackupSettings = typeof BackupSettings.Type

export const BackupsState = Schema.Struct({
  settings: BackupSettings,
  /** Newest first. */
  backups: Schema.Array(Backup),
  /** Why the latest automatic backup failed. */
  problem: Schema.optional(Schema.String),
})

export type BackupsState = typeof BackupsState.Type

export class BackupsError extends Schema.TaggedError<BackupsError>()('BackupsError', {
  message: Schema.String,
}) {}

const BackupFailure = Schema.Union([BackupsError, NotEnoughSpace])

export class BackupsRpc extends RpcGroup.make(
  Rpc.make('getBackups', { success: BackupsState }),
  Rpc.make('saveBackupSettings', { payload: BackupSettings, success: BackupSettings }),
  Rpc.make('backUpNow', { success: Backup, error: BackupFailure }),
  /** Takes effect the next time Wenbu starts, so the caller restarts it. */
  Rpc.make('restoreBackup', { payload: { name: Schema.String }, error: BackupFailure }),
) {}
