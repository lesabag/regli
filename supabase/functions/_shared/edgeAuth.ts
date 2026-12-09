// Caller authentication for Edge Functions that run with verify_jwt = false.
//
// Runtime-neutral (no Deno or URL imports) so the exact same code runs in Deno and
// in the Node test harness. Every network dependency is injected.
//
// Caller kinds:
//   internal  - a server-side Supabase credential:
//                 a) the service key injected into this Edge Function runtime
//                    (function-to-function calls), compared in constant time, or
//                 b) a legacy service_role JWT (the production cron contract), accepted
//                    only after Supabase Auth itself confirms it on an admin-only
//                    endpoint. Unverified JWT claims are never trusted on their own.
//   user      - a signed-in user whose access token Supabase Auth verified.
//   anonymous - anything else (missing, malformed, anon key, forged, expired).
//
// Tokens are never logged or returned.

export type EdgeCaller =
  | { kind: 'internal'; via: 'runtime_service_key' | 'verified_service_role_jwt' }
  | { kind: 'user'; userId: string }
  | { kind: 'anonymous'; reason: string }

export type EdgeAuthDeps = {
  supabaseUrl: string
  anonKey: string
  runtimeServiceKey: string
  fetch: typeof fetch
  // Auth calls that do not answer in time are treated as authentication failures.
  authTimeoutMs?: number
}

const DEFAULT_AUTH_TIMEOUT_MS = 5000

// Admin-only Auth endpoint used as a credential probe. The nil UUID never exists, so a
// valid admin credential gets 404 user_not_found and no user data is ever read.
const SERVICE_ROLE_PROBE_PATH = '/auth/v1/admin/users/00000000-0000-0000-0000-000000000000'

export function edgeAuthDepsFromEnv(
  getEnv: (name: string) => string | undefined,
  fetchImpl: typeof fetch = fetch,
): EdgeAuthDeps | null {
  const supabaseUrl = getEnv('SUPABASE_URL')
  const anonKey = getEnv('SUPABASE_ANON_KEY')
  const runtimeServiceKey = getEnv('SUPABASE_SERVICE_ROLE_KEY')
  if (!supabaseUrl || !anonKey || !runtimeServiceKey) return null
  return { supabaseUrl: supabaseUrl.replace(/\/+$/, ''), anonKey, runtimeServiceKey, fetch: fetchImpl }
}

export function bearerToken(req: Request): string | null {
  const header = req.headers.get('Authorization') ?? req.headers.get('authorization')
  if (!header) return null
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header)
  return match ? match[1] : null
}

export function constantTimeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a)
  const right = new TextEncoder().encode(b)
  let diff = left.length ^ right.length
  const length = Math.max(left.length, right.length)
  for (let i = 0; i < length; i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0)
  }
  return diff === 0
}

// Routing hint only. The result is never used as proof of identity.
export function unverifiedJwtRole(token: string): string | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
    const claims = JSON.parse(atob(padded)) as { role?: unknown }
    return typeof claims.role === 'string' ? claims.role : null
  } catch {
    return null
  }
}

async function confirmServiceRoleWithAuth(token: string, deps: EdgeAuthDeps): Promise<boolean> {
  try {
    const res = await deps.fetch(`${deps.supabaseUrl}${SERVICE_ROLE_PROBE_PATH}`, {
      method: 'GET',
      headers: { apikey: token, Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(deps.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS),
    })
    if (res.status !== 404) return false
    const body = (await res.json().catch(() => null)) as { error_code?: unknown; msg?: unknown } | null
    return body?.error_code === 'user_not_found'
  } catch {
    return false
  }
}

async function verifiedUserId(token: string, deps: EdgeAuthDeps): Promise<string | null> {
  try {
    const res = await deps.fetch(`${deps.supabaseUrl}/auth/v1/user`, {
      method: 'GET',
      headers: { apikey: deps.anonKey, Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(deps.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS),
    })
    if (res.status !== 200) return null
    const body = (await res.json().catch(() => null)) as { id?: unknown } | null
    return typeof body?.id === 'string' && body.id.length > 0 ? body.id : null
  } catch {
    return null
  }
}

export async function resolveEdgeCaller(req: Request, deps: EdgeAuthDeps): Promise<EdgeCaller> {
  const token = bearerToken(req)
  if (!token) return { kind: 'anonymous', reason: 'missing_bearer' }

  if (constantTimeEqual(token, deps.runtimeServiceKey)) {
    return { kind: 'internal', via: 'runtime_service_key' }
  }

  const claimedRole = unverifiedJwtRole(token)
  if (claimedRole === 'service_role') {
    return (await confirmServiceRoleWithAuth(token, deps))
      ? { kind: 'internal', via: 'verified_service_role_jwt' }
      : { kind: 'anonymous', reason: 'service_role_not_verified' }
  }
  if (claimedRole === null || claimedRole === 'anon') {
    return { kind: 'anonymous', reason: claimedRole === 'anon' ? 'anon_key' : 'not_a_user_token' }
  }

  const userId = await verifiedUserId(token, deps)
  return userId ? { kind: 'user', userId } : { kind: 'anonymous', reason: 'user_not_verified' }
}

export function describeCaller(caller: EdgeCaller): Record<string, string> {
  if (caller.kind === 'internal') return { caller: 'internal', via: caller.via }
  if (caller.kind === 'user') return { caller: 'user', userId: caller.userId }
  return { caller: 'anonymous', reason: caller.reason }
}

// ---------------------------------------------------------------------------
// Action-specific user policies (pure, no I/O)
// ---------------------------------------------------------------------------

export type PolicyDecision =
  | { allowed: true; alreadyActive?: boolean }
  | { allowed: false; status: number; error: string }

export type StartDispatchRequestRow = {
  client_id?: string | null
  status?: string | null
  walker_id?: string | null
  booking_timing?: string | null
  scheduled_for?: string | null
  dispatch_state?: string | null
  smart_dispatch_state?: string | null
  payment_status?: string | null
  stripe_payment_intent_id?: string | null
}

const NOT_FOUND: PolicyDecision = { allowed: false, status: 404, error: 'walk_request not found' }

// A signed-in client may (re)start dispatch only for their own open, unassigned, paid
// booking, and only once its dispatch window is open. It never resets an active
// dispatch and never mutates state on denial (internal callers keep the existing
// repair/cancel behavior).
export function evaluateUserStartDispatch(
  row: StartDispatchRequestRow,
  userId: string,
  nowMs: number,
  scheduledLeadMinutes: number,
): PolicyDecision {
  if (!row.client_id || row.client_id !== userId) return NOT_FOUND
  if (row.status !== 'open') return { allowed: false, status: 409, error: 'request is not open' }
  if (row.walker_id) return { allowed: false, status: 409, error: 'request already assigned' }
  const paymentReady = row.payment_status === 'authorized' || row.payment_status === 'requires_capture'
  if (!paymentReady || !row.stripe_payment_intent_id) {
    return { allowed: false, status: 409, error: 'payment authorization required before dispatch' }
  }
  if (row.booking_timing === 'scheduled') {
    const scheduledAt = row.scheduled_for ? new Date(row.scheduled_for).getTime() : NaN
    if (Number.isNaN(scheduledAt)) return { allowed: false, status: 409, error: 'scheduled_for is invalid' }
    if (nowMs < scheduledAt - scheduledLeadMinutes * 60 * 1000) {
      return { allowed: false, status: 409, error: 'scheduled dispatch window not started' }
    }
  }
  if (row.dispatch_state === 'dispatched' || row.smart_dispatch_state === 'dispatching') {
    return { allowed: true, alreadyActive: true }
  }
  return { allowed: true }
}

export function evaluateUserOwnsRequest(row: { client_id?: string | null } | null, userId: string): PolicyDecision {
  return row?.client_id && row.client_id === userId ? { allowed: true } : NOT_FOUND
}
