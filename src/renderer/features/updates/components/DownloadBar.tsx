import type { DownloadProgress } from '#contract/Updates'
import { downloadedPercent } from '../utils/incomingUpdate'

export function DownloadBar({ progress }: { readonly progress: DownloadProgress | undefined }) {
  const percent = progress === undefined ? 0 : downloadedPercent(progress)

  return (
    <span
      role="progressbar"
      aria-label="Update download"
      aria-valuenow={percent}
      className="block h-1 w-full overflow-hidden rounded-full bg-foreground/10"
    >
      <span
        className="block h-full rounded-full bg-tint-teal-foreground transition-[width]"
        style={{ width: `${percent}%` }}
      />
    </span>
  )
}
