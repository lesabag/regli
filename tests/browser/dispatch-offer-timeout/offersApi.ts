// Test API for the dispatch offer timeout fixture (window.__offers). Shared mutable fixture
// state lives here; Harness.tsx renders the real hooks and registers itself.
//
// The fixture simulates the server side: a server clock (device clock + serverSkewMs), offer
// rows with server timestamps, the HTTP Date header sample the Supabase client records
// (lib/serverClock), and the accept RPC's expiry check. Device-side state mirrors useWalkerFlow:
// offers whose countdown ended are hidden per attempt (onExpired), Accept is disabled once the
// card shows the offer as expired.
import type { DispatchOfferTimeouts, OfferTimeoutReport, TrackableOffer } from '../../../src/hooks/useDispatchOfferTimeouts'
import { recordServerDateSample, resetServerClockForTests } from '../../../src/lib/serverClock'
import { parseServerTimestampMs } from '../../../src/lib/dispatchOfferDeadline'

export type FixtureState = { offers: TrackableOffer[]; assigned: string[]; timeoutSeconds: number; hidden: string[] }
export const initialState: FixtureState = { offers: [], assigned: [], timeoutSeconds: 20, hidden: [] }

export type AcceptRecord = { attemptId: string; outcome: 'blocked_expired_ui' | 'accepted' | 'refused_expired'; serverLateMs: number }

export const fixture = {
  reports: [] as OfferTimeoutReport[],
  expired: [] as string[],
  accepts: [] as AcceptRecord[],
  countdownSamples: [] as number[],
  clockOffsetMs: 0,
  serverSkewMs: 0,
  expiredShown: false,
  setState: null as ((update: (s: FixtureState) => FixtureState) => void) | null,
  hookApi: null as DispatchOfferTimeouts | null,
  getTop: () => null as TrackableOffer | null,
  now: () => Date.now() + fixture.clockOffsetMs,
  serverNow: () => Date.now() + fixture.serverSkewMs,
}

const iso = (ms: number) => new Date(ms).toISOString()

export function installOffersApi() {
  resetServerClockForTests()
  ;(window as unknown as { __offers: unknown }).__offers = {
    ready: () => !!fixture.setState && !!fixture.hookApi,
    // Server-side offer: offered offsetMs from server now, expiring windowMs after the offer.
    offer: (id: string, requestId: string, offsetMs = 0, windowMs = 20_000) => ({
      id,
      request_id: requestId,
      offered_at: iso(fixture.serverNow() + offsetMs),
      expires_at: iso(fixture.serverNow() + offsetMs + windowMs),
    }),
    setOffers: (offers: TrackableOffer[]) => fixture.setState!((s) => ({ ...s, offers: offers.map((o) => ({ ...o })) })),
    setAssigned: (ids: string[]) => fixture.setState!((s) => ({ ...s, assigned: ids })),
    setTimeoutSeconds: (seconds: number) => fixture.setState!((s) => ({ ...s, timeoutSeconds: seconds })),
    // Server clock = device clock + skew (device ahead: negative skew).
    setServerSkew: (ms: number) => {
      fixture.serverSkewMs = ms
    },
    // A Supabase response arrived: Date header generated upMs after the send, received downMs later.
    sampleServerDate: (upMs = 120, downMs = 120) => {
      const received = Date.now()
      const sent = received - upMs - downMs
      const serverAtHeader = sent + upMs + fixture.serverSkewMs
      recordServerDateSample(new Date(Math.floor(serverAtHeader / 1000) * 1000).toUTCString(), sent, received)
    },
    markHandled: (attemptId: string) => fixture.hookApi!.markHandled(attemptId),
    getAttemptId: (requestId: string) => fixture.hookApi!.getAttemptId(requestId),
    isAttemptExpired: (attemptId: string) => fixture.hookApi!.isAttemptExpired(attemptId),
    isTimeoutRemoval: (requestId: string) => fixture.hookApi!.isTimeoutRemoval(requestId),
    timers: () => fixture.hookApi!.timers,
    reports: () => fixture.reports.map((r) => ({ ...r })),
    expired: () => [...fixture.expired],
    accepts: () => fixture.accepts.map((a) => ({ ...a })),
    visibleOffers: () => [...document.querySelectorAll('[data-visible-offer]')].map((n) => n.getAttribute('data-visible-offer')),
    // Provider taps Accept on the top card (as WalkerDashboard + useWalkerFlow.handleAccept).
    // Returns the accept record this tap produced, or null (button disabled / no card).
    tapAccept: () => {
      const before = fixture.accepts.length
      ;(document.getElementById('accept') as HTMLButtonElement | null)?.click()
      return fixture.accepts.length > before ? { ...fixture.accepts.at(-1)! } : null
    },
    acceptDisabled: () => (document.getElementById('accept') as HTMLButtonElement | null)?.disabled ?? null,
    countdown: () => document.getElementById('countdown')!.textContent,
    windowSeconds: () => Number(document.getElementById('window')!.textContent),
    countdownSamples: () => [...fixture.countdownSamples],
    setClockOffset: (ms: number) => {
      fixture.clockOffsetMs = ms
    },
    resume: () => document.dispatchEvent(new Event('visibilitychange')),
  }
}

// Accept handler: blocked locally once the countdown ended (handleAccept guard); otherwise the
// simulated accept RPC refuses an attempt past its server expires_at.
export function acceptTop(offer: TrackableOffer, expiredOnDevice: boolean) {
  const expiresAt = parseServerTimestampMs(offer.expires_at) ?? 0
  const serverLateMs = fixture.serverNow() - expiresAt
  if (expiredOnDevice) {
    fixture.accepts.push({ attemptId: offer.id, outcome: 'blocked_expired_ui', serverLateMs })
    return
  }
  fixture.hookApi!.markHandled(offer.id)
  fixture.accepts.push({ attemptId: offer.id, outcome: serverLateMs < 0 ? 'accepted' : 'refused_expired', serverLateMs })
}
