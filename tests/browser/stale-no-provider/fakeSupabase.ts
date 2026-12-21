// In-memory stand-in for src/services/supabaseClient (same exports: supabase, invokeEdgeFunction).
// walk_requests behaves like PostgREST for the filters the client uses (eq/neq/in/is/not.in/or/
// order/limit/single/maybeSingle; update applies to matching rows). Other tables return [].
// Realtime: channel().on('postgres_changes', {table, filter}, cb) callbacks are invoked by the
// test driver (window.__db.emit), exactly with the payload shape { new: row }.
// Every walk_requests read is logged with its filters so the test can prove which query ran.
type Row = Record<string, unknown>
type Filter = (row: Row) => boolean

const tables: Record<string, Row[]> = { walk_requests: [] }
const listeners: { table: string; filter?: string; cb: (payload: { new: Row | null; old?: Row | null; eventType: string }) => void }[] = []
const reads: { table: string; filters: string[]; rows: number }[] = []
let readDelayMs = 0
let heldReads: (() => void)[] | null = null
let holdCurrentOnly = false
const invokes: { name: string; body: unknown }[] = []
let nextId = 1
const invokeFailures: Record<string, string> = {}
const invokeHolds: Record<string, (() => void)[] | undefined> = {}

function parseValue(v: string): unknown {
  if (v === 'null') return null
  if (v === 'true') return true
  if (v === 'false') return false
  return v
}
function cond(expr: string): Filter {
  // col.op.value  (op: eq | neq | is | in)
  const [col, op, ...rest] = expr.split('.')
  const value = rest.join('.')
  if (op === 'eq') return (r) => String(r[col] ?? '') === value && r[col] != null
  if (op === 'neq') return (r) => r[col] == null || String(r[col]) !== value
  if (op === 'is') return (r) => (r[col] ?? null) === parseValue(value)
  if (op === 'in') {
    const list = value.replace(/^\(|\)$/g, '').split(',').map((s) => s.replace(/"/g, ''))
    return (r) => list.includes(String(r[col]))
  }
  throw new Error(`fakeSupabase: unsupported or() condition ${expr}`)
}

class Query implements PromiseLike<{ data: unknown; error: unknown }> {
  private filters: Filter[] = []
  private labels: string[] = []
  private orderBy: { col: string; asc: boolean }[] = []
  private max: number | null = null
  private mode: 'many' | 'single' | 'maybe' = 'many'
  private op: 'select' | 'update' | 'insert' | 'delete' | 'upsert' = 'select'
  private patch: Row | Row[] | null = null
  private table: string
  constructor(table: string) { this.table = table }
  select() { return this }
  eq(col: string, v: unknown) { this.labels.push(`eq ${col}`); this.filters.push((r) => r[col] === v); return this }
  neq(col: string, v: unknown) { this.labels.push(`neq ${col}`); this.filters.push((r) => r[col] !== v); return this }
  in(col: string, vs: unknown[]) { this.labels.push(`in ${col}`); this.filters.push((r) => vs.includes(r[col])); return this }
  is(col: string, v: unknown) { this.labels.push(`is ${col}`); this.filters.push((r) => (r[col] ?? null) === v); return this }
  gt(col: string, v: unknown) { this.filters.push((r) => String(r[col] ?? '') > String(v)); return this }
  gte(col: string, v: unknown) { this.filters.push((r) => String(r[col] ?? '') >= String(v)); return this }
  lt(col: string, v: unknown) { this.filters.push((r) => String(r[col] ?? '') < String(v)); return this }
  lte(col: string, v: unknown) { this.filters.push((r) => String(r[col] ?? '') <= String(v)); return this }
  not(col: string, op: string, v: unknown) {
    this.labels.push(`not ${col} ${op}`)
    if (op === 'in') { const f = cond(`${col}.in.${String(v)}`); this.filters.push((r) => r[col] == null || !f(r)) }
    else if (op === 'is') this.filters.push((r) => (r[col] ?? null) !== v)
    else this.filters.push((r) => r[col] !== v)
    return this
  }
  or(expr: string) {
    this.labels.push(`or ${expr}`)
    const parts = expr.split(',').map(cond)
    this.filters.push((r) => parts.some((p) => p(r)))
    return this
  }
  contains() { return this }
  filter() { return this }
  match(obj: Row) { Object.entries(obj).forEach(([k, v]) => this.eq(k, v)); return this }
  order(col: string, opts?: { ascending?: boolean }) { this.orderBy.push({ col, asc: opts?.ascending !== false }); return this }
  limit(n: number) { this.max = n; return this }
  range(a: number, b: number) { this.max = b - a + 1; return this }
  single() { this.mode = 'single'; return this }
  maybeSingle() { this.mode = 'maybe'; return this }
  update(patch: Row) { this.op = 'update'; this.patch = patch; return this }
  insert(rows: Row | Row[]) { this.op = 'insert'; this.patch = rows; return this }
  upsert(rows: Row | Row[]) { this.op = 'upsert'; this.patch = rows; return this }
  delete() { this.op = 'delete'; return this }

  private run(): { data: unknown; error: unknown } {
    const all = tables[this.table] ?? []
    if (this.op === 'insert' || this.op === 'upsert') return { data: null, error: null }
    const matched = all.filter((r) => this.filters.every((f) => f(r)))
    if (this.op === 'update') {
      matched.forEach((r) => {
        Object.assign(r, this.patch, { updated_at: new Date().toISOString() })
        emit(this.table, r)
      })
      return { data: matched.map((r) => ({ ...r })), error: null }
    }
    if (this.op === 'delete') return { data: null, error: null }
    let rows = matched.map((r) => ({ ...r }))
    for (const { col, asc } of [...this.orderBy].reverse()) {
      rows = rows.sort((a, b) => {
        const x = String(a[col] ?? ''), y = String(b[col] ?? '')
        return x === y ? 0 : (x < y ? -1 : 1) * (asc ? 1 : -1)
      })
    }
    if (this.max != null) rows = rows.slice(0, this.max)
    if (this.table === 'walk_requests') reads.push({ table: this.table, filters: this.labels, rows: rows.length })
    if (this.mode === 'single') return rows[0] ? { data: rows[0], error: null } : { data: null, error: { message: 'not found' } }
    if (this.mode === 'maybe') return { data: rows[0] ?? null, error: null }
    return { data: rows, error: null }
  }

  then<A, B>(ok?: ((v: { data: unknown; error: unknown }) => A | PromiseLike<A>) | null, bad?: ((e: unknown) => B | PromiseLike<B>) | null) {
    const isRead = this.op === 'select' && this.table === 'walk_requests'
    const p = new Promise<{ data: unknown; error: unknown }>((resolve) => {
      // Snapshot is taken when the read is ISSUED; delivery may be delayed (stale response).
      const result = this.run()
      const deliver = () => resolve(result)
      if (isRead && heldReads && (!holdCurrentOnly || this.labels.some((l) => l.startsWith("or ")))) heldReads.push(deliver)
      else if (isRead && readDelayMs > 0) setTimeout(deliver, readDelayMs)
      else setTimeout(deliver, 0)
    })
    return p.then(ok, bad)
  }
}

function emit(table: string, row: Row) {
  for (const l of listeners) {
    if (l.table !== table) continue
    if (l.filter) {
      const [col, rest] = l.filter.split('=')
      const value = rest.replace(/^eq\./, '')
      if (String(row[col]) !== value) continue
    }
    l.cb({ new: { ...row }, old: null, eventType: 'UPDATE' })
  }
}

function channel() {
  const ch = {
    on(_type: string, spec: { table: string; filter?: string }, cb: (payload: { new: Row | null; eventType: string }) => void) {
      listeners.push({ table: spec.table, filter: spec.filter, cb })
      return ch
    },
    subscribe(cb?: (status: string) => void) { setTimeout(() => cb?.('SUBSCRIBED'), 0); return ch },
    unsubscribe() { return Promise.resolve('ok') },
    send() { return Promise.resolve('ok') },
  }
  return ch
}

const session = { access_token: 'fixture', user: { id: 'client-1' } }
export const supabase = {
  from: (table: string) => new Query(table),
  rpc: () => Promise.resolve({ data: null, error: null }),
  channel,
  removeChannel: () => Promise.resolve('ok'),
  getChannels: () => [],
  auth: {
    getSession: () => Promise.resolve({ data: { session }, error: null }),
    getUser: () => Promise.resolve({ data: { user: session.user }, error: null }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    signOut: () => Promise.resolve({ error: null }),
  },
  storage: {
    from: () => ({
      getPublicUrl: () => ({ data: { publicUrl: '' } }),
      upload: () => Promise.resolve({ data: null, error: null }),
      list: () => Promise.resolve({ data: [], error: null }),
      createSignedUrl: () => Promise.resolve({ data: null, error: null }),
    }),
  },
  functions: { invoke: () => Promise.resolve({ data: null, error: null }) },
}

// create-payment-intent: inserts the booking like the server does (scheduled -> queued/idle;
// ASAP -> dispatched/dispatching) and returns { jobId, paymentStatus: 'authorized' }.
export async function invokeEdgeFunction<T = unknown>(name: string, options?: { body?: unknown }): Promise<{ data: T | null; error: string | null }> {
  invokes.push({ name, body: options?.body ?? null })
  await new Promise((r) => setTimeout(r, 0))
  if (invokeHolds[name]) await new Promise<void>((r) => invokeHolds[name]!.push(r))
  if (invokeFailures[name]) return { data: null, error: invokeFailures[name] }
  if (name === 'manage-payment-method') {
    return { data: { customerId: 'cus_fixture', cards: [{ id: 'pm_fixture', brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030 }] } as T, error: null }
  }
  if (name === 'create-payment-intent') {
    const b = (options?.body ?? {}) as Row
    const scheduled = b.bookingTiming === 'scheduled'
    const id = `req-${nextId++}`
    const row = makeRequest({
      id,
      booking_timing: scheduled ? 'scheduled' : 'asap',
      service_type: b.requestServiceType ?? 'baby_sitter',
      scheduled_for: scheduled ? new Date(String(b.scheduledFor)).toISOString() : null,
      dispatch_state: scheduled ? 'queued' : 'dispatched',
      smart_dispatch_state: scheduled ? 'idle' : 'dispatching',
    })
    tables.walk_requests.push(row)
    return { data: { jobId: id, paymentStatus: 'authorized' } as T, error: null }
  }
  return { data: {} as T, error: null }
}

function makeRequest(over: Row): Row {
  const now = new Date().toISOString()
  return {
    id: over.id ?? `req-${nextId++}`,
    client_id: 'client-1', walker_id: null, status: 'open',
    booking_timing: 'asap', service_type: 'baby_sitter', dispatch_state: 'dispatched',
    smart_dispatch_state: 'dispatching', smart_dispatch_last_error: null, payment_status: 'authorized',
    scheduled_for: null, created_at: now, updated_at: now, dog_name: 'Fixture', location: 'Test St 1, Tel Aviv',
    address: 'Test St 1, Tel Aviv', price: 120, duration_minutes: 120, dog_count: 1, notes: null,
    ...over,
  }
}

export const db = {
  rows: () => tables.walk_requests.map((r) => ({ ...r })),
  insert: (over: Row) => { const r = makeRequest(over); tables.walk_requests.push(r); return { ...r } },
  // Server-side change WITHOUT a Realtime event (missed / not yet delivered).
  patch: (id: string, patch: Row) => { const r = tables.walk_requests.find((x) => x.id === id)!; Object.assign(r, patch, { updated_at: new Date().toISOString() }); return { ...r } },
  // Server-side change WITH a Realtime event.
  update: (id: string, patch: Row) => { const r = db.patch(id, patch); emit('walk_requests', r); return r },
  // Deliver an arbitrary (possibly stale) Realtime payload.
  emitRow: (row: Row) => emit('walk_requests', row),
  reads: () => reads.slice(),
  invokes: () => invokes.slice(),
  setReadDelay: (ms: number) => { readDelayMs = ms },
  holdReads: () => { heldReads = []; holdCurrentOnly = false },
  // Hold only the hydration "current rows" query (the one with the booking_timing or-filter).
  holdCurrentReads: () => { heldReads = []; holdCurrentOnly = true },
  releaseReads: () => { const h = heldReads ?? []; heldReads = null; h.forEach((f) => f()) },
  listenerCount: () => listeners.length,
  // Make an Edge Function fail (error string as the real invokeEdgeFunction returns it).
  failInvoke: (name: string, message: string | null) => { if (message) invokeFailures[name] = message; else delete invokeFailures[name] },
  // Block an Edge Function call until released (request in flight).
  holdInvoke: (name: string) => { invokeHolds[name] = [] },
  releaseInvoke: (name: string) => { const h = invokeHolds[name] ?? []; delete invokeHolds[name]; h.forEach((f) => f()) },
}
;(window as unknown as { __db: typeof db }).__db = db
