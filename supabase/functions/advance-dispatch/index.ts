import { serve } from 'https://deno.land/std@0.224.0/http/server.ts'
import { corsHeaders } from '../_shared/cors.ts'
import {
  createAdminClient,
  jsonResponse,
  normalizeTimeoutSeconds,
} from '../_shared/dispatch.ts'
import { describeCaller, edgeAuthDepsFromEnv, evaluateUserOwnsRequest, resolveEdgeCaller } from '../_shared/edgeAuth.ts'

type AdvanceDispatchBody = {
  requestId?: string
  timeoutSeconds?: number
  limit?: number
}

type PendingAttemptRow = {
  request_id: string
  expires_at?: string | null
  status?: string | null
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    if (req.method !== 'POST') {
      return jsonResponse(405, { ok: false, error: 'Method not allowed' }, corsHeaders)
    }

    const authDeps = edgeAuthDepsFromEnv((name) => Deno.env.get(name))
    if (!authDeps) {
      return jsonResponse(500, { ok: false, error: 'Server misconfigured' }, corsHeaders)
    }
    const caller = await resolveEdgeCaller(req, authDeps)
    if (caller.kind === 'anonymous') {
      console.warn('[advance-dispatch] rejected unauthenticated caller', describeCaller(caller))
      return jsonResponse(401, { ok: false, error: 'Unauthorized' }, corsHeaders)
    }
    const isInternalCaller = caller.kind === 'internal'

    const body = (await req.json().catch(() => ({}))) as AdvanceDispatchBody
    const requestId = String(body.requestId ?? '').trim()
    // Users only nudge their own request with the default offer timeout; timeout and
    // batch limit overrides are internal-only.
    const timeoutSeconds = isInternalCaller ? normalizeTimeoutSeconds(body.timeoutSeconds, 20) : 20
    const limit =
      isInternalCaller && typeof body.limit === 'number' && Number.isFinite(body.limit)
        ? Math.max(1, Math.min(200, Math.floor(body.limit)))
        : 50

    if (!isInternalCaller && !requestId) {
      console.warn('[advance-dispatch] batch mode denied for user caller', describeCaller(caller))
      return jsonResponse(403, { ok: false, error: 'Forbidden' }, corsHeaders)
    }

    const supabase = createAdminClient()

    if (caller.kind === 'user') {
      const { data: ownerRow, error: ownerError } = await supabase
        .from('walk_requests')
        .select('id, client_id')
        .eq('id', requestId)
        .maybeSingle()
      const decision = ownerError ? null : evaluateUserOwnsRequest(ownerRow, caller.userId)
      console.log('[advance-dispatch] user authorization', {
        requestId,
        userId: caller.userId,
        allowed: decision?.allowed ?? false,
        lookupError: ownerError?.message ?? null,
      })
      if (!decision) {
        return jsonResponse(500, { ok: false, error: 'failed to load walk_request' }, corsHeaders)
      }
      if (!decision.allowed) {
        return jsonResponse(decision.status, { ok: false, error: decision.error }, corsHeaders)
      }
    }

    if (requestId) {
      console.log('[advance-dispatch] single request advance', {
        requestId,
        timeoutSeconds,
      })

      const { data, error } = await supabase.rpc('advance_dispatch_request', {
        p_request_id: requestId,
        p_timeout_seconds: timeoutSeconds,
      })

      if (error) {
        console.error('[advance-dispatch] failed single request advance', {
          requestId,
          timeoutSeconds,
          error: error.message,
        })
        return jsonResponse(
          500,
          {
            ok: false,
            error: 'failed to advance dispatch request',
            details: error.message,
          },
          corsHeaders,
        )
      }

      return jsonResponse(
        200,
        {
          ok: true,
          mode: 'single',
          requestId,
          result: data,
        },
        corsHeaders,
      )
    }

    const nowIso = new Date().toISOString()

    const { data: expiredRows, error: expiredQueryError } = await supabase
      .from('dispatch_attempts')
      .select('request_id, expires_at, status')
      .eq('status', 'pending')
      .lte('expires_at', nowIso)
      .order('expires_at', { ascending: true })
      .limit(limit)

    if (expiredQueryError) {
      return jsonResponse(
        500,
        {
          ok: false,
          error: 'failed to fetch expired attempts',
          details: expiredQueryError.message,
        },
        corsHeaders,
      )
    }

    const uniqueRequestIds = [
      ...new Set((expiredRows ?? []).map((row: PendingAttemptRow) => row.request_id)),
    ]

    console.log('[advance-dispatch] expired pending attempts scanned', {
      nowIso,
      timeoutSeconds,
      rawExpiredRowCount: (expiredRows ?? []).length,
      uniqueRequestCount: uniqueRequestIds.length,
      requestIds: uniqueRequestIds,
    })

    const results: Array<Record<string, unknown>> = []

    for (const expiredRequestId of uniqueRequestIds) {
      console.log('[advance-dispatch] batch request advance', {
        requestId: expiredRequestId,
        timeoutSeconds,
      })

      const { data, error } = await supabase.rpc('advance_dispatch_request', {
        p_request_id: expiredRequestId,
        p_timeout_seconds: timeoutSeconds,
      })

      if (error) {
        console.error('[advance-dispatch] failed batch request advance', {
          requestId: expiredRequestId,
          timeoutSeconds,
          error: error.message,
        })
      } else {
        console.log('[advance-dispatch] batch request advance result', {
          requestId: expiredRequestId,
          timeoutSeconds,
          result: data,
        })
      }

      results.push({
        requestId: expiredRequestId,
        ok: !error,
        result: error ? null : data,
        error: error?.message ?? null,
      })
    }

    return jsonResponse(
      200,
      {
        ok: true,
        mode: 'batch',
        timeoutSeconds,
        scannedCount: uniqueRequestIds.length,
        results,
      },
      corsHeaders,
    )
  } catch (error) {
    return jsonResponse(
      500,
      {
        ok: false,
        error: 'Unexpected advance-dispatch error',
        details: error instanceof Error ? error.message : String(error),
      },
      corsHeaders,
    )
  }
})
