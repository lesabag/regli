// Scroll-snap wheel picker column (moved from ClientDashboard.tsx), plus the scheduled-booking
// date/time wheels and the recurring-booking time wheels built on it.
//
// Invariants (see src/utils/wheelPickerCommit.ts):
// - Only a user gesture commits a value. Programmatic scrolls (initial positioning, re-sync)
//   never call onChange.
// - After every gesture the wheel re-syncs to the value the parent accepted, which may be
//   clamped (e.g. to the minimum lead time).
// - `onSettlingChange(true)` is reported from the first touch/scroll until the wheel rests
//   on the accepted value, so callers can block confirmation while the visible value may
//   still differ from the accepted one.
import { useCallback, useEffect, useRef, useState } from 'react'
import type { WheelOption } from '../utils/scheduleDraft'
import {
  getScheduleWheelColumnOrder,
  resolveWheelScrollCommit,
  resolveWheelSelectedIndex,
  type ScheduleWheelColumn,
} from '../utils/wheelPickerCommit'
import {
  repeatWheelColumnsStyle,
  repeatWheelHeaderRowStyle,
  SCHEDULE_WHEEL_ROW_HEIGHT,
  scheduleWheelColumnsStyle,
  scheduleWheelHeaderLabelStyle,
  scheduleWheelHeaderRowStyle,
  scheduleWheelHighlightStyle,
  scheduleWheelPickerOptionStyle,
  scheduleWheelWrapStyle,
  WHEEL_ROW_HEIGHT,
  wheelPickerColumnStyle,
  wheelPickerColumnWideStyle,
  wheelPickerOptionStyle,
  wheelPickerSpacerStyle,
} from './wheelPickerStyles'

// A scroll counts as settled after this long without scroll events (momentum included).
const SCROLL_SETTLE_MS = 70
// Fallback only: if a wheel reports "settling" but receives no further scroll events
// (e.g. a smooth scroll the engine dropped), snap it to the accepted row instantly.
const SETTLE_WATCHDOG_MS = 800
// Scroll positions within this distance of the target row count as aligned.
const ALIGN_TOLERANCE_PX = 2

function safeScrollTo(el: HTMLElement | null, options: ScrollToOptions): void {
  if (!el || typeof el.scrollTo !== 'function') return
  el.scrollTo(options)
}

export function WheelPickerColumn({
  options,
  value,
  onChange,
  isWide = false,
  variant = 'default',
  onSettlingChange,
  columnId,
}: {
  options: WheelOption[]
  value: string
  onChange: (value: string) => void
  isWide?: boolean
  variant?: 'default' | 'schedule'
  onSettlingChange?: (settling: boolean) => void
  columnId?: string
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const rowHeight = variant === 'schedule' ? SCHEDULE_WHEEL_ROW_HEIGHT : WHEEL_ROW_HEIGHT
  const settleTimeoutRef = useRef<number | null>(null)
  const watchdogRef = useRef<number | null>(null)
  // True while a user gesture (touch, mouse, wheel, keyboard) drives the scroll.
  const userScrollRef = useRef(false)
  // Finger / mouse button currently down on the column.
  const touchActiveRef = useRef(false)
  const mouseActiveRef = useRef(false)
  // Last value reported through onSettlingChange.
  const settlingRef = useRef(false)
  // Bumped after a commit so the wheel re-syncs even when the parent clamps the selection
  // back to an unchanged value (no state change, so no re-render otherwise).
  const [syncTick, setSyncTick] = useState(0)
  const selectedIndex = resolveWheelSelectedIndex(options, value)
  const latestRef = useRef({ options, value, onChange, onSettlingChange, selectedIndex, rowHeight })

  useEffect(() => {
    latestRef.current = { options, value, onChange, onSettlingChange, selectedIndex, rowHeight }
  })

  const reportSettling = useCallback((settling: boolean) => {
    if (!settling && watchdogRef.current != null) {
      window.clearTimeout(watchdogRef.current)
      watchdogRef.current = null
    }
    if (settlingRef.current === settling) return
    settlingRef.current = settling
    latestRef.current.onSettlingChange?.(settling)
  }, [])

  const armWatchdog = useCallback(
    function arm() {
      if (watchdogRef.current != null) window.clearTimeout(watchdogRef.current)
      watchdogRef.current = window.setTimeout(() => {
        watchdogRef.current = null
        if (!settlingRef.current) return
        if (touchActiveRef.current || mouseActiveRef.current || settleTimeoutRef.current != null) {
          arm()
          return
        }
        const node = scrollRef.current
        if (!node) return
        const targetTop = latestRef.current.selectedIndex * latestRef.current.rowHeight
        if (Math.abs(node.scrollTop - targetTop) > ALIGN_TOLERANCE_PX) {
          safeScrollTo(node, { top: targetTop, behavior: 'auto' })
        }
        if (Math.abs(node.scrollTop - targetTop) <= ALIGN_TOLERANCE_PX) reportSettling(false)
        else arm()
      }, SETTLE_WATCHDOG_MS)
    },
    [reportSettling],
  )

  // Reports "settled" once nothing is pending and the wheel rests on the accepted row;
  // otherwise scrolls back to the accepted row (the scroll's own settle re-checks).
  const checkSettled = useCallback(() => {
    const node = scrollRef.current
    if (!node) return
    if (touchActiveRef.current || mouseActiveRef.current || settleTimeoutRef.current != null) return
    const targetTop = latestRef.current.selectedIndex * latestRef.current.rowHeight
    if (Math.abs(node.scrollTop - targetTop) <= ALIGN_TOLERANCE_PX) {
      reportSettling(false)
      return
    }
    reportSettling(true)
    armWatchdog()
    safeScrollTo(node, { top: targetTop, behavior: 'smooth' })
  }, [armWatchdog, reportSettling])

  const scheduleSettle = useCallback(() => {
    reportSettling(true)
    armWatchdog()
    if (settleTimeoutRef.current != null) window.clearTimeout(settleTimeoutRef.current)
    settleTimeoutRef.current = window.setTimeout(() => {
      settleTimeoutRef.current = null
      const node = scrollRef.current
      if (!node) return
      const latest = latestRef.current
      const pointerActive = touchActiveRef.current || mouseActiveRef.current
      const { commitValue } = resolveWheelScrollCommit({
        scrollTop: node.scrollTop,
        rowHeight: latest.rowHeight,
        options: latest.options,
        currentValue: latest.value,
        userInitiated: userScrollRef.current,
      })
      // Keep the gesture open while the finger is still down (pause mid-drag).
      if (!pointerActive) userScrollRef.current = false
      if (commitValue) {
        latest.onChange(commitValue)
        // Re-sync to whatever value the parent accepts (possibly clamped).
        setSyncTick((tick) => tick + 1)
        return
      }
      if (!pointerActive) checkSettled()
    }, SCROLL_SETTLE_MS)
  }, [armWatchdog, checkSettled, reportSettling])

  useEffect(() => {
    const node = scrollRef.current
    if (!node) return
    const targetTop = selectedIndex * rowHeight
    if (Math.abs(node.scrollTop - targetTop) <= ALIGN_TOLERANCE_PX) {
      checkSettled()
      return
    }
    // Never move the wheel under the user's finger; it re-syncs on release.
    if (touchActiveRef.current || mouseActiveRef.current) return
    reportSettling(true)
    armWatchdog()
    safeScrollTo(node, { top: targetTop, behavior: 'smooth' })
  }, [armWatchdog, checkSettled, reportSettling, rowHeight, selectedIndex, syncTick])

  useEffect(() => {
    const latest = latestRef
    return () => {
      if (settleTimeoutRef.current != null) window.clearTimeout(settleTimeoutRef.current)
      if (watchdogRef.current != null) window.clearTimeout(watchdogRef.current)
      if (settlingRef.current) {
        settlingRef.current = false
        latest.current.onSettlingChange?.(false)
      }
    }
  }, [])

  const startGesture = () => {
    userScrollRef.current = true
    reportSettling(true)
    armWatchdog()
  }

  return (
    <div
      ref={scrollRef}
      data-wheel-column={columnId}
      style={{
        ...wheelPickerColumnStyle,
        ...(isWide ? wheelPickerColumnWideStyle : null),
      }}
      onTouchStart={() => {
        touchActiveRef.current = true
        startGesture()
      }}
      onTouchEnd={() => {
        touchActiveRef.current = false
        scheduleSettle()
      }}
      onTouchCancel={() => {
        touchActiveRef.current = false
        scheduleSettle()
      }}
      onPointerDown={(event) => {
        // Touch is tracked with touch events: the browser cancels touch pointers once
        // it starts scrolling, while the finger is still down.
        if (event.pointerType === 'touch') return
        mouseActiveRef.current = true
        startGesture()
      }}
      onPointerUp={(event) => {
        if (event.pointerType === 'touch') return
        mouseActiveRef.current = false
        scheduleSettle()
      }}
      onPointerCancel={(event) => {
        if (event.pointerType === 'touch') return
        mouseActiveRef.current = false
        scheduleSettle()
      }}
      // Mouse wheel / trackpad / keyboard: block confirmation now, not at the first scroll
      // event (WebKit may deliver it a frame or more later). Settling is then driven by the
      // scroll events; if none follow, the watchdog re-checks.
      onWheel={startGesture}
      onKeyDown={startGesture}
      onScroll={scheduleSettle}
    >
      <div style={{ ...wheelPickerSpacerStyle, height: rowHeight * 2 }} />
      {options.map((option, index) => {
        const distance = Math.abs(index - selectedIndex)
        return (
          <button
            key={option.value}
            type="button"
            data-value={option.value}
            onClick={() => {
              userScrollRef.current = false
              onChange(option.value)
              setSyncTick((tick) => tick + 1)
            }}
            style={{
              ...wheelPickerOptionStyle,
              ...(variant === 'schedule' ? scheduleWheelPickerOptionStyle : null),
              height: rowHeight,
              opacity: distance === 0 ? 1 : distance === 1 ? 0.72 : distance === 2 ? 0.42 : 0.22,
              transform: distance === 0 ? 'scale(1)' : variant === 'schedule' ? 'scale(0.94)' : 'scale(0.96)',
              fontWeight: distance === 0 ? 900 : 700,
              color: distance === 0 ? '#0F172A' : '#64748B',
            }}
          >
            {option.label}
          </button>
        )
      })}
      <div style={{ ...wheelPickerSpacerStyle, height: rowHeight * 2 }} />
    </div>
  )
}

type ScheduleWheelParts = { date: string; hour: string; minute: string }

/**
 * Date | Hour | Minute wheels for a one-time scheduled booking. In RTL the date stays on
 * the right (start side) while the hour stays left of the minute, so the time reads "HH:mm".
 */
export function ScheduleDateTimeWheels({
  isRtl,
  labels,
  dateOptions,
  hourOptions,
  minuteOptions,
  value,
  onChange,
  onSettlingChange,
}: {
  isRtl: boolean
  labels: Record<ScheduleWheelColumn, string>
  dateOptions: WheelOption[]
  hourOptions: WheelOption[]
  minuteOptions: WheelOption[]
  value: ScheduleWheelParts
  onChange: (next: ScheduleWheelParts) => void
  onSettlingChange?: (column: ScheduleWheelColumn, settling: boolean) => void
}) {
  const order = getScheduleWheelColumnOrder(isRtl)
  const optionsByColumn: Record<ScheduleWheelColumn, WheelOption[]> = {
    date: dateOptions,
    hour: hourOptions,
    minute: minuteOptions,
  }
  return (
    <>
      <div style={scheduleWheelHeaderRowStyle}>
        {order.map((column) => (
          <div key={column} style={scheduleWheelHeaderLabelStyle} data-wheel-header={column}>
            {labels[column]}
          </div>
        ))}
      </div>
      <div style={scheduleWheelWrapStyle}>
        <div style={scheduleWheelHighlightStyle} data-wheel-highlight="true" />
        <div style={scheduleWheelColumnsStyle}>
          {order.map((column) => (
            <WheelPickerColumn
              key={column}
              columnId={column}
              options={optionsByColumn[column]}
              value={value[column]}
              onChange={(next) => onChange({ ...value, [column]: next })}
              onSettlingChange={(settling) => onSettlingChange?.(column, settling)}
              isWide={column === 'date'}
              variant="schedule"
            />
          ))}
        </div>
      </div>
    </>
  )
}

/** Hour | Minute wheels (recurring booking start time); always left-to-right ("HH:mm"). */
export function ScheduleTimeWheels({
  labels,
  hourOptions,
  minuteOptions,
  value,
  onChange,
  onSettlingChange,
}: {
  labels: { hour: string; minute: string }
  hourOptions: WheelOption[]
  minuteOptions: WheelOption[]
  value: { hour: string; minute: string }
  onChange: (next: { hour: string; minute: string }) => void
  onSettlingChange?: (column: 'hour' | 'minute', settling: boolean) => void
}) {
  return (
    <>
      <div style={repeatWheelHeaderRowStyle}>
        <div style={scheduleWheelHeaderLabelStyle} data-wheel-header="hour">{labels.hour}</div>
        <div style={scheduleWheelHeaderLabelStyle} data-wheel-header="minute">{labels.minute}</div>
      </div>
      <div style={scheduleWheelWrapStyle}>
        <div style={scheduleWheelHighlightStyle} data-wheel-highlight="true" />
        <div style={repeatWheelColumnsStyle}>
          <WheelPickerColumn
            columnId="hour"
            options={hourOptions}
            value={value.hour}
            onChange={(hour) => onChange({ ...value, hour })}
            onSettlingChange={(settling) => onSettlingChange?.('hour', settling)}
            variant="schedule"
          />
          <WheelPickerColumn
            columnId="minute"
            options={minuteOptions}
            value={value.minute}
            onChange={(minute) => onChange({ ...value, minute })}
            onSettlingChange={(settling) => onSettlingChange?.('minute', settling)}
            variant="schedule"
          />
        </div>
      </div>
    </>
  )
}
