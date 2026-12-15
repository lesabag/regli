# Security Hotfix C1b — authenticated booking access: design, evidence and release runbook

Status: **implemented and lab-tested on branch `fix/security-p0-c1b-authenticated-booking-access`
(policies + overlap RPC, checkpoint f123a08; ownership guard folded into the same migration).
NOT merged, NOT deployed.** Production deployment needs separate, explicit approval.

Migration: `supabase/migrations/2026121501_security_c1b_authenticated_booking_access.sql`
(sha256 `4e3e21fd74456f4a300697b64033286e52d4879095b5b3541bc2ce8269ebbdf8`; database only; no
Edge Function, app, cron, credential, Stripe/PayMe or iOS change).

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
| V10 | booking relationship columns (`client_id`, `walker_id`, `selected_walker_id`) | no column protection: the assigned provider moves a booking to another client (then reads that client's profile, rates them; the original client loses the booking); a client assigns / reassigns any provider by UPDATE, INSERT or upsert (fake jobs in the provider's list, the provider's live location, ratings, tips, payout recipient `walker_id ?? selected_walker_id` redirected) | ownership O02-O31, O45-O47; F01, F02 |

Production data relevant to the change: 4 cancelled bookings with a stale `selected_walker_id`;
1 open request with an accepted attempt whose walker is no longer assigned. Neither grants access
after C1b.

## 2. Access model after C1b (`walk_requests`, role `authenticated`)

| Actor | SELECT | UPDATE | Policies |
|---|---|---|---|
| client | own bookings (`client_id = auth.uid()`) | own bookings | `wr_client_select`, `wr_client_update`, "Clients can cancel their own jobs" (unchanged); INSERT own (unchanged) |
| provider (assigned) | bookings where `walker_id = auth.uid()` (active + own history) | same rows; `client_id` / `walker_id` immutable; `selected_walker_id` only := self on an accepted booking (ownership guard) | `wr_walker_select`, `wr_walker_update` (rewritten) |
| provider (offered) | an **open, unassigned** booking only while it holds a **pending, unexpired** `dispatch_attempts` row for it (`da.walker_id = auth.uid()`) | none (accept goes through `accept-dispatch` -> `accept_dispatch_attempt`, service role) | `wr_walker_dispatch_offer_select` (fixed) |
| admin | all | all; `client_id` immutable, `walker_id` / `selected_walker_id` changeable (ownership guard) | `is_admin()` policies (unchanged) |
| service_role | bypasses RLS | | unchanged |

Clients: `client_id` immutable, `walker_id` / `selected_walker_id` must be NULL on INSERT and
cannot change on UPDATE (ownership guard, section 2a).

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

## 2a. Ownership guard (`zzz_walk_requests_guard_ownership` -> `guard_walk_request_ownership()`)

RLS cannot compare the new row with the old one, so the booking relationship columns are
protected by a BEFORE INSERT OR UPDATE row trigger (Hotfix A pattern: SECURITY INVOKER, `SET
search_path = ''`, fully qualified references, trust decided by `current_user`, never by JWT
claims). It is the last BEFORE row trigger on `walk_requests` (name order:
`trg_walk_request_scheduler_defaults`, `zzz_enforce_walk_request_pre_dispatch_state`,
`zzz_walk_requests_guard_ownership`; neither earlier trigger writes an ownership column), so it
checks the final row. EXECUTE is revoked from PUBLIC/anon/authenticated (ACL
`{postgres=X/postgres,service_role=X/postgres}`), and TRIGGER on `walk_requests` is revoked from
PUBLIC/anon/authenticated so an API role cannot attach a trigger that runs after the guard
(lab S05/S06 showed raw-SQL `authenticated` could do that before; not reachable through
PostgREST).

| Caller (`current_user`) | INSERT | UPDATE |
|---|---|---|
| `service_role`, `postgres`, `supabase_admin` | unrestricted | unrestricted |
| any other role without `auth.uid()` | rejected | rejected |
| ordinary user | `client_id = auth.uid()`, `walker_id` and `selected_walker_id` NULL | `client_id`, `walker_id` unchanged; `selected_walker_id` unchanged, except `:= auth.uid()` when OLD `walker_id = auth.uid()` and OLD `status = 'accepted'` and NEW `walker_id = auth.uid()` (accept follow-up) |
| `is_admin()` | as ordinary user | `client_id` unchanged; `walker_id` / `selected_walker_id` free |

Same-value writes pass (`IS DISTINCT FROM`); upserts run both halves.

NULL safety: every authorization check is NULL-safe. The accept follow-up exception is a positive
check `(old.walker_id = uid AND old.status = 'accepted' AND new.walker_id = uid AND
new.selected_walker_id = uid) IS NOT TRUE -> reject`. The first version (commit 70f2e0d) wrote
it as `IF NOT (...)`, which fails open when an operand is NULL (`NOT NULL` is NULL and `IF NULL`
does not raise). Lab-reproduced against 70f2e0d (`expected/c1b-ownership-null-70f2e0d.txt`):
clients cleared or self-assigned `selected_walker_id` on accepted-unassigned / NULL-status
bookings (N03-N05, N10, N11; N13: payout fallback resolved to the client itself), and assigned
walkers cleared it (N06, N07) or self-set it on a NULL-status booking (N08). `status` is
nullable and its CHECK accepts NULL. Fixed before any deployment; N01-N14 are permanent
regression cases. The other checks were reviewed: INSERT / `client_id` / `walker_id` use `IS
DISTINCT FROM` / `IS NOT NULL`; `is_admin()` is `EXISTS` (never NULL); a NULL `auth.uid()` is
rejected first; the overlap RPC check is NULL-safe (`uid IS NULL OR (p_client_id IS DISTINCT
FROM uid AND NOT is_admin())`); RLS treats a NULL predicate as deny. The migration's own
precondition / postcondition gates were also converted to fail closed (`IS NOT TRUE`, `IS NOT
FALSE`, `IS DISTINCT FROM`). Rejections raise SQLSTATE
42501 (`walk_requests: client_id must be the caller` / `client_id is immutable` / `provider
assignment is server-managed` / `selected_walker_id is server-managed` / `caller identity
required`); PostgREST returns 403 and the whole statement (including any status / payment
columns in it) is rolled back (O30, O31).

Accept follow-up exception: the assignment it relies on is OLD `walker_id`, written only by
`accept_dispatch_attempt` (service role) or an admin; the caller's values cannot create it.
`walker_id` cannot change in that branch, so the payout recipient (`walker_id`, else
`selected_walker_id`) cannot be redirected, no assignment can be manufactured and dispatch is not
bypassed. `accept_dispatch_attempt` already sets `selected_walker_id = walker_id`, so the
follow-up normally writes the same value (T08); the exception covers rows where it differs (T09)
and is bounded to accepted bookings (O09).

### Trusted execution / SECURITY DEFINER audit (production, read-only, 2026-12-15)

- Functions writing `walk_requests` (static `UPDATE/INSERT/DELETE` or dynamic SQL):
  - `accept_dispatch_attempt`, `advance_dispatch_request`: SECURITY DEFINER, owner postgres,
    EXECUTE only postgres + service_role (pinned by md5 and ACL in the preconditions).
  - `activate_scheduled_walk_requests`, `expire_stale_scheduled_walk_requests`: SECURITY
    INVOKER (executable by anon/authenticated); the guard applies and they touch only
    `dispatch_state` / `status` (O36: ownership unchanged).
  - every writer function is owned by postgres; no other owner.
- No SECURITY DEFINER function executable by anon/authenticated writes `walk_requests` or runs
  dynamic SQL (`rls_auto_enable` is an event trigger function, not callable). The other
  API-executable definer functions (admin analytics, `can_read_related_client_profile`, `is_admin`,
  pricing / insights, cron health) do not write `walk_requests`.
- Triggers: `walk_requests` has exactly the two reviewed triggers (bodies pinned); no trigger on
  another table writes `walk_requests`; `auth.users` has no triggers.
- Views over `walk_requests`: `active_dispatch_offers` (security_barrier, not updatable, no
  write grants) and `provider_dispatchable_walk_requests` (security_invoker, auto-updatable but
  no INSERT/UPDATE/DELETE grant for anon/authenticated; RLS and the guard would apply anyway).
  No rules.
- Foreign keys: `client_id` ON DELETE CASCADE (a DELETE, not guarded); `walker_id` /
  `selected_walker_id` NO ACTION; `recurring_booking_id` SET NULL (does not touch ownership).
- Edge Functions use the user-scoped client only for `auth.getUser()`; every booking write uses
  the service role.
- The preconditions abort if any of this drifts (atomicity X15-X23).

### Admin exception verification

- `is_admin()` = `EXISTS (profiles WHERE id = auth.uid() AND role = 'admin')`, SECURITY
  DEFINER, owner postgres, `search_path = public`, body pinned. `auth.uid()` comes from the
  signed JWT `sub`; a missing identity returns false (fails closed).
- `profiles.role` is server-managed: the Hotfix A trigger `zzz_profiles_guard_privileged_columns`
  rejects INSERT with a role other than client/walker, any change to or from `admin`, and
  `is_admin` changes for every non-trusted role (precondition pins it enabled and unchanged).
- No `auth.users` trigger derives profiles from signup metadata (precondition), and `is_admin()`
  ignores JWT metadata.
- Lab: metadata `{role: admin, is_admin: true}` -> `is_admin()` false and assignment blocked
  (O40, O41); profile update / insert as admin blocked (O42, O43); forged service-role JWT 401
  (O39); a raw-SQL `authenticated` session cannot switch to service_role/postgres or disable
  triggers (S07-S09); claiming `role: service_role` in the claims changes nothing (S12).
- The exception adds no privilege for ordinary users. Admins cannot change `client_id` (O44).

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

## 5. Outcome categories (lab-verified unless marked "source")

Newly blocked by C1b (vulnerable before, contained after; persisted state verified after every
attempt):
- V1-V9 cross-tenant access: U01-U08, U10-U27, S01-S09, RT01-RT04 (`expected/c1b-*.txt`).
- NULL-safety cases N01-N08, N10-N12 (fail-open in the first guard version, contained now).
- V10 ownership (formerly F01/F02, now contained): assigned walker rewrites `client_id`
  (O02, O29, O31, S11, F01); client assigns a walker by UPDATE / INSERT / upsert (O11, O19,
  O26, O27, O30, S10, F02); client reassigns an accepted booking (O17); client sets
  `selected_walker_id` (O21, O22); walker sets `selected_walker_id` to another provider (O07) or
  outside an accepted booking (O09); upsert takeover of another client's booking (O28); admin
  rewrites `client_id` (O44); a trigger attached after the guard (S05, S06).
- Consequences re-tested after the guard: walker reads the victim's profile (O03 HIDDEN); the
  original client keeps the booking (O05) and the victim receives nothing (O04); no fake job in
  the provider's list (O13); provider location not exposed (O14); manufactured tip (O16);
  payout recipient not redirected (O45-O47, computed in the DB with the Edge Functions'
  expression `walker_id ?? selected_walker_id`; no Stripe/PayMe call made).

Previously blocked (blocked before and after): client inserts for another client (O24); views
(O32, O33); dispatch RPCs for authenticated (O34, O35, C0); invoker RPCs leave ownership intact
(O36); forged JWT (O39); metadata / profile admin escalation (O40, O42, O43); disabling,
dropping or replacing triggers/functions, `session_replication_role`, role switching (S01,
S03, S07-S09).

Remaining (NOT contained; not security-containment results):
- **C2 — Rating Integrity** (O06, O15 INSERTED after C1b; not fixed in C1b): `ratings_insert`
  checks that the author is a participant of a completed booking, but not that `to_user_id` is
  the other participant of that booking, and participants can mark their own booking completed
  (F05). Any participant of a completed booking can rate any user (reputation manipulation of
  arbitrary providers / clients). Fix direction (C2): bind `to_user_id` to the counterparty
  (`client_id` <-> `walker_id`), one rating per author per booking, completion only through
  server-validated transitions.
- F03 / F04: clients and assigned providers can change `price`, `amount`, `walker_earnings`,
  `payment_status`, etc. on rows they may update. F05: lifecycle `status` (e.g. `completed`).
  C2 / Hotfix B; C1b is not financial integrity protection.
- N01 (pre-existing, production-confirmed): notifications INSERT policy, see the P0 below.
- `active_dispatch_offers` still shows client email and `stripe_payment_intent_id` to the
  offered provider; `stripe_client_secret` is readable by the booking's client and assigned
  provider.
- Profile role switching client <-> walker (no booking access after C1b, U19).
- Default TRUNCATE/REFERENCES grants of anon/authenticated on `walk_requests` and broad grants on
  the dispatch tables (not reachable through PostgREST; RLS without write policies).
- The `admin_*` anonymous RPC finding (C1a, separate).

Legitimate flows (unchanged, lab): T01-T22 (admin assign / reassign, service unassign,
server-side preferred provider, recurring occurrence, dispatch + accept-dispatch, accept
follow-up, tracking / background location, arrival + client confirmation, start / complete,
rating, tip, history, ASAP + scheduled creation, same-value writes, own upsert, cancellation,
postgres SQL path, admin identity), L01-L39, C01-C03, RT05-RT10.

Intended compatibility changes: no direct-PATCH release / unassign by providers (C02, never
wired to UI); stale expired offers disappear (C01); pre-2026-04-20 walker builds lose the open
feed / direct accept (C03); clients can no longer write `walker_id` / `selected_walker_id`
(no current or historical client code does); admins can no longer change `client_id`.

## 5a. NEW P0 backlog: Notification and Native Push Authorization (next after C1b)

Evidence preserved (source review + lab N01; production read-only): not implemented in this
branch.

- `supabase/functions/send-push-notification/index.ts` (v49, live):
  - lines ~120-135: any valid user JWT passes (`auth.getUser()` only; no relationship check);
  - `targetUserId` (line ~159) can be any user: arbitrary native push to any user;
  - omitting `targetUserId` sends to ALL online walker push tokens (doc comment line ~92) and
    creates bell entries: unauthorized broadcast;
  - caller `title` / `body` are used verbatim (`titleSource: 'caller'`, lines ~330-360):
    arbitrary notification text (phishing);
  - lines ~595-605: the APNs network-error log writes `reason: err.message`; Deno fetch errors
    include the request URL `https://<apns host>/3/device/<full device token>`, so full device
    tokens can reach the logs (the token field itself is prefixed).
- `public.notifications` policy "Allow inserts for authenticated users" (`auth.uid() IS NOT
  NULL`): any user inserts notifications for any user (lab N01). No trigger / webhook on
  `notifications`, so it affects the in-app bell only (no native push).
- Fix direction: server-side authorization per notification type (caller must be the
  counterparty of the referenced booking, or service role / admin), server-generated copy, no
  client broadcast, notification INSERT restricted to own rows or removed for authenticated,
  sanitized network-error logging.

## 6. Lab evidence (synthetic data only)

Runners: `security-lab/scripts/run-c1b.sh` (all suites, before + after) and
`security-lab/scripts/run-c1b-realtime.sh` (real Realtime service).

- Before C1b: the vulnerabilities reproduce (`expected/c1b-before.txt`,
  `expected/c1b-realtime-before.txt`).
- After C1b: they are rejected, and the legitimate flows are identical
  (`expected/c1b-after.txt`, `expected/c1b-realtime-after.txt`).
- Ownership before/after matrix: `c1b-ownership.lab.ts` (`expected/c1b-ownership-before.txt`,
  `expected/c1b-ownership-after.txt`; O/S/N/T cases (N = NULL safety), persisted state read back after every
  attempt; SQL-level cases use a rolled-back lab-only probe role that is a member of
  authenticated only).
- Atomicity, drift gates and lock bounds: `c1b-migration-atomicity.lab.ts` (X1-X23; X14 fails
  right after the guard is created; X15-X23 drift of triggers, trigger functions, guard
  presence, definer writers / privileges, dynamic SQL, profiles guard, auth.users triggers).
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
     - C1b pre-state (now including triggers, trigger/guard functions, definer writers, profiles
       guard, auth.users triggers) and C1a state exact;
     - C0 state and Hotfix A invariants;
     - 102 matched migrations with exactly 2026121501 pending;
     - dry-run lists only this file;
     - 28 Edge Functions equal `expected/c1b-functions-predeploy.txt` (includes send-push v49);
     - a fresh backup;
     - dispatch health;
     - no strong locks.
   - Post-checks:
     - exact delta;
     - exact C1b post-state (guard function + ACL, trigger definition / enabled / order, TRIGGER
       privilege revoked);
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
     - accept follow-up applied, and accepted bookings with `selected_walker_id <> walker_id`
       (should stay 0; production baseline 0 over the last 7 days);
     - guard rejections in the Postgres logs (SQLSTATE 42501, text `walk_requests:`);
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
  branch, or the unchecked overlap function; never drop or disable the ownership guard or
  re-grant TRIGGER to the API roles.
- If a legitimate flow breaks, add a narrowly scoped policy or a server-side RPC for that flow.
