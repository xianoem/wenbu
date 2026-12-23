import type { Backup, BackupReason } from '#contract/Backups'
import { Core } from '#lib/rpc'

export const backupsKeys = ['backups']

export const backupsAtom = Core.query('getBackups', undefined, { reactivityKeys: backupsKeys })

export const saveBackupSettingsAtom = Core.mutation('saveBackupSettings')

export const backUpNowAtom = Core.mutation('backUpNow')

export const restoreBackupAtom = Core.mutation('restoreBackup')

const reasonLabels: Record<BackupReason, string> = {
  manual: 'Made by you',
  daily: 'Daily',
  weekly: 'Weekly',
  update: 'Before an update',
  restore: 'Before restoring',
}

export const reasonLabel = (backup: Backup) =>
  backup.version === undefined
    ? reasonLabels[backup.reason]
    : `Before updating to ${backup.version}`
