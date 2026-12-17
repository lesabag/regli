// Fixture for the provider incoming-offer timeout: renders the real useDispatchOfferTimeouts +
// useOfferCountdown hooks (the ones useWalkerFlow / WalkerDashboard use) against an offer feed
// the test controls like the server would (offers appear, expire, are withdrawn, accepted).
// Every timeout report is recorded with its attempt id (see offersApi.ts, window.__offers).
import { useEffect, useMemo, useState } from 'react'
import { useDispatchOfferTimeouts, useOfferCountdown } from '../../../src/hooks/useDispatchOfferTimeouts'
import { acceptTop, fixture, initialState, type FixtureState } from './offersApi'

export function Harness() {
  const [state, set] = useState<FixtureState>(initialState)
  const assigned = useMemo(() => new Set(state.assigned), [state.assigned])
  const api = useDispatchOfferTimeouts({
    offers: state.offers,
    assignedRequestIds: assigned,
    onTimeout: (report) => fixture.reports.push(report),
    // As useWalkerFlow: hide exactly this attempt (a newer attempt of the booking stays).
    onExpired: (attemptId) => {
      fixture.expired.push(attemptId)
      set((s) => ({ ...s, hidden: [...s.hidden, attemptId] }))
    },
    timeoutSeconds: state.timeoutSeconds,
    now: fixture.now,
  })
  const visible = state.offers.filter((o) => !state.hidden.includes(o.id))
  const top = visible[0] ?? null
  const timer = top ? api.timers[top.request_id] ?? null : null
  const { secondsLeft, windowSeconds, expired } = useOfferCountdown(timer, !!top, 20, top)
  useEffect(() => {
    fixture.setState = set
    fixture.hookApi = api
  }, [set, api])
  useEffect(() => {
    if (top) fixture.countdownSamples.push(secondsLeft)
  }, [top, secondsLeft])
  return (
    <div>
      <span id="countdown">{top ? (expired ? 'expired' : secondsLeft) : ''}</span>
      <span id="window">{windowSeconds}</span>
      <span id="top">{top?.id ?? ''}</span>
      {visible.map((o) => (
        <span key={o.id} data-visible-offer={o.id} />
      ))}
      {top && (
        <button
          id="accept"
          disabled={expired}
          onClick={() => acceptTop(top, expired || api.isAttemptExpired(top.id))}
        >
          Accept
        </button>
      )}
    </div>
  )
}
