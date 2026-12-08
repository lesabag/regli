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
scripts/run-hotfix-a.sh         full reproduction: setup -> before suites -> apply -> after suites
scripts/teardown-lab.sh         stop and delete lab volumes (`--purge` also deletes .work/)
scripts/verify-fingerprint.sh   lab / remote (read-only) / diff
scripts/dump-baseline.sh        create or import the schema baseline (read-only on remote)
scripts/scan-baseline.sh        fail-closed sensitive-content scan of a dump
scripts/remote-readonly-query.sh  SELECT-only file against the linked project, in a READ ONLY transaction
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
| Container identity | db/kong/rest/auth containers carry `com.supabase.cli.project=regli-security-lab` and `com.supabase.cli.workdir=<.work>`; ports map to 55321/55322; no other services run |
| Exact loopback endpoint | API must be exactly `http://127.0.0.1:55321`; every request is built from that origin, redirects refused |
| Keys | from `supabase status --workdir .work` only; HS256, signed with that stack's own secret, `iss=supabase-demo`, no project `ref`; kept in memory, never printed |
| Connection identity before every write | per-setup random nonce in `security_lab.lab_instance`, file `.work/lab-instance` (0600). REST writes are preceded by a REST read of the nonce; SQL writes run in a psql session that first verifies the nonce on that same connection |
| No external integrations | `sql/isolation.sql` must be empty (no cron jobs, DB webhooks, pg_net queue/responses, FDW servers, subscriptions, outbound extensions or functions calling them), checked at start and after the REST suite; edge runtime disabled |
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
security-lab/scripts/run-hotfix-a.sh      # fresh lab, before + after suites, leaves lab running post-fix
security-lab/scripts/teardown-lab.sh      # when done
```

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
| `regression-invariants.lab.ts` | R1-R14: migration pinned and transaction-safe; no definer/foreign-trigger/late-trigger bypass (detectors self-tested with canaries); API roles can't disable triggers; wallet privileges; guard definition; guard sees earlier triggers; exact fingerprint delta; isolation |

Each suite compares its executed case IDs and outcomes with
`expected/hotfix-a-<mode>.txt`, so cases can't be silently dropped or changed.

## Adding a future security migration

1. Add `<sha256>  <file>` to `expected/approved-migrations.sha256` after review.
2. Add its cases and expected outcomes (before/after) in a new suite.
3. Run the full sequence on a fresh lab.

## Known limitations

- Schema-only baseline: no production data, no Edge Functions, no Stripe. Stripe
  coverage here is database-level only.
- Docker publishes the lab ports on all interfaces (Supabase CLI default). The lab
  only ever holds synthetic data and public demo keys, but treat it as reachable from
  your local network while it is running.
- The live-only `ensure_rls` event trigger isn't part of the dump; its function is.
  It has no effect on these tests.
