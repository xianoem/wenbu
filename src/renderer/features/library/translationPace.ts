import type {
  TranslationEstimate,
  TranslationPace,
  TranslationRun,
} from '#contract/GameTranslation'
import { formatClock, formatUsd } from '#lib/format'

export const costAt = (estimate: TranslationEstimate, pace: TranslationPace) => {
  if (pace === 'off-peak') {
    return estimate.offPeak?.costUsd ?? estimate.costUsd
  }

  return pace === 'batch' ? estimate.batch?.costUsd : estimate.costUsd
}

export const estimateAt = (
  estimate: TranslationEstimate,
  pace: TranslationPace,
): TranslationEstimate => {
  const costUsd = costAt(estimate, pace)

  if (costUsd === undefined || estimate.costUsd === undefined || estimate.price === undefined) {
    return estimate
  }

  const share = estimate.costUsd.low === 0 ? 1 : costUsd.low / estimate.costUsd.low
  const { input, output } = estimate.price

  return { ...estimate, costUsd, price: { input: input * share, output: output * share } }
}

export interface PaceOption {
  readonly pace: TranslationPace
  readonly label: string
  readonly cost: string | undefined
}

/** The ways this run can start, or none when starting now is the only one. */
export const paceOptions = (estimate: TranslationEstimate): ReadonlyArray<PaceOption> => {
  const option = (pace: TranslationPace, label: string): PaceOption => {
    const costUsd = costAt(estimate, pace)

    return { pace, label, cost: costUsd === undefined ? undefined : formatUsd(costUsd.low) }
  }

  const cheaper = [
    ...(estimate.offPeak === undefined
      ? []
      : [option('off-peak', `At ${formatClock(estimate.offPeak.startsAt)}`)]),
    ...(estimate.batch === undefined ? [] : [option('batch', 'Within 24 hours')]),
  ]

  return cheaper.length === 0 ? [] : [option('now', 'Now'), ...cheaper]
}

export const waitingText = (run: TranslationRun) => {
  if (run.status !== 'running') {
    return undefined
  }

  if (run.startsAt !== undefined) {
    return {
      title: `Starts at ${formatClock(run.startsAt)}`,
      detail: 'the price halves then · if Wenbu is closed, it starts when you open it',
    }
  }

  if (run.batch !== undefined) {
    const { answered, requests } = run.batch

    return {
      title: 'Waiting for the batch',
      detail: `${answered.toLocaleString('en-US')} of ${requests.toLocaleString('en-US')} ${requests === 1 ? 'request' : 'requests'} answered · you can close Wenbu`,
    }
  }

  return undefined
}
