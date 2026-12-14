// APNs provider authentication token (JWT) reuse.
//
// Apple: "Refresh your token no more than once every 20 minutes and no less than once every
// 60 minutes. APNs rejects any request whose token contains a timestamp that's more than one
// hour old. Similarly, APNs report an error if you use a new token more than once every
// 20 minutes on the same connection." Signing a fresh token for every request makes APNs
// answer 429 TooManyProviderTokenUpdates once a warm runtime reuses its connection.
//
// One cache instance lives at module scope of the Edge Function, i.e. per runtime isolate.
// It is NOT shared between isolates: every cold start signs its own token. That is within
// Apple's rule because each isolate has its own connections; it is not a global guarantee.
//
// The cache never logs or returns token material except to the caller that sends it to APNs.

export const APNS_TOKEN_REFRESH_AFTER_MS = 45 * 60 * 1000
// Apple's minimum interval between token updates on one connection.
export const APNS_TOKEN_MIN_RENEWAL_MS = 20 * 60 * 1000
// Hard ceiling (Apple rejects tokens older than 60 minutes); never serve a token older than this.
export const APNS_TOKEN_MAX_AGE_MS = 55 * 60 * 1000

export type ApnsProviderCredentials = {
  privateKeyPem: string
  keyId: string
  teamId: string
}

export type ApnsProviderToken = {
  token: string
  // Diagnostics only (safe to log): per-isolate generation counter and token age.
  generation: number
  ageSeconds: number
}

export type ApnsProviderTokenRefreshReason = 'cold_start' | 'age' | 'expired_report' | 'credentials_changed'

type CacheEntry = {
  token: string
  identity: string
  issuedAtMonotonicMs: number
  generation: number
}

type CacheOptions = {
  // Signs a token with the given iat (seconds since the epoch).
  sign: (credentials: ApnsProviderCredentials, issuedAtSeconds: number) => Promise<string>
  // Monotonic clock for token age (not affected by wall-clock jumps).
  monotonicNowMs?: () => number
  wallClockSeconds?: () => number
  refreshAfterMs?: number
  onRefresh?: (event: { generation: number; reason: ApnsProviderTokenRefreshReason }) => void
}

function credentialIdentity(credentials: ApnsProviderCredentials): string {
  return `${credentials.teamId}\u0000${credentials.keyId}\u0000${credentials.privateKeyPem}`
}

export function createApnsProviderTokenCache(options: CacheOptions) {
  const monotonicNowMs = options.monotonicNowMs ?? (() => performance.now())
  const wallClockSeconds = options.wallClockSeconds ?? (() => Math.floor(Date.now() / 1000))
  const refreshAfterMs = Math.min(
    Math.max(options.refreshAfterMs ?? APNS_TOKEN_REFRESH_AFTER_MS, APNS_TOKEN_MIN_RENEWAL_MS),
    APNS_TOKEN_MAX_AGE_MS,
  )

  let current: CacheEntry | null = null
  let refreshRequested = false
  let inflight: { identity: string; promise: Promise<CacheEntry> } | null = null
  let generation = 0

  const ageMs = (entry: CacheEntry) => Math.max(0, monotonicNowMs() - entry.issuedAtMonotonicMs)
  const view = (entry: CacheEntry): ApnsProviderToken => ({
    token: entry.token,
    generation: entry.generation,
    ageSeconds: Math.floor(ageMs(entry) / 1000),
  })

  function refreshReason(identity: string): ApnsProviderTokenRefreshReason | null {
    if (!current) return 'cold_start'
    if (current.identity !== identity) return 'credentials_changed'
    if (ageMs(current) >= refreshAfterMs) return 'age'
    if (refreshRequested) return 'expired_report'
    return null
  }

  async function get(credentials: ApnsProviderCredentials): Promise<ApnsProviderToken> {
    const identity = credentialIdentity(credentials)
    const reason = refreshReason(identity)
    if (!reason && current) return view(current)

    // Single flight: concurrent callers share one signing operation.
    if (inflight && inflight.identity === identity) return view(await inflight.promise)

    const previous = current
    const promise = (async () => {
      const token = await options.sign(credentials, wallClockSeconds())
      const entry: CacheEntry = {
        token,
        identity,
        issuedAtMonotonicMs: monotonicNowMs(),
        generation: ++generation,
      }
      current = entry
      refreshRequested = false
      options.onRefresh?.({ generation: entry.generation, reason: reason ?? 'cold_start' })
      return entry
    })()
    inflight = { identity, promise }

    try {
      return view(await promise)
    } catch (error) {
      // A failed signing is not cached. A previous token for the same credentials stays usable
      // while it is still inside Apple's validity window.
      if (previous && previous.identity === identity && ageMs(previous) < APNS_TOKEN_MAX_AGE_MS) {
        return view(previous)
      }
      throw error
    } finally {
      if (inflight?.promise === promise) inflight = null
    }
  }

  // Called with the APNs rejection of a request that used `token`. Only ExpiredProviderToken
  // can trigger a renewal, and only once the token is old enough that renewing it respects
  // Apple's 20-minute minimum. 429 TooManyProviderTokenUpdates and InvalidProviderToken never
  // trigger a renewal (renewing would make the former worse; the latter is a configuration error).
  function reportRejection(token: string, status: number, reason: string | null): boolean {
    if (status !== 403 || reason !== 'ExpiredProviderToken') return false
    if (!current || current.token !== token) return false
    if (ageMs(current) < APNS_TOKEN_MIN_RENEWAL_MS) return false
    refreshRequested = true
    return true
  }

  return { get, reportRejection }
}

export type ApnsProviderTokenCache = ReturnType<typeof createApnsProviderTokenCache>
