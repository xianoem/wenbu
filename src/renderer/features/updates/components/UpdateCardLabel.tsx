import { ArrowsClockwiseIcon, CaretRightIcon } from '@phosphor-icons/react'
import { downloadedPercent, type IncomingUpdate } from '../utils/incomingUpdate'
import { DownloadBar } from './DownloadBar'

export function UpdateCardLabel({
  installed,
  incoming,
}: {
  readonly installed: string
  readonly incoming: IncomingUpdate | undefined
}) {
  if (incoming === undefined) {
    return (
      <>
        <span className="mx-1 size-[7px] rounded-full bg-tint-violet-foreground ring-[3px] ring-tint-violet-foreground/20" />
        Updated to {installed}
        <CaretRightIcon className="ml-auto size-[13px]" />
      </>
    )
  }

  if (incoming.ready) {
    return (
      <>
        <ArrowsClockwiseIcon className="size-4" />
        <span className="flex flex-col items-start leading-[1.4]">
          Update ready
          <span className="text-[11.5px] font-normal tabular-nums opacity-80">
            {installed} → {incoming.version}
          </span>
        </span>
        <CaretRightIcon className="ml-auto size-[13px]" />
      </>
    )
  }

  return (
    <span className="flex w-full flex-col gap-2">
      <span className="flex items-baseline">
        Downloading {incoming.version}
        {incoming.progress === undefined ? null : (
          <span className="ml-auto text-[11.5px] font-normal text-muted-foreground tabular-nums">
            {downloadedPercent(incoming.progress)}%
          </span>
        )}
      </span>
      <DownloadBar progress={incoming.progress} />
    </span>
  )
}
