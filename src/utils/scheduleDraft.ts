// Scheduled-booking draft helpers (moved verbatim from ClientDashboard.tsx so the schedule
// picker can be tested outside the dashboard).
//
// Drafts are device-local wall-clock strings "YYYY-MM-DDTHH:mm". The booking backend
// interprets them in the booking timezone; nothing here converts timezones.

export type WheelOption = {
  value: string
  label: string
}

export function pad(n: number): string {
  return String(n).padStart(2, '0')
}

export function toLocalDatetimeInputValue(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`
}

export function parseLocalDateTime(value: string | null | undefined): Date | null {
  if (!value || typeof value !== 'string') return null
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/)
  if (!match) return null
  const [, year, month, day, hour, minute, second] = match
  const dt = new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second || '0'),
    0,
  )
  return Number.isNaN(dt.getTime()) ? null : dt
}

export function getNowPlus15LocalInput(): string {
  return toLocalDatetimeInputValue(new Date(Date.now() + 15 * 60 * 1000))
}

export function clampScheduledDraft(value: string | null | undefined, minValue?: string): string {
  const nextValue = value || getNowPlus15LocalInput()
  const parsedValue = parseLocalDateTime(nextValue)
  const parsedMin = parseLocalDateTime(minValue || getNowPlus15LocalInput())
  if (!parsedValue || !parsedMin) return nextValue
  return parsedValue.getTime() < parsedMin.getTime() ? (minValue || getNowPlus15LocalInput()) : nextValue
}

export function splitScheduledDraft(value: string): { date: string; time: string } {
  const parsed = parseLocalDateTime(value) || new Date()
  return {
    date: `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`,
    time: `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`,
  }
}

export function mergeScheduledDraft(datePart: string, timePart: string): string {
  if (!datePart || !timePart) return ''
  return `${datePart}T${timePart}`
}

/** Today's device-local calendar date as "YYYY-MM-DD". */
export function getLocalTodayKey(now: Date = new Date()): string {
  return toLocalDatetimeInputValue(now).slice(0, 10)
}

function dateKeyToUtcDay(dateKey: string): number | null {
  const match = dateKey.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) return null
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / 86_400_000
}

/** Whole calendar days from `todayKey` to `dateKey` (both "YYYY-MM-DD"); DST-safe. */
export function calendarDayDiff(todayKey: string, dateKey: string): number | null {
  const today = dateKeyToUtcDay(todayKey)
  const date = dateKeyToUtcDay(dateKey)
  if (today == null || date == null) return null
  return Math.round(date - today)
}

/**
 * Date wheel options: 14 days starting at the minimum scheduling date.
 * "Today" / "Tomorrow" are relative to the current calendar date (`todayKey`), not to the
 * minimum scheduling date: at 23:50 the minimum is 00:05 tomorrow, and that day must read
 * "Tomorrow".
 */
export function buildDateWheelOptions(
  minValue: string,
  language: string,
  t: (key: string) => string,
  todayKey: string = getLocalTodayKey(),
): WheelOption[] {
  const baseDate = parseLocalDateTime(minValue) ?? new Date()
  const start = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate())

  return Array.from({ length: 14 }, (_, index) => {
    const nextDate = new Date(start)
    nextDate.setDate(start.getDate() + index)
    const value = `${nextDate.getFullYear()}-${pad(nextDate.getMonth() + 1)}-${pad(nextDate.getDate())}`

    let label = nextDate.toLocaleDateString(language === 'he' ? 'he-IL' : 'en-US', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
    })

    const dayDiff = calendarDayDiff(todayKey, value)
    if (dayDiff === 0) {
      label = `${t('common.today')} · ${label}`
    } else if (dayDiff === 1) {
      label = `${t('common.tomorrow')} · ${label}`
    }

    return { value, label }
  })
}
