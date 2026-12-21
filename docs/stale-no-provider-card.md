# Stale "No providers available" card after a scheduled booking

Branch `fix/stale-no-provider-state-after-scheduled-booking` (base `40bdb4f`). Client app only
(`src/hooks/useClientFlow.ts`). No database, Edge Function, cron, payment or notification change.
**Not deployed.**

## 1. Symptom (QA 2026-12-20 ~11:47 Israel time)

A babysitter client confirmed a scheduled booking. The client then showed the black "No providers
available" card, while the availability chip showed 2 providers. The card belonged to the client's
**previous** booking (an exhausted ASAP booking), not to the new one.

## 2. Production evidence (read-only)

All three bookings are from the same client and are `baby_sitter`. All are still
`open / dispatched / exhausted / payment_status = authorized`, with the error
"All candidates exhausted". Times are UTC on 2026-12-20.

| Booking | Type | Created | Dispatch / exhaustion | Last update |
|---|---|---|---|---|
| `66de6724` | ASAP | 09:45:51 | 1 candidate, 20 s offer, declined; exhausted 09:46:09 | 09:46:09 |
| `df5fb7ab` | scheduled for 10:03 | 09:47:10 | dispatch started 09:48:01 (lead window), `timeout_seconds = 20`, 2 candidates: #1 expired 09:48:21.96, #2 offered 09:48:23.15 and expired; exhausted 09:48:44.34 | 09:48:44 |
| `1f4485fe` | scheduled for 10:05 | 09:49:20 | dispatch started 09:50:02, `timeout_seconds = 20`, 2 candidates, both declined; exhausted 09:50:18 | 09:50:18 |

* **Card timing:** the QA moment matches the creation of `df5fb7ab` (09:47:10). The previous
  booking `66de6724` was exhausted, still `open`, and never updated afterwards. So the stale card
  came from **hydration**, not from a Realtime event.
* **Card duration:** about 51 s, until `df5fb7ab` started dispatching at 09:48:01 and the matching
  sheet replaced the card. That is the "transition between providers" the QA saw.
* **v59 20 s window:** scheduled `run-scheduled-dispatch` v59 is confirmed in production. Both
  scheduled first offers had a 20 s window, and subsequent offers were also 20 s. There were no
  `scheduled_dead_dispatch_recovered` resets.
* **Candidate counts:** the ASAP booking had 1 candidate and the scheduled bookings had 2. The
  availability chip and dispatch matching use different eligibility. That is not the cause of this
  bug and is not changed here.

## 3. Root cause

State involved (all in `useClientFlow`):

| State | Role |
|---|---|
| `lastActiveJobIdRef` | id of the request the current flow last adopted; never reset (also used for completion detection, `fetchCurrentAndLists` "lastActiveCompleted") |
| `dismissedExhaustedRequestIdRef` | single exhausted request the user moved past ("Try again" / cancel on the card) |
| `exhaustedDispatchNotifiedRef` | set of request ids whose exhaustion this flow has shown |
| `currentJob` / `currentJobId` (+ refs) | request driving the sheet; `ClientDashboard` renders the card when it is exhausted (`hasExplicitNoProviderState`, `isDispatchExhausted`, independent of upcoming bookings) |

How the stale card appears:

1. **Scheduled success path clears the dismissal.** The scheduled-success branch of `requestWalk`
   reset `dismissedExhaustedRequestIdRef = null`, a line copied from the ASAP branch. It left
   `lastActiveJobIdRef` pointing at the previous, exhausted request. The ASAP branch is safe
   because it immediately sets `lastActiveJobIdRef` to the new request.
2. **The new booking is invisible to hydration.** `fetchCurrentAndLists` runs right after creation.
   Its current-rows query
   (`.or('booking_timing.is.null,booking_timing.eq.asap,dispatch_state.eq.dispatched')`) does not
   return the new queued scheduled booking. So `applyCurrentRows` sees no active row.
3. **The old row is re-adopted.** `applyCurrentRows` takes the newest exhausted row. That row is no
   longer dismissed, and it "belongs to the current flow" through `lastActiveJobIdRef`. So it is
   re-adopted as `currentJob` and the card is shown. Every poll or resume repeats this, until the
   new booking dispatches.
4. **Realtime has the same flaw.** The Realtime exhaustion branch uses the same test
   (`dismissedExhaustedRequestIdRef` / `lastActiveJobIdRef`). Any late event for the old request
   re-adopts it as well.

Ruled out: a leftover `availabilityNotice`. `requestWalk` clears it when a submission starts, and
the notice was `null` while the stale card was showing.

## 4. Fix

```ts
// scheduled-success branch of requestWalk
- dismissedExhaustedRequestIdRef.current = null
+ const previousJob = currentJobRef.current
+ const previousFlowJobId = lastActiveJobIdRef.current
+ if (previousJob?.smart_dispatch_state === 'exhausted') {
+   dismissedExhaustedRequestIdRef.current = previousJob.id
+ } else if (previousFlowJobId && exhaustedDispatchNotifiedRef.current.has(previousFlowJobId)) {
+   dismissedExhaustedRequestIdRef.current = previousFlowJobId
+ }
```

What this does:

* **Retires the previous request.** Creating a scheduled booking ends the previous flow. The
  screen is already reset to idle and `currentJob` to null, as before. The previous request, if
  exhausted, is now dismissed instead of un-dismissed.
* **Covers an already-cleared card.** The second clause handles the case where the exhausted
  request was already cleared from the screen without a dismissal. Example: a newer exhausted
  booking that does not belong to this flow became the newest exhausted row. The first version of
  the fix (first clause only) failed edge case E1, where the old request came back once the
  shadowing row left (§5).
* **Leaves a live previous request alone.** Its later exhaustion still shows the card (E9).
* **Keeps completion detection.** `lastActiveJobIdRef` is **not** cleared, so completion detection
  of an active booking is unchanged (E6, E6b). A mutant that clears it fails E6b: the active booking
  completes while the scheduled request is in flight and its completion is lost.
* **No global suppression.** The card is not hidden just because upcoming scheduled bookings
  exist. A legitimate exhaustion of the new booking still shows it (L3, E5, E8).
* **Unchanged:** the ASAP branch, the failure path and `ClientDashboard`.

## 5. Tests

`npm run test:stale-card` runs `tests/browser/stale-no-provider.browser.ts`:

* Headless Chrome with real timers.
* The **real** `ClientDashboard` and `useClientFlow`.
* The fixture `tests/browser/stale-no-provider/` substitutes only:
  * the Supabase client, with an in-memory `walk_requests` table that applies the client's
    PostgREST filters and Realtime `postgres_changes`;
  * `MapView`, with a stub;
  * a spy around the real `SearchingSheet` that records its `mode`.
* "card" means the sheet rendered with `mode = 'empty'`.

| Id | Scenario | Original | First fix | Final |
|---|---|---|---|---|
| L1 | ASAP exhausted -> its card | pass | pass | pass |
| L2 | scheduled booking dispatches, exhausts -> its card | pass | pass | pass |
| L3 | after a scheduled booking, the new booking exhausts -> its card | pass | pass | pass |
| S1a | exhausted ASAP, "Try again", scheduled booking -> no card (also after hydration) | **fail** | pass | pass |
| S1b | exhausted ASAP card still shown, scheduled booking -> no card | **fail** | pass | pass |
| S2 | exhausted scheduled, "Try again", another scheduled -> no card | **fail** | pass | pass |
| S3 | cancel active search, scheduled booking -> no card | pass | pass | pass |
| S4a | dismissed, background/resume (frozen/active + focus hydration), scheduled -> no card | **fail** | pass | pass |
| S4b | cold start, scheduled booking -> no card | pass | pass | pass |
| S5a | late exhaustion event of earlier booking after a new ASAP booking -> search kept | pass | pass | pass |
| S5b | late exhaustion **Realtime** event after a new scheduled booking (hydration held) -> no card | **fail** | pass | pass |
| S6 | delayed **polling** response after a new scheduled booking -> no card | **fail** | pass | pass |
| S7 | service type switch (babysitter -> dog walker) -> no card | **fail** | pass | pass |
| E1 | current job already cleared by a newer exhausted row; flow still points at the exhausted booking; scheduled booking, then a late event and the shadowing row leaving -> never resurrected | **fail** | **fail** | pass |
| E2 | current job changes during the in-flight scheduled request (live search exhausts meanwhile) -> no resurrection after success | **fail** | pass | pass |
| E3 | several delayed polling and Realtime responses from two earlier bookings -> no card | **fail** | pass | pass |
| E4 | a dismissed exhausted booking is never re-adopted (hydration + Realtime) | **fail** | pass | pass |
| E5 | previous card not dismissed, scheduled booking, the new booking exhausts -> its card | **fail** | pass | pass |
| E6 | unrelated active booking keeps completion detection after a scheduled booking | pass | pass | pass |
| E7 | failed scheduled submission does not dismiss the current legitimate result | pass | pass | pass |
| E8 | consecutive scheduled bookings never resurrect older exhausted requests; the last still gets its card | **fail** | pass | pass |
| E9 | scheduled booking while an ASAP search is live -> that search exhausting still shows its card | pass | pass | pass |
| E6b | the active booking completes while the scheduled request is in flight -> completion still detected | pass | n/a | pass |

Totals for L1–E9: original **9 / 22** (13 fail), first fix **21 / 22** (E1 fails), final **22 / 22**.
E6b was added afterwards, so the first fix has no E6b result. It passes on the original and on the final
fix. Final `npm run test:stale-card`: **23 / 23**.

Mutants (each applied on top of the final fix):

* **Mutant A**, additionally clearing `lastActiveJobIdRef`: passes L1–E9, because the follow-up
  hydration re-adopts an active booking and sets the ref again. It fails **E6b**, so completion
  detection is lost in the in-flight race.
* **Mutant B**, dismissing `lastActiveJobIdRef` unconditionally: fails **E9** (a live search's
  legitimate card is suppressed).

Other checks:

* `tsc -b`: clean.
* `npm run build`: passes.
* ESLint: `useClientFlow.ts` has the same 8 pre-existing problems before and after the change; the
  new test files are clean.
* `npm test`: 235 tests, 222 pass, 11 fail. The failures are the known push-copy set (unchanged).

Pre-existing behaviour, recorded and not changed: on a **failed** submission, the `requestWalk`
catch block clears the current job. The legitimate card is therefore hidden until the next
hydration, then returns (E7). The result is not dismissed.

Coverage limits:

* **Chrome only.** The existing browser test infrastructure drives Chrome through CDP. WebKit runs
  are manual (`tests/browser/schedule-wheel-picker/vite.config.ts`). No Playwright/WebKit driver
  is installed, and `safaridriver` needs a privileged one-time `--enable`. **WebKit/iOS WKWebView
  is not covered automatically.**
* **No native lifecycle.** Native app background/resume (Capacitor `appStateChange`) is not
  exercised. Resume is simulated with page lifecycle freeze/active plus the focus hydration the
  web build uses.
* **Fake backend.** It reproduces the client's query filters, not PostgREST/RLS itself.

## 6. Release

* JS-only change.
* **Web:** Vercel deploy on merge to `main`.
* **iOS:** the app bundles the built web assets (`capacitor.config.ts` `webDir: 'dist'`, no
  `server.url`). iOS users need a **new native build** (`npm run cap:sync`, then TestFlight /
  App Store). No native code change. Not started.
* **Manual QA after release:**
  1. Exhaust an ASAP booking, then create a scheduled booking: no card.
  2. That scheduled booking enters dispatch: matching sheet. If it exhausts: its own card.

## 7. Follow-up recorded separately

`fix/payment-hold-release-on-dispatch-exhaustion` (high priority, payments). See
`docs/backlog-dispatch-followups.md`. The three bookings above stay `open / exhausted /
payment_status = authorized`.
