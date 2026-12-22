import { describe, expect, it } from '@effect/vitest'
import { DateTime } from 'effect'
import { peakEndsAt, priceAt } from './PeakPricing'

const price = { input: 0.15, output: 0.6, cacheRead: 0.003 }

const endOf = (time: string, provider: 'deepseek' | 'openai' = 'deepseek') => {
  const end = peakEndsAt(provider, DateTime.makeUnsafe(time))

  return end === undefined ? undefined : DateTime.formatIso(end)
}

describe('peakEndsAt', () => {
  it('knows both of DeepSeek’s weekday peaks', () => {
    expect(endOf('2026-12-22T01:00:00Z')).toBe('2026-12-22T04:00:00.000Z')
    expect(endOf('2026-12-22T09:59:59Z')).toBe('2026-12-22T10:00:00.000Z')
  })

  it('is off-peak between them, at weekends and at other providers', () => {
    expect(endOf('2026-12-22T00:59:59Z')).toBeUndefined()
    expect(endOf('2026-12-22T04:00:00Z')).toBeUndefined()
    expect(endOf('2026-12-22T10:00:00Z')).toBeUndefined()
    expect(endOf('2026-12-26T07:00:00Z')).toBeUndefined()
    expect(endOf('2026-12-27T07:00:00Z')).toBeUndefined()
    expect(endOf('2026-12-22T07:00:00Z', 'openai')).toBeUndefined()
  })
})

describe('priceAt', () => {
  it('doubles every rate during peak hours', () => {
    expect(priceAt('deepseek', price, DateTime.makeUnsafe('2026-12-22T07:00:00Z'))).toEqual({
      input: 0.3,
      output: 1.2,
      cacheRead: 0.006,
    })

    expect(priceAt('deepseek', price, DateTime.makeUnsafe('2026-12-22T12:00:00Z'))).toEqual(price)
  })
})
