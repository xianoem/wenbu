import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { cn } from 'cn'
import { AsyncResult } from 'effect/reactivity'
import { useState } from 'react'
import { type Screen, screenAtom, settingsPageAtom } from '#lib/navigation'
import { Button } from '#ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '#ui/popover'
import { activityAtom } from '../background/background'
import { StopRunningDialog } from '../background/StopRunningDialog'
import { IncomingNotes } from './components/IncomingNotes'
import { InstalledNotes } from './components/InstalledNotes'
import type { Destination } from './components/ReleaseNotes'
import { UpdateCardLabel } from './components/UpdateCardLabel'
import {
  installUpdateAtom,
  markWhatsNewSeenAtom,
  updateStatusAtom,
  whatsNewAtom,
  whatsNewKeys,
} from './updates'
import { incomingUpdate } from './utils/incomingUpdate'
import { whatsNewShown } from './utils/whatsNewShown'

export function WhatsNewPopover({ onGo }: { readonly onGo: (screen: Screen) => void }) {
  const whatsNewResult = useAtomValue(whatsNewAtom)
  const statusResult = useAtomValue(updateStatusAtom)
  const activity = useAtomValue(activityAtom)
  const markSeen = useAtomSet(markWhatsNewSeenAtom)
  const install = useAtomSet(installUpdateAtom)
  const setScreen = useAtomSet(screenAtom)
  const setSettingsPage = useAtomSet(settingsPageAtom)
  const [open, setOpen] = useState(false)
  const [asking, setAsking] = useState(false)

  if (!AsyncResult.isSuccess(whatsNewResult)) {
    return null
  }

  const whatsNew = whatsNewResult.value
  const status = AsyncResult.isSuccess(statusResult) ? statusResult.value : undefined

  if (!open && !whatsNewShown(whatsNew, status)) {
    return null
  }

  const incoming = incomingUpdate(status)

  const change = (next: boolean) => {
    setOpen(next)

    if (!next && incoming === undefined && whatsNew.updatedFrom !== undefined) {
      markSeen({ payload: undefined, reactivityKeys: whatsNewKeys })
    }
  }

  const openDestination = (destination: Destination) => {
    change(false)

    if (destination === undefined) {
      return
    }

    if ('screen' in destination) {
      onGo(destination.screen)

      return
    }

    setSettingsPage(destination.settingsPage)
    setScreen('settings')
  }

  const restart = () => {
    if (AsyncResult.isSuccess(activity) && activity.value.length > 0) {
      setOpen(false)
      setAsking(true)

      return
    }

    install({ payload: undefined })
  }

  return (
    <>
      <Popover open={open} onOpenChange={change}>
        <PopoverTrigger
          render={
            <Button
              variant="ghost"
              className={cn(
                'mt-2 h-auto min-h-[34px] justify-start gap-2 rounded-xl bg-muted px-2.5 py-2 text-[12.5px] font-medium whitespace-nowrap',
                incoming?.ready === true &&
                  'bg-tint-teal text-tint-teal-foreground hover:bg-tint-teal hover:text-tint-teal-foreground aria-expanded:bg-tint-teal aria-expanded:text-tint-teal-foreground dark:hover:bg-tint-teal',
              )}
            />
          }
        >
          <UpdateCardLabel installed={whatsNew.version} incoming={incoming} />
        </PopoverTrigger>
        <PopoverContent
          side="right"
          align="end"
          sideOffset={24}
          className="flex w-[384px] flex-col gap-2 rounded-[22px] bg-popover/75 p-2 shadow-2xl backdrop-blur-2xl"
        >
          {incoming === undefined ? (
            <InstalledNotes
              whatsNew={whatsNew}
              onOpen={openDestination}
              onClose={() => change(false)}
            />
          ) : (
            <IncomingNotes
              incoming={incoming}
              installed={whatsNew.version}
              onRestart={restart}
              onClose={() => change(false)}
            />
          )}
        </PopoverContent>
      </Popover>
      <StopRunningDialog
        open={asking}
        title="Restart to update?"
        description="These stop when Wenbu restarts:"
        confirmLabel="Restart and update"
        onOpenChange={setAsking}
        onConfirm={() => install({ payload: undefined })}
      />
    </>
  )
}
