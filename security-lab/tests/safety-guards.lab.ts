// Proves the lab safety guards fail closed. Runs in both modes.
//   C1-C8  container identity / port-binding checks against tampered copies of the real
//          `docker inspect` document of the lab containers (pure, no side effects)
//   C9     a decoy container labelled with the lab project makes the guard refuse
//   C10    an unwanted service container (e.g. studio) makes the guard refuse
//   N1     the non-loopback reachability detector flags a listener on all interfaces
//          and accepts a loopback-only one
//   E1-E8  the whole suite refuses to start (0 tests run) under tampered environment,
//          mode, linkage, nonce, nonce permissions or config; every tamper is restored

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import {
  assertContainers, assertMatchesExpected, assertNotReachableExternally, checkContainer, LAB_CONTAINERS, LAB_PROJECT, LAB_ROOT,
  lab as getLab, labContainerSpec, REPO_ROOT, run, WORK, type ContainerSpec, type Outcome,
} from './_guard.ts'

type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

function realDoc(name: string): Doc {
  const r = run('docker', ['inspect', name])
  assert.equal(r.code, 0)
  return JSON.parse(r.stdout)[0]
}

// Normalise a real document to the compliant shape (127.0.0.1 bindings) so each tamper
// isolates exactly one property, regardless of the host's current exposure.
function compliant(doc: Doc): Doc {
  const d = structuredClone(doc)
  for (const bindings of Object.values(d.NetworkSettings?.Ports ?? {}) as ({ HostIp: string; HostPort: string }[] | null)[]) {
    if (!bindings || bindings.length === 0) continue
    const port = bindings[0].HostPort
    bindings.splice(0, bindings.length, { HostIp: '127.0.0.1', HostPort: port })
  }
  return d
}

function refuses(name: string, doc: Doc, spec: ContainerSpec, pattern: RegExp) {
  assert.throws(() => checkContainer(name, doc, spec), pattern)
}

function listen(host: string): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((s) => s.destroy())
    server.listen(0, host, () => resolve({ server, port: (server.address() as { port: number }).port }))
  })
}

test('Security lab safety guards fail closed', async (t) => {
  const lab = await getLab(t)
  if (!lab) return
  const outcomes: Outcome[] = []
  const check = async (id: string, name: string, fn: () => void | Promise<void>) => {
    let passed = false
    await t.test(`${id} ${name}`, async () => { await fn(); passed = true })
    outcomes.push({ suite: 'guards', id, observed: passed ? 'REFUSED' : 'NOT_REFUSED' })
  }

  const db = `supabase_db_${LAB_PROJECT}`
  const kong = `supabase_kong_${LAB_PROJECT}`
  const rest = `supabase_rest_${LAB_PROJECT}`
  const strict = (name: string): ContainerSpec => ({ ...labContainerSpec(name), acceptLanExposure: false })

  await t.test('control: compliant copies of the real lab containers pass', () => {
    for (const n of LAB_CONTAINERS) checkContainer(n, compliant(realDoc(n)), strict(n))
  })

  await check('C1', 'container from another project', () => {
    const d = compliant(realDoc(db)); d.Config.Labels['com.supabase.cli.project'] = 'regli-sec-lab'
    refuses(db, d, strict(db), /belongs to another project/)
  })
  await check('C2', 'container started from another workdir', () => {
    const d = compliant(realDoc(db)); d.Config.Labels['com.supabase.cli.workdir'] = '/Users/lesabag/work/regli'
    refuses(db, d, strict(db), /another workdir/)
  })
  await check('C3', 'port published on 0.0.0.0', () => {
    const d = compliant(realDoc(kong)); d.NetworkSettings.Ports['8000/tcp'][0].HostIp = '0.0.0.0'
    refuses(kong, d, strict(kong), /published on 0\.0\.0\.0/)
  })
  await check('C4', 'additional IPv6 wildcard binding', () => {
    const d = compliant(realDoc(db)); d.NetworkSettings.Ports['5432/tcp'].push({ HostIp: '::', HostPort: '55322' })
    refuses(db, d, strict(db), /published on ::/)
  })
  await check('C5', 'port published with an empty host IP', () => {
    const d = compliant(realDoc(db)); d.NetworkSettings.Ports['5432/tcp'][0].HostIp = ''
    refuses(db, d, strict(db), /all interfaces/)
  })
  await check('C6', 'API mapped to a different host port', () => {
    const d = compliant(realDoc(kong)); d.NetworkSettings.Ports['8000/tcp'][0].HostPort = '54321'
    refuses(kong, d, strict(kong), /not mapped to 55321/)
  })
  await check('C7', 'container not running', () => {
    const d = compliant(realDoc(db)); d.State.Running = false
    refuses(db, d, strict(db), /not running/)
  })
  await check('C8', 'internal-only service publishing a port', () => {
    const d = compliant(realDoc(rest)); d.NetworkSettings.Ports['3000/tcp'] = [{ HostIp: '127.0.0.1', HostPort: '55399' }]
    refuses(rest, d, strict(rest), /must not publish any port/)
  })

  const image = String(realDoc(rest).Config.Image)
  const decoy = (name: string, labels: string[]) => {
    const args = ['create', '--name', name]
    for (const l of labels) args.push('--label', l)
    const r = run('docker', [...args, image])
    assert.equal(r.code, 0, `could not create decoy: ${r.stderr}`)
  }
  await check('C9', 'decoy container carrying the lab project label', () => {
    const name = 'regli-security-lab-decoy'
    decoy(name, [`com.supabase.cli.project=${LAB_PROJECT}`])
    try { assert.throws(() => assertContainers(), /unexpected containers in the lab project/) } finally { run('docker', ['rm', '-f', name]) }
    assertContainers()
  })
  await check('C10', 'unwanted service container present (studio)', () => {
    const name = `supabase_studio_${LAB_PROJECT}`
    decoy(name, [])
    try { assert.throws(() => assertContainers(), /studio must not exist/) } finally { run('docker', ['rm', '-f', name]) }
    assertContainers()
  })

  await check('N1', 'non-loopback reachability detector', async () => {
    const wide = await listen('0.0.0.0')
    const local = await listen('127.0.0.1')
    try {
      const addrs = await assertNotReachableExternally([String(local.port)], false)
      assert.ok(addrs.length > 0, 'host has no non-loopback address; detector cannot be exercised')
      await assert.rejects(assertNotReachableExternally([String(wide.port)], false), /reachable through non-loopback/)
    } finally {
      wide.server.close(); local.server.close()
    }
  })

  // E1-E8: run the regression suite in a child process under one tamper each; the guard
  // must refuse before any test body runs.
  const child = (env: NodeJS.ProcessEnv) => {
    const r = spawnSync(process.execPath, ['--test', '--experimental-strip-types',
      join(LAB_ROOT, 'tests', 'regression-invariants.lab.ts')], { cwd: REPO_ROOT, env, encoding: 'utf8' })
    const out = r.stdout + r.stderr
    const pass = Number(out.match(/^ℹ pass (\d+)/m)?.[1] ?? -1)
    return { out, pass, code: r.status }
  }
  const baseEnv = (): NodeJS.ProcessEnv => {
    const e = { ...process.env }
    delete e.NODE_TEST_CONTEXT
    return e
  }
  const refusesToStart = (env: NodeJS.ProcessEnv, pattern: RegExp) => {
    const r = child(env)
    assert.notEqual(r.code, 0)
    assert.equal(r.pass, 0, 'guard must refuse before any test passes')
    assert.match(r.out, pattern)
  }
  const other = lab.mode === 'before' ? 'after' : 'before'

  await check('E1', 'mode missing', () => {
    const e = baseEnv(); delete e.REGLI_SECURITY_LAB_MODE
    refusesToStart(e, /REGLI_SECURITY_LAB_MODE must be/)
  })
  await check('E2', 'production Supabase URL in environment', () => {
    refusesToStart({ ...baseEnv(), SUPABASE_URL: 'https://example-ref.supabase.co' }, /production-looking .* SUPABASE_URL/)
  })
  await check('E3', 'live Stripe key in environment', () => {
    refusesToStart({ ...baseEnv(), SOME_KEY: ['sk', 'live', 'labprobe'].join('_') }, /production-looking .* SOME_KEY/)
  })
  await check('E4', `mode does not match database state (${other})`, () => {
    refusesToStart({ ...baseEnv(), REGLI_SECURITY_LAB_MODE: other, ALLOW_VULN_REPRO: '1' }, new RegExp(`not in the ${other}-fix state`))
  })
  await check('E5', 'linked workdir', () => {
    const dir = join(WORK, 'supabase', '.temp')
    const f = join(dir, 'project-ref')
    mkdirSync(dir, { recursive: true })
    writeFileSync(f, 'tamperref\n')
    try { refusesToStart(baseEnv(), /lab workdir is linked/) } finally { rmSync(f, { force: true }) }
  })
  const nonceFile = join(WORK, 'lab-instance')
  await check('E6', 'wrong instance nonce', () => {
    const saved = readFileSync(nonceFile)
    writeFileSync(nonceFile, '0'.repeat(64) + '\n')
    try { refusesToStart(baseEnv(), /database identity check failed/) } finally { writeFileSync(nonceFile, saved) }
    assert.equal(statSync(nonceFile).mode & 0o777, 0o600)
  })
  await check('E7', 'instance nonce file readable by others', () => {
    chmodSync(nonceFile, 0o644)
    try { refusesToStart(baseEnv(), /insecure permissions/) } finally { chmodSync(nonceFile, 0o600) }
  })
  await check('E8', 'workdir config differs from the reviewed config', () => {
    const cfg = join(WORK, 'supabase', 'config.toml')
    writeFileSync(cfg, readFileSync(cfg, 'utf8') + '\n# tamper\n')
    try { refusesToStart(baseEnv(), /workdir config differs/) } finally { copyFileSync(join(LAB_ROOT, 'lab', 'config.toml'), cfg) }
  })

  await t.test('all tampers restored: lab still passes every guard', () => assertContainers())
  await t.test(`recorded outcomes match expected/hotfix-a-${lab.mode}.txt`, () => {
    assertMatchesExpected(lab.mode, 'guards', outcomes)
  })
})
