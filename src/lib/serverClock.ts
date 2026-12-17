// Server clock estimate for the provider offer countdown.
//
// Offer deadlines are server timestamps (dispatch_attempts.created_at / expires_at). Comparing
// them with the device clock is wrong by whatever the device clock is off. Every Supabase API
// response carries an HTTP Date header (server time, whole seconds); together with the local
// send/receive times it bounds the offset theta = server time - device time:
//
//   server time when the header was generated is in [D, D + 1 s), and that moment lies between
//   the local send time S and receive time R, so   D - R  <=  theta  <  D + 1 s - S.
//
// Successive samples are intersected (tighter bounds); a sample that contradicts the current
// bounds (device clock changed) replaces them. When no header is readable (for example if the
// gateway does not expose Date to the browser), there is no estimate and callers fall back to
// the device clock. The server stays authoritative for expiry either way: this only decides
// what the provider UI shows and when it reports a timeout.

export type ServerClockBounds = {
  // theta lower / upper bound in ms (server time = device time + theta).
  loMs: number
  hiMs: number
}

// A sample whose round trip took longer than this is too imprecise to be useful.
const MAX_SAMPLE_RTT_MS = 5_000
// Bounds older than this are dropped (device clock may have been adjusted meanwhile).
const MAX_BOUNDS_AGE_MS = 15 * 60_000

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
}
// RFC 9110 IMF-fixdate, e.g. "Thu, 17 Dec 2026 08:43:14 GMT" (no implicit Date parsing).
const IMF_FIXDATE = /^[A-Za-z]{3}, (\d{2}) ([A-Za-z]{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/

export function parseHttpDateMs(value: string | null | undefined): number | null {
  if (!value) return null
  const match = IMF_FIXDATE.exec(value.trim())
  if (!match) return null
  const [, d, mon, y, h, mi, s] = match
  const month = MONTHS[mon.toLowerCase()]
  if (month === undefined) return null
  const ms = Date.UTC(Number(y), month, Number(d), Number(h), Number(mi), Number(s))
  return Number.isFinite(ms) ? ms : null
}

let bounds: (ServerClockBounds & { updatedAtMs: number }) | null = null

export function recordServerDateSample(dateHeader: string | null | undefined, sentAtMs: number, receivedAtMs: number): void {
  const serverMs = parseHttpDateMs(dateHeader)
  if (serverMs == null) return
  if (!(receivedAtMs >= sentAtMs) || receivedAtMs - sentAtMs > MAX_SAMPLE_RTT_MS) return
  const loMs = serverMs - receivedAtMs
  const hiMs = serverMs + 1000 - sentAtMs
  if (bounds && receivedAtMs - bounds.updatedAtMs <= MAX_BOUNDS_AGE_MS) {
    const lo = Math.max(bounds.loMs, loMs)
    const hi = Math.min(bounds.hiMs, hiMs)
    if (lo < hi) {
      bounds = { loMs: lo, hiMs: hi, updatedAtMs: receivedAtMs }
      return
    }
  }
  bounds = { loMs, hiMs, updatedAtMs: receivedAtMs }
}

export function getServerClockBounds(nowMs: number = Date.now()): ServerClockBounds | null {
  if (!bounds) return null
  if (nowMs - bounds.updatedAtMs > MAX_BOUNDS_AGE_MS || nowMs < bounds.updatedAtMs - MAX_BOUNDS_AGE_MS) return null
  return { loMs: bounds.loMs, hiMs: bounds.hiMs }
}

// Best estimate of the server's current time (device time when no estimate is available).
export function estimatedServerNowMs(nowMs: number = Date.now()): number {
  const b = getServerClockBounds(nowMs)
  return b ? nowMs + Math.round((b.loMs + b.hiMs) / 2) : nowMs
}

export function resetServerClockForTests(): void {
  bounds = null
}

// fetch wrapper for the Supabase client: records a clock sample from responses of the
// Supabase origin, otherwise a transparent pass-through (never alters requests or responses).
export function createServerClockFetch(baseFetch: typeof fetch, supabaseUrl: string): typeof fetch {
  let origin: string | null = null
  try {
    origin = new URL(supabaseUrl).origin
  } catch {
    origin = null
  }
  return async (input, init) => {
    const sentAtMs = Date.now()
    const response = await baseFetch(input, init)
    try {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (origin && url.startsWith(origin)) {
        recordServerDateSample(response.headers.get('date'), sentAtMs, Date.now())
      }
    } catch {
      // clock sampling must never affect the request
    }
    return response
  }
}
