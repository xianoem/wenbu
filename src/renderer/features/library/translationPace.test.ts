import { describe, expect, it } from '@effect/vitest'
import { type TranslationEstimate, TranslationRun } from '#contract/GameTranslation'
import { formatClock } from '#lib/format'
import { estimateAt, paceOptions, waitingText } from './translationPace'

const startsAt = '2026-12-22T10:00:00.000Z'

const estimate: TranslationEstimate = {
  scope: 'missing',
  lines: 100,
  batches: 2,
  inputTokens: 1_000,
  outputTokens: 1_000,
  price: { input: 2, output: 4 },
  costUsd: { low: 0.28, high: 0.46 },
}

const offPeak = { startsAt, costUsd: { low: 0.14, high: 0.23 } }

const run = TranslationRun.make({
  id: 'run',
  gameId: 'game',
  status: 'running',
  startedAt: startsAt,
  presetName: 'Preset',
  targetLanguage: 'English',
  lines: { total: 0, translated: 0, written: 0 },
  usage: { inputTokens: 0, outputTokens: 0 },
  steps: [],
})

describe('translation pace', () => {
  it('offers no choice when nothing is cheaper than now', () => {
    expect(paceOptions(estimate)).toEqual([])
  })

  it('lists each way to start with its price', () => {
    expect(paceOptions({ ...estimate, offPeak })).toEqual([
      { pace: 'now', label: 'Now', cost: '$0.28' },
      { pace: 'off-peak', label: `At ${formatClock(startsAt)}`, cost: '$0.14' },
    ])

    expect(paceOptions({ ...estimate, batch: {} })[1]).toEqual({
      pace: 'batch',
      label: 'Within 24 hours',
      cost: undefined,
    })
  })

  it('scales the estimate to the chosen way', () => {
    expect(estimateAt({ ...estimate, offPeak }, 'off-peak')).toMatchObject({
      costUsd: offPeak.costUsd,
      price: { input: 1, output: 2 },
    })
  })

  it('says what a waiting run waits for', () => {
    expect(waitingText(run)).toBeUndefined()

    expect(waitingText(TranslationRun.make({ ...run, startsAt }))?.title).toBe(
      `Starts at ${formatClock(startsAt)}`,
    )

    const waiting = TranslationRun.make({ ...run, batch: { answered: 41, requests: 64 } })

    expect(waitingText(waiting)).toEqual({
      title: 'Waiting for the batch',
      detail: '41 of 64 requests answered · you can close Wenbu',
    })

    expect(waitingText(TranslationRun.make({ ...waiting, status: 'cancelled' }))).toBeUndefined()
  })
})
