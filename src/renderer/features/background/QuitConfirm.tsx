import { useEffect, useState } from 'react'
import { StopRunningDialog } from './StopRunningDialog'

/** Main asks only when something runs, so the list is never empty when this opens. */
export function QuitConfirm() {
  const [open, setOpen] = useState(false)

  useEffect(() => window.wenbu.onQuitAsked(() => setOpen(true)), [])

  return (
    <StopRunningDialog
      open={open}
      title="Quit Wenbu?"
      description="These stop when Wenbu quits:"
      confirmLabel="Quit"
      onOpenChange={setOpen}
      onConfirm={() => window.wenbu.quit(true)}
    />
  )
}
