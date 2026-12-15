# Security Hotfix C1b — authenticated booking access: design, evidence and release runbook

Status: **implemented and lab-tested on branch `fix/security-p0-c1b-authenticated-booking-access`.
NOT merged, NOT deployed.** Production deployment needs separate, explicit approval.

Migration: `supabase/migrations/2026121501_security_c1b_authenticated_booking_access.sql`
(database only; no Edge Function, app, cron, credential, Stripe/PayMe or iOS change).

## 1. Vulnerabilities (revalidated read-only on production, 2026-12-15)

Production state for the C1b surface equals `security-lab/expected/c1b-predeploy.txt`
(C1a post-state confirmed equal to `expected/c1a-postdeploy.txt`).

| # | Policy / object | Problem | Lab before |
|---|---|---|---|
| V1 | "Clients can view their own walk requests" (SELECT) | branch `EXISTS(profiles.role = 'walker')`: every walker reads every booking (address, coordinates, notes, price, Stripe client secret). Role is self-switchable client<->walker. | U01, U02, U19, S01 |
| V2 | `wr_walker_select` (SELECT) | `status = 'open' AND payment_status IN (authorized, paid)` admits any authenticated user (client role too); `selected_walker_id = auth.uid()` keeps access for a client-chosen walker who was never assigned / was replaced | U03, U10, S02, S03 |
| V3 | "Walkers can update walk requests" (UPDATE) | every walker updates every booking | U04, U05, U11, U20, S04 |
| V4 | `wr_walker_update` (UPDATE) | open authorized/paid bookings are claimable by anyone (`walker_id := self`) outside dispatch | U06, U07, U16, S05 |
| V5 | "Walkers can release their own accepted jobs" (UPDATE) | WITH CHECK only `client_id IS NOT NULL`: assigned walker can set `walker_id` (reassign) or `client_id` to anything | U08, S06 |
| V6 | `wr_walker_dispatch_offer_select` | never matches (reads `dispatch_candidates`, RLS with no policies, under the caller's rights); offers were only visible through V1/V2 | — |
| V7 | `find_client_booking_overlaps` | SECURITY DEFINER, no caller check: any authenticated user gets any client's scheduled bookings | U17, U18, S07 |
| V8 | expired / rejected / historical attempts | access survived through V1/V2 | U12-U15, U27 |
| V9 | Realtime | same RLS: unrelated walkers/clients receive other users' booking changes | RT01-RT04 |

Production data relevant to the change: 4 cancelled bookings with a stale `selected_walker_id`;
1 open request with an accepted attempt whose walker is no longer assigned. Neither grants access
after C1b.

## 2. Access model after C1b (`walk_requests`, role `authenticated`)

| Actor | SELECT | UPDATE | Policies |
|---|---|---|---|
| client | own bookings (`client_id = auth.uid()`) | own bookings | `wr_client_select`, `wr_client_update`, "Clients can cancel their own jobs" (unchanged); INSERT own (unchanged) |
| provider (assigned) | bookings where `walker_id = auth.uid()` (active + own history) | same rows; `walker_id` must stay `auth.uid()` | `wr_walker_select`, `wr_walker_update` (rewritten) |
| provider (offered) | an **open, unassigned** booking only while it holds a **pending, unexpired** `dispatch_attempts` row for it (`da.walker_id = auth.uid()`) | none (accept goes through `accept-dispatch` -> `accept_dispatch_attempt`, service role) | `wr_walker_dispatch_offer_select` (fixed) |
| admin | all | all | `is_admin()` policies (unchanged) |
| service_role | bypasses RLS | | unchanged |

No access through `selected_walker_id`, profile role, expired/rejected/cancelled/historical
attempts, or `payment_status`. Dropped: "Clients can view their own walk requests" (client/admin
branches duplicated by `wr_client_select` / `wr_admin_select`), "Walkers can update walk
requests", "Walkers can release their own accepted jobs".

`find_client_booking_overlaps`: SECURITY INVOKER (walk_requests RLS applies), `search_path =
public, pg_temp`, STABLE plpgsql; API callers other than the client itself or an admin get
SQLSTATE 42501; `service_role`/`postgres` unrestricted. Signature, result type, filters and ACL
(`postgres, authenticated, service_role`; no anon/PUBLIC) unchanged.

Why history is kept: `walker_id = auth.uid()` covers the provider's own completed/cancelled jobs
(history screen, ratings, tips, disputes). It is bounded by assignment, which only service-role
code changes.

## 3. Current vs proposed policies

See `security-lab/expected/c1b-fingerprint-delta.txt` (exact deparsed before/after expressions)
and `expected/c1b-predeploy.txt` / `expected/c1b-postdeploy.txt` (md5 of every expression,
roles, counts: walk_requests 14 -> 11; dispatch_attempts 1 unchanged; dispatch_candidates 0).

```
wr_walker_select                 USING (walker_id = (select auth.uid()))
wr_walker_update                 USING (walker_id = (select auth.uid())) WITH CHECK (walker_id = (select auth.uid()))
wr_walker_dispatch_offer_select  USING (status = 'open' AND walker_id IS NULL AND EXISTS (
                                   SELECT 1 FROM dispatch_attempts da WHERE da.request_id = walk_requests.id
                                   AND da.walker_id = (select auth.uid()) AND da.status = 'pending' AND da.expires_at > now()))
```

The offer subquery relies on the unchanged `dispatch_attempts_walker_select_own`
(`walker_id = auth.uid()`); attempts are created only by `advance_dispatch_request` with
`walker_id` = the candidate walker (verified in production SQL and lab L09/L10). The
`dispatch_attempts` table still has no INSERT/UPDATE/DELETE policy (U21-U23).

## 4. Dependency and compatibility analysis

Consumers of `walk_requests` for authenticated users (current source):

- `useClientFlow` / `ClientDashboard` / `useJobTracking`: always `client_id = me` or by id of
  own booking (select, cancel, arrival confirmation, notes, history, tracking, provider sheet
  counts). Unaffected (L01-L05, L16, L18, L20, L31).
- `useWalkerFlow`:
  - offers: `active_dispatch_offers` (definer view, unchanged) then
    `walk_requests ... in(id, offerIds)`. Needs the fixed offer policy (L06, L07, L10).
  - accept follow-up update `eq(walker_id, me)`, tracking, arrive/start/complete/issue
    (L13-L15, L17, L19, L21, L22, L24);
  - history `eq(walker_id, me)` (L30);
  - realtime `walker_id=eq.me` (RT08).
  - The retained-offer lookup now returns no row once the offer expires, so the app drops the
    stale card (C01). Before, it kept showing an offer that `accept-dispatch` would reject.
- `useWalkerTracking`: background location update `.in('id', activeJobIds)`. Only assigned rows
  match (L15).
- `useWalkerDispatch` (MatchingDebugV2 / MapView): unfiltered realtime on walk_requests and
  dispatch_attempts. It now receives only participant rows (RT01-RT07).
- **Release / unassign:** `useWalkerFlow.unassignFutureJob` and `handleRelease` (direct PATCH
  `walker_id = null`) are exported but have never been called by any UI in any commit. C1b
  removes that capability (C02).
  - If provider-initiated release is needed later, the design is a service-side RPC
    `release_assigned_booking(p_request_id)` (SECURITY DEFINER, `search_path = ''`, checks
    `walker_id = auth.uid()` and an allowed state, clears assignment, re-queues dispatch, logs
    the event; EXECUTE for authenticated only).
  - Not implemented: it needs separate approval.
- Edge Functions: every booking query uses `supabaseAdmin` (service role). Unaffected (L35-L38).
- Admin components: `is_admin()` policies are unchanged (L32-L34).
- Policies on other tables that read walk_requests (ratings_insert,
  walker_tips_insert_own_completed_walks, the notifications insert participant check) check
  `client_id` / `walker_id = auth.uid()` explicitly. Unaffected (L25-L28).
- SQL: no function, view, trigger or cron job calls `find_client_booking_overlaps`.
  - Definer dispatch functions bypass RLS.
  - The `enforce_walk_request_pre_dispatch_state` trigger returns early when `walker_id` is set.
- **Installed clients older than the repository:**
  - Walker builds from before 2026-04-20 (commit 90d610d) listed open paid bookings
    (`status = open AND payment_status IN (...)`, optionally with `selected_walker_id`).
  - Those builds accepted by direct PATCH. Builds from before 2026-05-05 also completed
    non-payment jobs by setting `status = 'completed'` directly.
  - The listing/accept model of pre-2026-04-20 builds **is** the vulnerability, so after C1b
    those builds show no open-job feed and cannot claim (C03).
  - Completion by status write still works (F05: column integrity is C2).
  - Production `pg_stat_statements` (cumulative since 2026-03-24) still holds such patterns:
    open feed 1958 / 950 / 13 calls, direct accept-style updates 23 / 3 / 4 calls. They cannot
    be dated. The snapshot (2026-12-15 17:37Z) is compared during monitoring; a growing count
    after deploy identifies an old build still in use.
  - Current builds are unaffected.

## 5. Not covered by C1b (documented for C2 / Hotfix B; C1b is not financial integrity protection)

- F01: the assigned provider can still rewrite `client_id` of its booking. This moves the
  booking to another client account; it exposes no data the provider does not already have,
  but it is an assignment-integrity and availability defect.
- F02: a client can set `walker_id` / `selected_walker_id` on its own booking, granting a walker
  of its choice access to its own booking.
- F03 / F04: clients and assigned providers can change `price`, `amount`, `walker_earnings`,
  `payment_status`, etc. on rows they may update.
- F05: assigned providers can set `status` (for example `completed`).
- `active_dispatch_offers` still shows client email and `stripe_payment_intent_id` to the
  offered provider; `stripe_client_secret` is readable by the booking's client and assigned
  provider.
- Profile role switching client <-> walker (U19 shows it no longer grants booking access).
- N01 (pre-existing, production-confirmed): policy "Allow inserts for authenticated users" on
  `notifications` (`auth.uid() IS NOT NULL`) lets any user insert notifications for any user.
- Default TRUNCATE/TRIGGER/REFERENCES grants of anon/authenticated on the booking tables (not
  reachable through PostgREST), and broad anon/authenticated grants on the dispatch tables
  (mitigated by RLS without write policies).
- The `admin_*` anonymous RPC finding (C1a, separate).

C2 minimum: a BEFORE UPDATE column guard on `walk_requests` for non-service roles (immutable
`client_id`; `walker_id` only via server; financial and payment columns server-only; allowed
lifecycle transitions per actor), plus the notification insert policy.

## 6. Lab evidence (synthetic data only)

Runners: `security-lab/scripts/run-c1b.sh` (all suites, before + after) and
`security-lab/scripts/run-c1b-realtime.sh` (real Realtime service).

- Before C1b: the vulnerabilities reproduce (`expected/c1b-before.txt`,
  `expected/c1b-realtime-before.txt`).
- After C1b: they are rejected, and the legitimate flows are identical
  (`expected/c1b-after.txt`, `expected/c1b-realtime-after.txt`).
- Atomicity, drift gates and lock bounds: `c1b-migration-atomicity.lab.ts`.
- Exact fingerprint delta: `expected/c1b-fingerprint-delta.txt`.
- The C1a containment is unchanged after C1b: `expected/c1a-postdeploy-after-c1b.txt`.

## 7. Deployment (requires explicit approval; nothing here has been executed)

1. Git: review, then fast-forward main to the approved commit. Pushing to main triggers a Vercel
   build: there is no app change, so production assets are identical. No Edge Function is
   deployed automatically.
2. Database: `security-lab/scripts/deploy-c1b-db.sh --project-ref <ref> --commit <sha>` (dry
   run, read-only gates), then with `--execute` only after approval for that exact commit.
   - Gates:
     - target project and commit identity;
     - clean worktree;
     - checksum;
     - live fingerprint = baseline-c0 + C0 + C1a deltas;
     - C1b pre-state and C1a state exact;
     - C0 state and Hotfix A invariants;
     - 102 matched migrations with exactly 2026121501 pending;
     - dry-run lists only this file;
     - 28 Edge Functions equal `expected/c1b-functions-predeploy.txt` (includes send-push v49);
     - a fresh backup;
     - dispatch health;
     - no strong locks.
   - Post-checks:
     - exact delta;
     - exact C1b post-state;
     - C1a state;
     - C0 state;
     - invariants;
     - 103 migrations;
     - functions unchanged;
     - health.
3. Monitoring: `security-lab/scripts/c1b-window.sh <start> <end>` (read-only counts), three
   windows of 10 minutes, then daily for a week.
   - Watch:
     - offers created and accepted;
     - accept follow-up applied;
     - arrived / started / completed;
     - tracking updates;
     - ratings and tips;
     - health gates;
     - C1b and C1a state.
   - Also watch the legacy-pattern `pg_stat_statements` counters against the snapshot.
4. Manual QA on web and the iOS TestFlight build, with separate accounts:
   - ASAP booking, then offer received;
   - accept;
   - tracking on both sides;
   - arrive, client confirmation;
   - start, complete;
   - rating, tip;
   - scheduled booking (overlap warning shown for an overlapping own booking);
   - client cancel;
   - provider history;
   - admin dashboards.
   Negative checks:
   - a second walker sees neither the booking nor its realtime updates;
   - an expired offer disappears.

Recovery is forward-fix only:
- Never re-add the role-based or open-booking walker policies, the `selected_walker_id`
  branch, or the unchecked overlap function.
- If a legitimate flow breaks, add a narrowly scoped policy or a server-side RPC for that flow.
