import { DateTime } from 'effect'

export const formatBytes = (bytes: number) => {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']

  const power = Math.min(
    units.length - 1,
    Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1024)),
  )

  const value = bytes / 1024 ** power

  return `${value >= 100 || power === 0 ? Math.round(value) : value.toFixed(1)} ${units[power]}`
}

const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })

const dateFormat = new Intl.DateTimeFormat('en', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
})

const millisSince = (iso: string) =>
  DateTime.toEpochMillis(DateTime.nowUnsafe()) - DateTime.toEpochMillis(DateTime.makeUnsafe(iso))

export const daysSince = (iso: string) => Math.floor(millisSince(iso) / 86_400_000)

export const formatDay = (iso: string | undefined) => {
  if (iso === undefined) {
    return 'Never'
  }

  const days = Math.floor(millisSince(iso) / 86_400_000)

  if (days < 7) {
    const text = relative.format(-days, 'day')

    return text.charAt(0).toUpperCase() + text.slice(1)
  }

  return dateFormat.format(DateTime.toDate(DateTime.makeUnsafe(iso)))
}

const clockFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })

export const formatClock = (iso: string) =>
  clockFormat.format(DateTime.toDate(DateTime.makeUnsafe(iso)))

const dayAndMonth = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long' })

const releaseDay = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'long',
  timeZone: 'UTC',
})

/** A release's date has no time, so it must not shift with the user's time zone. */
export const formatReleaseDay = (date: string) =>
  releaseDay.format(DateTime.toDate(DateTime.makeUnsafe(date)))

const startOfDay = (time: DateTime.DateTime) =>
  DateTime.toEpochMillis(DateTime.startOf(DateTime.setZone(time, DateTime.zoneMakeLocal()), 'day'))

/** Such as "Today at 09:14" or "21 December at 18:40". */
export const formatDayAndClock = (iso: string) => {
  const time = DateTime.makeUnsafe(iso)
  const days = Math.round((startOfDay(DateTime.nowUnsafe()) - startOfDay(time)) / 86_400_000)

  const day =
    days === 0 || days === 1
      ? relative.format(-days, 'day')
      : dayAndMonth.format(DateTime.toDate(time))

  return `${day.charAt(0).toUpperCase()}${day.slice(1)} at ${formatClock(iso)}`
}

export const formatMoment = (iso: string) => {
  const minutes = Math.floor(millisSince(iso) / 60_000)

  if (minutes < 1) {
    return 'Just now'
  }

  if (minutes < 60) {
    return relative.format(-minutes, 'minute')
  }

  if (minutes < 24 * 60) {
    return relative.format(-Math.floor(minutes / 60), 'hour')
  }

  return formatDay(iso)
}

const usd = new Intl.NumberFormat('en', { style: 'currency', currency: 'USD' })

const usdWhole = new Intl.NumberFormat('en', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 0,
})

export const formatUsd = (value: number) => {
  if (value > 0 && value < 0.005) {
    return '<$0.01'
  }

  return value >= 1000 ? usdWhole.format(value) : usd.format(value)
}

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })

export const formatCount = (value: number) => compact.format(value)
