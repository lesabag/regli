import { serve } from 'https://deno.land/std@0.177.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.100.0'
import { planTargetedPushDelivery, resolvePushLanguage } from '../_shared/pushDelivery.ts'
import { buildPushEnvelope, buildPushDedupKey, getPushDedupWindowMs } from '../_shared/pushNotifications.ts'
import { getPushCopy, normalizePushRecipientRole, type PushRecipientRole } from '../_shared/pushCopy.ts'
import { createApnsProviderTokenCache } from '../_shared/apnsProviderToken.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const APNS_HOSTS = {
  sandbox: 'https://api.sandbox.push.apple.com',
  production: 'https://api.push.apple.com',
} as const

const SAFE_PUSH_COPY_FALLBACKS: Record<string, { title: string; body: string }> = {
  new_dispatch_offer: {
    title: 'New request nearby',
    body: 'A new customer is looking for help right now.',
  },
  dispute_update: {
    title: 'Dispute update',
    body: 'A booking issue needs review.',
  },
  payout_update: {
    title: 'Payment received',
    body: 'Your earnings were sent to your payout account.',
  },
  payment_received: {
    title: 'Payment received',
    body: 'Your earnings were sent to your payout account.',
  },
  tip_received: {
    title: 'You received a tip',
    body: 'The client added a tip for your service.',
  },
  client_confirmation: {
    title: 'You can start',
    body: 'The client confirmed arrival. You can start the service now.',
  },
  rating_reminder: {
    title: 'You received a rating',
    body: 'Great work! Your new rating was added to your profile.',
  },
  five_star_rating: {
    title: 'You received 5 stars',
    body: 'Great work! Your new rating was added to your profile.',
  },
}

type ApnsEnvironment = keyof typeof APNS_HOSTS
type PushInstallSource = 'xcode_debug' | 'testflight' | 'app_store' | 'unknown'
type PushTokenRow = {
  token: string
  user_id: string
  platform: string
  environment: string | null
  install_source: string | null
}

// Module scope = one runtime isolate. The signed APNs provider token is reused across requests
// served by this isolate (see _shared/apnsProviderToken.ts); it is not shared between isolates.
const apnsProviderTokens = createApnsProviderTokenCache({
  sign: (credentials, issuedAtSeconds) =>
    createApnsJwt(credentials.privateKeyPem, credentials.keyId, credentials.teamId, issuedAtSeconds),
  onRefresh: ({ generation, reason }) => {
    console.log('[Push] APNS provider token issued', { generation, reason })
  },
})

const PROVIDER_NOTIFICATION_SOUND_TYPES = new Set([
  'new_dispatch_offer',
  'client_confirmation',
  'payment_received',
  'tip_received',
  'five_star_rating',
  'rating_reminder',
])

/**
 * send-push-notification
 *
 * Sends an APNs push notification to all walkers (or a specific user).
 * Also creates in-app notification records for broadcast notifications
 * (new job requests sent to all online walkers).
 *
 * Request body:
 *   { title, body, targetUserId?, data?, createInAppNotification?, badge? }
 *
 * If targetUserId is omitted, sends to ALL online walker push tokens
 * AND creates in-app notifications for all online walkers.
 */
serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
    const apnsPrivateKey = Deno.env.get('APNS_PRIVATE_KEY')
    const apnsKeyId = Deno.env.get('APNS_KEY_ID')
    const apnsTeamId = Deno.env.get('APNS_TEAM_ID')
    const apnsBundleId = Deno.env.get('APNS_BUNDLE_ID')
    const apnsEnvironment = getApnsEnvironment(Deno.env.get('APNS_ENVIRONMENT'))
    const hasApnsConfig = !!(
      apnsPrivateKey &&
      apnsKeyId &&
      apnsTeamId &&
      apnsBundleId
    )

    if (!supabaseUrl || !serviceRoleKey) {
      return jsonResp({ error: 'Server misconfigured (supabase)' }, 500)
    }

    const authHeader = req.headers.get('Authorization')
    const internalAuthHeader = `Bearer ${serviceRoleKey}`
    const isInternalServiceCall = authHeader === internalAuthHeader

    if (!authHeader) {
      return jsonResp({ error: 'Missing authorization' }, 401)
    }

    if (!isInternalServiceCall) {
      const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY') || ''
      const supabaseUser = createClient(supabaseUrl, supabaseAnonKey, {
        global: { headers: { Authorization: authHeader } },
      })
      const { data: { user }, error: authError } = await supabaseUser.auth.getUser()
      if (authError || !user) {
        return jsonResp({ error: 'Invalid token' }, 401)
      }
    }

    let body: {
      title?: string
      body?: string
      targetUserId?: string
      source?: string
      data?: Record<string, string | number | boolean | null | undefined>
      badge?: number
      createInAppNotification?: boolean
      inAppType?: string
      inAppTitle?: string
      inAppMessage?: string
      notificationType?: string
      relatedJobId?: string
      deepLink?: string
    }
    try {
      body = await req.json()
    } catch {
      return jsonResp({ error: 'Invalid request body' }, 400)
    }

    const { title, body: notifBody, targetUserId, data: notifData } = body

    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey)
    const notificationType =
      body.notificationType ?? body.inAppType ?? readString(notifData?.type) ?? 'new_request'
    const disputeEventType =
      readDisputeEventType(notifData?.disputeEventType) ??
      readDisputeEventType(notifData?.dispute_event_type)
    const requestSource = readString(body.source) ?? readString(notifData?.source) ?? null
    const resolvedRelatedJobId =
      body.relatedJobId ??
      readString(notifData?.jobId) ??
      readString(notifData?.related_job_id) ??
      null

    if (notificationType === 'dispute_update' && (!disputeEventType || !resolvedRelatedJobId)) {
      console.warn('[dispute-notify] skipped invalid dispute notification', {
        notificationType,
        targetUserId: targetUserId ?? null,
        relatedJobId: resolvedRelatedJobId,
        disputeEventType,
        source: requestSource,
      })
      return jsonResp({
        ok: true,
        sent: 0,
        notified: 0,
        skipped: true,
        reason: 'missing_dispute_context',
      }, 200)
    }

    if (!targetUserId && notificationType === 'dispute_update') {
      const { data: adminRows, error: adminError } = await supabaseAdmin
        .from('profiles')
        .select('id')
        .eq('is_admin', true)

      if (adminError) {
        console.warn('[dispute-notify] admin lookup failed', {
          notificationType,
          relatedJobId: body.relatedJobId ?? null,
          disputeEventType,
          source: requestSource,
          error: adminError.message,
        })
        return jsonResp({ ok: false, error: adminError.message }, 500)
      }

      const adminIds = ((adminRows as Array<{ id: string }> | null) ?? [])
        .map((row) => row.id)
        .filter((value) => typeof value === 'string' && value.length > 0)

      if (adminIds.length === 0) {
        console.warn('[dispute-notify] no admin recipients found', {
          notificationType,
          relatedJobId: body.relatedJobId ?? null,
          disputeEventType,
          source: requestSource,
          adminRows: adminRows ?? [],
        })
        return jsonResp({
          ok: true,
          sent: 0,
          notified: 0,
          message: 'No admin recipients found',
        }, 200)
      }

      let sent = 0
      let notified = 0

      for (const adminId of adminIds) {
        const response = await fetch(`${supabaseUrl}/functions/v1/send-push-notification`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${serviceRoleKey}`,
            apikey: serviceRoleKey,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            ...body,
            targetUserId: adminId,
            createInAppNotification: true,
            inAppType: 'dispute_update',
            notificationType: 'dispute_update',
            data: {
              ...(notifData ?? {}),
              disputeEventType: disputeEventType ?? undefined,
              source: requestSource ?? undefined,
            },
          }),
        })

        let responseBody: Record<string, unknown> | null = null
        try {
          responseBody = await response.json() as Record<string, unknown>
        } catch {
          responseBody = null
        }

        if (!response.ok) {
          console.warn('[dispute-notify] admin dispute delivery failed', {
            adminId,
            notificationType,
            relatedJobId: body.relatedJobId ?? null,
            disputeEventType,
            source: requestSource,
            status: response.status,
            responseBody,
          })
          continue
        }

        sent += typeof responseBody?.sent === 'number' ? responseBody.sent : 0
        notified += typeof responseBody?.notified === 'number' ? responseBody.notified : 1
      }

      return jsonResp({
        ok: true,
        sent,
        notified,
        adminCount: adminIds.length,
      }, 200)
    }

    const appLanguage = readString(notifData?.appLanguage) ?? readString(notifData?.app_language) ?? null
    const payloadProfileLanguage = readString(notifData?.profileLanguage) ?? readString(notifData?.profile_language) ?? null
    const targetProfileSnapshot = targetUserId
      ? await getTargetUserProfileSnapshot(supabaseAdmin, targetUserId)
      : null
    const targetRoleRaw = targetProfileSnapshot?.role ?? null
    const recipientRole: PushRecipientRole | null = normalizePushRecipientRole(targetRoleRaw)
    const languageResolution = targetUserId
      ? resolvePushLanguage({
          profileLanguage: targetProfileSnapshot?.language ?? null,
          metadataLanguage: await getTargetUserPreferredLanguage(supabaseAdmin, targetUserId),
          payloadProfileLanguage,
          appLanguage,
        })
      : resolvePushLanguage({
          payloadProfileLanguage,
          appLanguage,
        })
    const resolvedLanguage = languageResolution.resolvedLanguage
    console.log(`[Push] targetUserId=${targetUserId ?? '<broadcast>'}`)
    console.log(`[Push] resolvedLanguage=${resolvedLanguage}`)
    console.log(`[Push] source=${languageResolution.source}`)
    console.log(`[Push] notificationType=${notificationType}`)

    const safeEnglishCopy = SAFE_PUSH_COPY_FALLBACKS[notificationType] ?? {
      title: 'Notification',
      body: 'Open Regli for details.',
    }

    let localizedCopy: ReturnType<typeof getPushCopy> = null
    try {
      localizedCopy = getPushCopy(notificationType, {
        language: resolvedLanguage,
        recipientRole,
        providerName: readString(notifData?.providerName) ?? readString(notifData?.provider_name) ?? null,
        walkerName: readString(notifData?.walkerName) ?? readString(notifData?.walker_name) ?? null,
        amountText: readString(notifData?.amountText) ?? readString(notifData?.amount_text) ?? null,
        ratingText: readString(notifData?.ratingText) ?? readString(notifData?.rating_text) ?? null,
        serviceType: readString(notifData?.serviceType) ?? readString(notifData?.service_type) ?? null,
        disputeEventType,
      })
    } catch {
      localizedCopy = null
    }

    const hasLocalizedCopy = !!(localizedCopy?.title?.trim() && localizedCopy?.body?.trim())
    if (hasLocalizedCopy) {
      console.log('[Push] localized copy resolved')
    } else {
      console.log('[Push] localized copy fallback used')
    }

    const effectiveTitle =
      readString(title) ??
      readString(localizedCopy?.title) ??
      safeEnglishCopy.title
    const effectiveBody =
      readString(notifBody) ??
      readString(localizedCopy?.body) ??
      safeEnglishCopy.body

    console.log('[Push] copy resolved', {
      notificationType,
      targetUserId: targetUserId ?? null,
      targetRole: targetRoleRaw,
      recipientRole,
      resolvedLanguage,
      languageSource: languageResolution.source,
      titlePreview: effectiveTitle.length > 80 ? `${effectiveTitle.slice(0, 80)}…` : effectiveTitle,
      bodyPreview: effectiveBody.length > 120 ? `${effectiveBody.slice(0, 120)}…` : effectiveBody,
      titleSource: readString(title) ? 'caller' : readString(localizedCopy?.title) ? 'localized' : 'fallback',
    })

    const envelope = buildPushEnvelope({
      type: notificationType,
      title: effectiveTitle,
      body: effectiveBody,
      relatedJobId: resolvedRelatedJobId,
      deepLink: body.deepLink ?? readString(notifData?.deepLink) ?? readString(notifData?.deep_link) ?? null,
      dedupId: readString(notifData?.dedupId) ?? readString(notifData?.dedup_id) ?? null,
    })
    const dedupKey = buildPushDedupKey(envelope)
    const dedupWindowMs = getPushDedupWindowMs(envelope.type)

    let walkerIds: string[] = []
    let createdTargetInAppNotification = false

    let query = supabaseAdmin
      .from('push_tokens')
      .select('token, user_id, platform, environment, install_source')
      .eq('enabled', true)

    if (targetUserId) {
      const deliveryPlan = planTargetedPushDelivery({
        targetUserId,
        notificationType,
        createInAppNotification: body.createInAppNotification,
      })
      const shouldCreateTargetInAppNotification = deliveryPlan.shouldCreateBell

      if (shouldCreateTargetInAppNotification) {
        const inAppType = body.inAppType || envelope.type || notificationType
        const inAppTitle = body.inAppTitle || effectiveTitle
        const inAppMessage = body.inAppMessage || effectiveBody
        console.log(`[Push] creating bell notification targetUserId=${targetUserId}`)

        const { error: insertErr } = await supabaseAdmin
          .from('notifications')
          .insert({
            user_id: targetUserId,
            type: inAppType,
            title: inAppTitle,
            message: inAppMessage,
            related_job_id: envelope.related_job_id,
            is_read: false,
          })

        if (insertErr) {
          console.error(`[Push] bell notification failed targetUserId=${targetUserId} error=${insertErr.message}`)
          return jsonResp({
            ok: false,
            error: insertErr.message,
            targetUserId,
            notificationType: inAppType,
          }, insertErr.code === '23505' ? 409 : 500)
        }

        createdTargetInAppNotification = true
        console.log(`[Push] bell notification created targetUserId=${targetUserId}`)
      }

      query = query.eq('user_id', targetUserId)
    } else {
      const { data: walkers } = await supabaseAdmin
        .from('profiles')
        .select('id')
        .eq('role', 'walker')
        .eq('is_online', true)

      if (!walkers || walkers.length === 0) {
        return jsonResp({ sent: 0, message: 'No walkers found' }, 200)
      }

      walkerIds = walkers.map((w: { id: string }) => w.id)
      query = query.in('user_id', walkerIds)

      const jobId = envelope.related_job_id
      const inAppType = body.inAppType || envelope.type || 'new_request'
      const inAppTitle = body.inAppTitle || effectiveTitle
      const inAppMessage = body.inAppMessage || effectiveBody

      const notifRows = walkerIds.map((wId) => ({
        user_id: wId,
        type: inAppType,
        title: inAppTitle,
        message: inAppMessage,
        related_job_id: jobId,
        is_read: false,
      }))

      if (notifRows.length > 0) {
        const { error: insertErr } = await supabaseAdmin
          .from('notifications')
          .insert(notifRows)

        if (insertErr) {
          console.error('[Push] Failed to create in-app notifications:', insertErr.message)
        } else {
          console.log(`[Push] Created ${notifRows.length} in-app notification(s) for online walkers`)
        }
      }
    }

    const { data: tokens, error: tokensErr } = await query
    if (tokensErr) {
      console.error('Failed to fetch tokens:', tokensErr)
      return jsonResp({ error: 'Failed to fetch tokens' }, 500)
    }

    if (!tokens || tokens.length === 0) {
      if (targetUserId) {
        console.log(`[Push] no push tokens found targetUserId=${targetUserId}, bell already created`)
      }
      return jsonResp({
        ok: true,
        sent: 0,
        notified: createdTargetInAppNotification ? 1 : walkerIds.length,
        skipped: hasApnsConfig ? null : 'apns_not_configured',
        message: 'No push tokens found (in-app notifications still created)',
      }, 200)
    }

    const iosTokens = (tokens as PushTokenRow[]).filter(({ platform }) => platform === 'ios')

    if (iosTokens.length === 0) {
      return jsonResp({
        ok: true,
        sent: 0,
        total: tokens.length,
        iosTotal: 0,
        notified: walkerIds.length,
        skipped: 'no_ios_tokens',
      }, 200)
    }

    if (!hasApnsConfig) {
      console.warn('[Push] APNs not configured; skipping remote push delivery')
      return jsonResp({
        ok: true,
        sent: 0,
        total: tokens.length,
        iosTotal: iosTokens.length,
        notified: walkerIds.length,
        skipped: 'apns_not_configured',
      }, 200)
    }

    const providerToken = await apnsProviderTokens.get({
      privateKeyPem: apnsPrivateKey,
      keyId: apnsKeyId,
      teamId: apnsTeamId,
    })
    const apnsJwt = providerToken.token
    const groupedIosTokens = groupTokensByApnsEnvironment(iosTokens, apnsEnvironment)
    const staleTokensByEnvironment = new Map<ApnsEnvironment, Set<string>>()
    let sentCount = 0
    const badge = Number.isFinite(body.badge) ? Number(body.badge) : undefined

    const normalizedData = buildNormalizedPushData({
      envelope,
      dedupKey,
      dedupWindowMs,
      data: notifData,
    })
    const apnsSound = selectApnsSound(notificationType, notifData)

    for (const [tokenEnvironment, tokenRows] of Object.entries(groupedIosTokens) as Array<[ApnsEnvironment, PushTokenRow[]]>) {
      if (tokenRows.length === 0) continue

      const apnsHost = APNS_HOSTS[tokenEnvironment]
      console.log('[Push] APNS environment batch selected', {
        environment: tokenEnvironment,
        endpoint: apnsHost,
        tokenCount: tokenRows.length,
        fallbackEnvironment: apnsEnvironment,
        providerTokenGeneration: providerToken.generation,
        providerTokenAgeSeconds: providerToken.ageSeconds,
      })

      for (const { token, user_id, install_source } of tokenRows) {
        try {
          const installSource = normalizeInstallSource(install_source)
          console.log('[Push] sending APNS', {
            targetUserId: user_id,
            environment: tokenEnvironment,
            endpoint: apnsHost,
            installSource,
            tokenPrefix: tokenPrefix(token),
          })

          const payload: Record<string, unknown> = {
            aps: {
              alert: { title: effectiveTitle, body: effectiveBody },
              sound: apnsSound,
              ...(badge !== undefined ? { badge } : {}),
            },
            data: normalizedData,
          }

          const res = await fetch(`${apnsHost}/3/device/${token}`, {
            method: 'POST',
            headers: {
              authorization: `bearer ${apnsJwt}`,
              'apns-topic': apnsBundleId,
              'apns-push-type': 'alert',
              'apns-priority': '10',
              'content-type': 'application/json',
            },
            body: JSON.stringify(payload),
          })

          if (res.ok) {
            sentCount++
            console.log('[Push] APNS delivered', {
              targetUserId: user_id,
              environment: tokenEnvironment,
              endpoint: apnsHost,
              installSource,
              tokenPrefix: tokenPrefix(token),
              status: res.status,
            })
            continue
          }

          const apnsResponse = await readApnsResponse(res)
          console.error('[Push] APNS failed', {
            status: res.status,
            reason: apnsResponse.reason,
            body: apnsResponse.body,
            token: tokenPrefix(token),
            environment: tokenEnvironment,
            endpoint: apnsHost,
            installSource,
            targetUserId: user_id,
          })

          apnsProviderTokens.reportRejection(apnsJwt, res.status, apnsResponse.reason)

          if (shouldDeleteToken(res.status, apnsResponse.reason ?? apnsResponse.body)) {
            appendStaleToken(staleTokensByEnvironment, tokenEnvironment, token)
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          console.error('[Push] APNS failed', {
            status: 'network',
            reason: message,
            token: tokenPrefix(token),
            environment: tokenEnvironment,
            endpoint: apnsHost,
            installSource: normalizeInstallSource(install_source),
            targetUserId: user_id,
          })
        }
      }
    }

    let staleRemoved = 0
    for (const [environment, tokenSet] of staleTokensByEnvironment.entries()) {
      const staleTokens = Array.from(tokenSet)
      if (staleTokens.length === 0) continue

      const { error: delErr } = await supabaseAdmin
        .from('push_tokens')
        .delete()
        .eq('environment', environment)
        .in('token', staleTokens)

      if (delErr) {
        console.error('[Push] Failed to delete stale tokens', {
          environment,
          tokenCount: staleTokens.length,
          error: delErr.message,
        })
      } else {
        staleRemoved += staleTokens.length
        console.log('[Push] Cleaned up stale tokens', {
          environment,
          tokenCount: staleTokens.length,
        })
      }
    }

    return jsonResp({
      ok: true,
      sent: sentCount,
      total: tokens.length,
      iosTotal: iosTokens.length,
      notified: walkerIds.length,
      staleRemoved,
    }, 200)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error('send-push-notification error:', message)
    return jsonResp({ error: 'Internal server error' }, 500)
  }
})

async function createApnsJwt(
  privateKeyPem: string,
  keyId: string,
  teamId: string,
  issuedAtSeconds: number,
): Promise<string> {
  const cryptoKey = await importPkcs8PrivateKey(privateKeyPem)
  const header = { alg: 'ES256', kid: keyId }
  const claims = {
    iss: teamId,
    iat: issuedAtSeconds,
  }

  const signingInput = `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(claims)}`
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    cryptoKey,
    new TextEncoder().encode(signingInput),
  ))
  const joseSignature = normalizeEs256Signature(signature)

  return `${signingInput}.${base64UrlEncodeBytes(joseSignature)}`
}

async function importPkcs8PrivateKey(privateKeyPem: string): Promise<CryptoKey> {
  const normalizedPem = privateKeyPem.replace(/\\n/g, '\n').trim()
  const cleanKey = normalizedPem
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '')

  const keyData = base64Decode(cleanKey)

  return await crypto.subtle.importKey(
    'pkcs8',
    keyData,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )
}

function buildNormalizedPushData(params: {
  envelope: ReturnType<typeof buildPushEnvelope>
  dedupKey: string
  dedupWindowMs: number
  data?: Record<string, string | number | boolean | null | undefined>
}): Record<string, string> {
  const extras = normalizeDataRecord(params.data)

  return {
    ...extras,
    type: params.envelope.type,
    title: params.envelope.title,
    body: params.envelope.body,
    related_job_id: params.envelope.related_job_id ?? '',
    relatedJobId: params.envelope.related_job_id ?? '',
    deep_link: params.envelope.deepLink ?? '',
    deepLink: params.envelope.deepLink ?? '',
    created_at: params.envelope.created_at,
    dedup_key: params.dedupKey,
    dedup_id: params.envelope.dedup_id ?? '',
    dedupId: params.envelope.dedup_id ?? '',
    dedup_window_ms: String(params.dedupWindowMs),
    source: 'regli',
  }
}

function normalizeDataRecord(
  data?: Record<string, string | number | boolean | null | undefined>,
): Record<string, string> {
  if (!data) return {}

  const normalized: Record<string, string> = {}
  for (const [key, value] of Object.entries(data)) {
    if (value === null || value === undefined) continue
    normalized[key] = String(value)
  }

  return normalized
}

function getApnsEnvironment(value: string | undefined): ApnsEnvironment {
  return value?.toLowerCase() === 'production' ? 'production' : 'sandbox'
}

function normalizeStoredApnsEnvironment(
  value: string | null | undefined,
  fallback: ApnsEnvironment,
): ApnsEnvironment {
  return value === 'production' || value === 'sandbox' ? value : fallback
}

function normalizeInstallSource(value: string | null | undefined): PushInstallSource {
  return value === 'xcode_debug'
    || value === 'testflight'
    || value === 'app_store'
    ? value
    : 'unknown'
}

function groupTokensByApnsEnvironment(
  tokens: PushTokenRow[],
  fallbackEnvironment: ApnsEnvironment,
): Record<ApnsEnvironment, PushTokenRow[]> {
  const grouped: Record<ApnsEnvironment, PushTokenRow[]> = {
    sandbox: [],
    production: [],
  }

  for (const token of tokens) {
    const environment = normalizeStoredApnsEnvironment(token.environment, fallbackEnvironment)
    grouped[environment].push(token)
  }

  return grouped
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function readDisputeEventType(
  value: unknown,
): 'client_completion_dispute' | 'provider_issue' | null {
  return value === 'client_completion_dispute' || value === 'provider_issue' ? value : null
}

async function getTargetUserPreferredLanguage(
  supabaseAdmin: ReturnType<typeof createClient>,
  userId: string,
): Promise<string | null> {
  try {
    const { data, error } = await supabaseAdmin.auth.admin.getUserById(userId)
    if (error || !data?.user) return null

    return (
      readLanguageFromMetadata(data.user.user_metadata) ??
      readLanguageFromMetadata(data.user.app_metadata) ??
      null
    )
  } catch {
    return null
  }
}

async function getTargetUserProfileSnapshot(
  supabaseAdmin: ReturnType<typeof createClient>,
  userId: string,
): Promise<{ language: string | null; role: string | null } | null> {
  try {
    const { data, error } = await supabaseAdmin
      .from('profiles')
      .select('*')
      .eq('id', userId)
      .maybeSingle()

    if (error || !data || typeof data !== 'object') return null
    const record = data as Record<string, unknown>
    return {
      language: readLanguageFromMetadata(record),
      role: readString(record.role),
    }
  } catch {
    return null
  }
}

function readLanguageFromMetadata(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object') return null
  const record = metadata as Record<string, unknown>
  return (
    readString(record.preferred_language) ??
    readString(record.language) ??
    readString(record.locale) ??
    readString(record.app_language) ??
    null
  )
}

function shouldDeleteToken(status: number, body: string): boolean {
  if (status === 410) return true
  if (status !== 400) return false
  return body.includes('BadDeviceToken') || body.includes('Unregistered') || body.includes('DeviceTokenNotForTopic')
}

async function safeResponseText(response: Response): Promise<string> {
  try {
    return await response.text()
  } catch {
    return '<unreadable>'
  }
}

async function readApnsResponse(response: Response): Promise<{ body: string; reason: string | null }> {
  const body = await safeResponseText(response)
  try {
    const parsed = JSON.parse(body) as { reason?: unknown }
    return {
      body,
      reason: readString(parsed.reason),
    }
  } catch {
    return {
      body,
      reason: null,
    }
  }
}

function appendStaleToken(
  staleTokensByEnvironment: Map<ApnsEnvironment, Set<string>>,
  environment: ApnsEnvironment,
  token: string,
) {
  const existing = staleTokensByEnvironment.get(environment)
  if (existing) {
    existing.add(token)
    return
  }

  staleTokensByEnvironment.set(environment, new Set([token]))
}

function selectApnsSound(
  notificationType: string,
  data?: Record<string, string | number | boolean | null | undefined>,
): string {
  const payloadSound = readString(data?.sound) ?? readString(data?.apnsSound) ?? readString(data?.apns_sound)
  if (payloadSound) return payloadSound
  if (PROVIDER_NOTIFICATION_SOUND_TYPES.has(notificationType)) {
    return Deno.env.get('APNS_PROVIDER_SOUND')?.trim() || 'default'
  }
  return 'default'
}

function tokenPrefix(token: string): string {
  return `${token.slice(0, 8)}...`
}

function base64Decode(str: string): ArrayBuffer {
  const binary = atob(str)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes.buffer
}

function base64UrlEncodeJson(value: unknown): string {
  return base64UrlEncodeBytes(new TextEncoder().encode(JSON.stringify(value)))
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i])
  }

  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

function normalizeEs256Signature(signature: Uint8Array): Uint8Array {
  if (signature[0] === 0x30) {
    return derToJose(signature, 64)
  }

  if (signature.length === 64) {
    return signature
  }

  throw new Error(`Unsupported ECDSA signature length: ${signature.length}`)
}

function derToJose(signature: Uint8Array, outputLength: number): Uint8Array {
  if (signature.length < 8 || signature[0] !== 0x30) {
    throw new Error('Invalid DER signature format')
  }

  let offset = 1
  const sequence = readDerLength(signature, offset)
  offset = sequence.offset

  if (sequence.length !== signature.length - offset) {
    throw new Error('Invalid DER sequence length')
  }

  if (signature[offset++] !== 0x02) {
    throw new Error('Invalid DER signature integer for r')
  }
  const rLength = readDerLength(signature, offset)
  offset = rLength.offset
  const r = signature.slice(offset, offset + rLength.length)
  offset += rLength.length

  if (signature[offset++] !== 0x02) {
    throw new Error('Invalid DER signature integer for s')
  }
  const sLength = readDerLength(signature, offset)
  offset = sLength.offset
  const s = signature.slice(offset, offset + sLength.length)

  const componentLength = outputLength / 2
  const jose = new Uint8Array(outputLength)
  jose.set(trimAndPadDerInteger(r, componentLength), 0)
  jose.set(trimAndPadDerInteger(s, componentLength), componentLength)

  return jose
}

function readDerLength(bytes: Uint8Array, offset: number): { length: number; offset: number } {
  const first = bytes[offset]
  if ((first & 0x80) === 0) {
    return { length: first, offset: offset + 1 }
  }

  const byteCount = first & 0x7f
  if (byteCount === 0 || byteCount > 4) {
    throw new Error('Invalid DER length encoding')
  }

  let length = 0
  for (let i = 0; i < byteCount; i++) {
    length = (length << 8) | bytes[offset + 1 + i]
  }

  return { length, offset: offset + 1 + byteCount }
}

function trimAndPadDerInteger(value: Uint8Array, size: number): Uint8Array {
  let start = 0
  while (start < value.length - 1 && value[start] === 0) {
    start++
  }

  const normalized = value.slice(start)
  if (normalized.length > size) {
    throw new Error('DER integer too large')
  }

  const output = new Uint8Array(size)
  output.set(normalized, size - normalized.length)
  return output
}

function jsonResp(data: unknown, status: number): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}
