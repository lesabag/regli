// Offline regression for the dispatch timeout deployment verification (security-lab/scripts/
// dtr-verify-lib.sh, deploy-dtr-db.sh). No network, no database: baselines, expected cron 33
// identity per state, and fail-closed argument handling that stops before any remote call.
// The database-backed half (real C0 probe on a lab cron job with the production id 33,
// sabotage cases) runs in the security lab: security-lab/scripts/test-dtr-verification.sh.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

const LAB = join(import.meta.dirname, '..', 'security-lab')
const LIB = join(LAB, 'scripts', 'dtr-verify-lib.sh')
const DEPLOY = join(LAB, 'scripts', 'deploy-dtr-db.sh')
const bash = (script: string) => spawnSync('bash', ['-c', `set -u; source ${JSON.stringify(LIB)}; ${script}`], { encoding: 'utf8' })
const read = (name: string) => readFileSync(join(LAB, 'expected', name), 'utf8')
const CMD_MD5 = '73037ef453edc5996abaf99c5f41751a'

test('C0 baselines: state 2 differs from state 1 only in the cron 33 schedule; originals preserved', () => {
  const s1 = read('c0-postdeploy-after-dtr.txt').split('\n')
  const s2 = read('c0-postdeploy-after-dtr-step2.txt').split('\n')
  assert.equal(s1.length, s2.length)
  const changed = s1.map((l, i) => [l, s2[i]]).filter(([a, b]) => a !== b)
  assert.deepEqual(changed, [[
    `cron 33 | postgres active=true schedule=* * * * * cmd_md5=${CMD_MD5}`,
    `cron 33 | postgres active=true schedule=5 seconds cmd_md5=${CMD_MD5}`,
  ]])
  assert.match(read('c0-postdeploy.txt'), new RegExp(`^cron 33 \\| postgres active=true schedule=\\* \\* \\* \\* \\* cmd_md5=${CMD_MD5}$`, 'm'))
})

test('state -> baseline file and cron 33 identity', () => {
  for (const [state, file] of [['0', 'c0-postdeploy.txt'], ['1', 'c0-postdeploy-after-dtr.txt'], ['2', 'c0-postdeploy-after-dtr-step2.txt']]) {
    const r = bash(`dtr_c0_expected ${JSON.stringify(LAB)} ${state}`)
    assert.equal(r.status, 0)
    assert.equal(r.stdout.trim(), join(LAB, 'expected', file))
  }
  assert.equal(bash('dtr_expected_job 1').stdout.trim(), `33|* * * * *|${CMD_MD5}|postgres|postgres|true`)
  assert.equal(bash('dtr_expected_job 2').stdout.trim(), `33|5 seconds|${CMD_MD5}|postgres|postgres|true`)
  assert.notEqual(bash('dtr_c0_expected x 3').status, 0, 'unknown state fails')
  assert.notEqual(bash('dtr_expected_job 3').status, 0, 'unknown state fails')
})

test('dtr_check_c0: exact match only; any cron 33 change fails closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dtr-verify-'))
  try {
    const base = read('c0-postdeploy-after-dtr-step2.txt')
    const check = (state: number, content: string, extra = '') => {
      writeFileSync(join(dir, 'live.txt'), content)
      return bash(`dtr_check_c0 ${JSON.stringify(LAB)} ${state} ${JSON.stringify(join(dir, 'live.txt'))} ${extra}`).status
    }
    assert.equal(check(2, base), 0, 'live production state after step 2 (captured by the failed post-check) passes')
    assert.notEqual(check(1, base), 0, 'the step 1 baseline (every minute) rejects it: the original false alarm')
    assert.equal(check(1, read('c0-postdeploy-after-dtr.txt')), 0)
    const variants: Record<string, string> = {
      schedule: base.replace('schedule=5 seconds', 'schedule=*/2 * * * *'),
      'every minute': base.replace('schedule=5 seconds', 'schedule=* * * * *'),
      command: base.replace(`schedule=5 seconds cmd_md5=${CMD_MD5}`, 'schedule=5 seconds cmd_md5=00000000000000000000000000000000'),
      owner: base.replace('cron 33 | postgres active', 'cron 33 | supabase_admin active'),
      inactive: base.replace('cron 33 | postgres active=true schedule=5', 'cron 33 | postgres active=false schedule=5'),
      'job id gone': base.replace(/^cron 33 \| .*$/m, 'cron 33 | '),
      'sweep permission': base.replace(/^(fn process_expired_dispatch_attempts\(integer,integer\) .* acl=)\{[^}]*\}$/m, '$1{postgres=X/postgres,service_role=X/postgres,authenticated=X/postgres}'),
      'extra row': `${base}extra | 1\n`,
    }
    for (const [what, content] of Object.entries(variants)) {
      assert.notEqual(content, base, `${what}: variant must differ`)
      assert.notEqual(check(2, content), 0, `${what}: must fail`)
    }
    // --without-cron29 (lab only) ignores only the cron 29 line
    assert.equal(check(2, base.replace(/^cron 29 \| .*$/m, 'cron 29 | '), '--without-cron29'), 0)
    assert.notEqual(check(2, base.replace(/^cron 29 \| .*$/m, 'cron 29 | ')), 0)
    assert.notEqual(check(2, variants.schedule, '--without-cron29'), 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('deploy-dtr-db.sh fails closed before any remote call on bad arguments or identity', () => {
  const run = (...args: string[]) => spawnSync('bash', [DEPLOY, ...args], { encoding: 'utf8', env: { ...process.env, PATH: process.env.PATH } })
  const sha = 'b37c23f212401017b59f6314abac979f7fb9da68'
  assert.equal(run('--project-ref', 'proexrcjtijepaiupvqp', '--commit', sha).status, 64, 'missing --step')
  assert.equal(run('--project-ref', 'proexrcjtijepaiupvqp', '--commit', sha, '--step', '3').status, 64)
  assert.equal(run('--project-ref', 'proexrcjtijepaiupvqp', '--commit', sha, '--step', '2', '--execute', '--verify').status, 64)
  assert.equal(run('--bogus').status, 64)
  const wrongRef = run('--project-ref', 'aaaaaaaaaaaaaaaaaaaa', '--commit', sha, '--step', '2', '--verify')
  assert.equal(wrongRef.status, 1)
  assert.match(wrongRef.stderr, /--project-ref must be exactly proexrcjtijepaiupvqp[\s\S]*nothing was pushed/)
  const shortSha = run('--project-ref', 'proexrcjtijepaiupvqp', '--commit', 'b37c23f', '--step', '2', '--verify')
  assert.equal(shortSha.status, 1)
  assert.match(shortSha.stderr, /full 40-character commit SHA/)
})

test('deploy-dtr-db.sh keeps the no-retry protection and the execute-only identity gates', () => {
  const src = readFileSync(DEPLOY, 'utf8')
  assert.match(src, /MARKER="\$MARKERS\/dtr-step\$STEP\.attempted"/)
  assert.match(src, /\[\[ ! -e "\$MARKER" \]\] \|\| fail "a previous --execute attempt/)
  assert.match(src, /RESULT AMBIGUOUS\. Do NOT re-run/)
  // the relaxed identity applies to --verify only; dry run and --execute keep main = origin/main = commit
  assert.match(src, /if \[\[ \$VERIFY == 1 && "\$\(git rev-parse --verify --quiet refs\/remotes\/origin\/main\)" != "\$COMMIT" \]\]; then/)
  assert.match(src, /\[\[ "\$\(git rev-parse --verify --quiet refs\/heads\/main\)" == "\$COMMIT" \]\] \|\| fail "local main is not the approved commit"/)
  assert.match(src, /supabase\/migrations differs from origin\/main/)
  // post checks use the reviewed state of the step being verified
  assert.match(src, /r="\$\(security_state "\$STEP"\)"/)
  assert.match(src, /\[\[ "\$job" == "\$\(dtr_expected_job 2\)" \]\]/)
  // the verify/execute branches stay exclusive and verify never pushes
  const pushes = src.match(/db push --linked --yes/g) ?? []
  assert.equal(pushes.length, 1)
  assert.ok(src.indexOf('if [[ $VERIFY != 1 ]]; then') < src.indexOf('db push --linked --yes'))
})

// ---------------------------------------------------------------- Edge Function baselines after scheduled v59
const V58 = 'run-scheduled-dispatch v58 verify_jwt=false 3bbd70e8c13381e6583e61ed60688b627c3986b610995dba6dd4a93c09ffd782'
const V59 = 'run-scheduled-dispatch v59 verify_jwt=false 6cd89cfa82db04388afb323519b80dae412c24cc0e4d92eb0248999a54f4f7d1'

test('functions baselines: scheduled-v59 = historical c1b with only run-scheduled-dispatch v58 -> v59', () => {
  const c1b = read('c1b-functions-predeploy.txt').trim().split('\n')
  const v59 = read('functions-after-scheduled-v59.txt').trim().split('\n')
  assert.equal(c1b.length, 28)
  assert.equal(v59.length, 28)
  assert.deepEqual(c1b.map((l, i) => [l, v59[i]]).filter(([a, b]) => a !== b), [[V58, V59]])
  assert.ok(v59.some((l) => l.startsWith('send-push-notification v49 verify_jwt=false ')))
  for (const [b, f] of [['c1b', 'c1b-functions-predeploy.txt'], ['scheduled-v59', 'functions-after-scheduled-v59.txt']]) {
    assert.equal(bash(`dtr_functions_expected ${JSON.stringify(LAB)} ${b}`).stdout.trim(), join(LAB, 'expected', f))
  }
  assert.equal(bash(`dtr_bundle_manifest ${JSON.stringify(LAB)} scheduled-v59`).stdout.trim(), join(LAB, 'expected', 'run-scheduled-dispatch-release-sources.txt'))
  assert.notEqual(bash(`dtr_functions_expected ${JSON.stringify(LAB)} v60`).status, 0, 'unknown baseline fails')
  assert.notEqual(bash(`dtr_bundle_manifest ${JSON.stringify(LAB)} any`).status, 0, 'unknown baseline fails')
})

test('dtr_check_functions: exact manifest only; any version, hash, flag or set drift fails closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dtr-fns-'))
  try {
    const base = read('functions-after-scheduled-v59.txt')
    const check = (baseline: string, content: string) => {
      writeFileSync(join(dir, 'live.txt'), content)
      return bash(`dtr_check_functions ${JSON.stringify(LAB)} ${baseline} ${JSON.stringify(join(dir, 'live.txt'))}`).status
    }
    assert.equal(check('scheduled-v59', base), 0, 'live production after the v59 deploy')
    assert.notEqual(check('c1b', base), 0, 'the historical baseline rejects v59 (the original post-check failure)')
    assert.equal(check('c1b', read('c1b-functions-predeploy.txt')), 0)
    const variants: Record<string, string> = {
      'still v58': base.replace(V59, V58),
      'v60 same hash': base.replace('run-scheduled-dispatch v59 ', 'run-scheduled-dispatch v60 '),
      'v59 other bundle': base.replace('6cd89cfa82db04388afb323519b80dae412c24cc0e4d92eb0248999a54f4f7d1', '0'.repeat(64)),
      'v59 verify_jwt true': base.replace('run-scheduled-dispatch v59 verify_jwt=false', 'run-scheduled-dispatch v59 verify_jwt=true'),
      'push v50': base.replace(/^send-push-notification v49 /m, 'send-push-notification v50 '),
      'other function hash': base.replace(/^(start-dispatch v\d+ verify_jwt=false )[0-9a-f]{64}$/m, `$1${'1'.repeat(64)}`),
      'function missing': base.split('\n').filter((l) => !l.startsWith('advance-dispatch ')).join('\n'),
      'extra function': `${base}evil-function v1 verify_jwt=false ${'2'.repeat(64)}\n`,
      empty: '',
    }
    for (const [what, content] of Object.entries(variants)) {
      assert.notEqual(content, base, `${what}: variant must differ`)
      assert.notEqual(check('scheduled-v59', content), 0, `${what}: must fail`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('run-scheduled-dispatch bundle check: only the reviewed v59 closure passes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dtr-rsd-'))
  const SRC = join(LAB, 'scripts', 'function-sources.sh')
  const REL = join(LAB, 'expected', 'run-scheduled-dispatch-release-sources.txt')
  const V58M = join(LAB, 'expected', 'run-scheduled-dispatch-v58-sources.txt')
  // A "download": exactly the files of the release closure, taken from the repository.
  const files = readFileSync(REL, 'utf8').trim().split('\n').filter((l) => !l.startsWith('remote')).map((l) => l.split('  ')[1])
  const write = (rel: string, body: string | Buffer) => { mkdirSync(join(dir, dirname(rel)), { recursive: true }); writeFileSync(join(dir, rel), body) }
  const reset = () => { rmSync(join(dir, 'supabase'), { recursive: true, force: true }); for (const f of files) write(f, readFileSync(join(LAB, '..', f))) }
  const check = (manifest = REL) => spawnSync('bash', [SRC, 'run-scheduled-dispatch', '--dir', dir, '--check', manifest], { encoding: 'utf8' }).status
  const INDEX = 'supabase/functions/run-scheduled-dispatch/index.ts'
  try {
    reset()
    assert.equal(check(), 0, 'reviewed v59 bundle')
    assert.notEqual(check(V58M), 0, 'v59 is not the v58 bundle')
    // The v58 file (60 s) is rejected against the release manifest and accepted against the v58 manifest.
    write(INDEX, readFileSync(join(dir, INDEX), 'utf8').replace('const DISPATCH_TIMEOUT_SECONDS = 20', 'const DISPATCH_TIMEOUT_SECONDS = 60'))
    assert.notEqual(check(), 0, 'v58 index rejected')
    assert.equal(check(V58M), 0, 'reconstructed v58 index equals the deployed v58 manifest')
    reset(); write(INDEX, readFileSync(join(dir, INDEX), 'utf8').replace('const DISPATCH_TIMEOUT_SECONDS = 20', 'const DISPATCH_TIMEOUT_SECONDS = 30'))
    assert.notEqual(check(), 0, 'other timeout rejected')
    reset(); write('supabase/functions/_shared/edgeAuth.ts', `${readFileSync(join(dir, 'supabase/functions/_shared/edgeAuth.ts'), 'utf8')}\n// drift\n`)
    assert.notEqual(check(), 0, 'shared dependency drift rejected')
    reset(); write('supabase/functions/run-scheduled-dispatch/extra.ts', 'export {}\n')
    assert.notEqual(check(), 0, 'extra file in the bundle rejected')
    reset(); rmSync(join(dir, 'supabase/functions/_shared/cors.ts'))
    assert.notEqual(check(), 0, 'missing file rejected')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('deploy-dtr-db.sh --functions-baseline: verify only, known values only, no change to the default', () => {
  const run = (...args: string[]) => spawnSync('bash', [DEPLOY, ...args], { encoding: 'utf8' })
  const sha = 'b37c23f212401017b59f6314abac979f7fb9da68'
  assert.equal(run('--project-ref', 'proexrcjtijepaiupvqp', '--commit', sha, '--step', '2', '--functions-baseline', 'scheduled-v59').status, 64, 'not with the dry run')
  assert.equal(run('--project-ref', 'proexrcjtijepaiupvqp', '--commit', sha, '--step', '2', '--execute', '--functions-baseline', 'scheduled-v59').status, 64, 'not with --execute')
  assert.equal(run('--project-ref', 'proexrcjtijepaiupvqp', '--commit', sha, '--step', '2', '--verify', '--functions-baseline', 'v60').status, 64, 'unknown baseline')
  assert.equal(run('--project-ref', 'proexrcjtijepaiupvqp', '--commit', sha, '--step', '2', '--verify', '--functions-baseline').status, 64, 'missing value')
  const src = readFileSync(DEPLOY, 'utf8')
  assert.match(src, /FN_BASELINE=c1b FN_BASELINE_SET=0/)
  assert.match(src, /dtr_check_functions "\$LAB" "\$FN_BASELINE" "\$OUT\/functions-post\.txt"/)
  assert.match(src, /function-sources\.sh" run-scheduled-dispatch --dir "\$OUT\/rsd" --check "\$\(dtr_bundle_manifest "\$LAB" "\$FN_BASELINE"\)"/)
  // the pre-deployment gate (dry run / execute) keeps the historical baseline
  assert.match(src, /diff -q "\$LAB\/expected\/c1b-functions-predeploy\.txt" "\$OUT\/functions-pre\.txt"/)
})
