import { useAtomSet } from '@effect/atom-react'
import { cn } from 'cn'
import { Exit } from 'effect'
import { useState } from 'react'
import type { Backup } from '#contract/Backups'
import { formatDayAndClock } from '#lib/format'
import { formErrorOf } from '#lib/forms'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '#ui/alert-dialog'
import { RadioGroup, RadioGroupItem } from '#ui/radio-group'
import { backupsKeys, reasonLabel, restoreBackupAtom } from './backups'

export function RestoreDialog({
  backups,
  onClose,
}: {
  readonly backups: ReadonlyArray<Backup>
  readonly onClose: () => void
}) {
  const restore = useAtomSet(restoreBackupAtom, { mode: 'promiseExit' })
  const [chosen, setChosen] = useState<string>()
  const [restoring, setRestoring] = useState(false)
  const [error, setError] = useState<string>()

  const restoreChosen = async (name: string) => {
    setRestoring(true)
    setError(undefined)

    const exit = await restore({ payload: { name }, reactivityKeys: backupsKeys })

    if (Exit.isSuccess(exit)) {
      window.wenbu.relaunch()

      return
    }

    setRestoring(false)
    setError(formErrorOf(exit)?.message)
  }

  return (
    <AlertDialog open onOpenChange={(open) => (open || restoring ? undefined : onClose())}>
      <AlertDialogContent className="data-[size=default]:sm:max-w-md">
        <AlertDialogHeader>
          <AlertDialogTitle>Restore a backup</AlertDialogTitle>
          <AlertDialogDescription>
            Wenbu backs up how it is now first, then restarts.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <RadioGroup
          aria-label="Backup to restore"
          value={chosen ?? null}
          disabled={restoring}
          onValueChange={(name: string) => setChosen(name)}
          className="-mx-1 flex max-h-80 w-auto flex-col gap-0.5 overflow-y-auto"
        >
          {backups.map((backup) => (
            <label
              key={backup.name}
              className={cn(
                'flex h-11 shrink-0 cursor-pointer items-center gap-3 rounded-xl px-3 text-sm hover:bg-muted/50',
                chosen === backup.name && 'bg-muted hover:bg-muted',
              )}
            >
              <RadioGroupItem value={backup.name} />
              <span className="w-44 font-medium">{formatDayAndClock(backup.madeAt)}</span>
              <span className="text-[13px] text-muted-foreground">{reasonLabel(backup)}</span>
            </label>
          ))}
        </RadioGroup>
        {error === undefined ? null : <p className="text-[13px] text-destructive">{error}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={restoring}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={chosen === undefined || restoring}
            onClick={() => (chosen === undefined ? undefined : void restoreChosen(chosen))}
          >
            {restoring ? 'Restoring…' : 'Restore and restart'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
