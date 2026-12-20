# Scheduled dispatch response window: 60 s -> 20 s (run-scheduled-dispatch only)

Branch `fix/scheduled-dispatch-timeout-20s`. Separate release after dispatch timeout reliability
(`docs/dispatch-timeout-reliability.md`; Step 2 production QA passed 8/8). **Not deployed.**

## 1. Goal

The provider response window is 20 s for every offer:

| Offer | Before (production v58) | After |
|---|---|---|
| ASAP first | 20 s | 20 s (unchanged) |
| ASAP subsequent | 20 s | 20 s (unchanged) |
| Scheduled first | **60 s** | **20 s** |
| Scheduled subsequent | 20 s | 20 s (unchanged) |

The scheduled first offer is created by `run-scheduled-dispatch` (cron 29, every minute), which calls
`start-dispatch` with `timeoutSeconds: DISPATCH_TIMEOUT_SECONDS`; `start-dispatch` passes it to
`advance_dispatch_request`. Later offers come from the cron 33 sweep
(`process_expired_dispatch_attempts(100, 20)`), `decline-dispatch` (20) or the default (20).

## 2. Deployed version and source drift

`supabase functions download run-scheduled-dispatch --use-api` (read-only, 2026-12-18):
**v58**, ACTIVE, `verify_jwt=false`, ezbr `3bbd70e8c13381e6583e61ed60688b627c3986b610995dba6dd4a93c09ffd782`.
The bundle has exactly 7 files and is byte-identical to `main` (`fcc7821`) and to `release/c0-production`:
**no source drift** (`security-lab/expected/run-scheduled-dispatch-v58-sources.txt`).

The deployed `start-dispatch` (v88), `accept-dispatch`, `decline-dispatch` and every bundled `_shared`
file are also identical to `main`. `advance-dispatch` v42 differs from `main` only by the known,
documented `17caaf7` batch-scan hunk (`docs/hotfix-c0-release.md`); this release does not touch or call it.

## 3. Change

```diff
--- a/supabase/functions/run-scheduled-dispatch/index.ts
+++ b/supabase/functions/run-scheduled-dispatch/index.ts
@@ -21,7 +21,7 @@ function getScheduledDispatchLeadMinutes(): number {
 const LEAD_MINUTES = getScheduledDispatchLeadMinutes()
-const DISPATCH_TIMEOUT_SECONDS = 60
+const DISPATCH_TIMEOUT_SECONDS = 20
```

The constant is used only for the `start-dispatch` request body and three log/event payloads. Unchanged:
C0 caller authorization (`resolveEdgeCaller`, internal only), the 15-minute lead window, job selection and
skip rules, provider matching (service type, availability, radius, dog size), ranking and affinity,
pricing, payment-status checks, recurring bookings, notifications, and the database.

Release bundle (`security-lab/expected/run-scheduled-dispatch-release-sources.txt`), sha256:

| File (`supabase/functions/…`) | v58 sha256 | release sha256 |
|---|---|---|
| `_shared/cors.ts` | `172ffa0616aba685f9efb44ae35b307091a3977c14082552e670aff22460414c` | same |
| `_shared/dispatch.ts` | `0836fb2ef9f1f321582bf258b25e37efb99234c09a754c405ccf975fef7dd793` | same |
| `_shared/dispatchRanking.ts` | `9c07153941edc328c1c21ee3d9dfd05a42246da4a004777129223793cb0a9e46` | same |
| `_shared/edgeAuth.ts` | `1172905fa49eb3f3e4b68b9e01b16965c8594938157c407e45cc4928dfe8dbb4` | same |
| `_shared/providerAvailability.ts` | `6a3a56e2e2bbd9591470614267f092f2cac77dde8d25a176a84be57acde5cf57` | same |
| `_shared/requestDogSizes.ts` | `b3dedcccac3e34a2b1120fd88c5e9add2dc6bdd48abe2d151356d4f09ac951fa` | same |
| `run-scheduled-dispatch/index.ts` | `a6b752fd0ecb461fb25c787899abad14ed79207ae71bb30346214f1d7296a8fc` | `4178e5df0dc2f1abc9b21dc155168289117cbe5868eebb4dd3c66b04b6983179` |
| remote | `https://deno.land/std@0.224.0/http/server.ts`, `npm:@supabase/supabase-js@2.100.0` | same |

`security-lab/scripts/function-sources.sh` computes the closure from git
objects or from a production download (a download with extra files fails).

## 4. Tests

* **Lab** (`security-lab/scripts/run-scheduled-timeout.sh`): production database state (Hotfix A, C0,
  C1a, C1b, 2026121701, cron job 33 seeded with the production id/command, 2026121702 = every 5 s).
  The same suite (`security-lab/tests/scheduled-dispatch-timeout.lab.ts`, real `run-scheduled-dispatch`
  -> `start-dispatch`, `accept-dispatch`, `decline-dispatch` handlers, real pg_cron) runs against the v58
  sources (`EDGE_HARNESS_FUNCTIONS_DIR`, the tree differs only in that one file) and against the patch:
  only S03/S04/S07 differ (60 s vs 20 s), every other outcome is identical.

  | Id | Scenario | v58 | release |
  |---|---|---|---|
  | S01 | booking 20 min ahead (outside 15-min lead) | not dispatched | same |
  | S02 | ranking by distance, first offer to rank 1 | W1,W2,W3 / W1 | same |
  | S03/S04 | first scheduled offer window / logged timeout | **60 s** | **20 s** |
  | S05 | only the offered provider sees it | yes | same |
  | S06 | cron 29 tick during a live offer | no change | same |
  | S07 | both apps closed: next provider after the first offer | **60–65 s** (62.1) | **20–25 s** (24.9) |
  | S08–S10 | subsequent offer 20 s; expired provider loses it; next after 20–25 s | yes | same |
  | S11/S12 | all candidates expire: exhausted, open, unassigned; later tick skips | yes | same |
  | D01/D02 | explicit decline advances immediately; next window 20 s | yes | same |
  | D03/D04 | accept before expiry; later tick changes nothing | accepted | same |
  | D05 | accept after expiry | 409, not assigned | same |
  | D06–D08 | client cancels during dispatch: offer hidden, attempt cancelled, no next offer | yes | same |
  | R01/R02 | cron 29 tick between expiry and sweep (cron 33 paused, lab only) | restarted from rank 1, one pending | same (pre-existing, §6) |
  | A01–A03 | ASAP via start-dispatch (create-payment-intent body): 20 s, next 20–25 s | yes | same |
  | I01–I04 | no duplicate pending, no deadlocks, no advance failures, cron 33 unchanged | yes | same |

  Then the dispatch-timeout cron suite (ASAP/database behaviour) and every existing security suite.

  **Result (2026-12-20, clean run, rc 0):** scheduled suite v58 6/6 and release 6/6 (31 outcomes each,
  equal to `expected/scheduled-dispatch-timeout-{60,20}.txt`; release S07 24.8 s, v58 63.1 s);
  dispatch-timeout cron suite + safety guards 32/32 (P02 backlog of 150 cleared in 7.8 s, P04 36 runs every
  5.0 s); existing security suites 183 passed / 0 failed / 5 skipped (incl. C0 end-to-end through the
  patched `run-scheduled-dispatch`, R13 fingerprint delta); monitor 0 stuck, 0 advance failures, 0 deadlocks.
  Earlier runs that failed did so only because the host slept (lid closed / battery: pg_cron and the
  Docker VM suspended, lab JWTs expired) or because the private `security-lab/baseline/` was not copied
  into the new worktree; no outcome differed while the host was awake.
* **Unit** (`tests/scheduled-dispatch-timeout.test.ts`, in `npm test`): constant = 20, lead default 15,
  release closure = manifest, v58 vs release differ only in `index.ts`, deploy gate fails closed and
  deploys only this function once. `npm test` 231 / 218 / 11 (the known push-copy set). `tsc` clean.

## 5. Mixed-version compatibility

* Provider app (current web build and TestFlight): the card window is
  `min(expires_at, offered_at + 20 s)`; with a 20 s server expiry both terms are equal, so the provider UI
  is unchanged. Old builds that time out locally at 20 s and send a decline: identical result (the
  decline now races the server expiry instead of arriving 40 s early; both paths are covered by the
  2026121701 lock ordering and lab M01/H01).
* Client app: shows DB state only; no timer depends on the 60 s.
* Bookings in flight at deploy: an offer created by v58 keeps its 60 s `expires_at`; the next offer is
  20 s either way. The quiet-window gate refuses to deploy while any scheduled dispatch is in progress or
  due within 20 min.
* Database / cron: no change (cron 33 sweep is window-agnostic; cron 29 calls the function by URL).

## 6. Findings (not changed by this release)

* **Pre-existing: cron 29 tick in the expiry -> sweep gap restarts dispatch** (lab R01). If cron 29 runs
  after an offer expired but before cron 33 swept it, `run-scheduled-dispatch` treats the booking as a
  dead dispatch, and `start-dispatch` (`resetExisting`) deletes attempts and candidates and offers rank 1
  again. Exposure is one gap of <= ~5 s per expiry, unchanged by the window length (one expiry per
  candidate either way). Production: 5 events, all 2026-04, 0 since Step 2. Backlog item; fix separately.
* **`review-provider-issue` also starts dispatch with 60 s** (`DISPATCH_TIMEOUT_SECONDS = 60`, admin
  reassignment after a provider issue). Out of scope (no other Edge Function changes); separate change.
* `src/lib/dispatchOfferDeadline.ts` comment still says "first offer: server expiry 60 s"; behaviour is
  correct for both. Update with the next app change (no app change in this release).

## 7. Deployment (needs explicit approval)

`security-lab/scripts/deploy-scheduled-timeout.sh` (run from a clean worktree at the approved main
commit, linked to production):

```sh
deploy-scheduled-timeout.sh --project-ref proexrcjtijepaiupvqp --commit <sha> --preflight   # read-only, any reviewed commit
deploy-scheduled-timeout.sh --project-ref proexrcjtijepaiupvqp --commit <sha>               # dry run (main = origin/main = sha)
deploy-scheduled-timeout.sh --project-ref proexrcjtijepaiupvqp --commit <sha> --execute     # once
deploy-scheduled-timeout.sh --project-ref proexrcjtijepaiupvqp --commit <sha> --verify      # read-only post checks
```

Gates (all fail closed, nothing deployed): exact project ref and full SHA; CLI 2.112.0; clean worktree;
HEAD = local main = origin/main = commit; HEAD closure = release manifest and the change against
`fcc7821` is exactly the reviewed line; no import map; `verify_jwt = false` in config; production
`run-scheduled-dispatch` = the v58 line and its downloaded bundle = v58 manifest; 28 functions, the
other 27 as `expected/c1b-functions-predeploy.txt`; `deploy-dtr-db.sh --step 2 --verify` (fingerprint,
C1b, C1a, C0, Hotfix A, 105/105, cron 33 every 5 s, dispatch functions, health); 5 cron definitions =
`expected/cron-jobs-after-dtr-step2.txt`; health gate; quiet window
(`sql/scheduled-timeout-quiet.sql`); no marker `~/.regli-deploy/std-release.attempted`.

Execute writes the marker, runs once
`supabase functions deploy run-scheduled-dispatch --project-ref proexrcjtijepaiupvqp --use-api --no-verify-jwt`,
and never retries (non-zero = ambiguous; inspect with `--verify`). Post checks: v59+ `verify_jwt=false`,
downloaded bundle = release manifest, other 27 functions unchanged, cron definitions unchanged, cron 29
succeeding within ~2.5 min with no auth/misconfig, health OK.

Preflight against production from `c2e7ab8` (read-only, 2026-12-20): **PASSED** (all gates 1–7; same
function sources as the final commit). Re-run `--preflight` and the dry run immediately before deploying.

## 8. Rollback (forward procedure, explicit approval required)

v58 is the C0-authorized version (not vulnerable), so redeploying it is a safe rollback:

```sh
git worktree add --detach /tmp/regli-std-rollback fcc782117703337f0f4b1b6b4c286da071209fdd
# copy the production link state (supabase/.temp) and the private baseline-c0 into it
deploy-scheduled-timeout.sh --project-ref proexrcjtijepaiupvqp --commit fcc782117703337f0f4b1b6b4c286da071209fdd --rollback            # dry run
deploy-scheduled-timeout.sh --project-ref proexrcjtijepaiupvqp --commit fcc782117703337f0f4b1b6b4c286da071209fdd --rollback --execute  # once
```

`--rollback` requires HEAD = `fcc7821` with the v58 closure, production = a post-release version whose
bundle = the release manifest, its own marker (`std-rollback.attempted`), and verifies the deployed
bundle = v58 manifest afterwards. Never redeploy anything older than v58 (pre-C0).

## 9. Production deployment record (2026-12-20)

* Integration (approved): main fast-forwarded `fcc7821..9a001bf` (implementation, unchanged), docs-only
  `1af25a9` cherry-picked as `e79e751`; pushed without force. CI build OK, tests 231/218/11 (failing set
  identical to `fcc7821`), the 4 new tests pass; Vercel deployment completed (no app change).
* From a clean worktree at `e79e751`: `--preflight` PASSED, dry run PASSED, then `--execute` once
  (marker `~/.regli-deploy/std-release.attempted` 08:59:16Z): all gates passed again, deploy command rc 0,
  post checks passed. **`run-scheduled-dispatch` v59**, ACTIVE, `verify_jwt=false`, ezbr
  `6cd89cfa82db04388afb323519b80dae412c24cc0e4d92eb0248999a54f4f7d1`.
* Post verification (read-only): downloaded v59 bundle = release manifest (`DISPATCH_TIMEOUT_SECONDS = 20`;
  the other six files and both pinned imports unchanged; C0 `resolveEdgeCaller` path unchanged); the other
  27 functions unchanged (`send-push-notification` v49); `deploy-dtr-db.sh --step 2 --verify`: fingerprint,
  C1b delta, C1a, C0, Hotfix A, four dispatch functions, 105/105, cron 33 every 5 s all OK, stopping only at
  its function list (expected: `run-scheduled-dispatch` v58 -> v59 is the only difference); 5 cron
  definitions unchanged; DTR markers intact.
* Monitoring, 3 x 10 min (09:03–09:36Z): cron 33 119/119/120 runs, 0 failed, p50 4.5 ms, max 19.3 ms, gaps
  5.02–5.37 s, no overlap; cron 29 37/37 runs since deploy, HTTP 200 x36 with the function's ok body, 0
  auth/misconfig, 1 pg_net client timeout (first cron 29 call after the deploy; see §11); 0 deadlocks, 0 lock waits, 0 pending / stuck /
  duplicate offers, 0 unexpected resets (`scheduled_dead_dispatch_recovered`), 0 dispatch failures, 0
  advance failures. **Idle**: no scheduled dispatch started and no offers were created in the windows, so
  the 20 s first offer is verified in the lab and by the deployed bundle, not yet by live traffic.
* Booking/payment snapshot: one already-cancelled booking moved `authorized -> failed` through the Stripe
  webhook (`payment_intent.canceled` at 08:56:15Z, before the deploy): authorization expiry of a cancelled
  booking's hold (known pre-existing, Hotfix B scope). No other change.
* Manual production QA: **pending** (§10).

## 10. Manual production QA checklist

1. Scheduled booking (due in 15–20 min), provider app closed: first offer appears; without a response the
   next provider is offered **20–25 s** later (previously 60–65 s).
2. Same with the provider app open: countdown shows 20 s; card expires at 0 and the next provider gets it.
3. Explicit decline of the first scheduled offer: next provider immediately.
4. Accept the first scheduled offer within 20 s: assigned, tracking/flow as before.
5. Accept after the countdown (old app or slow tap): refused ("no longer available"), not assigned.
6. Client cancels during scheduled dispatch: offer disappears, no further offers.
7. All candidates time out: booking ends exhausted / no-provider UX as before.
8. ASAP regression: first and subsequent offers 20 s, server-driven with both apps closed.
9. Lead time: a booking due in > 15 min is not dispatched until it enters the 15-minute window.

## 11. Open monitoring findings (after v59)

* **One cron 29 pg_net timeout** on the first cron 29 call after the v59 deploy (2026-12-20 ~09:00Z): pg_net
  recorded `timed_out` with no status code; the cron job run itself succeeded, and the next 36 calls returned
  HTTP 200 with the function's ok body. A cold start of the new version is a **hypothesis, not a confirmed
  root cause**: pg_net's default 5 s client timeout (cron 29 sets none) has also fired before C0 and during
  C0 (`docs/hotfix-c0-release.md`), and Edge logs were not inspected. Whether the function invocation
  completed is unknown. To confirm: Edge Function logs for that minute (read-only) or the
  `scheduled_dispatch_*` events of the next due booking. No change made.
* **Cancelled booking with an authorized payment** (Hotfix B backlog, unchanged): during the pre-deploy
  window one already-cancelled booking moved `authorized -> failed` via the Stripe webhook
  (`payment_intent.canceled`, 08:56:15Z) when its uncaptured hold expired. Client cancellation does not
  release the hold (known, `docs/hotfix-c0-release.md` pre-existing defects); it belongs to Hotfix B and
  is not addressed here.
* Follow-ups (not implemented): `fix/scheduled-dispatch-restart-race`, `fix/admin-reassignment-timeout-20s`
  (`docs/backlog-dispatch-followups.md`).

## 12. Verification baseline after v59 (`fix/dtr-verification-after-scheduled-v59`)

`deploy-dtr-db.sh --verify` compared the Edge Functions with the historical
`expected/c1b-functions-predeploy.txt` (run-scheduled-dispatch v58) and therefore always failed its final
check after the approved v59 deploy. Forward fix:

* `expected/functions-after-scheduled-v59.txt`: the historical manifest with only the
  `run-scheduled-dispatch` line changed to the exact deployed v59 entry (version, `verify_jwt=false`, ezbr
  `6cd89cfa…f7d1`); equal to the deploy evidence. The historical files are unchanged.
* `deploy-dtr-db.sh --step 2 --verify --functions-baseline scheduled-v59`: exact 28-line match (any version,
  hash, flag, missing or extra function fails) **and** the downloaded production bundle must equal
  `expected/run-scheduled-dispatch-release-sources.txt` (`function-sources.sh --dir`: drift in any of the 7
  files, an extra or missing file fails). Default `c1b`; the option is accepted only with `--verify`; every
  database check and every dry-run / execute gate is unchanged.
* `deploy-scheduled-timeout.sh` keeps calling the historical default in its pre-deployment gate 5: after the
  release it can no longer pass (as intended, its marker also refuses a second `--execute`); its
  `--rollback` path does not use that gate.
