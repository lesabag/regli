import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  PROVIDER_OFFER_TIMEOUT_SECONDS,
  classifyOfferRemoval,
  computeOfferDeadline,
  isOfferExpired,
  remainingOfferSeconds,
  shouldReportOfferTimeout,
  type ClockBounds,
  type OfferDeadline,
  type OfferTimestamps,
} from '../lib/dispatchOfferDeadline'
import { getServerClockBounds } from '../lib/serverClock'

export type TrackableOffer = OfferTimestamps & { id: string; request_id: string }
export type OfferTimer = OfferDeadline & { attemptId: string }
export type OfferTimeoutReport = { requestId: string; attemptId: string; deadlineMs: number; reportedAtMs: number }

type Tracked = OfferTimer & { requestId: string; done: boolean }

export type DispatchOfferTimeouts = {
  // Countdown source per request id (only offers this device has seen).
  timers: Record<string, OfferTimer>
  // Attempt id remembered for a request, even after the offer left the offer list (the most
  // recent attempt this device saw for that request).
  getAttemptId: (requestId: string) => string | null
  // The attempt's countdown has ended on this device: it must not be offered as actionable.
  isAttemptExpired: (attemptId: string) => boolean
  // The provider acted on this attempt (accept / manual decline): never auto-report it.
  markHandled: (attemptId: string) => void
  // True when the request's offer ended by timing out (not withdrawn / taken / accepted).
  isTimeoutRemoval: (requestId: string) => boolean
}

// Tracks every dispatch offer the provider has seen by attempt id, independently of the offer
// list (which drops an offer as soon as the server expires it, and C1b RLS then hides the
// booking). When an offer's deadline passes, onTimeout is called exactly once for that attempt
// id, unless the provider accepted or declined it, the booking was assigned to them, or the
// offer was withdrawn before its deadline (cancellation, another provider, reassignment).
// Reports discovered long after the deadline (suspended app) are dropped: the server sweep
// has already advanced the booking. The server never depends on this report.
export function useDispatchOfferTimeouts(params: {
  offers: TrackableOffer[]
  assignedRequestIds: ReadonlySet<string>
  onTimeout: (report: OfferTimeoutReport) => void
  // Called once per attempt whose countdown ran out (reported or too stale to report), never
  // for accepted / declined / assigned / withdrawn attempts.
  onExpired?: (attemptId: string, requestId: string) => void
  timeoutSeconds?: number
  now?: () => number
  // Server clock offset bounds (default: lib/serverClock, from HTTP Date headers).
  clock?: () => ClockBounds | null
}): DispatchOfferTimeouts {
  const { offers, assignedRequestIds, onTimeout } = params
  const trackedRef = useRef(new Map<string, Tracked>())
  const handledRef = useRef(new Set<string>())
  const timedOutRequestIdsRef = useRef(new Set<string>())
  const assignedRef = useRef<ReadonlySet<string>>(assignedRequestIds)
  const onTimeoutRef = useRef(onTimeout)
  const onExpiredRef = useRef(params.onExpired)
  const nowRef = useRef<() => number>(params.now ?? Date.now)
  const clockRef = useRef<() => ClockBounds | null>(params.clock ?? getServerClockBounds)
  const timeoutSecondsRef = useRef(params.timeoutSeconds ?? PROVIDER_OFFER_TIMEOUT_SECONDS)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Tracked offers live outside React state (they must survive the offer list); the countdown
  // view of them is published through a tiny external store.
  const [store] = useState(() => {
    let snapshot: Record<string, OfferTimer> = {}
    const listeners = new Set<() => void>()
    return {
      get: () => snapshot,
      set: (next: Record<string, OfferTimer>) => {
        snapshot = next
        listeners.forEach((listener) => listener())
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    }
  })
  const timers = useSyncExternalStore(store.subscribe, store.get, store.get)

  useLayoutEffect(() => {
    onTimeoutRef.current = onTimeout
    onExpiredRef.current = params.onExpired
    nowRef.current = params.now ?? Date.now
    clockRef.current = params.clock ?? getServerClockBounds
    timeoutSecondsRef.current = params.timeoutSeconds ?? PROVIDER_OFFER_TIMEOUT_SECONDS
  })

  const publish = useCallback(() => {
    const next: Record<string, OfferTimer> = {}
    for (const t of trackedRef.current.values()) {
      // Several attempts of one request: the newest one seen drives the countdown.
      next[t.requestId] = { attemptId: t.attemptId, deadlineMs: t.deadlineMs, reportAtMs: t.reportAtMs, windowMs: t.windowMs }
    }
    store.set(next)
  }, [store])

  const processDueRef = useRef<() => void>(() => {})
  const schedule = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = null
    let next = Number.POSITIVE_INFINITY
    for (const t of trackedRef.current.values()) if (!t.done && t.reportAtMs < next) next = t.reportAtMs
    if (Number.isFinite(next)) {
      timerRef.current = setTimeout(() => processDueRef.current(), Math.max(0, next - nowRef.current()) + 25)
    }
  }, [])

  const processDue = useCallback(() => {
    const now = nowRef.current()
    let changed = false
    for (const [attemptId, t] of trackedRef.current) {
      if (t.done || now < t.reportAtMs) continue
      trackedRef.current.set(attemptId, { ...t, done: true })
      changed = true
      if (handledRef.current.has(attemptId)) continue
      handledRef.current.add(attemptId)
      if (assignedRef.current.has(t.requestId)) continue
      // A newer live attempt for the same booking keeps its own classification.
      const newerLive = [...trackedRef.current.values()].some(
        (other) => other.requestId === t.requestId && other.attemptId !== attemptId && !other.done,
      )
      if (!newerLive) timedOutRequestIdsRef.current.add(t.requestId)
      onExpiredRef.current?.(attemptId, t.requestId)
      if (!shouldReportOfferTimeout(t.reportAtMs, now)) {
        console.info('[useDispatchOfferTimeouts] stale offer timeout not reported (server already advanced)', {
          request_id: t.requestId,
          attempt_id: attemptId,
          late_ms: now - t.reportAtMs,
        })
        continue
      }
      console.info('[useDispatchOfferTimeouts] offer timed out', { request_id: t.requestId, attempt_id: attemptId })
      onTimeoutRef.current({ requestId: t.requestId, attemptId, deadlineMs: t.deadlineMs, reportedAtMs: now })
    }
    if (changed) publish()
    schedule()
  }, [publish, schedule])

  useLayoutEffect(() => {
    processDueRef.current = processDue
  }, [processDue])

  // Offer list changed: start tracking new offers, classify the ones that left the list.
  useEffect(() => {
    const now = nowRef.current()
    const present = new Set<string>()
    let changed = false
    for (const offer of offers) {
      if (!offer?.id || !offer.request_id) continue
      present.add(offer.id)
      if (trackedRef.current.has(offer.id) || handledRef.current.has(offer.id)) continue
      const clock = clockRef.current()
      const deadline = computeOfferDeadline(offer, now, timeoutSecondsRef.current, clock)
      trackedRef.current.set(offer.id, { attemptId: offer.id, requestId: offer.request_id, ...deadline, done: false })
      console.info('[useDispatchOfferTimeouts] offer tracked', {
        request_id: offer.request_id,
        attempt_id: offer.id,
        window_ms: deadline.windowMs,
        remaining_ms: deadline.deadlineMs - now,
        clock: clock ? 'server_date' : 'device',
        clock_uncertainty_ms: deadline.reportAtMs - deadline.deadlineMs,
      })
      timedOutRequestIdsRef.current.delete(offer.request_id)
      changed = true
    }
    for (const [attemptId, t] of trackedRef.current) {
      if (present.has(attemptId)) continue
      if (t.done) {
        trackedRef.current.delete(attemptId)
        changed = true
      } else if (classifyOfferRemoval(t.deadlineMs, now) === 'withdrawn') {
        // Cancelled, taken by another provider, reassigned or accepted: never a timeout.
        trackedRef.current.delete(attemptId)
        handledRef.current.add(attemptId)
        changed = true
      }
      // Otherwise the offer is expiring right now: keep it, the timer reports it with the
      // remembered attempt id even though the offer (and the booking) is no longer readable.
    }
    if (changed) publish()
    processDue()
  }, [offers, processDue, publish])

  useEffect(() => {
    assignedRef.current = assignedRequestIds
    let changed = false
    for (const [attemptId, t] of trackedRef.current) {
      if (!t.done && assignedRequestIds.has(t.requestId)) {
        trackedRef.current.set(attemptId, { ...t, done: true })
        handledRef.current.add(attemptId)
        changed = true
      }
    }
    if (changed) {
      publish()
      schedule()
    }
  }, [assignedRequestIds, publish, schedule])

  // Timers are throttled or frozen while the app is in the background; re-check on resume.
  useEffect(() => {
    const onResume = () => processDueRef.current()
    document.addEventListener('visibilitychange', onResume)
    window.addEventListener('focus', onResume)
    window.addEventListener('pageshow', onResume)
    return () => {
      document.removeEventListener('visibilitychange', onResume)
      window.removeEventListener('focus', onResume)
      window.removeEventListener('pageshow', onResume)
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const getAttemptId = useCallback((requestId: string) => {
    // Map order = order first seen, so the last match is the newest attempt for the request.
    let found: string | null = null
    for (const t of trackedRef.current.values()) if (t.requestId === requestId) found = t.attemptId
    return found
  }, [])

  const isAttemptExpired = useCallback((attemptId: string) => {
    const t = trackedRef.current.get(attemptId)
    return !!t && isOfferExpired(t, nowRef.current())
  }, [])

  const markHandled = useCallback((attemptId: string) => {
    if (!attemptId) return
    handledRef.current.add(attemptId)
    const t = trackedRef.current.get(attemptId)
    if (t && !t.done) {
      trackedRef.current.set(attemptId, { ...t, done: true })
      publish()
      schedule()
    }
  }, [publish, schedule])

  const isTimeoutRemoval = useCallback((requestId: string) => {
    if (timedOutRequestIdsRef.current.has(requestId)) return true
    const now = nowRef.current()
    for (const t of trackedRef.current.values()) {
      if (t.requestId === requestId && !t.done && classifyOfferRemoval(t.deadlineMs, now) === 'timeout') return true
    }
    return false
  }, [])

  return useMemo(
    () => ({ timers, getAttemptId, isAttemptExpired, markHandled, isTimeoutRemoval }),
    [timers, getAttemptId, isAttemptExpired, markHandled, isTimeoutRemoval],
  )
}

// Visual countdown for the incoming-offer card, driven by the same deadline as the timeout.
// Until the tracker has published a timer for a just-arrived offer (first render), the window is
// derived from the offer's own server timestamps, so the card never flashes a wrong value.
export function useOfferCountdown(
  timer: OfferDeadline | null,
  active: boolean,
  fallbackSeconds = PROVIDER_OFFER_TIMEOUT_SECONDS,
  offer: OfferTimestamps | null = null,
) {
  const [nowMs, setNowMs] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return undefined
    const tick = () => setNowMs(Date.now())
    const first = setTimeout(tick, 0)
    const id = setInterval(tick, 250)
    return () => {
      clearTimeout(first)
      clearInterval(id)
    }
  }, [active, timer])
  const effective =
    timer ?? (active && offer ? computeOfferDeadline(offer, nowMs, fallbackSeconds, getServerClockBounds(nowMs)) : null)
  const windowSeconds = effective ? Math.max(1, Math.round(effective.windowMs / 1000)) : fallbackSeconds
  const secondsLeft = active && effective ? remainingOfferSeconds(effective, nowMs, fallbackSeconds) : fallbackSeconds
  // Countdown over: the offer is shown as expired and cannot be accepted from the card.
  const expired = active && isOfferExpired(effective, nowMs)
  return { secondsLeft, windowSeconds, expired }
}
