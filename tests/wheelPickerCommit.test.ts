// Regression tests for the scheduled-booking wheel picker (WheelPickerColumn).
// Bug: a scheduled booking was submitted with an hour the user did not see. Programmatic
// scrolls committed values, and clamped selections stayed visible in the selection band
// while a different value was submitted.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import {
  getScheduleWheelColumnOrder,
  resolveWheelScrollCommit,
  resolveWheelSelectedIndex,
  updateSettlingWheels,
} from '../src/utils/wheelPickerCommit.ts'
import {
  buildDateWheelOptions,
  calendarDayDiff,
  clampScheduledDraft,
  mergeScheduledDraft,
  splitScheduledDraft,
} from '../src/utils/scheduleDraft.ts'

const ROW = 44
const pad = (n: number) => String(n).padStart(2, '0')
const hours = Array.from({ length: 24 }, (_, h) => ({ value: pad(h) }))
const minutes = Array.from({ length: 60 }, (_, m) => ({ value: pad(m) }))
const dates = ['2026-12-10', '2026-12-11', '2026-12-12'].map((value) => ({ value }))

// Minimal model of the dashboard glue: wall-clock "YYYY-MM-DDTHH:mm" strings sort
// chronologically, so the minimum lead-time clamp is a string comparison.
const clamp = (draft: string, min: string) => (draft < min ? min : draft)

type Column = 'date' | 'hour' | 'minute'
const optionsOf = { date: dates, hour: hours, minute: minutes } as const

function partsOf(draft: string) {
  return { date: draft.slice(0, 10), hour: draft.slice(11, 13), minute: draft.slice(14, 16) }
}

// Simulates one settled scroll on a column: what is committed and what the wheel shows
// after the re-sync to the parent's accepted value.
function settle(draft: string, min: string, column: Column, index: number, userInitiated: boolean) {
  const parts = partsOf(draft)
  const options = optionsOf[column]
  const { commitValue } = resolveWheelScrollCommit({
    scrollTop: index * ROW,
    rowHeight: ROW,
    options,
    currentValue: parts[column],
    userInitiated,
  })
  let nextDraft = draft
  if (commitValue) {
    const next = { ...parts, [column]: commitValue }
    nextDraft = clamp(`${next.date}T${next.hour}:${next.minute}`, min)
  }
  const accepted = partsOf(nextDraft)[column]
  const visibleIndex = resolveWheelSelectedIndex(options, accepted)
  return { draft: nextDraft, visible: options[visibleIndex].value, committed: !!commitValue }
}

test('programmatic scroll never commits a value (untouched open)', () => {
  // At 00:06 the minimum is 00:21. The minute wheel scrolls itself from 0 to row 21; an
  // intermediate settle at row 0 must not commit "00" or mark the schedule as modified.
  const r = resolveWheelScrollCommit({ scrollTop: 0, rowHeight: ROW, options: minutes, currentValue: '21', userInitiated: false })
  assert.equal(r.commitValue, null)
  assert.equal(r.settledIndex, 0)
})

test('user scroll commits the settled row', () => {
  const r = resolveWheelScrollCommit({ scrollTop: 2 * ROW + 10, rowHeight: ROW, options: hours, currentValue: '00', userInitiated: true })
  assert.deepEqual(r, { settledIndex: 2, commitValue: '02' })
})

test('settled index is rounded and bounded', () => {
  const base = { rowHeight: ROW, options: hours, currentValue: '05', userInitiated: true }
  assert.equal(resolveWheelScrollCommit({ ...base, scrollTop: -30 }).settledIndex, 0)
  assert.equal(resolveWheelScrollCommit({ ...base, scrollTop: 999 * ROW }).settledIndex, 23)
  assert.equal(resolveWheelScrollCommit({ ...base, scrollTop: 5 * ROW + 21 }).commitValue, null)
  assert.equal(resolveWheelScrollCommit({ ...base, scrollTop: 5 * ROW + 23 }).commitValue, '06')
  assert.deepEqual(resolveWheelScrollCommit({ ...base, options: [], scrollTop: 0 }), { settledIndex: 0, commitValue: null })
  assert.deepEqual(resolveWheelScrollCommit({ ...base, rowHeight: 0, scrollTop: 10 }), { settledIndex: 0, commitValue: null })
})

test('selected index falls back to 0 for unknown values', () => {
  assert.equal(resolveWheelSelectedIndex(hours, '07'), 7)
  assert.equal(resolveWheelSelectedIndex(hours, 'xx'), 0)
})

for (const [now, min] of [
  ['00:00', '00:15'],
  ['00:05', '00:20'],
  ['00:06', '00:21'],
  ['00:20', '00:35'],
  ['00:21', '00:36'],
]) {
  const minValue = `2026-12-11T${min}`
  test(`midnight ${now}: visible wheel always equals the submitted value`, () => {
    // Untouched open: no commit, draft stays at the minimum.
    let s = settle(minValue, minValue, 'minute', 0, false)
    assert.equal(s.committed, false)
    assert.equal(s.draft, minValue)

    // Minute-only change to an earlier minute: clamped back, and the wheel shows it.
    s = settle(minValue, minValue, 'minute', 5, true)
    assert.equal(s.draft, minValue)
    assert.equal(s.visible, min.slice(3, 5), 'rejected minute must not stay in the selection band')

    // Hour-only change (momentum overshoot to 02): the submitted hour is the visible one.
    s = settle(minValue, minValue, 'hour', 2, true)
    assert.equal(s.draft, `2026-12-11T02:${min.slice(3, 5)}`)
    assert.equal(s.visible, '02')

    // Minute change after the hour: no clamp needed.
    s = settle(s.draft, minValue, 'minute', 5, true)
    assert.equal(s.draft, '2026-12-11T02:05')
    assert.equal(s.visible, '05')

    // Hour back to 00 with minute 05: clamped to the minimum; the wheel shows 00 and the minute is the minimum's.
    s = settle(s.draft, minValue, 'hour', 0, true)
    assert.equal(s.draft, minValue)
    assert.equal(s.visible, '00')
    assert.equal(partsOf(s.draft).minute, min.slice(3, 5))
  })
}

test('crossing midnight: date earlier than the minimum snaps back', () => {
  // Booking opened at 23:50 on Dec 10; minimum is 00:05 on Dec 11.
  const minValue = '2026-12-11T00:05'
  const s = settle(minValue, minValue, 'date', 0, true)
  assert.equal(s.draft, minValue)
  assert.equal(s.visible, '2026-12-11')
  const later = settle(minValue, minValue, 'date', 2, true)
  assert.equal(later.draft, '2026-12-12T00:05')
  assert.equal(later.visible, '2026-12-12')
})

test('WheelPickerColumn wires the commit guard, re-sync and settling report', () => {
  const body = readFileSync(path.join(import.meta.dirname, '..', 'src', 'components', 'WheelPickerColumn.tsx'), 'utf8')
  assert.match(body, /resolveWheelScrollCommit\(/)
  assert.match(body, /userInitiated: userScrollRef\.current/)
  assert.match(body, /\[armWatchdog, checkSettled, reportSettling, rowHeight, selectedIndex, syncTick\]/)
  assert.match(body, /onSettlingChange/)
})

test('schedule wheel column order: EN Date|Hour|Minute; HE keeps the date first (right) and the hour left of the minute', () => {
  assert.deepEqual(getScheduleWheelColumnOrder(false), ['date', 'hour', 'minute'])
  // RTL grid renders the first item rightmost: visually (left→right) Hour | Minute | Date.
  assert.deepEqual(getScheduleWheelColumnOrder(true), ['date', 'minute', 'hour'])
})

test('settling set: add/remove/no-op', () => {
  const empty: ReadonlySet<string> = new Set()
  const one = updateSettlingWheels(empty, 'later-hour', true)
  assert.deepEqual([...one], ['later-hour'])
  assert.equal(updateSettlingWheels(one, 'later-hour', true), one)
  const two = updateSettlingWheels(one, 'later-minute', true)
  assert.equal(two.size, 2)
  assert.equal(updateSettlingWheels(two, 'later-hour', false).size, 1)
  assert.equal(updateSettlingWheels(empty, 'later-hour', false), empty, 'nothing mounted means nothing blocks')
})

const tStub = (key: string) => ({ 'common.today': 'Today', 'common.tomorrow': 'Tomorrow' })[key] ?? key

test('date labels: Today / Tomorrow are relative to the current calendar date', () => {
  // 10:00 on Dec 11: the minimum (10:15) is today.
  let options = buildDateWheelOptions('2026-12-11T10:15', 'en', tStub, '2026-12-11')
  assert.equal(options[0].value, '2026-12-11')
  assert.match(options[0].label, /^Today · /)
  assert.match(options[1].label, /^Tomorrow · /)
  assert.doesNotMatch(options[2].label, /^(Today|Tomorrow)/)

  // 23:50 on Dec 10: the minimum (00:05) is tomorrow and must not be labelled Today.
  options = buildDateWheelOptions('2026-12-11T00:05', 'en', tStub, '2026-12-10')
  assert.equal(options[0].value, '2026-12-11')
  assert.match(options[0].label, /^Tomorrow · /)
  assert.doesNotMatch(options[1].label, /^(Today|Tomorrow)/)
  assert.equal(options.filter((option) => option.label.startsWith('Today')).length, 0)

  // Hebrew uses the same keys.
  options = buildDateWheelOptions('2026-12-11T00:05', 'he', (key) => (key === 'common.tomorrow' ? 'מחר' : key === 'common.today' ? 'היום' : key), '2026-12-10')
  assert.match(options[0].label, /^מחר · /)
})

test('calendar day diff is DST-safe (Israel DST starts 2026-03-27)', () => {
  assert.equal(calendarDayDiff('2026-03-26', '2026-03-27'), 1)
  assert.equal(calendarDayDiff('2026-03-27', '2026-03-28'), 1)
  assert.equal(calendarDayDiff('2026-10-24', '2026-10-25'), 1)
  assert.equal(calendarDayDiff('2026-12-31', '2027-01-01'), 1)
  assert.equal(calendarDayDiff('2026-12-11', '2026-12-11'), 0)
  assert.equal(calendarDayDiff('bad', '2026-12-11'), null)
})

test('schedule draft helpers keep the exact wall-clock selection', () => {
  assert.equal(clampScheduledDraft('2026-12-11T02:21', '2026-12-11T00:21'), '2026-12-11T02:21')
  assert.equal(clampScheduledDraft('2026-12-11T00:05', '2026-12-11T00:21'), '2026-12-11T00:21')
  assert.equal(clampScheduledDraft('2026-12-10T23:59', '2026-12-11T00:05'), '2026-12-11T00:05')
  assert.deepEqual(splitScheduledDraft('2026-12-11T00:21'), { date: '2026-12-11', time: '00:21' })
  assert.equal(mergeScheduledDraft('2026-12-11', '02:21'), '2026-12-11T02:21')
})

test('only the schedule sheet confirm and the recurring time picker are gated by wheel settling (ASAP untouched)', () => {
  const source = readFileSync(path.join(import.meta.dirname, '..', 'src', 'screens', 'ClientDashboard.tsx'), 'utf8')
  const gateUses = [...source.matchAll(/scheduleWheelGate\.isSettling\b/g)].map((match) => match.index!)
  assert.equal(gateUses.length, 1)
  const ctaStart = source.lastIndexOf('const scheduleCtaDisabled', gateUses[0])
  assert.ok(ctaStart > 0 && gateUses[0] - ctaStart < 600, 'gate belongs to the schedule CTA')
  assert.ok(source.indexOf('data-control="schedule-cta"', gateUses[0]) - gateUses[0] < 1500)
  assert.equal([...source.matchAll(/timePickerWheelGate\.isSettling\b/g)].length, 2, 'recurring time picker Done only')
  // Confirm handlers also use the synchronous check (a tap in the same frame a wheel starts moving).
  assert.match(source, /scheduleCtaLoading \|\| scheduleWheelGate\.isSettlingNow\(\)\) return/)
  assert.match(source, /timePickerWheelGate\.isSettlingNow\(\)\) return/)
})
