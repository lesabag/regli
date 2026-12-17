// Provider-side timing for incoming dispatch offers.
//
// The server is authoritative: an offer (dispatch attempt) expires at its expires_at and the
// pg_cron sweep (every 5 s) advances the booking to the next provider whether or not any app is
// open. The provider app only:
//   - shows a countdown derived from the server timestamps (offered_at / expires_at), not from
//     when the card happened to appear, and
//   - when the countdown ends, reports the timeout once for that exact attempt id, so the next
//     provider is usually offered the booking immediately instead of at the next sweep.
// A provider can no longer read an expired booking (C1b RLS), so everything needed for the
// report (request id, attempt id, deadline) is captured while the offer is visible.

export const PROVIDER_OFFER_TIMEOUT_SECONDS = 20
// An offer that disappears more than this before its deadline was withdrawn (cancelled,
// taken by another provider, reassigned), not timed out.
export const OFFER_WITHDRAWN_GRACE_MS = 1_000
// Timeouts discovered later than this after the deadline (app was suspended) are not reported:
// the server sweep has long advanced the booking.
export const STALE_TIMEOUT_REPORT_MS = 30_000
// The timeout report is sent this long after the latest plausible server deadline, so the
// server sees the attempt as expired (recorded as a timeout, not as a provider decline).
export const TIMEOUT_REPORT_MARGIN_MS = 250

const ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}(?::?\d{2})?)$/i

// Explicit ISO-8601 parsing (PostgREST timestamptz, e.g. 2026-12-17T08:43:14.675+00:00).
// Requires an explicit offset; returns null for anything else (no implicit local-time parsing).
export function parseServerTimestampMs(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const match = ISO_TIMESTAMP.exec(value.trim())
  if (!match) return null
  const [, y, mo, d, h, mi, s = '0', frac = '', zone] = match
  const ms = Number((frac + '000').slice(0, 3))
  const utc = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), ms)
  if (!Number.isFinite(utc)) return null
  if (zone.toUpperCase() === 'Z') return utc
  const sign = zone.startsWith('-') ? -1 : 1
  const digits = zone.slice(1).replace(':', '')
  const offsetMinutes = Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2) || '0')
  return utc - sign * offsetMinutes * 60_000
}

export type OfferTimestamps = {
  offered_at?: string | null
  expires_at?: string | null
}

export type OfferDeadline = {
  // Local clock time (Date.now() based) at which the provider countdown reaches zero and the
  // offer stops being actionable in the UI. Conservative: never later than the server deadline
  // (expires_at) as far as this device can tell.
  deadlineMs: number
  // Local time at which the timeout is reported (just after the latest plausible server
  // deadline). Always >= deadlineMs.
  reportAtMs: number
  // Full length of this offer's response window (for the progress bar).
  windowMs: number
}

// Offset bounds theta = server time - device time (see lib/serverClock).
export type ClockBounds = { loMs: number; hiMs: number }

// Response window = min(expires_at, offered_at + provider timeout), in server time. ASAP offers:
// the server expiry (20 s). Scheduled offers (first offer: server expiry 60 s): the provider
// still answers within 20 s of the offer, as before.
// Converted to device time with the server clock bounds when known (from HTTP Date headers),
// else with the device clock. The bounds are tightened with what the offer itself proves: the
// server listed it, so server time had already reached offered_at when it was received
// (corrects a device clock that is behind). Nothing extends the window: an offer received with
// 3 s left shows 3 s, and one already past its deadline (as far as this device can tell) is
// shown as expired at once. A device clock that is ahead without server bounds therefore only
// ever shortens the window; the server stays authoritative (accept refuses an expired attempt,
// and the sweep advances it whether or not any app reports).
export function computeOfferDeadline(
  offer: OfferTimestamps,
  firstSeenAtMs: number,
  timeoutSeconds = PROVIDER_OFFER_TIMEOUT_SECONDS,
  clock: ClockBounds | null = null,
): OfferDeadline {
  const providerWindowMs = Math.max(1, timeoutSeconds) * 1000
  const offeredAtMs = parseServerTimestampMs(offer.offered_at)
  const expiresAtMs = parseServerTimestampMs(offer.expires_at)

  if (offeredAtMs == null || expiresAtMs == null || expiresAtMs <= offeredAtMs) {
    // Not a valid server offer row (the offer view always has both timestamps).
    const deadlineMs = firstSeenAtMs + providerWindowMs
    return { deadlineMs, reportAtMs: deadlineMs + TIMEOUT_REPORT_MARGIN_MS, windowMs: providerWindowMs }
  }

  const serverDeadlineMs = Math.min(expiresAtMs, offeredAtMs + providerWindowMs)
  const windowMs = serverDeadlineMs - offeredAtMs
  const listedLoMs = offeredAtMs - firstSeenAtMs
  const loMs = Math.max(clock?.loMs ?? 0, listedLoMs)
  const hiMs = Math.max(clock?.hiMs ?? 0, loMs)
  return {
    deadlineMs: serverDeadlineMs - hiMs,
    reportAtMs: serverDeadlineMs - loMs + TIMEOUT_REPORT_MARGIN_MS,
    windowMs,
  }
}

// Why an offer left the provider's offer list.
export function classifyOfferRemoval(deadlineMs: number, nowMs: number): 'timeout' | 'withdrawn' {
  return nowMs >= deadlineMs - OFFER_WITHDRAWN_GRACE_MS ? 'timeout' : 'withdrawn'
}

export function shouldReportOfferTimeout(reportAtMs: number, nowMs: number): boolean {
  return nowMs >= reportAtMs && nowMs - reportAtMs <= STALE_TIMEOUT_REPORT_MS
}

export function isOfferExpired(deadline: Pick<OfferDeadline, 'deadlineMs'> | null | undefined, nowMs: number): boolean {
  return !!deadline && nowMs >= deadline.deadlineMs
}

export function remainingOfferSeconds(deadline: OfferDeadline | null, nowMs: number, fallbackSeconds = PROVIDER_OFFER_TIMEOUT_SECONDS): number {
  if (!deadline) return fallbackSeconds
  const windowSeconds = Math.max(1, Math.round(deadline.windowMs / 1000))
  return Math.min(windowSeconds, Math.max(0, Math.ceil((deadline.deadlineMs - nowMs) / 1000)))
}
