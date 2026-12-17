# Regli security lab

Isolated, disposable local Supabase stack for runtime authorization testing of
database security changes before they go to production. It reproduces the live
security posture (RLS policies, grants, functions, triggers) from a schema-only
baseline. Tests use synthetic users only.

It never talks to the hosted project. The only remote access is in two explicitly
named, read-only helper scripts (`dump-baseline.sh`, `remote-readonly-query.sh`),
which the tests never call.

## Layout

```
lab/config.toml                 reviewed lab config: project regli-security-lab, ports 553xx,
                                only db/auth/rest/kong; edge runtime, realtime, storage, studio,
                                SMTP, analytics, seeding and external auth providers disabled
sql/fingerprint.sql             security fingerprint (policies, RLS, function ACLs/bodies, privileges,
                                triggers, default ACLs, check constraints)
sql/state.sql                   Hotfix A state probe
sql/guard-invariants.sql        profile-guard bypass detectors + reviewed facts
sql/isolation.sql               outbound-integration probe (cron, webhooks, pg_net queue, FDW, callers)
scripts/setup-lab.sh            fresh lab: start, nonce, restore baseline, isolation + fingerprint check
scripts/apply-migration.sh      apply ONE approved migration with the real runner (`migration up --local`)
scripts/run-hotfix-a.sh         full reproduction: setup -> before suites -> apply -> after suites;
                                tears the lab down on exit unless REGLI_SECURITY_LAB_KEEP=1
scripts/teardown-lab.sh         stop and delete lab volumes (`--purge` also deletes .work/)
scripts/verify-fingerprint.sh   lab / remote (read-only) / diff
scripts/dump-baseline.sh        create or import the schema baseline (read-only on remote)
scripts/scan-baseline.sh        fail-closed sensitive-content scan of a dump
scripts/remote-readonly-query.sh  SELECT-only file against the linked project, in a READ ONLY transaction
scripts/run-dispatch-timeout.sh dispatch timeout reliability: before -> staged push of 2026121701 -> locks ->
                                seeded production cron job -> 2026121702 -> cron -> every existing suite
scripts/stage-migrations.sh     sourceable: staged workdir without excluded migrations; dry-run parser
scripts/deploy-dtr-db.sh        production gate for 2026121701 (step 1, staged) / 2026121702 (step 2); never
                                run by the lab or the tests
scripts/dtr-verify-lib.sh       sourceable: reviewed C0 baseline and cron 33 identity per deployment state
scripts/test-dtr-verification.sh  lab regression: real C0 probe on job id 33, fail-closed sabotage (rolled back)
tests/_guard.ts                 safety layer used by every test
tests/*.lab.ts                  node:test suites (run with the repo's existing runner)
expected/                       recorded outcomes, approved migration checksums, reviewed allowlists
baseline/   (gitignored, 0700)  schema.sql + remote-fingerprint.txt + SHA256SUMS, files 0600
.work/      (gitignored, 0700)  lab workdir: config copy, instance nonce, logs, fingerprints
```

`npm test` never runs these suites: they are outside `tests/` and use the
`.lab.ts` suffix. Do not move them under `tests/`: `npm test` passes
`tests/**/*.test.ts` through `sh`, which would then expand only the
subdirectory and silently stop running the existing suites.

## Safety model (fail closed)

Every suite calls `lab(t)` from `tests/_guard.ts` before doing anything:

| Guard | Enforced by |
|---|---|
| Explicit opt-in | skipped unless `REGLI_SECURITY_LAB=1` |
| Mode separation | `REGLI_SECURITY_LAB_MODE=before\|after`, plus a DB state check that the migration is (not) applied |
| Vulnerability reproduction opt-in | `before` mode requires `ALLOW_VULN_REPRO=1` |
| Sabotage opt-in | atomicity suite requires `ALLOW_LAB_SABOTAGE=1` (before mode only) |
| No production endpoints/credentials | refuses if any env var contains a `*.supabase.co/in/net` URL, `sk_/rk_/pk_live_` or `sb_secret_` |
| Unlinked, reviewed workdir | `.work/supabase/.temp/project-ref` etc. must not exist; `.work` config must equal `lab/config.toml` |
| Container identity | db/kong/rest/auth containers carry `com.supabase.cli.project=regli-security-lab` and `com.supabase.cli.workdir=<.work>`; they are the only containers with that project label; ports map to 55321/55322; rest/auth publish nothing; no other services exist |
| Loopback-only exposure | containers are created through the loopback-pinning Docker API proxy; every published port must be bound to `127.0.0.1` (inspect + lsof), and a TCP probe through every non-loopback host address must fail. No override. See "Network exposure" |
| Exact loopback endpoint | API must be exactly `http://127.0.0.1:55321`; every request is built from that origin, redirects refused |
| Keys | from `supabase status --workdir .work` only; HS256, signed with that stack's own secret, `iss=supabase-demo`, no project `ref`; kept in memory, never printed |
| Connection identity before every write | per-setup random nonce in `security_lab.lab_instance`, file `.work/lab-instance` (0600). REST writes are preceded by a REST read of the nonce; SQL writes run in a psql session that first verifies the nonce on that same connection |
| No external integrations | `sql/isolation.sql` must be empty (no cron jobs except the reviewed local dispatch sweep `advance-dispatch` seeded by `run-dispatch-timeout.sh`, no DB webhooks, pg_net queue/responses, FDW servers, subscriptions, outbound extensions or functions calling them), checked at start and after the REST suite; edge runtime disabled |
| Child processes | run with a scrubbed environment (PATH, HOME, TMPDIR, Docker vars only) |

The JWT issuer is not treated as proof of isolation by itself. It is one check among
the container, port, workdir and nonce checks.

## Prerequisites

Docker running, Supabase CLI (tested with 2.112.0), Node 24, `openssl`, `python3`.

## Baseline (schema only, never committed)

```sh
security-lab/scripts/dump-baseline.sh                  # read-only dump of the linked project + its fingerprint
# or adopt an existing reviewed dump:
security-lab/scripts/dump-baseline.sh --import <schema.sql> <fingerprint.txt>
```

Both modes run `scan-baseline.sh`, which rejects data statements, keys, JWTs,
credential URLs, PEM keys and role creation. Files are stored 0600 in a 0700
directory.

## Run

```sh
security-lab/scripts/run-hotfix-a.sh      # fresh lab, before + after suites, then teardown
security-lab/scripts/run-c0.sh            # Hotfix C0 on the post-Hotfix-A baseline (baseline-c0/)
security-lab/scripts/run-c1.sh            # Hotfix C1a on baseline-c0 with C0 applied (needs baseline/ too)
security-lab/scripts/run-c1b.sh           # Hotfix C1b on baseline-c0 with C0 + C1a applied (needs baseline/ too)
security-lab/scripts/run-c1b-realtime.sh  # Hotfix C1b Realtime RLS (REGLI_SECURITY_LAB_REALTIME=1, config.realtime.toml)
```

`run-c0.sh` uses `REGLI_SECURITY_LAB_BASELINE=baseline-c0`, a separate post-Hotfix-A
dump. The original pre-fix `baseline/` is kept unchanged for Hotfix A. The script runs
these steps:

1. Builds a fresh lab and records Hotfix A as applied.
2. Runs every suite with `MODE=after C0=before`. The C0 bypasses must reproduce, and
   Hotfix A must still hold.
3. Applies `2026120901_security_c0_dispatch_authorization.sql` through the real
   migration runner.
4. Requires the fingerprint delta to equal `expected/c0-fingerprint-delta.txt` exactly.
5. Reruns every suite with `C0=after`.

`run-c1.sh` builds the production state (Hotfix A recorded, C0 applied with the real runner),
requires `sql/c1a-state.sql` to equal `expected/c1a-predeploy.txt` (the reviewed production
state), runs every suite with `C0=after C1=before` (anonymous bypasses reproduce; C1a
sabotage and drift gates), applies `2026121301_security_c1a_anonymous_booking_access.sql`
with the real runner, requires the fingerprint delta to equal
`expected/c1a-fingerprint-delta.txt` and the C1a state (including `security_invoker`, which
the fingerprint does not cover) to equal `expected/c1a-postdeploy.txt`, then reruns every
suite with `C1=after`.

`run-c1b.sh` builds the post-C1a production state (Hotfix A recorded, C0 and C1a applied with the
real runner), requires `sql/c1a-state.sql` to equal `expected/c1a-postdeploy.txt` and
`sql/c1b-state.sql` to equal `expected/c1b-predeploy.txt` (captured read-only from production),
runs every suite with `C1=after C1B=before` (authenticated cross-tenant access reproduces; C1b
sabotage and drift gates), applies `2026121501_security_c1b_authenticated_booking_access.sql`
with the real runner, requires the fingerprint delta to equal `expected/c1b-fingerprint-delta.txt`,
the C1b state to equal `expected/c1b-postdeploy.txt` and the C1a state to equal
`expected/c1a-postdeploy-after-c1b.txt`, then reruns every suite with `C1B=after` (the C1a suite
then uses `expected/c1a-after-c1b.txt`).

`run-c1b-realtime.sh` is the only runner with the Realtime service. With
`REGLI_SECURITY_LAB_REALTIME=1` the lab uses the reviewed `lab/config.realtime.toml` (identical to
`config.toml` except `[realtime] enabled = true`), and the guards expect the realtime container
(no published port) in addition to db/kong/rest/auth. Without the flag, realtime must be absent
as before.

Or step by step:

```sh
security-lab/scripts/setup-lab.sh
security-lab/scripts/apply-migration.sh 2026120701_security_hotfix_a_privileges.sql --stage-only
REGLI_SECURITY_LAB=1 REGLI_SECURITY_LAB_MODE=before ALLOW_VULN_REPRO=1 ALLOW_LAB_SABOTAGE=1 npm run test:security-lab
security-lab/scripts/apply-migration.sh 2026120701_security_hotfix_a_privileges.sql
REGLI_SECURITY_LAB=1 REGLI_SECURITY_LAB_MODE=after npm run test:security-lab
```

## Suites

| File | Cases |
|---|---|
| `rest-authz.lab.ts` | 43 REST cases through real Auth + PostgREST; outcomes verified from DB state |
| `db-privileges.lab.ts` | 6 SQL role-switch calls of both wallet RPC overloads (rolled back), with denial reason checked |
| `migration-atomicity.lab.ts` | A1 precondition and A2 postcondition failure under `supabase migration up`; proves whole-file rollback and restores the exact fingerprint |
| `migration-timeouts.lab.ts` | L0 migration starts with `SET LOCAL lock_timeout '5s'` / `statement_timeout '60s'`; L1 both in effect during the migration's DDL under the real runner; L2 a concurrent `profiles` writer makes the migration abort with a lock timeout (~5s) and no partial changes; L3 the settings don't leak into the next transaction of the same runner session |
| `docker-loopback-proxy.test.ts` | Docker-free policy tests of the loopback proxy (pinning, rejected bindings, parser-differential bypasses, pipelining); run by `setup-lab.sh` before any container exists |
| `safety-guards.lab.ts` | C1-C10 container identity/port-binding tampers (tampered inspect documents, decoy containers), N1 reachability detector, E1-E8 environment/mode/link/nonce/permissions/config tampers; each must refuse before any test runs |
| `c0-dispatch-authz.lab.ts` | C0: SQL role-switch matrix of the 5 dispatch RPCs; cron 33 command; `active_dispatch_offers` through PostgREST (anon, other walker, client, walker-app queries, service_role, writes); RPC hijack; legitimate accept/decline/recovery/advance/log flows; post-migration structure |
| `c1-booking-privacy.lab.ts` | C1a: anon / authenticated access to `provider_dispatchable_walk_requests`, anon `walk_requests` reads and writes, anon overlap RPC, SQL-level PUBLIC/inherited privileges, a PUBLIC-grant defence-in-depth check, a scan of every anon-readable relation, C1b-scope cases recorded unchanged, 26 legitimate client/walker/admin/service flows; outcomes from database state must equal `expected/c1a-<mode>.txt` |
| `c1a-migration-atomicity.lab.ts` | C1a X1 late failure, X2-X8 drift gates (view definition, ACL, options, policy expression, extra policy, function body, function ACL), X9/X10 lock timeouts, X11 re-run after apply; fingerprint and C1a state byte-identical after each |
| `c1b-authenticated-access.lab.ts` | C1b: U01-U27 unauthorized authenticated REST access (unrelated/other-walker reads and edits, claims outside dispatch, reassignment, stale `selected_walker_id`, expired/historical/rejected attempts, pending attempt on an assigned booking, overlap RPC for another client, role switch, forged/extended dispatch rows, embedded reads); S01-S09 the same in SQL as `authenticated` with JWT claims plus a DB diff; F01/F02 ownership (contained by the C1b ownership guard: MODIFIED before, UNCHANGED after) and F03-F05 financial / lifecycle integrity (C2 scope, still MODIFIED after); N01 pre-existing notification insert; L01-L39 legitimate client/walker/admin/service flows (incl. real dispatch RPCs, ratings, tips, notifications); C01-C03 intended behaviour changes; outcomes must equal `expected/c1b-<mode>.txt` |
| `c1b-migration-atomicity.lab.ts` | C1b X1 late failure, X2-X10 drift gates (policy expression, extra policy, dispatch_attempts policy, dispatch_candidates policy, function body, function ACL, `is_admin()`, RLS not forced, column grant), X11/X12 lock bounds, X13 re-run after apply, X14 failure right after the ownership guard is created, X15-X23 guard drift gates (unexpected / disabled trigger, trigger function body, guard already present, definer writer privileges, new definer writer canary, API-executable dynamic SQL definer, profiles guard disabled, auth.users trigger); fingerprint and C1b state byte-identical after each |
| `c1b-ownership.lab.ts` | C1b ownership / assignment integrity (`client_id`, `walker_id`, `selected_walker_id`), C1B=before\|after: O01-O47 attacks and consequences over REST (UPDATE, INSERT, upsert, combined status/payment writes, views, RPCs, forged JWT, metadata / profile admin escalation, payout recipient computed in the DB), S01-S14 SQL-level tampering as a rolled-back lab-only probe role that is a member of `authenticated` only (disable / drop / replace guard, attach triggers, `session_replication_role`, role switching, direct writes, guard without identity), N00-N14 NULL safety of the guard (unassigned / NULL-status bookings, clearing to NULL, combined and upsert variants, payout fallback), T01-T22 legitimate and trusted flows; persisted state read back after every attempt; outcomes must equal `expected/c1b-ownership-<mode>.txt` |
| `c1b-realtime.lab.ts` | C1b RT01-RT10 through the real Realtime service (only with `REGLI_SECURITY_LAB_REALTIME=1`): unrelated walker / client / stale selected walker receive no booking changes; offered walker, assigned walker, client tracking and own bookings keep receiving them; outcomes must equal `expected/c1b-realtime-<mode>.txt` |
| `c0-migration-atomicity.lab.ts` | C0 X1 late failure, X2 drifted-view precondition, X3 lock timeout; fingerprint byte-identical after each |
| `c0-edge-auth.lab.ts` | C0 `edgeAuth.ts` against the real GoTrue: E1-E11 (valid/forged/expired/alg=none/tampered service_role, anon, user, signed-out user) and the raw probe-response check |
| `c0-edge-e2e.lab.ts` | C0 real `run-scheduled-dispatch` -> `start-dispatch` handlers (in-process, lab passthrough) with a synthetic eligible provider: cron JWT path dispatches, rerun idempotent, unauthenticated/forged/user callers rejected |
| `regression-invariants.lab.ts` | R1-R14: migration pinned and transaction-safe; no definer/foreign-trigger/late-trigger bypass (detectors self-tested with canaries); API roles can't disable triggers; wallet privileges; guard definition; guard sees earlier triggers; exact fingerprint delta; isolation |

Each suite compares its executed case IDs and outcomes with
`expected/hotfix-a-<mode>.txt`, so cases can't be silently dropped or changed.

## Adding a future security migration

1. Add `<sha256>  <file>` to `expected/approved-migrations.sha256` after review.
2. Add its cases and expected outcomes (before/after) in a new suite.
3. Run the full sequence on a fresh lab.

## Known limitations

- Schema-only baseline: no production data and no Stripe. Stripe coverage here is
  database-level only. Edge Functions are not served by the lab (`edge_runtime` is off).
  The C0 suites load the real handlers in-process instead (`tests/helpers/edge-harness.ts`).
- See "Network exposure" below.
- The live-only `ensure_rls` event trigger isn't part of the dump; its function is.
  It has no effect on these tests.

## Network exposure

Supabase CLI 2.112.0 creates the API (kong) and DB containers with an empty host IP for their
published ports and has no bind-address option. Docker Desktop 29.10.1 would then bind them on
`0.0.0.0` and `::`. It does honour an explicit host IP given at container creation.

`setup-lab.sh` therefore never lets the CLI talk to Docker directly. It starts
`scripts/docker-loopback-proxy.py`, a Docker API proxy on a private unix socket (0600, in a
0700 temp dir), and runs `supabase start` with `DOCKER_HOST` pointing at it. The proxy:

- rewrites every `POST /containers/create` so each `PortBindings` entry with an empty host IP
  gets `127.0.0.1` **before** Docker creates the container (no temporary LAN exposure, not
  even during startup);
- rejects (HTTP 403) any binding to a non-loopback address (`0.0.0.0`, `::`, a LAN IP),
  `PublishAllPorts`, host networking, start-time `HostConfig` and swarm/service endpoints;
- rejects requests Docker (a Go server) could interpret differently from the proxy:
  absolute-form or percent-encoded targets, empty or dot path segments, non-upper-case
  methods, case-variant or duplicate JSON keys (Go's JSON decoder matches field names
  case-insensitively), and `Connection: Upgrade` outside the attach/exec endpoints, so
  nothing can be pipelined behind an inspected request;
- self-tests at startup (a `0.0.0.0` binding must be rejected) and is stopped right after
  `supabase start`.

Before the proxy starts, `setup-lab.sh` runs `tests/docker-loopback-proxy.test.ts`. That
test runs the real proxy against a fake upstream socket, with no Docker involved, and the
lab is not created unless it passes. The proxy prevents accidental exposure by a trusted
client (the Supabase CLI). It is not a sandbox: any local process of the same user can
reach the Docker socket directly.

After startup, `assert_containers` / `assert_loopback_listeners` (`lsof`) and the test guards
(`HostIp == 127.0.0.1` for every binding plus a TCP probe through every non-loopback host
address) still fail closed. There is no override. Docker Desktop's global settings and the
host firewall are not changed.

The proxy was verified with a plain container before it was used for any Supabase lab:

- a default `-p` was pinned to 127.0.0.1 (lsof showed only `127.0.0.1`);
- the port was unreachable via the LAN address and via `::1`;
- explicit `0.0.0.0`, `::`, LAN IPs, `-P` and `--network host` were rejected and no
  container was left behind.
