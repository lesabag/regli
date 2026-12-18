# Dispatch timeout reliability (branch `fix/dispatch-timeout-reliability`)

Status: **deployed** (2026-12-17). Provider web app with main `b37c23f` (Vercel); step 1
(2026121701) 12:47 UTC; step 2 (2026121702, cron 33 every 5 s) 14:24 UTC. iOS needs a new
TestFlight build for the provider-app part. See section 12.

## 1. Problem (C1b production QA, 2026-12-17)

ASAP timeout failed. Provider 1 ignored the offer; provider 2 never received the next offer
(QA bookings `cc350c76`, `e25f8d67`: one attempt each, no `dispatch_declined`, attempt cancelled by
the cron sweep after the client had already cancelled). Scheduled timeout and explicit decline
passed.

Root cause (lab-reproduced pre/post C1b with identical synthetic bookings):

* The only fast advancement path was the provider app reporting the timeout (`decline-dispatch`).
  After the 20 s server expiry the offer leaves `active_dispatch_offers`, and since C1b the
  provider can no longer read the booking (`wr_walker_dispatch_offer_select` requires a pending,
  unexpired attempt). The app's retained-offer lookup returned no row, the card and its countdown
  were torn down, and `handleDecline` found no offer, so nothing was sent. Before C1b the broad
  walker policy kept the booking readable and the late decline advanced it. Scheduled bookings
  were unaffected because their server timeout (60 s) is longer than the 20 s app countdown.
* The server fallback, cron job 33 `advance-dispatch`, ran once a minute (up to ~60 s after
  expiry); the QA client cancelled before it ran.
* Pre-existing, independent of C1b: client auto-advance never fires (clients cannot read
  `dispatch_attempts`), and the provider countdown started at display time, not at the offer.

Additional pre-existing defects found during the fix (lab-reproduced on the production
definitions, concurrent stress: 40 deadlocks, 38 failed sessions, 32 attempts accepted after
expiry, 16 bookings assigned to a walker who was not the offered candidate):

* `decline_dispatch_attempt` locked the attempt, then the booking (inside
  `advance_dispatch_request`); the sweep locks the booking, then the attempts: deadlock.
* `accept_dispatch_attempt` took no row locks, did not check `expires_at`, did not match the
  attempt to the booking, and accepted any candidate of the booking (not the offered rank).
* A stale decline (attempt already expired/rejected/accepted) still ran the advance.
* The sweep blocked on bookings locked by concurrent writers and did not log its advances.

## 2. Changes

### Phase 1: `supabase/migrations/2026121701_dispatch_lock_ordering.sql`

sha256 `c488ac536320b4845a7cf3d7ae79f9d3503bd5857efac55c15ff38b7e59a62ea`

One lock order for every dispatch writer: **`walk_requests` row (FOR UPDATE) -> `dispatch_attempts`**.

| function | before | after |
|---|---|---|
| `advance_dispatch_request` | booking -> attempts | unchanged (md5 `72a2875d…` asserted) |
| `decline_dispatch_attempt` | attempt -> booking | booking -> attempt -> advance; not pending -> `dispatch_decline_ignored`, **no advance**; booking not open/assigned -> ignored (sweep cleans up); expired pending -> `dispatch_timeout_reported` (recorded as expired, not as a walker decline) |
| `accept_dispatch_attempt` | no locks | booking -> attempt; rejects expired, other booking's attempt, other candidate's attempt, already assigned; logs `dispatch_accepted` / `dispatch_accept_rejected` |
| `process_expired_dispatch_attempts` | one UPDATE over all attempts, then advance (blocking) | per booking, booking lock `FOR UPDATE SKIP LOCKED` (a booking a concurrent accept/decline/cancel/advance holds is retried on the next run), cleanup or advance, every advance logged `dispatch_timeout_advanced`; return shape unchanged |

Signatures, SECURITY DEFINER, `search_path`, owner and grants are unchanged (CREATE OR REPLACE
keeps the ACL; pre/postconditions assert `{postgres=X/postgres,service_role=X/postgres}`).
No policy, view, trigger, table, grant or Edge Function change. C1b RLS, the ownership guard,
Hotfix A, C0 and C1a are untouched (lab: C1a state identical; C1b state delta = the
`accept_dispatch_attempt` source md5 only; fingerprint delta = the three function bodies only).

Fail closed: the migration aborts before changing anything unless all four functions match the
production definitions (md5 captured read-only on 2026-12-17) with the reviewed owner/ACL, and
`log_dispatch_event` exists. Postconditions pin the new definitions:
accept `f3654f3d799581bcc56edd17b79e3fe7`, decline `986be83d0dbd227f101725e40ce6581d`,
sweep `9f8c6e152a872ae681c80e349b89b670`.

### Phase 2: `supabase/migrations/2026121702_dispatch_expiry_cron_5s.sql`

sha256 `2c63ca313e47ee7176629588fecab6a9813026d682718f9cebb3c7918507b959`

`cron.alter_job(<advance-dispatch>, schedule := '5 seconds')`. Command (md5
`73037ef453edc5996abaf99c5f41751a`, `select * from public.process_expired_dispatch_attempts(100, 20);`),
job id (33 in production), name, user/database `postgres`, node and active flag are preserved and
asserted. Fail closed unless there is exactly one `advance-dispatch` job with the reviewed command,
user, database, active, schedule `* * * * *` (already `5 seconds` = no-op); requires pg_cron >= 1.5
(production 1.6.4). pg_cron never overlaps runs of the same job. The server is the authoritative
expiry mechanism: no app, client or provider, needs to be open.

### Phase 3: provider app

* `src/lib/serverClock.ts`: server clock estimate from the HTTP `Date` header of Supabase API
  responses (PostgREST exposes `Date` to browsers via `Access-Control-Expose-Headers`; checked on
  the lab gateway). Bounds `D - R <= server - device < D + 1 s - S` per response, intersected
  across responses, reset on contradiction (device clock changed), dropped after 15 min. Wired as a
  pass-through `global.fetch` of the Supabase client (samples only the Supabase origin, never
  changes requests or responses). No server change.
* `src/lib/dispatchOfferDeadline.ts`: explicit ISO-8601 parsing (offset required, no implicit
  Date parsing). Server deadline = `min(expires_at, offered_at + 20 s)`.
  - UI deadline (card countdown, Accept enabled) = server deadline converted with the
    **upper** offset bound: never later than `expires_at` as far as the device can prove. No
    minimum visible window (the earlier 5 s minimum was removed in the final review: it could
    keep an offer that arrived with < 5 s left actionable past `expires_at`).
  - Timeout report time = server deadline converted with the **lower** bound + 250 ms: the server
    sees the attempt as expired and records a timeout, not a provider decline.
  - Without a server clock (no readable `Date`), the device clock is used, tightened by what the
    offer proves (the server had reached `offered_at` when the device received it). A device
    clock that is ahead then only shortens the window (worst case: the card shows "Expired" at once
    and the sweep advances the booking); a device clock that is behind can overstate the window
    by at most min(skew, delivery delay), and the server refuses the late accept (HTTP 409, shown
    as "This offer is no longer available").
* `src/hooks/useDispatchOfferTimeouts.ts`: tracks every seen offer by attempt id independently of
  `activeOffers`; reports the timeout exactly once for that attempt id even after the offer and
  the booking became unreadable; never for accepted/declined/assigned attempts or offers withdrawn
  before their deadline (cancellation, other provider, reassignment); `onExpired` per attempt;
  re-checks on resume (`visibilitychange`/`focus`/`pageshow`); drops reports more than 30 s late
  (suspended app; the sweep has advanced). A newer attempt for the same booking keeps its own
  timer and classification. `useOfferCountdown` returns `expired`.
* `useWalkerFlow`:
  - declines and expiries are recorded **per attempt id** (`declinedOffers`), not per booking: a
    re-dispatched newer attempt for the same booking stays visible, and a late callback for an old
    attempt cannot hide it; retained-offer cleanup is attempt-scoped too, and an expired or
    declined retained offer is never resurrected;
  - `handleAccept` refuses locally once the attempt's countdown ended (no request sent) and maps
    the server's 409 reasons (expired / not pending / not open / assigned / other provider) to
    "This offer is no longer available";
  - offer queries use the server-clock estimate instead of the device clock for `expires_at`
    filtering;
  - timeout report through `decline-dispatch` with the remembered attempt id (fast path only;
    failure is logged, the sweep advances anyway); "taken by someone else" notice not shown for
    timeouts.
* `WalkerDashboard`: the old display-time 20 s timer and its `handleDecline(..., 'timeout')` call
  are removed; the countdown is visual; when it ends the card shows "Expired" / "פג תוקף" and
  Accept is disabled.
* Scheduled bookings: the provider still answers within 20 s of the offer; the server expiry of the
  first scheduled offer is 60 s (see section 7). With the app open, the timeout report advances the
  booking at 20 s (recorded as a decline, as before, because the attempt is not yet expired on the
  server); with both apps closed the sweep advances it at expiry.

## 3. Evidence (isolated lab, synthetic data only)

`security-lab/scripts/run-dispatch-timeout.sh` (fresh lab from the production schema baseline,
Hotfix A, C0, C1a, C1b through the real migration runner, state == `expected/c1b-postdeploy.txt`):

* `before` (production definitions), `locks` (2026121701), `cron` (2026121701 + 02 with the
  production cron job seeded byte-identically and run by pg_cron): `tests/dispatch-timeout.lab.ts`,
  outcomes == `expected/dispatch-timeout-{before,locks,cron}.txt`.
* Sabotage (fail closed, nothing persists): X01 accept drift, X02 advance drift, X03 ACL drift,
  X04 missing logger; X05 no job, X06 command drift, X07 schedule drift, X08 inactive job,
  X09 already `5 seconds` (no-op success).
* Then every existing suite in the after state (Hotfix A, C0, C1a, C1b, ownership, atomicity,
  edge e2e, safety guards).
* The lab isolation probe tolerates exactly one cron job: `advance-dispatch` with the reviewed
  command md5 (any other job or command still fails isolation).

Key outcomes (before -> after): D01 accept expired ACCEPTED -> REJECTED; D02 rank-2 candidate
steals rank-1 offer ACCEPTED -> REJECTED; D03 cross-booking attempt CROSS_BOOKING_WRITE -> REJECTED;
D06 late decline of expired offer ADVANCED_AS_DECLINE -> ADVANCED_AS_TIMEOUT; D08 stale decline
ADVANCED_BY_STALE_ATTEMPT -> IGNORED; D09 decline on cancelled booking ATTEMPT_CHANGED -> IGNORED;
D15 sweep vs locked booking BLOCKED -> SKIPPED (~0.1 s); D17 late decline vs sweep DEADLOCK ->
NO_DEADLOCK_ONE_OFFER; stress (3 rounds x 12 bookings x concurrent sweep x2, decline, accept x2,
client advance, cancellation) deadlocks/errors/late accepts/wrong walker 40/38/32/16 -> 0/0/0/0.
Cron: ASAP 20 s offer advanced 1.9 s after expiry with no app involved; scheduled 3.5 s;
exhaustion; cancellation not treated as timeout; real `decline-dispatch`/`accept-dispatch`
handlers: late timeout -> exactly one next offer, accept after expiry refused, next provider
accepts, stale decline no effect. Performance: idle sweep with 50k historic attempts p50 0.78 ms /
max 0.91 ms; 150 simultaneously expired offers cleared by cron alone in 8.3 s, no duplicates;
23 runs at 5.0 s intervals, p50 5.1 ms, max 39 ms, all succeeded. Realtime variant
(`REGLI_SECURITY_LAB_REALTIME=1`): the next provider receives the cron-created offer row over
`postgres_changes` (RLS-authorized), the expired provider receives nothing about it, and the C1b
Realtime suite passes in the new state. Final runs: before 31/31, locks 31/31, cron 30/30 (31/31
with Realtime), existing security suites 183/0 failed (186/0 with Realtime), rc 0.

Final review run (2026-12-17, `REGLI_SECURITY_LAB_REALTIME=1`, rc 0): before 32/32, locks 32/32,
cron 33/33, existing security suites 186 passed / 0 failed / 3 skipped. 2026121701 applied by the
staged `db push --local` (standard dry run lists both migrations; staged push applied exactly
2026121701). Stress before -> after: 43/43/34/19 -> 0/0/0/0. Mixed versions (M, real handlers):
before `ONE_NEXT_OFFER_AS_DECLINE / ADVANCED / ACCEPTED / OK`, locks and cron
`ONE_NEXT_OFFER_AS_TIMEOUT / ADVANCED / REFUSED_409 / OK`. Cron: ASAP next offer 2.8 s after
expiry; scheduled first offer window 60 s, next provider after 63.5 s; subsequent window 20 s,
next provider after 20 s (both apps closed). Idle sweep p50 0.77 ms; 150-offer backlog cleared in
8.2 s, 0 duplicates; 36 runs at 5.0 s, p50 4.0 ms, max 48 ms. R01 delivered, R02 not delivered.

App: `tests/dispatch-offer-deadline.test.ts` (unit, 17, including a 20,000-case property test:
with bounds from an HTTP Date sample, for any skew within +/- 5 min, network delay and offer age,
the UI deadline is never after the server deadline and the timeout report never before it) and
`tests/browser/dispatch-offer-timeout.browser.ts` (`npm run test:offer-timeout`, headless Chrome,
real timers and page freeze/resume, 18 scenarios: ASAP expiry, removal near deadline,
cancellation / taken, accept and assignment, manual decline, scheduled 20 s window, re-offer,
frozen background, stale resume, device clock 90 s ahead with and without server clock, 45 s
behind with server clock, behind without, 1-4 s remaining, received after expiry, accept just
before / just after expiry, background across expiry, stale timeout racing a newer attempt of the
same booking). Accept taps in the <= 250 ms before the card repaints are blocked on the device by
the `handleAccept` guard; no accept request ever reached the server after `expires_at`.

## 4. Resource use

* Each run is one short libpq connection (`cron.use_background_workers=off`): 12 per minute,
  ~5 ms each when idle.
* `cron.job_run_details` (`cron.log_run=on`) has **no retention** in production: 810k rows /
  448 MB today, ~3.3k rows/day. At 5 s the sweep adds 17,280 rows/day (~6x growth, ~10 MB/day).
  Recommended (separate approval, not in this branch): a daily retention job, e.g. delete
  `cron.job_run_details` older than 7 days.

## 5. Deployment plan (each step needs explicit approval)

Order (accounts for the automatic Vercel production deploy on every push to `main`):

1. **Branch review, then integration** (separate approval): fast-forward `main`, push, CI. Vercel
   deploys the new provider web app at once, while production still has the old database: this
   is the "new web app + existing production DB" row of section 8 (compatible).
2. **Step 1, database 2026121701 only**, from a clean release worktree at the approved commit:
   `security-lab/scripts/deploy-dtr-db.sh --project-ref proexrcjtijepaiupvqp --commit <sha> --step 1`
   (dry run: every gate), then the same with `--execute` (section 9). Then monitoring
   (`security-lab/sql/dispatch-timeout-monitor.sql`) and manual QA.
3. **Step 2, database 2026121702 (cron every 5 s)**, only after a separate approval:
   `deploy-dtr-db.sh ... --step 2`, then `--execute`. Monitor after ~2 min: ~24 runs per 2 min,
   0 failed, max gap <= ~6 s, 0 stuck offers.
4. **Manual QA** web/Android: ASAP timeout (both apps foreground; provider app backgrounded/closed),
   scheduled timeout (first offer and a subsequent offer), explicit decline, accept near expiry,
   cancellation during an offer, exhaustion. Check the provider console log
   `[useDispatchOfferTimeouts] offer tracked` shows `clock: 'server_date'` (production gateway
   exposes `Date`); `'device'` means the fallback is active and must be reported.
5. **iOS: new TestFlight build** after step 1 (Capacitor bundles the web assets; no remote
   `server.url`). Until then iOS runs the old provider app: after step 2 its expired offers are
   advanced by the sweep within ~5 s; its late accepts get HTTP 409.

Recovery: forward-fix only. Do not restore old function bodies (they deadlock and allow
cross-candidate and expired accepts). The cron schedule alone can be reverted with
`cron.alter_job(33, schedule := '* * * * *')` if pg_cron load is a problem.

## 6. Not in scope / remaining

* **Next-provider notification**: only `start-dispatch` sends `new_dispatch_offer` push (first
  provider). Offers created by a decline or by the sweep send no push; a backgrounded provider sees
  them on the next app poll. Pre-existing; touches the notification system (Notification Security
  P0, APNs v49) and needs its own approval.
* Client auto-advance (`useClientFlow`) is dead code under RLS; harmless, now redundant.
* `cron.job_run_details` retention (section 4).
* Cancelled ASAP bookings stay `payment_status = authorized` (Hotfix B scope).

## 7. Scheduled dispatch timeout (final review)

Production, read-only, last 60 days (`expires_at - created_at` by booking type and attempt):

| booking | attempt | server window | count |
|---|---|---|---|
| asap | first | 20 s | 17 |
| asap | subsequent | 20 s | 10 |
| scheduled | first | **60 s** | 2 |
| scheduled | subsequent | 20 s | 1 |

The 60 s comes from `run-scheduled-dispatch` (`DISPATCH_TIMEOUT_SECONDS = 60`, passed to
`start-dispatch` -> `advance_dispatch_request(p_timeout_seconds)`). Subsequent offers are created
by a decline (`timeoutSeconds: 20` from the provider app) or by the sweep (cron command passes 20).

With both apps closed (lab, real pg_cron every 5 s, T cases): the next provider receives an offer
**60-65 s** after a scheduled **first** offer, and **20-25 s** after a **subsequent** offer. With
the provider app open, the app's 20 s timeout report advances the first offer at ~20 s.

The intended response window is 20 s for ASAP and scheduled. **Not changed here.** Minimal
proposal (separate approval; Edge Function deploy, no database change): set
`DISPATCH_TIMEOUT_SECONDS = 20` in `supabase/functions/run-scheduled-dispatch/index.ts` (also used
in its log payloads), deploy `run-scheduled-dispatch` only. Effect: scheduled first offers expire
after 20 s and the sweep advances them within ~5 s with no app open; provider app unchanged (it
already uses 20 s). Verify with the same read-only window query afterwards.

## 8. Mixed-version compatibility

The RPC signatures, return shapes, Edge Function interfaces and RLS are unchanged, so every
combination works; the differences are in timing and in what a late accept gets.

| provider app | database | behaviour (evidence) |
|---|---|---|
| existing TestFlight / old web | new (M1 + M2) | Expired offers advanced by the sweep within ~5 s (E02, ~2 s). Old app's own timeout fires 20 s after display (always after the ASAP server expiry): under C1b the offer is gone and nothing is sent, the sweep covers it. Scheduled: old app declines at 20 s while the offer is still pending: advances (M02). Late accept: refused, HTTP 409 (M03 `REFUSED_409`, H03); the old app shows the generic error and refetches. Explicit decline unchanged (H06). |
| new web | existing production DB (before) | Timeout reported 250 ms + clock uncertainty after `expires_at`: the old decline function advances it (recorded as a decline; M01 `ONE_NEXT_OFFER_AS_DECLINE`). Old cron (every minute) still the fallback. The pre-existing decline-vs-sweep deadlock (D17 before) can abort one of the two; the next minute's sweep advances. Late accepts are blocked on the device (browser scenarios); the old accept RPC would still let one through (M03 `ACCEPTED`, pre-existing). This is the state between the `main` push (Vercel) and step 1. |
| new web | new (M1 only) | Timeout report advances as a timeout (M01 `ONE_NEXT_OFFER_AS_TIMEOUT`); sweep every minute as fallback; late accepts refused (M03). |
| new web | new (M1 + M2) | Target state. Sweep every 5 s; report is a fast path; all browser scenarios. |
| old TestFlight | new (M1 only) | As today, plus late accepts refused; sweep every minute. |

## 9. Staged migration deployment (`security-lab/scripts/deploy-dtr-db.sh`)

Both migrations are on `main`; a standard `supabase db push` applies every pending migration, so
step 1 never uses it:

* Step 1 pushes from a private staged workdir (`mktemp`, 0700) containing the repository's
  `supabase/config.toml`, link state and every migration **except 2026121702**
  (`security-lab/scripts/stage-migrations.sh`). Gates prove with dry runs that the standard push
  would list both migrations and the staged push lists exactly 2026121701. The lab runner uses the
  same staging code with the real CLI (`db push --local`): standard dry run lists both, the staged
  push applies exactly 2026121701, 2026121702 stays pending.
* Step 2 runs from the repository workdir and requires 2026121701 applied with its reviewed
  post-state (function bodies, ACLs, fingerprint, C1b delta, C0 after-DTR state) and 0 advance
  failures; the dry run must list exactly 2026121702.
* Gates preserved from the C0/C1a/C1b releases: exact project ref; full approved commit = HEAD =
  local main = origin/main (fetch + ls-remote); completely clean worktree; migration checksums in
  `expected/approved-migrations.sha256`; baseline-c0 verified; live fingerprint = baseline-c0 +
  reviewed C0, C1a, C1b (+ DTR step 1) deltas; C1b, C1a, C0 state and Hotfix A invariants; exact
  migration history (103 matched before step 1); Edge Function manifest unchanged; completed
  backup < 26 h; dispatch health; **quiet window: 0 pending attempts**, no strong locks, no long or
  idle-in-transaction sessions.
* No automatic retry: a marker (`~/.regli-deploy/dtr-step<N>.attempted`, 0600) is written before
  the push; `--execute` refuses if it exists. A non-zero push exit is reported as AMBIGUOUS (exit
  3) with the instruction to run `--verify` (read-only post checks) and decide with the reviewer.
* Post checks (read-only): fingerprint delta, C1b delta, C1a, C0, invariants, the four function
  bodies / owner / ACL / SECURITY DEFINER / search_path, migration history, cron job 33 identity
  (step 1: still every minute; step 2: `5 seconds`, same command md5, user, database, active),
  functions unchanged, health, 0 stuck offers, 0 advance failures.
* Not run against production in this branch (not even the dry run); it needs the approved commit
  on `main`.

## 10. Security and concurrency review (final)

* Lock order: the only SQL writers of `dispatch_attempts` are `advance_dispatch_request`,
  `decline_dispatch_attempt`, `accept_dispatch_attempt`, `process_expired_dispatch_attempts`;
  all take the `walk_requests` row first, then attempts (sweep with SKIP LOCKED). Direct Edge
  Function writes (pre-existing, unchanged): `review-provider-issue` cancels the attempts of an
  assigned job in one statement; `start-dispatch` with `resetExisting` deletes a booking's
  attempts before a scheduled dispatch. Both are single statements without a booking lock in the
  same transaction; not part of the ASAP/timeout paths.
* No expired or cross-provider acceptance: D01-D03, S03/S04 (0 under stress), H03, M03.
* No stale-attempt interference: D07, D08, H05; app side per-attempt declines and the
  stale-callback browser scenario.
* No unauthorized transitions: accept/decline check candidate rank = attempt_no (D02, D10);
  closed or assigned bookings ignored (D05, D09); the sweep only cleans up closed/assigned
  bookings and advances open ones (D12, D13, E07/E08).
* No duplicate pending attempts: partial unique index + booking lock; S05 invariants, P03
  (150-offer backlog, 0 duplicates).
* C1b RLS and the ownership guard: untouched (C1b state delta = the `accept_dispatch_attempt`
  body md5 only; C1b suites pass in the after state; suite asserts the guard trigger and the
  single `dispatch_attempts` policy in every mode). Clients get no access to `dispatch_attempts`.
* No new effective RPC privileges: fingerprint delta 1 = exactly the three function bodies
  (`anon=false auth=false svc=true`, owner/secdef/search_path unchanged); fingerprint delta 2 is
  empty (cron is not part of the fingerprint; job identity checked separately).
* App: no new network endpoints; the clock sampler is a pass-through on the existing Supabase
  client; no tokens or payloads logged.

## 11. Lab tooling changes to review

* `sql/isolation.sql`: tolerates exactly one cron job, `advance-dispatch` with command md5
  `73037ef4...`; any other job, or any change to that command, still fails isolation. The command
  only calls `public.process_expired_dispatch_attempts`, which the outbound-caller probe covers.
* `expected/c0-postdeploy-after-dtr.txt`: the C0 state probe pins dispatch function md5s; after
  2026121701 three of them change. `c0-dispatch-authz.lab.ts` uses this file only when 2026121701
  is recorded in the lab history.
* `expected/dispatch-timeout-fingerprint-delta-1.txt` (3 functions, 6 lines),
  `dispatch-timeout-fingerprint-delta-2.txt` (empty), `dispatch-timeout-c1b-state-delta.txt`
  (accept body md5), `dispatch-timeout-{before,locks,cron}.txt` (outcomes).
* `scripts/run-dispatch-timeout.sh` applies 2026121701 through the staged `db push --local`
  (production mechanism) and 2026121702 through `apply-migration.sh`.
* `scripts/stage-migrations.sh`, `scripts/deploy-dtr-db.sh`, `sql/dispatch-timeout-predeploy-step2.sql`
  (new; read-only SQL).

## 12. Production deployment record (2026-12-17)

* main fast-forwarded `ca249ea..b37c23f` and pushed; CI build OK, tests 222/209/11 (the known
  push-copy set); Vercel production serves the new provider app. Production exposes `Date` via
  `Access-Control-Expose-Headers` to `https://regli.vercel.app` and `regli://localhost`.
* Step 1: `deploy-dtr-db.sh --step 1 --execute`, rc 0, all post checks passed; 3 x 10 min idle
  monitoring clean; manual production QA passed (user).
* Step 2: `deploy-dtr-db.sh --step 2 --execute`: the push applied exactly 2026121702 (history
  105/105), but the script exited rc 2 in its post checks: **false alarm in the verification
  baseline**. The C0 state probe pins the cron 33 schedule, and the step 2 post check compared it
  with `expected/c0-postdeploy-after-dtr.txt` (every minute); live was the intended `5 seconds`.
  The lab had not caught it because its C0 suite strips the cron section (the lab job was not id
  33). The skipped post checks were run manually read-only and all passed; 3 x 10 min monitoring:
  ~120 runs per window, 100 % succeeded, p50 4.5-4.6 ms, max 23 ms, gaps 5.02-5.21 s, no overlap,
  0 deadlocks, 0 stuck / duplicate offers (idle; no dispatch traffic in the windows).
* Forward fix (branch `fix/dtr-step2-deployment-verification`):
  `expected/c0-postdeploy-after-dtr-step2.txt` (state 1 baseline with only the cron 33 schedule
  changed, equal to the live capture), `scripts/dtr-verify-lib.sh` (one source of the per-state C0
  baselines and cron 33 identity for the deploy script and the tests), step-specific post checks,
  `--verify` allowed from a reviewed commit not on main when `supabase/migrations` equals
  origin/main (execute and dry run unchanged), lab job seeded with the production id 33 and
  `scripts/test-dtr-verification.sh` (real C0 probe + job identity in both states, fail-closed
  sabotage of schedule, command, user, active, job id, sweep/accept permissions and owner), offline
  `tests/dtr-deploy-verification.test.ts`.

* Forward fix integrated 2026-12-18: main fast-forwarded `b37c23f..eb4ecef` and pushed (scripts,
  baselines, tests and docs only; no application runtime, migration or Edge Function change). CI
  build OK, tests 227/214/11 (failing set identical to `b37c23f`, the known push-copy set), the 5
  new `dtr-deploy-verification` tests pass; Vercel deployment completed; no database or Edge
  Function deployment.

### 12.1 Status

| Item | Status |
|---|---|
| Step 1 (2026121701) automated verification | PASSED |
| Step 1 manual production QA | PASSED (user) |
| Step 2 (2026121702) applied | YES (single `--execute`; post-check rc 2 was the baseline false alarm above) |
| Step 2 automated verification | PASSED: `deploy-dtr-db.sh --step 2 --verify` from main `eb4ecef`, rc 0, 2026-12-18 (105/105; fingerprints, Hotfix A, C0, C1a, C1b as reviewed; four dispatch functions reviewed; cron 33 every 5 s, other cron definitions unchanged; 28 Edge Functions unchanged incl. `send-push-notification` v49; 0 stuck offers, 0 advance failures) |
| Step 2 manual functional QA (ASAP decline / timeout / background / both apps closed / cancellation / scheduled regression / acceptance) | **PASSED 8/8** (user, 2026-12-18), including server-driven dispatch recovery with both apps closed. Step 2 closed. |
| Scheduled first-offer timeout 60 s -> 20 s (`run-scheduled-dispatch`) | In preparation on `fix/scheduled-dispatch-timeout-20s` (separate release; deployment needs explicit approval) |
| No-retry markers `dtr-step1.attempted`, `dtr-step2.attempted` | present; must not be removed |
