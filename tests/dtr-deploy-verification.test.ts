// Offline regression for the dispatch timeout deployment verification (security-lab/scripts/
// dtr-verify-lib.sh, deploy-dtr-db.sh). No network, no database: baselines, expected cron 33
// identity per state, and fail-closed argument handling that stops before any remote call.
// The database-backed half (real C0 probe on a lab cron job with the production id 33,
// sabotage cases) runs in the security lab: security-lab/scripts/test-dtr-verification.sh.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
