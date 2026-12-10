// Pure decision logic for the scroll-snap wheel picker (WheelPickerColumn).
//
// Two rules keep the wheel and the committed value in sync:
// 1. Only a user gesture (touch, pointer, mouse wheel, keyboard) may commit a value.
//    The column also scrolls itself (initial positioning, re-sync after a commit), and
//    those programmatic scrolls fire `scroll` events too. They must never call onChange.
// 2. After every settled scroll, the wheel snaps back to the value the parent accepted.
//    The parent may clamp the selection (e.g. to the minimum lead time); when the clamped
//    value equals the previous one, React state does not change, so the column has to
//    re-sync on its own or the rejected value would stay visible in the selection band.

export type WheelOptionValue = { value: string }

export type WheelScrollCommit = {
  /** Row index under the selection band when the scroll settled. */
  settledIndex: number
  /** Value to pass to onChange, or null when nothing should be committed. */
  commitValue: string | null
}

export function resolveWheelScrollCommit(params: {
  scrollTop: number
  rowHeight: number
  options: readonly WheelOptionValue[]
  currentValue: string
  userInitiated: boolean
}): WheelScrollCommit {
  const { scrollTop, rowHeight, options, currentValue, userInitiated } = params
  if (options.length === 0 || !(rowHeight > 0) || !Number.isFinite(scrollTop)) {
    return { settledIndex: 0, commitValue: null }
  }
  const settledIndex = Math.max(0, Math.min(options.length - 1, Math.round(scrollTop / rowHeight)))
  const settledValue = options[settledIndex]?.value ?? null
  const commitValue = userInitiated && settledValue && settledValue !== currentValue ? settledValue : null
  return { settledIndex, commitValue }
}

/** Index the wheel must show for the parent's accepted value (0 when it is not listed). */
export function resolveWheelSelectedIndex(options: readonly WheelOptionValue[], value: string): number {
  return Math.max(0, options.findIndex((option) => option.value === value))
}

export type ScheduleWheelColumn = 'date' | 'hour' | 'minute'

/**
 * DOM order of the date/hour/minute wheels. The grid follows the document direction, so
 * in RTL the first column is rendered rightmost. Hebrew keeps the date on the right, but
 * the hour must stay left of the minute so the time reads "HH:mm" (not "mm HH").
 */
export function getScheduleWheelColumnOrder(isRtl: boolean): ScheduleWheelColumn[] {
  return isRtl ? ['date', 'minute', 'hour'] : ['date', 'hour', 'minute']
}

/** Adds/removes a wheel from the set of wheels that are still moving. Returns `prev` when unchanged. */
export function updateSettlingWheels(
  prev: ReadonlySet<string>,
  key: string,
  settling: boolean,
): ReadonlySet<string> {
  if (prev.has(key) === settling) return prev
  const next = new Set(prev)
  if (settling) next.add(key)
  else next.delete(key)
  return next
}
