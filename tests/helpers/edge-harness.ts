// Loads real Supabase Edge Function handlers (supabase/functions/<name>/index.ts) under
// Node so their actual request paths can be tested without Deno, Docker or network.
//
//   - Deno-only imports are mapped by a module resolve hook: std `serve` is replaced
//     by a shim that captures the handler, supabase-js comes from node_modules, and
//     Stripe is a recording mock that never touches the network.
//   - globalThis.fetch is replaced by an in-memory Supabase (Auth + PostgREST +
//     Functions). Any other URL is recorded as an external call and rejected.
//   - Every request is recorded so tests can assert that nothing was mutated.
//
// All credentials here are synthetic placeholders.

import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const SHIMS = path.join(ROOT, 'tests', 'helpers', 'shims')
// Override only to replay the suite against another copy of the sources (for example
// the currently deployed code) to prove the tests detect the vulnerability.
const FUNCTIONS_DIR = process.env.EDGE_HARNESS_FUNCTIONS_DIR ?? path.join(ROOT, 'supabase', 'functions')
// supabase-js version actually installed for the tests (the handlers' pinned imports must equal it).
export const INSTALLED_SUPABASE_JS = (JSON.parse(readFileSync(path.join(ROOT, 'node_modules', '@supabase', 'supabase-js', 'package.json'), 'utf8')) as { version: string }).version

export type Row = Record<string, unknown>
export type RecordedCall = { method: string; path: string; search: string; body: unknown; authorization: string | null }
export type StripeCall = { path: string; args: unknown[] }

export function fakeJwt(claims: Record<string, unknown>, signature = 'harness-signature'): string {
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}.${Buffer.from(signature).toString('base64url')}`
}

export const SUPABASE_URL = 'http://edge-harness.invalid'
export const ANON_KEY = fakeJwt({ role: 'anon', iss: 'supabase' }, 'anon')
// The runtime-injected service key is a different credential from the cron JWT in
// production; model that by using a non-JWT value here.
export const RUNTIME_SERVICE_KEY = 'harness-runtime-service-key'
export const CRON_SERVICE_ROLE_JWT = fakeJwt({ role: 'service_role', iss: 'supabase' }, 'cron-legacy')
export const FORGED_SERVICE_ROLE_JWT = fakeJwt({ role: 'service_role', iss: 'supabase' }, 'forged')

type HarnessState = {
  tables: Record<string, Row[]>
  users: Map<string, string> // access token -> user id
  calls: RecordedCall[]
  external: string[]
  stripeCalls: StripeCall[]
  rpcResults: Record<string, unknown>
  functionResponses: Record<string, { status: number; body: unknown }>
  lastHandler: ((req: Request) => Promise<Response>) | null
  externalHandler: ExternalHandler | null
}

// Opt-in mock for one external origin family (e.g. APNs). Requests it accepts are answered
// in-process and never reach the network; everything else stays blocked.
export type ExternalRequest = { method: string; url: URL; headers: Headers; body: unknown }
export type ExternalHandler = (request: ExternalRequest) => Response | Promise<Response> | null

declare global {
  var __edgeHarness: HarnessState
}

const state: HarnessState = {
  tables: {},
  users: new Map(),
  calls: [],
  external: [],
  stripeCalls: [],
  rpcResults: {},
  functionResponses: {},
  lastHandler: null,
  externalHandler: null,
}
globalThis.__edgeHarness = state

const env: Record<string, string> = {
  SUPABASE_URL,
  SUPABASE_ANON_KEY: ANON_KEY,
  SUPABASE_SERVICE_ROLE_KEY: RUNTIME_SERVICE_KEY,
  STRIPE_SECRET_KEY: 'stripe-harness-placeholder',
}
;(globalThis as unknown as { Deno: unknown }).Deno = {
  env: { get: (name: string) => env[name] },
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^https:\/\/deno\.land\/std@[^/]+\/http\/server\.ts$/.test(specifier)) {
      return { url: pathToFileURL(path.join(SHIMS, 'deno-serve.ts')).href, shortCircuit: true }
    }
    const sdk = /^(?:npm:|https:\/\/esm\.sh\/)@supabase\/supabase-js@([^/?]+)$/.exec(specifier)
    if (sdk) {
      // Fail closed: the handlers must run against exactly the SDK version they pin. A floating
      // range (e.g. "@2") or a different pinned version would test something else than deploys.
      if (sdk[1] !== INSTALLED_SUPABASE_JS) {
        throw new Error(`edge-harness: ${specifier} does not match installed @supabase/supabase-js ${INSTALLED_SUPABASE_JS}`)
      }
      return nextResolve('@supabase/supabase-js', { ...context, parentURL: pathToFileURL(path.join(ROOT, 'package.json')).href })
    }
    if (/^https:\/\/esm\.sh\/stripe@/.test(specifier)) {
      return { url: pathToFileURL(path.join(SHIMS, 'stripe.ts')).href, shortCircuit: true }
    }
    if (/^(https?:|npm:|jsr:)/.test(specifier)) {
      throw new Error(`edge-harness: unmapped remote import ${specifier}`)
    }
    return nextResolve(specifier, context)
  },
})

// ---------------------------------------------------------------------------
// In-memory Supabase
// ---------------------------------------------------------------------------

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

function compare(actual: unknown, op: string, raw: string): boolean {
  if (op === 'is') return raw === 'null' ? actual == null : String(actual) === raw
  if (op === 'eq') return actual != null && String(actual) === raw
  if (op === 'neq') return actual == null || String(actual) !== raw
  if (op === 'in') {
    const values = raw.replace(/^\(|\)$/g, '').split(',').map((v) => v.replace(/^"|"$/g, ''))
    return actual != null && values.includes(String(actual))
  }
  if (['gt', 'gte', 'lt', 'lte'].includes(op)) {
    if (actual == null) return false
    const a = typeof actual === 'number' ? actual : Date.parse(String(actual))
    const b = Number.isNaN(Number(raw)) ? Date.parse(raw) : Number(raw)
    if (Number.isNaN(a) || Number.isNaN(b)) return true
    return op === 'gt' ? a > b : op === 'gte' ? a >= b : op === 'lt' ? a < b : a <= b
  }
  return true // operators the harness does not model never exclude rows
}

function matches(row: Row, params: URLSearchParams): boolean {
  for (const [key, value] of params) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(key)) continue
    const negated = value.startsWith('not.')
    const expr = negated ? value.slice(4) : value
    const dot = expr.indexOf('.')
    const ok = compare(row[key], expr.slice(0, dot), expr.slice(dot + 1))
    if (negated ? ok : !ok) return false
  }
  return true
}

async function handleRest(url: URL, init: RequestInit & { method: string }, body: unknown): Promise<Response> {
  const rest = url.pathname.slice('/rest/v1/'.length)
  if (rest.startsWith('rpc/')) {
    const name = rest.slice(4)
    return json(200, state.rpcResults[name] ?? [])
  }
  const rows = state.tables[rest] ?? []
  const headers = new Headers(init.headers)
  const filtered = rows.filter((row) => matches(row, url.searchParams))
  const limit = Number(url.searchParams.get('limit') ?? NaN)
  const limited = Number.isFinite(limit) ? filtered.slice(0, limit) : filtered
  if (init.method === 'GET' || init.method === 'HEAD') {
    const range = { 'Content-Range': `0-${Math.max(limited.length - 1, 0)}/${filtered.length}` }
    if (init.method === 'HEAD') return new Response(null, { status: 200, headers: range })
    if ((headers.get('Accept') ?? '').includes('vnd.pgrst.object')) {
      return limited.length === 1
        ? json(200, limited[0], range)
        : json(406, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' })
    }
    return json(200, limited, range)
  }
  // Mutations are recorded (see calls) but never applied.
  const representation = Array.isArray(body) ? body : body && typeof body === 'object' ? [body] : []
  return json(init.method === 'POST' ? 201 : 200, init.method === 'DELETE' ? [] : representation)
}

// Lab passthrough mode (security-lab only): Supabase calls go to a real local stack,
// /functions/v1/<name> is dispatched to the in-process handler (gateway emulation), and
// every other origin stays blocked.
const realFetch = globalThis.fetch.bind(globalThis)
let upstreamOrigin: string | null = null

export function useLabUpstream(cfg: { url: string; anonKey: string; serviceKey: string }) {
  const origin = new URL(cfg.url).origin
  if (origin !== 'http://127.0.0.1:55321') throw new Error('edge-harness: upstream must be the loopback security lab')
  env.SUPABASE_URL = origin
  env.SUPABASE_ANON_KEY = cfg.anonKey
  env.SUPABASE_SERVICE_ROLE_KEY = cfg.serviceKey
  upstreamOrigin = origin
}

async function fakeFetch(input: string | URL | Request, rawInit: RequestInit = {}): Promise<Response> {
  const request = input instanceof Request ? input : null
  const url = new URL(request ? request.url : String(input))
  const method = (rawInit.method ?? request?.method ?? 'GET').toUpperCase()
  const headers = new Headers(rawInit.headers ?? request?.headers)
  const text = rawInit.body != null ? String(rawInit.body) : request ? await request.clone().text() : ''
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = text
  }

  if (url.origin !== (upstreamOrigin ?? SUPABASE_URL) && state.externalHandler) {
    const mocked = await state.externalHandler({ method, url, headers, body })
    if (mocked) return mocked
  }
  if (url.origin !== (upstreamOrigin ?? SUPABASE_URL)) {
    state.external.push(`${method} ${url.origin}${url.pathname}`)
    throw new Error(`edge-harness: external network call blocked: ${url.origin}`)
  }
  const authorization = headers.get('Authorization')
  state.calls.push({ method, path: url.pathname, search: url.search, body, authorization })
  if (upstreamOrigin) {
    if (url.pathname.startsWith('/functions/v1/')) {
      const name = url.pathname.slice('/functions/v1/'.length)
      const stub = state.functionResponses[name]
      if (stub) return json(stub.status, stub.body)
      const handler = await loadEdgeFunction(name)
      return handler(new Request(url, { method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : text }))
    }
    return realFetch(input, rawInit)
  }
  const token = authorization?.replace(/^Bearer\s+/i, '') ?? ''

  if (url.pathname === '/auth/v1/user' && method === 'GET') {
    const id = state.users.get(token)
    return id ? json(200, { id, aud: 'authenticated', role: 'authenticated' }) : json(401, { code: 401, error_code: 'bad_jwt', msg: 'invalid JWT' })
  }
  if (url.pathname.startsWith('/auth/v1/admin/')) {
    if (token === CRON_SERVICE_ROLE_JWT || token === RUNTIME_SERVICE_KEY) {
      return json(404, { code: 404, error_code: 'user_not_found', msg: 'User not found' })
    }
    if (state.users.has(token) || token === ANON_KEY) return json(403, { code: 403, error_code: 'not_admin', msg: 'User not allowed' })
    return json(401, { code: 401, error_code: 'bad_jwt', msg: 'invalid JWT' })
  }
  if (url.pathname.startsWith('/rest/v1/')) {
    return handleRest(url, { ...rawInit, method, headers }, body)
  }
  if (url.pathname.startsWith('/functions/v1/')) {
    const name = url.pathname.slice('/functions/v1/'.length)
    const response = state.functionResponses[name] ?? { status: 200, body: { ok: true } }
    return json(response.status, response.body)
  }
  return json(404, { message: 'edge-harness: unknown path' })
}
globalThis.fetch = fakeFetch as typeof fetch

// ---------------------------------------------------------------------------
// Test API
// ---------------------------------------------------------------------------

const handlers = new Map<string, (req: Request) => Promise<Response>>()

// `isolate` loads a separate module instance of the handler (fresh module-scope state), which
// models a cold start in another runtime isolate. Shared modules imported by the handler are
// still loaded once per process.
export async function loadEdgeFunction(name: string, opts: { isolate?: string } = {}): Promise<(req: Request) => Promise<Response>> {
  const key = opts.isolate ? `${name}?isolate=${opts.isolate}` : name
  const cached = handlers.get(key)
  if (cached) return cached
  state.lastHandler = null
  const href = pathToFileURL(path.join(FUNCTIONS_DIR, name, 'index.ts')).href
  await import(opts.isolate ? `${href}?isolate=${encodeURIComponent(opts.isolate)}` : href)
  const handler = state.lastHandler
  if (!handler) throw new Error(`edge-harness: ${name} did not call serve()`)
  handlers.set(key, handler)
  return handler
}

export function resetHarness(fixtures: { tables?: Record<string, Row[]>; users?: Record<string, string>; rpcResults?: Record<string, unknown> } = {}) {
  state.tables = structuredClone(fixtures.tables ?? {})
  state.users = new Map(Object.entries(fixtures.users ?? {}))
  state.rpcResults = fixtures.rpcResults ?? {}
  state.functionResponses = {}
  state.calls = []
  state.external = []
  state.stripeCalls = []
  state.externalHandler = null
}

export function setExternalHandler(handler: ExternalHandler | null) {
  state.externalHandler = handler
}

// Synthetic environment values for a test file (e.g. APNs configuration). `undefined` unsets.
export function setHarnessEnv(values: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete env[name]
    else env[name] = value
  }
}

export function setFunctionResponse(name: string, status: number, body: unknown) {
  state.functionResponses[name] = { status, body }
}

export const recorded = {
  calls: () => state.calls,
  mutations: () =>
    state.calls.filter((c) => c.path.startsWith('/rest/v1/') && (c.method !== 'GET' && c.method !== 'HEAD')),
  dataReads: () => state.calls.filter((c) => c.path.startsWith('/rest/v1/') && (c.method === 'GET' || c.method === 'HEAD')),
  functionCalls: () => state.calls.filter((c) => c.path.startsWith('/functions/v1/')),
  stripe: () => state.stripeCalls,
  external: () => state.external,
}

export async function invoke(
  handler: (req: Request) => Promise<Response>,
  opts: { token?: string | null; body?: unknown; method?: string; rawAuthorization?: string } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', apikey: ANON_KEY }
  if (opts.rawAuthorization !== undefined) headers.Authorization = opts.rawAuthorization
  else if (opts.token) headers.Authorization = `Bearer ${opts.token}`
  const res = await handler(
    new Request(`${SUPABASE_URL}/functions/v1/test`, {
      method: opts.method ?? 'POST',
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
  )
  const text = await res.text()
  let body: Record<string, unknown> = {}
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  } catch {
    body = { raw: text }
  }
  return { status: res.status, body }
}
