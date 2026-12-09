# Security Hotfix C0 — release manifest and deployment runbook

Scope (no more):
- the database migration `2026120901_security_c0_dispatch_authorization.sql`, which
  restricts five dispatch RPCs and the `active_dispatch_offers` view;
- caller authentication (`_shared/edgeAuth.ts`) in four Edge Functions:
  `run-scheduled-dispatch`, `start-dispatch`, `advance-dispatch` and
  `generate-recurring-bookings`.

Out of scope: cron changes, credential rotation, Stripe/PayMe, payout retries, Hotfix B,
and the undeployed `advance-dispatch` batch-scan change from `17caaf7` (see below).

Every remote write below needs explicit approval for that step. Recovery never restores
anonymous database access, removes the view row filter, or redeploys a vulnerable function.

## 1. Sources

| What | Git source | Deployed from |
|---|---|---|
| Migration | `main` after merging `fix/security-p0-edge-function-authorization` | `main` checkout via `deploy-c0-db.sh` |
| `run-scheduled-dispatch`, `start-dispatch`, `generate-recurring-bookings` | identical on `main` and `release/c0-production` | `release/c0-production` worktree |
| `advance-dispatch` | `release/c0-production` only (see below) | `release/c0-production` worktree |

`release/c0-production` = the C0 branch tip + one commit that pins
`supabase/functions/advance-dispatch/index.ts` to the currently deployed implementation plus
the identical C0 authorization change. It is a deployment branch: it is never merged into
`main`, so no `main` history is reverted.

### advance-dispatch lineage (sha256 of `supabase/functions/advance-dispatch/index.ts`)

| Version | sha256 | Batch scan |
|---|---|---|
| Production today (v41), = `1413a73` (`17caaf7^`) | `0e61ecd7d267cbe2c63ddd7ac040c0f6540a6dd4f80eef02e366d52606439e45` | reads `active_dispatch_offers` with `expires_at <= now` |
| `main` (`17caaf7`, never deployed) | `599abb3b680fae5f6bd2c0a99f6de0e05a7f31cea5f63bfd413fa54e3bba5332` | reads `dispatch_attempts` |
| C0 branch / future `main` = `main` + C0 auth | `bbc060d9b136bc7f9e8499a83e13924df10e8967bea8868739b5e94a4b728c51` | reads `dispatch_attempts` |
| **Release** = production + C0 auth (deployed) | `1492a0f2bb622583664dae6f0dba6d6de0082e286553de52ca01b0eedd290313` | unchanged from production |

The two authorization change sets (`main` → C0 branch and production → release) are identical
line for line (44 changed lines). The only content difference between release and the C0
branch is `17caaf7`'s batch-scan hunk.

The production download (2026-12-09, `supabase functions download --use-api`) matched `1413a73`
byte for byte. Every bundled `_shared` dependency of the four functions on `main` was
byte-identical to production.

### Known production defect, kept deliberately (separate change)

Production's `advance-dispatch` batch mode never finds expired offers:
- the view only lists offers with `expires_at > now()`;
- the scan asks it for `expires_at <= now`, so it always gets nothing.

The release keeps that behaviour unchanged. After C0, `service_role` still sees every row of
the view, so the release batch scan behaves exactly like production today.

Expired offers are recovered by cron 33 (`process_expired_dispatch_attempts(100, 20)`, every
minute, as `postgres`). The C0 lab proves that cron 33 recovery still works after the migration.

`tests/edge-function-authorization.test.ts` keeps its batch-recovery assertion. Against the
release tree, that one test fails by design (the batch advances 0 requests); all others pass.
`17caaf7` should ship later as its own reviewed release.

### Release source manifest

`security-lab/expected/c0-release-sources.txt` lists every bundled file of the four functions
(relative-import closure) with its sha256, plus the pinned remote imports. Check it before
deploying:

```sh
security-lab/scripts/c0-release-sources.sh release/c0-production --check security-lab/expected/c0-release-sources.txt
```

Remote import note: the C0 bundles import `npm:@supabase/supabase-js@2.100.0`, which is the
version the Edge tests run against. `tests/supabase-sdk-pin.test.ts` and the Edge test harness
fail if an import floats or differs from the installed package. Before the pin, the deployed
bundles used `npm:@supabase/supabase-js@2`, which resolves to the latest 2.x at deploy time.

The pin does not make the bundle fully reproducible:
- 2.100.0 pins its own `@supabase/*` packages exactly;
- its transitive npm dependencies still resolve by semver range at deploy time:
  - `ws ^8.18.2` (resolved to 8.23.1 on 2026-12-09, which contains the ws advisory fixes);
  - `@supabase/phoenix ^0.4.0`;
  - `iceberg-js ^0.8.1`.
- The C0 functions do not use realtime, the only consumer of `ws`.

`accept-dispatch` and `decline-dispatch` also import `_shared/dispatch.ts`, so they pick up the
pin on their next deploy. They are not part of C0.

## 2. Deployment order and gates

Approvals: **A1** git push, **A2** database migration, **A3–A6** one per function. Always
deploy one named function at a time. Never use `--prune`, which deletes remote functions that
are missing locally. After
every step, wait at least 10 minutes and run the health check. Stop on any stop condition.

```sh
HEALTH='REGLI_EXPECTED_PROJECT_REF=proexrcjtijepaiupvqp security-lab/scripts/remote-readonly-query.sh security-lab/sql/c0-health.sql'
```

Pre-deployment baseline (2026-12-09, read-only), per 10 minutes:
- cron 29: `http 200 run-scheduled-dispatch-ok | 10`;
- cron 29 and cron 33: 10 succeeded runs each;
- 0 stuck pending attempts.

### A1. Git integration (no app change)

```sh
git checkout main && git merge --ff-only fix/security-p0-edge-function-authorization
git push origin main
git push origin release/c0-production
```

- Vercel creates a Production deployment. No app inputs changed (`src`, `index.html`,
  Vite/TS/package files), and the CSS is byte-identical, so the bundle is functionally
  unchanged.
- GitHub Actions CI runs `npm run build` and `npm test`. It stays red with the 11 known
  push-copy failures (same as before). The booking smoke test stays skipped.
- `release/**` does not trigger CI.

### A2. Database migration

```sh
security-lab/scripts/deploy-c0-db.sh "$(git rev-parse HEAD)"            # read-only gate
security-lab/scripts/deploy-c0-db.sh "$(git rev-parse HEAD)" --execute  # needs approval A2
eval "$HEALTH"
```

The gate checks:
- the linked project `proexrcjtijepaiupvqp`;
- the migration sha256 `a7b5f916…09b2` against the approved list;
- the live fingerprint against `baseline-c0`;
- `expected/c0-predeploy.txt`, covering the view definition, options and ACL, the
  signatures, owners, bodies and ACLs, the SQL callers, triggers and policies, cron 29/33,
  and Hotfix A;
- Hotfix A invariants;
- migration history (100 matched, only `2026120901` pending), and a dry-run that lists
  exactly the migration;
- a completed backup within 26h;
- lock contention.

`--execute` additionally requires `main` == `origin/main`. Post-checks:
- the fingerprint is `baseline-c0` + `expected/c0-fingerprint-delta.txt`, exactly;
- the state matches `expected/c0-postdeploy.txt`;
- Hotfix A invariants hold.

Stop conditions:
- any post-check fails;
- cron 33 runs fail;
- stuck pending attempts are above 0;
- walkers report that they no longer see offers.

The migration has `lock_timeout 5s` / `statement_timeout 60s` and runs in one transaction. A
lock timeout applies nothing and can be retried later.

### A3. run-scheduled-dispatch (cron 29)

```sh
git worktree add /tmp/regli-release-c0 release/c0-production
cd /tmp/regli-release-c0
test -z "$(git status --porcelain)"
security-lab/scripts/c0-release-sources.sh HEAD --check security-lab/expected/c0-release-sources.txt
supabase functions deploy run-scheduled-dispatch --project-ref proexrcjtijepaiupvqp --use-api --no-verify-jwt
supabase functions list --project-ref proexrcjtijepaiupvqp   # run-scheduled-dispatch v58, verify_jwt=false
eval "$HEALTH"   # run from the main checkout
```

Before deployment (2026-12-09), cron 29's own credential was validated read-only against
production Auth (GoTrue v2.199.0) with the exact edgeAuth probe: `404 user_not_found`, so
it is accepted as internal. After deployment, check the real HTTP results.

- Expected: `cron29 http 200 run-scheduled-dispatch-ok` about once per minute, and no other
  `cron29 http` rows.
- Stop: any `AUTH-REJECTED`, `MISCONFIGURED`, 5xx, `TIMEOUT`, or due scheduled jobs left idle.

### A4. start-dispatch

```sh
supabase functions deploy start-dispatch --project-ref proexrcjtijepaiupvqp --use-api --no-verify-jwt   # v88
```

- Health: as above. Cron 29 now reaches the new start-dispatch through the runtime key.
- Manual QA (test accounts): create an ASAP request and confirm that a walker receives the
  offer. Create a scheduled request and confirm it stays `open` until dispatch.

### A5. advance-dispatch (release-pinned)

```sh
supabase functions deploy advance-dispatch --project-ref proexrcjtijepaiupvqp --use-api --no-verify-jwt   # v42
```

- Health: as above. Cron 33 keeps recovering expired offers.
- Manual QA: when the client's offer expires, it still advances.

### A6. generate-recurring-bookings

```sh
supabase functions deploy generate-recurring-bookings --project-ref proexrcjtijepaiupvqp --use-api --no-verify-jwt   # v18
```

- Cron 32 calls this function through `app.settings`, which is not configured in
  production, and was already failing before C0. C0 does not change that.
- Manual QA: a client can still create and see their own recurring booking.

### Final health

- `eval "$HEALTH"` shows clean results for 3 consecutive 10-minute windows.
- `supabase functions list` shows the four new versions, all with `verify_jwt=false`.
- Edge Function logs show the expected `rejected` warnings only for unauthenticated or
  foreign callers.
- Re-run the post-deploy fingerprint and state checks.

## 3. Recovery (never re-opens the vulnerability)

| Symptom | Action |
|---|---|
| Migration gate or lock timeout | Nothing applied; investigate, retry later. |
| Walkers lose their own offers after A2 | Forward-fix migration on the row filter; keep anon revoked and the filter. |
| cron 29 `AUTH-REJECTED` after A3 | Scheduled auto-dispatch pauses; ASAP is unaffected. Keep the fixed function. Prepare a cron credential change (runtime key via Vault, accepted by edgeAuth's constant-time path) for separate approval. Do not redeploy v57. |
| User calls rejected (401/403) | Collect the Edge log `describeCaller` output; forward-fix edgeAuth. Do not remove authentication. |
| Any doubt | Stop the sequence; later steps do not depend on earlier functions being live. |
