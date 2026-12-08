// Shared safety layer for the Regli security lab tests.
//
// Every lab test file calls `lab(t)` first. It returns null (the test is skipped)
// unless REGLI_SECURITY_LAB=1. When the lab is enabled, every safety assertion
// below must pass or the test fails before it touches anything (fail closed):
//
//   - explicit opt-ins: REGLI_SECURITY_LAB=1, REGLI_SECURITY_LAB_MODE=before|after,
//     ALLOW_VULN_REPRO=1 for before-fix runs
//   - no production endpoints or live credentials in the environment
//   - reviewed lab config in an unlinked workdir (security-lab/.work)
//   - lab containers belong to project regli-security-lab, were started from that
//     workdir, are the only containers of that project, publish ports on
//     127.0.0.1 only, and the lab ports are not reachable through any
//     non-loopback host address (unless REGLI_SECURITY_LAB_ACCEPT_LAN_EXPOSURE=1
//     explicitly acknowledges the known Docker Desktop limitation)
//   - keys come from `supabase status --workdir security-lab/.work`, are HS256 demo
//     keys signed with that stack's own secret, and carry no project ref
//   - the per-setup instance nonce matches over psql AND over REST
//   - the database is in the state the selected mode expects
//   - nothing in the lab can reach external integrations
//
// Before every write: REST writes re-check the nonce over REST; SQL writes run in
// a psql session that first verifies the nonce on that same connection.
// Credentials are kept in memory only and never printed.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { readFileSync, statSync, existsSync } from 'node:fs'
import { connect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TestContext } from 'node:test'

export const LAB_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
export const REPO_ROOT = dirname(LAB_ROOT)
export const WORK = join(LAB_ROOT, '.work')
export const LAB_PROJECT = 'regli-security-lab'
export const DB_CONTAINER = `supabase_db_${LAB_PROJECT}`
export const API = 'http://127.0.0.1:55321'
const API_PORT = '55321'
const DB_PORT = '55322'
export const HOTFIX_A = '2026120701_security_hotfix_a_privileges.sql'

export type Mode = 'before' | 'after'
export type Lab = { mode: Mode; anon: string; service: string; nonce: string }

// ---------------------------------------------------------------- processes

export function scrubbedEnv(): NodeJS.ProcessEnv {
  const keep = ['PATH', 'HOME', 'TMPDIR', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG']
  const env: NodeJS.ProcessEnv = {}
  for (const k of keep) if (process.env[k]) env[k] = process.env[k]
  return env
}

export function run(cmd: string, args: string[], input?: string) {
  const r = spawnSync(cmd, args, { input, encoding: 'utf8', env: scrubbedEnv(), maxBuffer: 64 * 1024 * 1024 })
  if (r.error) throw r.error
  return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

export function labCli(args: string[]) {
  return run('supabase', ['--workdir', WORK, ...args])
}

// ---------------------------------------------------------------- SQL

export function readSql(name: string): string {
  return readFileSync(join(LAB_ROOT, 'sql', name), 'utf8')
}

export function identityPrelude(nonce: string): string {
  assert.match(nonce, /^[0-9a-f]{64}$/, 'malformed lab nonce')
  return `do $$ begin
  if to_regclass('security_lab.lab_instance') is null
     or (select count(*) from security_lab.lab_instance) <> 1
     or (select nonce from security_lab.lab_instance) <> '${nonce}' then
    raise exception 'security-lab: database identity check failed';
  end if;
end $$;
`
}

type PsqlOpts = { write?: boolean; user?: 'postgres' | 'supabase_admin' }

// Runs SQL in the lab DB container. Writes are prefixed, in the same session,
// with the instance identity check, and are preceded by the container checks.
export function psql(lab: Lab, sql: string, opts: PsqlOpts = {}) {
  if (opts.write) assertContainers()
  const body = opts.write ? identityPrelude(lab.nonce) + sql : sql
  return run('docker', ['exec', '-i', DB_CONTAINER, 'psql', '-X', '-U', opts.user ?? 'postgres', '-d', 'postgres',
    '-v', 'ON_ERROR_STOP=1', '-At', '-F', ' | '], body)
}

export function psqlOk(lab: Lab, sql: string, opts: PsqlOpts = {}): string {
  const r = psql(lab, sql, opts)
  assert.equal(r.code, 0, `psql failed: ${r.stderr.trim().slice(0, 400)}`)
  return r.stdout.trim()
}

export function rows(out: string): string[] {
  return out.split('\n').map((l) => l.trimEnd()).filter(Boolean)
}

export function fingerprint(lab: Lab): string[] {
  return rows(psqlOk(lab, readSql('fingerprint.sql')))
}

export function state(lab: Lab): Record<string, string> {
  const out = psqlOk(lab, readSql('state.sql'))
  return Object.fromEntries(out.split(/\s+/).filter(Boolean).map((kv) => {
    const i = kv.indexOf('=')
    return [kv.slice(0, i), kv.slice(i + 1)]
  }))
}

export const EXPECTED_STATE: Record<Mode, Record<string, string>> = {
  before: { guard_fn_exists: 'false', trigger_exists: 'false', anon_exec_5arg: 'true', recorded: 'false' },
  after: {
    guard_fn_exists: 'true', trigger_exists: 'true', anon_exec_5arg: 'false', anon_direct_acl: 'false',
    search_path_5arg: 'search_path=""', recorded: 'true',
  },
}

export function assertState(lab: Lab, mode: Mode) {
  const s = state(lab)
  for (const [k, v] of Object.entries(EXPECTED_STATE[mode])) {
    assert.equal(s[k], v, `lab is not in the ${mode}-fix state (${k}=${s[k]})`)
  }
}

export function assertIsolation(lab: Lab) {
  const out = psqlOk(lab, readSql('isolation.sql'))
  assert.equal(out, '', `lab isolation check failed:\n${out}`)
}

// ---------------------------------------------------------------- REST

export type HttpResult = { status: number; json: unknown }
type HttpOpts = { token?: string; apikey?: string; body?: unknown; prefer?: string; profile?: string }

async function rawHttp(method: string, path: string, o: HttpOpts): Promise<HttpResult> {
  assert.ok(path.startsWith('/') && !path.startsWith('//'), 'path must be relative to the lab API')
  const url = new URL(API + path)
  assert.equal(url.origin, API, 'request left the lab API origin')
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (o.apikey) headers.apikey = o.apikey
  if (o.token) headers.Authorization = `Bearer ${o.token}`
  if (o.prefer) headers.Prefer = o.prefer
  if (o.profile) { headers['Accept-Profile'] = o.profile; headers['Content-Profile'] = o.profile }
  const res = await fetch(url, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body), redirect: 'error' })
  const text = await res.text()
  let json: unknown = null
  try { json = text ? JSON.parse(text) : null } catch { json = text }
  return { status: res.status, json }
}

async function assertRestIdentity(lab: Lab) {
  const r = await rawHttp('GET', '/rest/v1/lab_instance?select=nonce', { apikey: lab.service, token: lab.service, profile: 'security_lab' })
  const got = Array.isArray(r.json) && r.json.length === 1 ? (r.json[0] as { nonce?: string }).nonce : undefined
  assert.ok(r.status === 200 && got === lab.nonce, `REST identity check failed (http=${r.status})`)
}

// Every non-GET request is preceded by an end-to-end identity check over REST.
export async function http(lab: Lab, method: string, path: string, o: HttpOpts = {}): Promise<HttpResult> {
  if (method !== 'GET') await assertRestIdentity(lab)
  return rawHttp(method, path, { apikey: lab.anon, ...o })
}

// ---------------------------------------------------------------- environment checks

function assertNoProductionEnv() {
  const bad: string[] = []
  for (const [k, v] of Object.entries(process.env)) {
    if (!v) continue
    if (/\.supabase\.(co|in|net)\b/i.test(v) || /\b(sk|rk|pk)_live_/.test(v) || /\bsb_secret_/.test(v)) bad.push(k)
  }
  assert.deepEqual(bad, [], `refusing to run: production-looking endpoint/credential in environment variable(s) ${bad.join(', ')}`)
}

function assertWorkdir() {
  for (const f of ['project-ref', 'pooler-url', 'linked-project.json']) {
    assert.ok(!existsSync(join(WORK, 'supabase', '.temp', f)), `lab workdir is linked (${f})`)
  }
  const reviewed = readFileSync(join(LAB_ROOT, 'lab', 'config.toml'))
  const active = readFileSync(join(WORK, 'supabase', 'config.toml'))
  assert.ok(reviewed.equals(active), 'workdir config differs from security-lab/lab/config.toml')
  assert.match(active.toString(), /^\[edge_runtime\]\nenabled = false$/m, 'edge runtime must be disabled')
}

function inspect(container: string): Record<string, unknown> | null {
  const r = run('docker', ['inspect', container])
  if (r.code !== 0) return null
  return (JSON.parse(r.stdout) as Record<string, unknown>[])[0] ?? null
}

export const LAB_CONTAINERS = ['db', 'kong', 'rest', 'auth'].map((s) => `supabase_${s}_${LAB_PROJECT}`)

export type ContainerSpec = { project: string; workdir: string; port: [string, string] | null; acceptLanExposure: boolean }
type Inspect = {
  State?: { Running?: boolean }
  Config?: { Labels?: Record<string, string> }
  NetworkSettings?: { Ports?: Record<string, { HostIp: string; HostPort: string }[] | null> }
}

export function labContainerSpec(name: string): ContainerSpec {
  const port: [string, string] | null =
    name === `supabase_db_${LAB_PROJECT}` ? ['5432/tcp', DB_PORT]
      : name === `supabase_kong_${LAB_PROJECT}` ? ['8000/tcp', API_PORT] : null
  return { project: LAB_PROJECT, workdir: WORK, port, acceptLanExposure: lanExposureAccepted() }
}

// Docker Desktop + Supabase CLI publish lab ports on all interfaces (the CLI has no
// bind-address option and Docker Desktop ignores network-level loopback defaults).
// Until that is solved, running requires an explicit, logged acknowledgment.
export function lanExposureAccepted(): boolean {
  return process.env.REGLI_SECURITY_LAB_ACCEPT_LAN_EXPOSURE === '1'
}

// Pure check of one container's `docker inspect` document (unit-testable with
// tampered documents). Every published port must be bound to 127.0.0.1 only.
export function checkContainer(name: string, c: Inspect | null, spec: ContainerSpec) {
  assert.ok(c?.State?.Running, `container ${name} is not running`)
  assert.equal(c?.Config?.Labels?.['com.supabase.cli.project'], spec.project, `${name} belongs to another project`)
  assert.equal(c?.Config?.Labels?.['com.supabase.cli.workdir'], spec.workdir, `${name} was started from another workdir`)
  const published = Object.entries(c?.NetworkSettings?.Ports ?? {}).filter(([, b]) => b && b.length > 0)
  for (const [cport, bindings] of published) {
    for (const b of bindings ?? []) {
      if (spec.acceptLanExposure && (b.HostIp === '0.0.0.0' || b.HostIp === '::')) continue
      assert.equal(b.HostIp, '127.0.0.1', `${name} ${cport} is published on ${b.HostIp || 'all interfaces'}:${b.HostPort} (must be 127.0.0.1 only; see README "Network exposure")`)
    }
  }
  if (spec.port) {
    const bindings = c?.NetworkSettings?.Ports?.[spec.port[0]] ?? []
    assert.ok(bindings.length > 0 && bindings.every((b) => b.HostPort === spec.port![1]), `${name} ${spec.port[0]} is not mapped to ${spec.port[1]}`)
  } else {
    assert.equal(published.length, 0, `${name} must not publish any port`)
  }
}

export function assertContainers() {
  for (const name of LAB_CONTAINERS) checkContainer(name, inspect(name) as Inspect | null, labContainerSpec(name))
  // No other container may carry this project's label (e.g. an extra service).
  const r = run('docker', ['ps', '-a', '--filter', `label=com.supabase.cli.project=${LAB_PROJECT}`, '--format', '{{.Names}}'])
  assert.equal(r.code, 0, 'docker ps failed')
  assert.deepEqual(r.stdout.split('\n').filter(Boolean).sort(), [...LAB_CONTAINERS].sort(), 'unexpected containers in the lab project')
  for (const unwanted of ['edge_runtime', 'realtime', 'storage', 'studio', 'pg_meta', 'imgproxy', 'inbucket', 'analytics', 'vector', 'pooler']) {
    assert.equal(inspect(`supabase_${unwanted}_${LAB_PROJECT}`)?.['State'] ? 'present' : 'absent', 'absent',
      `service ${unwanted} must not exist in the lab`)
  }
}

// Runtime proof that the lab ports are not reachable through any non-loopback
// host address (LAN, VPN, ...). Any successful TCP connect fails the run.
export async function assertNotReachableExternally(ports = [API_PORT, DB_PORT], accept = lanExposureAccepted()) {
  const addrs = Object.values(networkInterfaces()).flat()
    .filter((a): a is NonNullable<typeof a> => !!a && !a.internal && (a.family === 'IPv4' || !a.address.startsWith('fe80')))
    .map((a) => a.address)
  const reachable: string[] = []
  await Promise.all(addrs.flatMap((host) => ports.map((port) => new Promise<void>((resolve) => {
    const sock = connect({ host, port: Number(port), timeout: 1500 })
    sock.once('connect', () => { reachable.push(`${host}:${port}`); sock.destroy(); resolve() })
    sock.once('timeout', () => { sock.destroy(); resolve() })
    sock.once('error', () => resolve())
  }))))
  if (reachable.length > 0 && accept) {
    console.warn(`security-lab: WARNING lab ports reachable via ${reachable.join(', ')} (REGLI_SECURITY_LAB_ACCEPT_LAN_EXPOSURE=1)`)
    return addrs
  }
  assert.deepEqual(reachable, [], `lab ports reachable through non-loopback addresses: ${reachable.join(', ')} (see README "Network exposure")`)
  return addrs
}

function decodeDemoKey(key: string, secret: string, role: string) {
  const parts = key.split('.')
  assert.equal(parts.length, 3, `${role} key is not a JWT`)
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString()) as { alg?: string }
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString()) as Record<string, unknown>
  assert.equal(header.alg, 'HS256', `${role} key: unexpected algorithm`)
  const sig = createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest('base64url')
  assert.equal(sig, parts[2], `${role} key is not signed by this lab stack's secret`)
  assert.equal(claims.iss, 'supabase-demo', `${role} key: not a local demo key`)
  assert.equal(claims.role, role, `${role} key: wrong role claim`)
  assert.equal(claims.ref, undefined, `${role} key carries a project ref (hosted key)`)
}

function readStatus(): { anon: string; service: string } {
  const r = labCli(['status', '-o', 'env'])
  assert.equal(r.code, 0, 'supabase status failed for the lab workdir')
  const env: Record<string, string> = {}
  for (const line of r.stdout.split('\n')) {
    const m = line.match(/^([A-Z_]+)="?(.*?)"?$/)
    if (m) env[m[1]] = m[2]
  }
  assert.equal(env.API_URL, API, 'lab API URL is not the expected loopback endpoint')
  const db = new URL(env.DB_URL ?? 'invalid://')
  assert.equal(`${db.hostname}:${db.port}`, `127.0.0.1:${DB_PORT}`, 'lab DB URL is not the expected loopback endpoint')
  assert.ok(env.JWT_SECRET && env.ANON_KEY && env.SERVICE_ROLE_KEY, 'lab status did not return local keys')
  decodeDemoKey(env.ANON_KEY, env.JWT_SECRET, 'anon')
  decodeDemoKey(env.SERVICE_ROLE_KEY, env.JWT_SECRET, 'service_role')
  return { anon: env.ANON_KEY, service: env.SERVICE_ROLE_KEY }
}

function readNonce(): string {
  const f = join(WORK, 'lab-instance')
  const mode = statSync(f).mode & 0o777
  assert.ok(mode === 0o600 || mode === 0o400, `insecure permissions on ${f}`)
  return readFileSync(f, 'utf8').trim()
}

let cached: Promise<Lab> | null = null

async function establish(): Promise<Lab> {
  const mode = process.env.REGLI_SECURITY_LAB_MODE
  assert.ok(mode === 'before' || mode === 'after', 'REGLI_SECURITY_LAB_MODE must be "before" or "after"')
  if (mode === 'before') {
    assert.equal(process.env.ALLOW_VULN_REPRO, '1', 'before-fix mode reproduces vulnerabilities; set ALLOW_VULN_REPRO=1')
  }
  assertNoProductionEnv()
  assertWorkdir()
  assertContainers()
  await assertNotReachableExternally()
  const { anon, service } = readStatus()
  const lab: Lab = { mode, anon, service, nonce: readNonce() }
  psqlOk(lab, 'select 1;', { write: true }) // nonce over psql
  await assertRestIdentity(lab) // nonce over REST
  assertState(lab, mode)
  assertIsolation(lab)
  return lab
}

// Returns the verified lab, or null (and skips) when the lab is not enabled.
export async function lab(t: TestContext): Promise<Lab | null> {
  if (process.env.REGLI_SECURITY_LAB !== '1') {
    t.skip('local security lab not enabled (set REGLI_SECURITY_LAB=1; see security-lab/README.md)')
    return null
  }
  cached ??= establish()
  return cached
}

// ---------------------------------------------------------------- expectations

export type Outcome = { suite: string; id: string; observed: string }

// expected/hotfix-a-<mode>.txt lines: "<suite> <id> <OUTCOME>"
export function expectedOutcomes(mode: Mode, suite: string): Map<string, string> {
  const text = readFileSync(join(LAB_ROOT, 'expected', `hotfix-a-${mode}.txt`), 'utf8')
  const m = new Map<string, string>()
  for (const line of text.split('\n')) {
    const l = line.trim()
    if (!l || l.startsWith('#')) continue
    const [s, id, outcome] = l.split(/\s+/)
    if (s === suite) m.set(id, outcome)
  }
  assert.ok(m.size > 0, `no expected outcomes for suite ${suite} in mode ${mode}`)
  return m
}

// The exact set of executed case IDs and outcomes must equal the recorded file:
// no case may be silently dropped, added or changed.
export function assertMatchesExpected(mode: Mode, suite: string, outcomes: Outcome[]) {
  const expected = expectedOutcomes(mode, suite)
  const actual = new Map(outcomes.map((o) => [o.id, o.observed]))
  assert.equal(actual.size, outcomes.length, 'duplicate case IDs')
  assert.deepEqual(Object.fromEntries(actual), Object.fromEntries(expected))
}
