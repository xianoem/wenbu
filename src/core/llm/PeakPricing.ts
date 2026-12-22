import { DateTime } from 'effect'
import type { LlmProvider, ModelPrice } from '#contract/Llm'

const weekendDays = new Set([0, 6])

/** DeepSeek's peak hours in UTC. Chinese public holidays are cheaper, but have no fixed dates. */
const peakHours = [
  { from: 1, to: 4 },
  { from: 6, to: 10 },
]

const peakFactor = 2

/** When the provider's current peak hours end, or nothing outside them. */
export const peakEndsAt = (provider: LlmProvider, now: DateTime.Utc) => {
  const { weekDay, hour } = DateTime.toPartsUtc(now)
  const peak = peakHours.find(({ from, to }) => hour >= from && hour < to)

  if (provider !== 'deepseek' || peak === undefined || weekendDays.has(weekDay)) {
    return undefined
  }

  return DateTime.add(DateTime.startOf(now, 'day'), { hours: peak.to })
}

export const priceAt = (provider: LlmProvider, price: ModelPrice, now: DateTime.Utc): ModelPrice =>
  peakEndsAt(provider, now) === undefined
    ? price
    : {
        input: price.input * peakFactor,
        output: price.output * peakFactor,
        ...(price.cacheRead === undefined ? {} : { cacheRead: price.cacheRead * peakFactor }),
      }
