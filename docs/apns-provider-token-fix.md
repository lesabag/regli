# APNs provider token reuse (fix for 429 TooManyProviderTokenUpdates)

Status: implemented and tested in isolation on `fix/apns-provider-jwt-caching`. **Not deployed.**
Production deployment needs explicit approval.

## 1. Background: post-C1a QA (2026-12-14)

**C1a QA result: PASS.** Two QA runs were done: an Xcode build at 12:02–12:12Z and a TestFlight
build at 13:03–13:06Z, with the client on native iOS and the provider on the web.
- **Flows:** booking, dispatch, acceptance, tracking, completion, payment, rating, tip and in-app
  bells all worked.
- **Security state:** C1a, C0 and Hotfix A all still match expectations; the database security
  snapshot is unchanged, and the 102 migrations and 28 functions are as pinned.

The native push problems seen in QA are pre-existing and unrelated to Hotfix A, C0 or C1a. Two
defects were confirmed from the send-push-notification logs (read-only):

1. **Provider token re-signed on every request (this fix).**
   - `createApnsJwt` has been called once per invocation since 2026-05-28 (commit `3049512`).
   - APNs answered 429 `TooManyProviderTokenUpdates` for the 3rd and later push of every booking
     (6 times in QA; started, completed and rating were lost).
   - Every invocation returned HTTP 200. There were no network errors.
2. **`RegliBuildInfoPlugin` not registered (development builds only; separate, see §8).**
   - The plugin is compiled but is neither in `packageClassList` nor registered by the bridge.
     The app therefore falls back to `environment=production` and `install_source=unknown`.
   - An Xcode build's sandbox token was stored as production. APNs answered 400
     `BadDeviceToken` and the token was deleted (12:08:39Z).
   - TestFlight and App Store builds get the correct environment.

## 2. Apple's requirements (developer.apple.com, "Establishing a token-based connection to APNs")

> Refresh your token no more than once every 20 minutes and no less than once every 60 minutes.
> APNs rejects any request whose token contains a timestamp that's more than one hour old.
> Similarly, APNs report an error if you use a new token more than once every 20 minutes on the
> same connection.

- More than one hour old: 403 `ExpiredProviderToken`.
- Refreshed too often: 429 `TooManyProviderTokenUpdates`.

## 3. Design

`supabase/functions/_shared/apnsProviderToken.ts` provides `createApnsProviderTokenCache`. The
instance lives at module scope of `send-push-notification`, i.e. one per runtime isolate.

| Rule | Value |
|---|---|
| Reuse window | the token is reused until it is 45 minutes old, then re-signed on the next push |
| Minimum renewal | never re-signed within 20 minutes; a configured interval is clamped to 20–55 minutes |
| Maximum age | a token 55 minutes or older is never served (Apple's limit is 60) |
| Token age | measured with the monotonic clock (`performance.now()`), so a wall-clock change cannot stretch it; `iat` uses wall-clock seconds |
| Concurrency | single flight: concurrent requests on a cold or expiring cache share one signing operation |
| Signing failure | not cached, so the next request retries; the previous token stays in use only while it is under 55 minutes old |
| 429 `TooManyProviderTokenUpdates` | never re-signs and never retries (avoids making it worse and avoids duplicate notifications) |
| 403 `ExpiredProviderToken` | re-signs on the next request, only if the rejected token is still the current one and at least 20 minutes old |
| 403 `InvalidProviderToken` | no renewal (configuration error) |
| Credential change | if the team ID, key ID or private key differs from the cached one, a new token is signed |
| Logging | `[Push] APNS provider token issued {generation, reason}` and `providerTokenGeneration` / `providerTokenAgeSeconds` on the batch log; never the token, key or device token |

Unchanged:
- notification types, payloads, localisation and sounds;
- bell behaviour, recipient resolution and authorisation;
- environment routing and the stale-device-token cleanup (400 BadDeviceToken / Unregistered /
  DeviceTokenNotForTopic, and 410).

There is still no automatic resend.

## 4. Runtime: isolates, cold starts, connections

| Case | Behaviour |
|---|---|
| Sequential requests on a warm isolate | one token, reused up to 45 minutes |
| Concurrent requests on one isolate | single flight, one token |
| Cold start | signs once on the first push that has a device token (no token, no signing) |
| Several isolates at once | each signs its **own** token; tokens are **not** shared |
| Isolate older than 45 minutes | re-signs once (more than 20 minutes after the last update), accepted by Apple |

Apple's limit is per connection. HTTP connections belong to the isolate that opened them, so
per-isolate tokens satisfy the rule. This is an inference from Deno's per-runtime HTTP client
and has not been verified on Supabase's runtime.

The production logs agree with it. Several `execution_id`s ran in parallel. Within one of them,
the first pushes were accepted and later ones were rejected once a newly signed token was used on
the warm connection.

**Not guaranteed:** if the runtime ever shared one APNs connection between isolates, two
isolates' tokens could still collide within 20 minutes. Monitoring (§6) checks for this. A fully
shared token would need persistent shared state (for example a service-role-only table or a KV
store, with a lock and expiry). That is a database migration and new infrastructure, so it is
out of scope and would need approval. It is not proposed unless monitoring shows 429s after this
fix.

## 5. Tests (no network, synthetic P-256 key and device tokens)

**`tests/apns-provider-token.test.ts`** (12 tests, unit) covers:
- reuse window and the 45-minute refresh;
- single flight on cold start and on refresh;
- signing failure not cached, and fallback only for tokens under 55 minutes;
- clamping of the refresh interval;
- key rotation;
- monotonic age;
- renewal rules for 429, InvalidProviderToken and ExpiredProviderToken (below and above 20
  minutes);
- separate isolates.

**`tests/send-push-apns-provider-token.test.ts`** (12 tests) runs the real handler through
`tests/helpers/edge-harness.ts` against an APNs simulator. The simulator:
- verifies the ES256 signature, `kid` and `iss`;
- returns 403 ExpiredProviderToken after one hour;
- returns 429 when a connection sees a new token within 20 minutes;
- returns 400 BadDeviceToken and 410 Unregistered for the matching device tokens.

It covers:
- five rapid client lifecycle pushes;
- 8 concurrent requests;
- reuse and the 45-minute refresh, including a 2-hour idle gap;
- 429 (no regeneration, no deletion, no resend);
- ExpiredProviderToken;
- BadDeviceToken and Unregistered cleanup per environment;
- sandbox, production and fallback routing;
- client and provider payloads, topic, push type, priority and sound;
- no duplicate bells, and `createInAppNotification` creating exactly one;
- authorisation (missing or forged → 401, no APNs request; internal call allowed) and
  recipient-only token lookup;
- no device token → no signing;
- the multi-isolate limitation;
- logs free of JWTs, key material and full device tokens.

Harness change (test-only): an opt-in external-origin mock (`setExternalHandler`), a
`setHarnessEnv` helper, and `loadEdgeFunction(name, { isolate })` to load a fresh module
instance, which models a cold isolate.

Results:
- **Branch:** 24/24 new tests pass. `npm test` gives 205 tests, 192 passed and 11 failed. The 11
  failures are the known push-copy baseline, unchanged (the baseline was 181 / 168 / 11).
- **Replay against the deployed v48 source** (`EDGE_HARNESS_FUNCTIONS_DIR`): the 6 token-reuse
  tests fail (the 2nd push gets 429, `sent: 0`, reproducing production). The 6 tests for
  unchanged behaviour pass on both old and new code.
- **Deployed v48 + this patch:** 12/12 pass.

## 6. Production deployment plan (needs approval; single function)

Deployed v48 = the source from before commit `130a615`. That commit (2026-06-21, guard against
false dispute notifications) is on `main` but was never deployed. The caching patch applies to
both versions with identical changed lines.

- **Option B (recommended; only the caching change reaches production):**
  - Deploy v48 + this patch from a dedicated, never-merged release branch (the same pattern as
    `release/c0-production`).
  - Artefact `index.ts` sha256 `0fd2dfda…0da122`; `_shared/apnsProviderToken.ts` sha256
    `8dfd6d33…9ebe8b`. The other `_shared` imports are identical to production.
- **Option A:** deploy from this branch, which also ships `130a615` (a reviewed but undeployed
  behaviour change for `dispute_update`).

Steps:
1. **Gates:** C1a, C0 and Hotfix A state; fingerprint; 102 migrations; the functions manifest
   equal to pinned except send-push; a clean release worktree; CI.
2. **Deploy:**
   `supabase functions deploy send-push-notification --project-ref proexrcjtijepaiupvqp --no-verify-jwt`
   (keeps `verify_jwt=false`). No other function, secret, cron or migration changes.
3. **Post-check:** send-push becomes v49 with `verify_jwt=false`; the other 27 functions are
   unchanged; the downloaded source matches the artefact checksums.
4. **Rollback (behavioural only, no security impact):** redeploy the exact v48 source.

## 7. Monitoring and manual TestFlight QA

**Logs** (read-only, send-push-notification):
- count `APNS delivered` / `APNS failed`, grouped by reason;
- expect **0** `TooManyProviderTokenUpdates`;
- expect `APNS provider token issued` about once per isolate cold start, plus at most once per 45
  minutes per warm isolate;
- check `providerTokenAgeSeconds` grows and stays under 3300;
- no `ExpiredProviderToken`.

**TestFlight QA:**
- **Client** (native, app in the background; provider on the web): one ASAP booking through
  accept → arrived → started → completed → rating. Expect five banners; the logs should show five
  200 responses and one token generation per isolate.
- **Repeat in one go** (rapid sequence): 2 bookings back to back within 10 minutes.
- **Provider:** if a native walker device is available, a new-offer push and a client
  confirmation.
- **Database check:** the token counters and `updated_at` (as in the QA investigation).
- **Stop condition:** any 429 TooManyProviderTokenUpdates or 403 provider-token error. Roll back
  to v48 and evaluate shared token state.

## 8. Separate defect for a future iOS build: `RegliBuildInfoPlugin` not registered

- **What:** `ios/App/App/RegliBuildInfoPlugin.swift` is compiled, but Capacitor only
  auto-registers plugins listed in `packageClassList` (npm plugins). The app uses the stock
  `CAPBridgeViewController`, so `RegliBuildInfo.getPushRegistrationInfo()` rejects and
  `usePushNotifications` falls back to `production` / `unknown`.
- **Impact:**
  - Xcode Debug builds store sandbox tokens as production, which leads to BadDeviceToken and
    deletion.
  - `install_source` is always `unknown`.
  - TestFlight and App Store delivery is unaffected.
- **Fix (needs a new native build):** add a `CAPBridgeViewController` subclass whose
  `capacitorDidLoad()` calls `bridge?.registerPluginInstance(RegliBuildInfoPlugin())`, and set it
  as the `customClass` in `Main.storyboard`.
- **Verify:** an Xcode build stores `environment=sandbox, install_source=xcode_debug`; a
  TestFlight build stores `production` / `testflight`.
