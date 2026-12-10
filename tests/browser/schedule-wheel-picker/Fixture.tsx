// The fixture component: REAL ScheduleDateTimeWheels / ScheduleTimeWheels / WheelPickerColumn,
// useWheelSettlingGate and schedule draft helpers, with glue mirroring ClientDashboard's
// "later" sheet (clamp on every wheel change; CTA gated by hasUserModifiedSchedule and the
// settling gate; confirm = clamp(draft), passed verbatim as the request's scheduledFor).
import { useEffect, useState } from 'react'
import i18n from '../../../src/i18n'
import { ScheduleDateTimeWheels, ScheduleTimeWheels } from '../../../src/components/WheelPickerColumn'
import { useWheelSettlingGate } from '../../../src/hooks/useWheelSettlingGate'
import {
  buildDateWheelOptions,
  clampScheduledDraft,
  getLocalTodayKey,
  getNowPlus15LocalInput,
  mergeScheduledDraft,
  pad,
  splitScheduledDraft,
  type WheelOption,
} from '../../../src/utils/scheduleDraft'
import { api, isRtl, lang, readHeaders, readWheels } from './pickerApi'

const t = (key: string) => i18n.t(key)
const HOUR_OPTIONS: WheelOption[] = Array.from({ length: 24 }, (_, hour) => ({ value: pad(hour), label: pad(hour) }))
const MINUTE_OPTIONS: WheelOption[] = Array.from({ length: 60 }, (_, minute) => ({ value: pad(minute), label: pad(minute) }))

export function Fixture() {
  const [scheduleDraft, setScheduleDraft] = useState(() => clampScheduledDraft(null, getNowPlus15LocalInput()))
  const [hasUserModifiedSchedule, setHasUserModifiedSchedule] = useState(false)
  const [confirmed, setConfirmed] = useState<string | null>(null)
  const [payload, setPayload] = useState<{ scheduledFor: string } | null>(null)
  const [sheetKey, setSheetKey] = useState(0)
  const [repeatStartTime, setRepeatStartTime] = useState('09:00')
  const scheduleWheelGate = useWheelSettlingGate()

  // Mirrors ClientDashboard.
  const scheduleMinValue = getNowPlus15LocalInput()
  const scheduleDraftParts = splitScheduledDraft(clampScheduledDraft(scheduleDraft, scheduleMinValue))
  const scheduleTodayKey = getLocalTodayKey()
  const dateWheelOptions = buildDateWheelOptions(scheduleMinValue, lang, t, scheduleTodayKey)
  const hourWheelOptions = HOUR_OPTIONS
  const minuteWheelOptions = MINUTE_OPTIONS
  const updateScheduledDraftFromWheel = (nextDate: string, nextHour: string, nextMinute: string) => {
    setScheduleDraft(
      clampScheduledDraft(mergeScheduledDraft(nextDate, `${nextHour}:${nextMinute}`), scheduleMinValue),
    )
    setHasUserModifiedSchedule(true)
  }
  const selectedScheduleDateLabel =
    dateWheelOptions.find((option) => option.value === scheduleDraftParts.date)?.label ?? scheduleDraftParts.date
  const summary = isRtl
    ? `בשעה ${scheduleDraftParts.time.slice(0, 2)}:${scheduleDraftParts.time.slice(3, 5)}`
    : `at ${scheduleDraftParts.time.slice(0, 2)}:${scheduleDraftParts.time.slice(3, 5)}`
  const ctaDisabled = !hasUserModifiedSchedule || scheduleWheelGate.isSettling

  const confirm = () => {
    if (ctaDisabled || scheduleWheelGate.isSettlingNow()) return
    const nextValue = clampScheduledDraft(scheduleDraft, scheduleMinValue)
    setConfirmed(nextValue)
    setScheduleDraft(nextValue)
    setHasUserModifiedSchedule(false)
    // ClientDashboard passes the confirmed value verbatim: handleFindWalker({ scheduledFor })
    // -> useClientFlow scheduledForOverride -> request body scheduledFor.
    setPayload({ scheduledFor: nextValue })
  }

  const reopen = () => {
    // Mirrors the sheet-open effect: seed from the confirmed value, not a user change.
    setScheduleDraft(clampScheduledDraft(confirmed, getNowPlus15LocalInput()))
    setHasUserModifiedSchedule(false)
    setSheetKey((key) => key + 1)
  }

  useEffect(() => {
    api.snapshot = () => ({
      later: readWheels('#later'),
      laterHeaders: readHeaders('#later'),
      repeat: readWheels('#repeat'),
      repeatHeaders: readHeaders('#repeat'),
      draft: scheduleDraft,
      draftParts: { date: scheduleDraftParts.date, hour: scheduleDraftParts.time.slice(0, 2), minute: scheduleDraftParts.time.slice(3, 5) },
      dateLabel: selectedScheduleDateLabel,
      summary,
      minValue: scheduleMinValue,
      firstDateLabels: dateWheelOptions.slice(0, 2).map((option) => option.label),
      ctaEnabled: !(document.querySelector('#cta') as HTMLButtonElement).disabled,
      settling: scheduleWheelGate.isSettling,
      hasUserModifiedSchedule,
      confirmed,
      payload,
      repeatStartTime,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    })
    api.ready = true
  })

  return (
    <div style={{ padding: 16, maxWidth: 430, margin: '0 auto' }}>
      <div id="later" key={sheetKey}>
        <div id="date-label">{selectedScheduleDateLabel}</div>
        <div id="summary">{summary}</div>
        <ScheduleDateTimeWheels
          isRtl={isRtl}
          labels={{ date: isRtl ? 'תאריך' : 'Date', hour: isRtl ? 'שעה' : 'Hour', minute: isRtl ? 'דקות' : 'Minute' }}
          dateOptions={dateWheelOptions}
          hourOptions={hourWheelOptions}
          minuteOptions={minuteWheelOptions}
          value={{
            date: scheduleDraftParts.date,
            hour: scheduleDraftParts.time.slice(0, 2),
            minute: scheduleDraftParts.time.slice(3, 5),
          }}
          onChange={({ date, hour, minute }) => updateScheduledDraftFromWheel(date, hour, minute)}
          onSettlingChange={(column, settling) => scheduleWheelGate.reportSettling(`later-${column}`, settling)}
        />
      </div>
      <button id="cta" type="button" disabled={ctaDisabled} onClick={confirm} style={{ marginTop: 12, width: '100%', padding: 12 }}>
        {isRtl ? 'יצירת הזמנה עתידית' : 'Schedule Future Order'}
      </button>
      <button id="reopen" type="button" onClick={reopen}>reopen</button>
      <div id="repeat" style={{ marginTop: 16 }}>
        <ScheduleTimeWheels
          labels={{ hour: isRtl ? 'שעה' : 'Hour', minute: isRtl ? 'דקות' : 'Minute' }}
          hourOptions={hourWheelOptions}
          minuteOptions={minuteWheelOptions}
          value={{ hour: repeatStartTime.slice(0, 2), minute: repeatStartTime.slice(3, 5) }}
          onChange={({ hour, minute }) => setRepeatStartTime(`${hour}:${minute}`)}
          onSettlingChange={(column, settling) => scheduleWheelGate.reportSettling(`repeat-${column}`, settling)}
        />
      </div>
    </div>
  )
}
