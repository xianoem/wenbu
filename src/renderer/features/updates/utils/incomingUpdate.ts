import type { DownloadProgress, UpdateStatus } from '#contract/Updates'

export interface IncomingUpdate {
  readonly version: string
  readonly ready: boolean
  readonly progress: DownloadProgress | undefined
}

export const incomingUpdate = (status: UpdateStatus | undefined): IncomingUpdate | undefined => {
  if (status?.version === undefined) {
    return undefined
  }

  if (status.state !== 'downloading' && status.state !== 'ready') {
    return undefined
  }

  return {
    version: status.version,
    ready: status.state === 'ready',
    progress: status.progress,
  }
}

export const downloadedPercent = ({ transferred, total }: DownloadProgress) =>
  total <= 0 ? 0 : Math.min(100, Math.floor((transferred / total) * 100))
