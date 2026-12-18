-- Read-only: every pg_cron job (id, name, schedule, command md5, user, active). Never the command text.
select jobid::text as k, jobname || ' | ' || schedule || ' | ' || md5(command) || ' | ' || username || ' | ' || active as v from cron.job order by jobid;
