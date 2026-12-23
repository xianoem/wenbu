import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { CaretRightIcon, ClockCounterClockwiseIcon } from '@phosphor-icons/react'
import { AsyncResult } from 'effect/reactivity'
import { useState } from 'react'
import {
  type Backup,
  type BackupSchedule,
  type BackupSettings,
  type BackupsState,
  keptBackups,
} from '#contract/Backups'
import { formatBytes, formatDayAndClock } from '#lib/format'
import { formErrorOf } from '#lib/forms'
import { Button } from '#ui/button'
import { Segmented } from '../settings/components/Segmented'
import { SettingRow, SettingsCard } from '../settings/components/SettingsCard'
import { backUpNowAtom, backupsAtom, backupsKeys, saveBackupSettingsAtom } from './backups'
import { RestoreDialog } from './RestoreDialog'

const scheduleNote = (schedule: BackupSchedule) =>
  schedule === 'off'
    ? `Only when you press Back up now. Keeps the last ${keptBackups}`
    : `Also before each Wenbu update. Keeps the last ${keptBackups}`

const lastBackup = (backup: Backup | undefined) =>
  backup === undefined
    ? 'None yet'
    : `${formatDayAndClock(backup.madeAt)} · ${formatBytes(backup.sizeBytes)}`

function RestoreStrip({ backups }: { readonly backups: ReadonlyArray<Backup> }) {
  const [open, setOpen] = useState(false)

  return (
    <div className="-mx-6 mt-2 -mb-6 flex items-center gap-3 rounded-b-3xl border-t bg-muted/25 px-6 py-2 text-[13px] text-muted-foreground">
      <ClockCounterClockwiseIcon className="size-4 shrink-0" />
      <span className="flex-1">
        Something went wrong? Go back to{' '}
        {backups.length === 1 ? 'your backup' : `one of your ${backups.length} backups`}.
      </span>
      <Button
        variant="link"
        className="gap-1 px-0 text-[13px] text-foreground"
        onClick={() => setOpen(true)}
      >
        Restore a backup
        <CaretRightIcon className="size-3.5" />
      </Button>
      {open ? <RestoreDialog backups={backups} onClose={() => setOpen(false)} /> : null}
    </div>
  )
}

function BackupsForm({ state }: { readonly state: BackupsState }) {
  const save = useAtomSet(saveBackupSettingsAtom)
  const backUpNow = useAtomSet(backUpNowAtom, { mode: 'promiseExit' })
  const [backingUp, setBackingUp] = useState(false)
  const [error, setError] = useState<string>()
  const { settings, backups } = state
  const problem = error ?? state.problem

  const change = (next: Partial<BackupSettings>) => {
    setError(undefined)
    save({ payload: { ...settings, ...next }, reactivityKeys: backupsKeys })
  }

  const backUp = async () => {
    setBackingUp(true)
    setError(undefined)

    setError(
      formErrorOf(await backUpNow({ payload: undefined, reactivityKeys: backupsKeys }))?.message,
    )

    setBackingUp(false)
  }

  const chooseFolder = async () => {
    const folder = await window.wenbu.chooseFolder()

    if (folder !== undefined) {
      change({ folder })
    }
  }

  return (
    <SettingsCard
      title="Backups"
      description="Copies of your translations, glossaries, novels and settings."
      className="gap-1"
    >
      <SettingRow label="Last backup" description={lastBackup(backups[0])}>
        <Button
          variant="secondary"
          className="rounded-full px-4"
          disabled={backingUp}
          onClick={() => void backUp()}
        >
          {backingUp ? 'Backing up…' : 'Back up now'}
        </Button>
      </SettingRow>
      {problem === undefined ? null : (
        <p className="-mt-2 pb-2 text-[12.5px] text-destructive">{problem}</p>
      )}
      <SettingRow label="Back up automatically" description={scheduleNote(settings.schedule)}>
        <Segmented
          label="Back up automatically"
          value={settings.schedule}
          options={[
            ['off', 'Off'],
            ['daily', 'Daily'],
            ['weekly', 'Weekly'],
          ]}
          onChange={(schedule) => change({ schedule })}
        />
      </SettingRow>
      <SettingRow label="Backup folder" description={settings.folder}>
        <Button
          variant="secondary"
          className="rounded-full px-4"
          onClick={() => void chooseFolder()}
        >
          Change
        </Button>
      </SettingRow>
      {backups.length === 0 ? null : <RestoreStrip backups={backups} />}
    </SettingsCard>
  )
}

export function BackupsCard() {
  const result = useAtomValue(backupsAtom)

  return AsyncResult.isSuccess(result) ? <BackupsForm state={result.value} /> : null
}
