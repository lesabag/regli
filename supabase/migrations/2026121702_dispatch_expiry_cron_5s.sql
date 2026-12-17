-- Dispatch timeout reliability, phase 2: server-authoritative offer expiry every 5 seconds
--
-- Expired dispatch offers are advanced only by pg_cron job 'advance-dispatch' (job 33 in
-- production), which runs public.process_expired_dispatch_attempts(100, 20). At '* * * * *'
-- an ASAP offer that the provider ignores waits up to ~60 s after its 20 s expiry before the
-- next provider is offered the booking (C1b QA, 2026-12-17). The client and provider apps are
-- not a reliable trigger (backgrounded or closed apps, RLS hides expired offers).
--
-- This migration changes only the schedule of that one job to '5 seconds' (pg_cron >= 1.5
-- interval syntax; production runs 1.6.4). Command, job id, job name, user, database, node
-- and active flag are preserved and verified. pg_cron never starts a job while its previous
-- run is still active, so runs cannot overlap. process_expired_dispatch_attempts takes each
-- booking lock with SKIP LOCKED (migration 2026121701), so a run never waits on app traffic.
--
-- Fail closed: exactly one job named 'advance-dispatch', with the reviewed command
-- (md5 73037ef453edc5996abaf99c5f41751a), user/database postgres, active, and schedule
-- '* * * * *' (or already '5 seconds': no-op). Anything else aborts without changes.
-- Rollback (if ever needed): select cron.alter_job(<jobid>, schedule := '* * * * *');

do $cron$
declare
  v_job record;
  v_after record;
  v_count integer;
  v_command_md5 constant text := '73037ef453edc5996abaf99c5f41751a';
begin
  if (select extversion from pg_extension where extname = 'pg_cron') is null then
    raise exception 'dispatch expiry cron: precondition failed: pg_cron is not installed';
  end if;
  if string_to_array((select extversion from pg_extension where extname = 'pg_cron'), '.')::int[] < array[1, 5] then
    raise exception 'dispatch expiry cron: precondition failed: pg_cron % does not support second intervals',
      (select extversion from pg_extension where extname = 'pg_cron');
  end if;

  select count(*) into v_count from cron.job where jobname = 'advance-dispatch';
  if v_count <> 1 then
    raise exception 'dispatch expiry cron: precondition failed: expected exactly one advance-dispatch job, found %', v_count;
  end if;

  select jobid, schedule, command, username, database, nodename, nodeport, active
  into v_job
  from cron.job
  where jobname = 'advance-dispatch';

  if md5(v_job.command) is distinct from v_command_md5
     or v_job.username is distinct from 'postgres'
     or v_job.database is distinct from 'postgres'
     or v_job.active is not true then
    raise exception 'dispatch expiry cron: precondition failed: advance-dispatch job (id %) differs from the reviewed job', v_job.jobid;
  end if;

  if v_job.schedule = '5 seconds' then
    raise notice 'dispatch expiry cron: advance-dispatch (id %) already runs every 5 seconds', v_job.jobid;
    return;
  end if;

  if v_job.schedule is distinct from '* * * * *' then
    raise exception 'dispatch expiry cron: precondition failed: unexpected advance-dispatch schedule %', v_job.schedule;
  end if;

  perform cron.alter_job(job_id := v_job.jobid, schedule := '5 seconds');

  select jobid, jobname, schedule, command, username, database, nodename, nodeport, active
  into v_after
  from cron.job
  where jobid = v_job.jobid;

  if v_after.jobname is distinct from 'advance-dispatch'
     or v_after.schedule is distinct from '5 seconds'
     or v_after.command is distinct from v_job.command
     or v_after.username is distinct from v_job.username
     or v_after.database is distinct from v_job.database
     or v_after.nodename is distinct from v_job.nodename
     or v_after.nodeport is distinct from v_job.nodeport
     or v_after.active is distinct from v_job.active then
    raise exception 'dispatch expiry cron: postcondition failed: advance-dispatch job (id %) not in the reviewed state', v_job.jobid;
  end if;

  if (select count(*) from cron.job where jobname = 'advance-dispatch') <> 1 then
    raise exception 'dispatch expiry cron: postcondition failed: advance-dispatch job count changed';
  end if;
end
$cron$;
