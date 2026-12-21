# Backlog: follow-ups recorded during dispatch timeout reliability (2026-12-17)

Recorded only. None of these is implemented on `fix/dispatch-timeout-reliability`, and each needs
its own approval before any work starts.

## P0: Notification Security and subsequent-offer delivery

Problem: only `start-dispatch` sends the `new_dispatch_offer` push, so only the **first** provider
of a booking is notified. Offers created afterwards get no push: by a provider decline
(`decline_dispatch_attempt` -> `advance_dispatch_request`), by a provider timeout report, or by
the pg_cron sweep (`process_expired_dispatch_attempts`, every 5 s after 2026121702). A
backgrounded or closed provider app only sees such an offer on its next poll or app open.

Goals:
* Every newly created valid dispatch offer can notify its intended provider, including offers
  created by cron.
* Recipients are authorized by the server only: the candidate at `rank = attempt_no` of a pending,
  unexpired attempt. No client-chosen recipient, no client-side fan-out.
* Idempotent delivery: at most one push per attempt id (for example a delivery ledger keyed by
  attempt id, or an outbox row written in the same transaction as the attempt).
* Stale-offer suppression: no push for an attempt that is no longer pending or already expired
  when the sender runs.
* Preserve APNs v49 JWT caching (provider token reuse, `send-push-notification` v49).
* Stays inside the Notification Security workstream (P0, on hold).

Do not implement now.

## Cron history retention (`cron.job_run_details`)

Facts (production, read-only, 2026-12-17):
* `cron.log_run = on`, no retention job: ~810k rows / 448 MB.
* At ~3.3k rows/day today. With `advance-dispatch` every 5 s: +17,280 rows/day, about 6x faster
  growth, roughly 10 MB/day.

To evaluate:
* A configurable retention policy, 30 days by default: a daily pg_cron job deleting
  `cron.job_run_details` rows older than the configured window, in bounded batches.
* Preserve required security and operational evidence first: export or snapshot what the release
  records rely on (deployment-window cron evidence for Hotfix A, C0, C1a, C1b and this release),
  or exclude those windows from deletion.
* Estimates to produce before approval: steady-state size at 30 days (~0.6M rows at the new rate,
  roughly 300 MB), the one-time cleanup of the current backlog (delete cost, WAL volume, vacuum,
  lock behaviour), and the daily job's own runtime.
* Alternative to compare: `cron.log_run = off` for `advance-dispatch` only is not available per
  job in pg_cron 1.6; any change to that setting is global and needs a separate review.

Do not delete production history.

## Supabase CLI v3 and observability

Branch (when approved): `chore/supabase-cli-v3-observability`. Current CLI: 2.112.0.

Evaluate:
* CLI v3 compatibility with the existing gated deploy scripts (`deploy-*-db.sh`), the security
  lab (`migration up --local`, `db push --local`, `--workdir`, dry-run output parsing, JSON
  output of `migration list`, `functions list`, `backups list`).
* PostgreSQL and Edge Function logs, including Connected Logs, for tracing request -> dispatch ->
  attempt -> assignment -> completion without exposing customer data.
* Deployment safety: staged single-migration pushes, dry-run fidelity, no implicit seed or role
  pushes.
* Least-privilege production access: read-only roles for audits and monitoring, scoped access
  tokens, no secrets in logs.

Do not upgrade the CLI now.

## Scheduled first-offer server timeout (60 s): proposal only

See `docs/dispatch-timeout-reliability.md`, section "Scheduled dispatch timeout". The intended
provider response window is 20 s for ASAP and scheduled. Scheduled **first** offers are created
with a 60 s server expiry (`run-scheduled-dispatch` `DISPATCH_TIMEOUT_SECONDS = 60`). The minimal
change (Edge Function deploy, separate approval) is described there.

**Status:** DEPLOYED 2026-12-20 (run-scheduled-dispatch v59, main `e79e751`); see
`docs/scheduled-dispatch-timeout-20s.md` §9.

## Cron 29 tick in the expiry -> sweep gap restarts scheduled dispatch (pre-existing)

Follow-up task / branch: **`fix/scheduled-dispatch-restart-race`** (cron 29 vs cron 33). Goal: `resetExisting` must
not restart an active dispatch sequence (an expired-but-unswept pending attempt is still in progress), while
legitimate stalled-dispatch recovery (no attempt at all, or a sequence that really died) keeps working.
Not implemented; separate review and approval.

Found while preparing `fix/scheduled-dispatch-timeout-20s` (lab R01, `docs/scheduled-dispatch-timeout-20s.md` §6).
If `run-scheduled-dispatch` runs after a scheduled offer expired but before cron 33 swept it, it treats the
booking as a dead dispatch; `start-dispatch` (`resetExisting`) deletes all attempts and candidates and offers
rank 1 again (attempt history lost, providers who already timed out are re-offered). Exposure: one gap of
<= ~5 s per expiry (cron 33 every 5 s). Production: 5 `scheduled_dead_dispatch_recovered` events, all 2026-04.
Fix direction: treat "pending attempt with expires_at <= now" as in progress (leave it to the sweep) instead
of dead. Not implemented; needs its own review and approval.

## review-provider-issue starts reassignment dispatch with a 60 s window

Follow-up task / branch: **`fix/admin-reassignment-timeout-20s`** (response window consistency). Not implemented.

`supabase/functions/review-provider-issue/index.ts` `DISPATCH_TIMEOUT_SECONDS = 60` (admin reassignment after
a provider issue). Not changed by the scheduled 20 s release (no other Edge Function changes). Align to 20 s
in a separate, approved release. Also update the `src/lib/dispatchOfferDeadline.ts` comment ("first offer:
server expiry 60 s") with the next app change.

## Hotfix B (payments, separate approval): cancelled bookings keep authorized holds

Not dispatch, recorded here so it is not lost: client cancellation does not release the Stripe hold; the
hold expires about 7 days later and the webhook (`payment_intent.canceled`) then marks the cancelled booking
`payment_status = failed` (seen again 2026-12-20 08:56:15Z). Pre-existing (`docs/hotfix-c0-release.md`,
`docs/dispatch-timeout-reliability.md` §6). Belongs to Hotfix B; do not start without approval.

## HIGH: payment hold not released when dispatch is exhausted

Follow-up task / branch: **`fix/payment-hold-release-on-dispatch-exhaustion`** (payment lifecycle investigation).
Not implemented; needs its own review and approval. Do not release holds, cancel bookings or call Stripe as part
of the investigation without explicit approval.

Found during `fix/stale-no-provider-state-after-scheduled-booking` (`docs/stale-no-provider-card.md`). Read-only
production state on 2026-12-21. All three bookings are from the same client and are `baby_sitter`, created
2026-12-20:

| Booking | Type | `status / dispatch_state / smart_dispatch_state` | DB `payment_status` | Other fields |
|---|---|---|---|---|
| `66de6724` | ASAP | open / dispatched / exhausted (09:46:09Z) | `authorized` | `payment_authorized_at` 09:45:50Z, no `paid_at` / `refunded_at` |
| `df5fb7ab` | scheduled (10:03Z) | open / dispatched / exhausted (09:48:44Z) | `authorized` | `payment_authorized_at` 09:47:10Z, no `paid_at` / `refunded_at` |
| `1f4485fe` | scheduled (10:05Z) | open / dispatched / exhausted (09:50:18Z) | `authorized` | `payment_authorized_at` 09:49:20Z, no `paid_at` / `refunded_at` |

Each booking has a PaymentIntent id. `public.stripe_events` has **no** webhook event for any of the three
PaymentIntents.

* **Database vs Stripe status.** `payment_status = authorized` is the **database** value only. The actual
  Stripe PaymentIntent status has **not** been checked: no Stripe call was made. It is presumably
  `requires_capture`, but may already have changed without a recorded webhook. The investigation must read
  the PaymentIntent status (approved, read-only Stripe access) before drawing conclusions, and handle
  every state: `requires_payment_method`, `requires_capture`, `succeeded`, `canceled`.
* **Impact to confirm.** An exhausted booking with no provider may hold the client's funds until the
  authorization expires (about 7 days). The booking also stays `open`.
* **Questions:**
  * Which component owns the "exhausted -> release hold / cancel booking" transition (dispatch, client,
    admin, scheduled job)?
  * Should a scheduled booking whose `scheduled_for` passed while exhausted be closed?
  * Does a retry ("Try again") need the existing authorization?
* **Related:**
  * Hotfix B: client cancellation does not release the hold. See the section above,
    `docs/hotfix-c0-release.md` and `docs/dispatch-timeout-reliability.md` §6 (cancelled ASAP bookings stay
    `authorized`).
  * The Hotfix B Stripe ownership audit: create-payment-intent P0s and the capture flag.
  * The payment reconciliation backlog: the database `payment_status` vs the Stripe PaymentIntent status.
  * Keep this item separate from Hotfix B, but sequence and review it together with Hotfix B.
