# Security Hotfix C1a — anonymous booking access: release manifest and runbook

Scope (no more): one database migration,
`supabase/migrations/2026121301_security_c1a_anonymous_booking_access.sql`
(sha256 `3c3e6c667ed465d2040d0e700c32aa9d56b450e896052135ac10cd4c0df28ad7`). It:
1. revokes every privilege on `public.provider_dispatchable_walk_requests` from PUBLIC,
   `anon` and `authenticated`, and sets `security_invoker = true` on the view
   (`service_role` keeps its grant);
2. restricts the five `walk_requests` policies declared for PUBLIC (`wr_client_select`,
   `wr_client_update`, `wr_walker_select`, `wr_walker_update`,
   `wr_walker_dispatch_offer_select`) to `authenticated`, without changing their expressions;
3. revokes EXECUTE on `find_client_booking_overlaps(uuid, timestamptz, integer)` from
   PUBLIC and `anon` (`authenticated` and `service_role` keep it).

No Edge Function, app code, cron, credential, Stripe, PayMe or data change. Authenticated
behaviour is unchanged (including the authenticated cross-tenant issues, which are C1b).

Out of scope: C1b (authenticated least privilege on `walk_requests`, the overlap function's
missing caller check, client/walker role switching, financial columns and
`stripe_client_secret` visibility to authenticated users), Hotfix B / B2-R, and the
anon-executable `admin_*` aggregate RPCs (separate finding, see §5).

Every remote step needs explicit approval. Recovery is forward-fix only: never restore
anonymous access to the view, the policies or the overlap function.

## 1. Verified consumers

| Object | Consumers | After C1a |
|---|---|---|
| `provider_dispatchable_walk_requests` | No current code (web, iOS bundle, Edge Functions, SQL functions, policies, views, cron) and nothing in git history (`git log --all -S`). `pg_stat_statements` (complete since 2026-03-24, 0 evictions) shows one historical authenticated PostgREST shape (walker open-jobs list with `client:profiles(id,full_name,email)`) from an uncommitted build around 2026-04-19/20, and 0 anon calls. | API roles denied; `service_role` keeps SELECT. The counters are pinned (`expected/c1a-view-usage-predeploy.txt`, deploy gate 5b): any increase before deployment means a live old client and stops the deployment. |
| `walk_requests` five PUBLIC policies | Web/iOS app as `authenticated`; Edge Functions as `service_role` (bypasses RLS). anon has no legitimate path. | Identical for `authenticated`; anon matches no policy (0 rows, no writes). |
| `find_client_booking_overlaps` | `ClientDashboard.tsx` scheduled-booking overlap check (`authenticated`). | Unchanged for `authenticated`; anon/PUBLIC denied. |

## 2. Lab evidence (synthetic data only)

`security-lab/scripts/run-c1.sh` (real Auth + PostgREST + Postgres, loopback-only):
fresh lab from `baseline-c0` → Hotfix A recorded, C0 applied with the real runner → C1a
state equals `expected/c1a-predeploy.txt` (identical to production) → all suites in the
C1 before state (vulnerabilities reproduced, migration sabotage and drift gates) → the real
runner applies the exact migration file → fingerprint delta equals
`expected/c1a-fingerprint-delta.txt` and the C1a state (incl. `security_invoker`, which the
fingerprint does not cover) equals `expected/c1a-postdeploy.txt` → all suites (Hotfix A, C0,
C1) in the after state.

Outcomes per case: `expected/c1a-before.txt`, `expected/c1a-after.txt`.

## 3. Deployment

### B1. Git integration (no app change)

```sh
git checkout main && git merge --ff-only fix/security-p0-c1a-anonymous-booking-access
git push origin main
```

Vercel builds a Production deployment from unchanged app inputs (the commit only adds the
migration, `security-lab/` files and this document). CI stays at the known baseline.

### B2. Database migration

```sh
C=$(git rev-parse HEAD)
security-lab/scripts/deploy-c1a-db.sh --project-ref proexrcjtijepaiupvqp --commit "$C"            # dry run
security-lab/scripts/deploy-c1a-db.sh --project-ref proexrcjtijepaiupvqp --commit "$C" --execute  # approval B2
```

Gates (any failure pushes nothing): exact project ref and approved commit; clean tree with
no untracked files under `supabase/`; migration checksum in the approved list and newest
local migration; `baseline-c0` checksums; live fingerprint = `baseline-c0` + C0 delta;
`expected/c1a-predeploy.txt` (view definition md5, owner, options, ACL, column grants,
dependents, effective privileges of PUBLIC/anon/authenticated/service_role, all 14 policies
with expression md5, function owner/body/config/ACL, API-role membership and bypassrls); C0
state and Hotfix A invariants; 101 matched migrations and only `2026121301` pending; push
dry-run lists exactly the file; the 28 Edge Functions equal `expected/c1a-functions-predeploy.txt`;
a completed backup within 26 h; cron 29/33 healthy and no stuck/overdue dispatch work
(`sql/c1a-health.sql`); no lock contention. In both modes HEAD, local `main` and freshly
fetched `origin/main` must equal the approved commit (any branch name or a detached HEAD).

Post-checks: fingerprint = pre-state + `expected/c1a-fingerprint-delta.txt`; C1a state =
`expected/c1a-postdeploy.txt`; C0 state; Hotfix A invariants; 102 synchronized migrations;
functions unchanged; health gates.

The migration runs in one transaction with `lock_timeout 5s` / `statement_timeout 60s`; any
drift or lock timeout applies nothing.

### Monitoring (3 × 10 minutes after B2)

```sh
security-lab/scripts/c1a-window.sh <start> <end>   # per window, ISO UTC
```

Each window: cron 29/33 runs and HTTP outcomes, dispatch events and attempts, bookings
created/updated/cancelled/completed, tracking updates, ratings, notifications, health gates,
C1a state still equal to `expected/c1a-postdeploy.txt`, and the `pg_stat_statements` counters.
Denied statements are not recorded there, so a live old client can be detected only before
deployment (gate 5b, `expected/c1a-view-usage-predeploy.txt`); after deployment use the API
gateway logs (403 on `/rest/v1/provider_dispatchable_walk_requests`, 401 on
`/rest/v1/rpc/find_client_booking_overlaps`) in the Supabase dashboard.

Stop conditions: any post-check or health gate fails; cron 29/33 failures; stuck or overdue
work; API logs show authenticated 403s on the view from a live client; walkers stop seeing offers or
their jobs; clients cannot create, track, cancel or rate; scheduled overlap check errors.

### Manual QA (web and iOS, separate accounts)

Database tests do not prove Realtime or device behaviour; these must be checked by hand.

Client:
1. Log in; home screen loads without errors; history shows past bookings.
2. Create an ASAP booking; searching state persists across app background/foreground.
3. A walker accepts; the client sees the match and live tracking updates (Realtime).
4. Walker arrives; client confirms arrival; service completes; payment captured; rate the walker.
5. Create a scheduled booking; the overlap warning still appears for a conflicting time;
   the selected time is shown correctly.
6. Cancel an open booking.

Walker:
1. Receive an ASAP offer (push + in-app), accept, see the job and tracking.
2. Decline an offer; it moves to the next candidate.
3. Accept a scheduled job; leave/release it before dispatch.
4. Report an issue on an active job; complete a job; history and earnings are correct.

Admin: dashboards (KPIs, stuck requests, disputes) load and act as before.

Logged out (web): landing/login pages load; no booking data is requested anonymously.

## 4. Recovery (never re-opens the vulnerability)

| Symptom | Action |
|---|---|
| Gate failure or lock timeout | Nothing applied; investigate, retry later. |
| A legitimate authenticated flow breaks | Forward-fix migration for that flow only (for example a narrowly scoped policy or a server-side RPC). Do not grant anon/PUBLIC anything, do not drop `security_invoker`, do not re-grant the overlap function to anon. |
| A live client still uses the view | It is an old build; ship/force the current build. If a server path is needed, add a `security_invoker` grant to `authenticated` only in a reviewed forward-fix. |

## 5. Separate findings recorded during C1a (not fixed here)

- `admin_kpi_metrics`, `admin_alerts_check`, `admin_search_analytics`, `admin_supply_demand`
  are SECURITY DEFINER, executable by anon, and skip their admin check when `auth.uid()` is
  NULL: anon receives aggregate business metrics (GMV, counts, alerts, city-level zone
  counts). Aggregates only, no booking rows or personal data. `pricing_signals` returns
  aggregate counts by design. Proposed follow-up: revoke anon/PUBLIC EXECUTE (admin
  dashboards run as `authenticated`; verify callers first).
