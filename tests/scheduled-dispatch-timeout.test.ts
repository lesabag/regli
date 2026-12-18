// Offline regression for the scheduled dispatch response window release (run-scheduled-dispatch
// DISPATCH_TIMEOUT_SECONDS 60 -> 20) and its fail-closed deployment gate. No network, no database.
// The database-backed half (real handlers, pg_cron) is security-lab/scripts/run-scheduled-timeout.sh.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

const ROOT = join(import.meta.dirname, '..')
const LAB = join(ROOT, 'security-lab')
const FN_SRC = readFileSync(join(ROOT, 'supabase', 'functions', 'run-scheduled-dispatch', 'index.ts'), 'utf8')
const DEPLOY = join(LAB, 'scripts', 'deploy-scheduled-timeout.sh')
const manifest = (name: string) => readFileSync(join(LAB, 'expected', name), 'utf8').trim().split('\n')

test('run-scheduled-dispatch offers scheduled bookings a 20 s window; lead time stays 15 min', () => {
  assert.deepEqual(FN_SRC.match(/^const DISPATCH_TIMEOUT_SECONDS = .*$/gm), ['const DISPATCH_TIMEOUT_SECONDS = 20'])
  // Used for the start-dispatch request and its logs only.
  assert.equal(FN_SRC.match(/\bDISPATCH_TIMEOUT_SECONDS\b/g)?.length, 5)
  assert.match(FN_SRC, /timeoutSeconds: DISPATCH_TIMEOUT_SECONDS,\n\s+resetExisting: true,/)
  assert.match(FN_SRC, /return Number\.isFinite\(parsed\) && parsed >= 1 \? Math\.floor\(parsed\) : 15\n/)
})

test('release bundle = deployed v58 bundle except run-scheduled-dispatch/index.ts', () => {
  const v58 = manifest('run-scheduled-dispatch-v58-sources.txt')
  const rel = manifest('run-scheduled-dispatch-release-sources.txt')
  assert.equal(v58.length, rel.length)
  const changed = v58.map((l, i) => [l, rel[i]]).filter(([a, b]) => a !== b)
  assert.equal(changed.length, 1)
  assert.ok(changed[0][0].endsWith('  supabase/functions/run-scheduled-dispatch/index.ts'))
  assert.ok(changed[0][1].endsWith('  supabase/functions/run-scheduled-dispatch/index.ts'))
  assert.ok(rel.includes('remote  npm:@supabase/supabase-js@2.100.0'))
  assert.ok(rel.includes('remote  https://deno.land/std@0.224.0/http/server.ts'))
  // The working tree's closure is exactly the release manifest (EXTRA = other functions, ignored here).
  const r = spawnSync('bash', [join(LAB, 'scripts', 'function-sources.sh'), 'run-scheduled-dispatch', '--dir', ROOT], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(r.stdout.trim().split('\n').filter((l) => !l.startsWith('EXTRA  ')), rel)
})

test('deploy-scheduled-timeout.sh fails closed before any remote call on bad arguments', () => {
  const run = (...args: string[]) => spawnSync('bash', [DEPLOY, ...args], { encoding: 'utf8' })
  const sha = 'a'.repeat(40)
  assert.equal(run('--bogus').status, 64)
  assert.equal(run('--project-ref', 'proexrcjtijepaiupvqp', '--commit', sha, '--execute', '--verify').status, 64)
  assert.equal(run('--project-ref', 'proexrcjtijepaiupvqp', '--commit', sha, '--rollback', '--verify').status, 64)
  assert.equal(run('--project-ref', 'proexrcjtijepaiupvqp', '--commit', sha, '--preflight', '--execute').status, 64)
  const wrongRef = run('--project-ref', 'aaaaaaaaaaaaaaaaaaaa', '--commit', sha)
  assert.equal(wrongRef.status, 1)
  assert.match(wrongRef.stderr, /--project-ref must be exactly proexrcjtijepaiupvqp[\s\S]*nothing was deployed/)
  const shortSha = run('--project-ref', 'proexrcjtijepaiupvqp', '--commit', 'abc1234')
  assert.equal(shortSha.status, 1)
  assert.match(shortSha.stderr, /full 40-character commit SHA/)
})

test('deploy-scheduled-timeout.sh deploys run-scheduled-dispatch only, once, behind every gate', () => {
  const src = readFileSync(DEPLOY, 'utf8')
  const deploys = src.match(/supabase functions deploy .*/g) ?? []
  assert.deepEqual(deploys, ['supabase functions deploy "$FN" --project-ref "$EXPECTED_REF" --use-api --no-verify-jwt >"$OUT/deploy.log" 2>&1; then'])
  assert.match(src, /^FN="run-scheduled-dispatch"$/m)
  assert.doesNotMatch(src, /db push|cron\.(schedule|alter_job|unschedule)|secrets set|functions delete/)
  // no-retry marker written before the single deploy call; an existing marker refuses
  assert.ok(src.indexOf('>"$MARKER"') < src.indexOf('supabase functions deploy'))
  assert.match(src, /\[\[ ! -e "\$MARKER" \]\] \|\| fail "a previous --execute attempt/)
  assert.match(src, /RESULT AMBIGUOUS\. Do NOT re-run/)
  // dry run / preflight / verify exit before the deploy call
  assert.ok(src.indexOf('if [[ $EXECUTE != 1 ]]; then') < src.indexOf('supabase functions deploy'))
  assert.ok(src.indexOf('if [[ $VERIFY != 1 ]]; then') < src.indexOf('supabase functions deploy'))
  // execute requires HEAD = local main = origin/main = commit; the release diff is the one reviewed line
  assert.match(src, /local main is not the approved commit/)
  assert.match(src, /grep -qx -- '-const DISPATCH_TIMEOUT_SECONDS = 60'/)
  assert.match(src, /grep -qx -- '\+const DISPATCH_TIMEOUT_SECONDS = 20'/)
  // production must be the verified v58 bundle before, the release bundle after
  assert.match(src, /^V58_LINE="\$FN v58 verify_jwt=false 3bbd70e8c13381e6583e61ed60688b627c3986b610995dba6dd4a93c09ffd782"$/m)
  assert.match(src, /--dir "\$OUT\/prod-pre" --check "\$FROM"/)
  assert.match(src, /--dir "\$OUT\/prod-post" --check "\$WANT"/)
})
