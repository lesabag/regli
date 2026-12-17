-- Dispatch timeout reliability, phase 1: consistent lock ordering and stale-attempt safety
--
-- Production findings (C1b QA, 2026-12-17; reproduced in the isolated lab):
--   1. decline_dispatch_attempt locked the dispatch_attempts row first and then (through
--      advance_dispatch_request) the walk_requests row. advance_dispatch_request and the
--      cron sweep lock walk_requests first. A late decline racing cron job 33 deadlocked
--      (caught by the cron exception handler, so no duplicate, but one side failed).
--   2. accept_dispatch_attempt took no row locks and checked the attempt with a plain read:
--      a concurrent advance could expire the attempt and offer the next provider, and the
--      accept still marked the expired attempt accepted, assigned the booking and cancelled
--      the newer offer. It also accepted expired attempts, attempts of another booking
--      (attempt id not matched to the request) and attempts offered to a different
--      candidate (any candidate of the booking passed).
--   3. process_expired_dispatch_attempts cancelled stale attempts with one UPDATE that
--      locked dispatch_attempts rows without the booking, then advanced bookings while
--      holding those locks, and blocked on bookings locked by a concurrent writer.
--   4. A late decline of an attempt that was no longer pending (already expired, rejected,
--      cancelled or accepted) still ran advance_dispatch_request, and a timed-out offer
--      declined by the provider app was recorded as a walker decline.
--
-- Lock order after this migration, for every dispatch writer in the database:
--   walk_requests row (FOR UPDATE)  ->  dispatch_attempts rows
--   advance_dispatch_request          unchanged (already booking first)
--   decline_dispatch_attempt          booking, then attempt, then advance (same booking lock)
--   accept_dispatch_attempt           booking, then attempt
--   process_expired_dispatch_attempts booking with SKIP LOCKED (a booking a concurrent
--                                     accept/decline/cancel/advance holds is retried on the
--                                     next run), then its attempts
--
-- Behaviour changes (server is authoritative):
--   accept   rejects: expired attempt, attempt of another booking, attempt offered to
--            another candidate, booking already assigned. Successful accept unchanged.
--   decline  attempt no longer pending -> logged dispatch_decline_ignored, no advance;
--            booking no longer open/unassigned -> logged, attempt left to the cron sweep;
--            pending attempt already past expires_at -> recorded as a timeout
--            (dispatch_timeout_reported; advance marks it expired), not as a decline.
--   sweep    every advance is logged (dispatch_timeout_advanced). Return shape unchanged.
-- Signatures, SECURITY DEFINER, search_path, owner and grants are unchanged (CREATE OR
-- REPLACE keeps the ACL; verified below). No policy, view, trigger, table or grant changes.
--
-- Fail closed: every replaced function must match the reviewed production definition
-- (md5 of pg_get_functiondef, captured read-only from production on 2026-12-17) and the
-- reviewed owner/ACL, otherwise the migration aborts before changing anything.

do $pre$
declare
  v_expected constant jsonb := jsonb_build_object(
    'accept_dispatch_attempt(uuid,uuid,uuid)', 'b0b682b1743894ef71f96d2adbb6112c',
    'advance_dispatch_request(uuid,integer)', '72a2875dd674bbcf183a7a640590b7ff',
    'decline_dispatch_attempt(uuid,uuid,uuid,integer)', '641b5577e3a4aea6658d4a3f77ea172e',
    'process_expired_dispatch_attempts(integer,integer)', '32389854e7eb87f333b868bb9574ea17'
  );
  v_sig text;
  v_oid oid;
begin
  for v_sig in select jsonb_object_keys(v_expected) loop
    v_oid := to_regprocedure('public.' || v_sig);
    if v_oid is null then
      raise exception 'dispatch lock ordering: precondition failed: public.% missing', v_sig;
    end if;
    if md5(pg_get_functiondef(v_oid)) is distinct from v_expected ->> v_sig then
      raise exception 'dispatch lock ordering: precondition failed: public.% differs from the reviewed definition', v_sig;
    end if;
    if (select p.proowner::regrole::text from pg_proc p where p.oid = v_oid) is distinct from 'postgres'
       or (select p.proacl::text from pg_proc p where p.oid = v_oid) is distinct from '{postgres=X/postgres,service_role=X/postgres}'
       or (select p.prosecdef from pg_proc p where p.oid = v_oid) is not true then
      raise exception 'dispatch lock ordering: precondition failed: public.% owner/ACL/definer differs from the reviewed state', v_sig;
    end if;
  end loop;
  if to_regprocedure('public.log_dispatch_event(uuid,uuid,text,jsonb)') is null then
    raise exception 'dispatch lock ordering: precondition failed: public.log_dispatch_event missing';
  end if;
end
$pre$;

-- ---------------------------------------------------------------------------------------
-- decline_dispatch_attempt: booking lock first; no advance for stale attempts; an expired
-- pending attempt is a timeout, not a decline.
create or replace function public.decline_dispatch_attempt(
  p_request_id uuid,
  p_attempt_id uuid,
  p_walker_id uuid,
  p_timeout_seconds integer default 20
)
returns table(ok boolean, message text, next_attempt_id uuid, next_attempt_no integer)
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_request public.walk_requests%rowtype;
  v_attempt public.dispatch_attempts%rowtype;
  v_candidate public.dispatch_candidates%rowtype;
  v_next record;
  v_timed_out boolean;
begin
  -- Lock order shared by every dispatch writer: walk_requests row, then dispatch_attempts.
  select * into v_request
  from public.walk_requests
  where id = p_request_id
  for update;

  if v_request.id is null then
    return query select false, 'Request not found', null::uuid, null::integer;
    return;
  end if;

  select * into v_attempt
  from public.dispatch_attempts
  where id = p_attempt_id
    and request_id = p_request_id
  for update;

  if v_attempt.id is null then
    return query select false, 'Attempt not found', null::uuid, null::integer;
    return;
  end if;

  select * into v_candidate
  from public.dispatch_candidates
  where request_id = p_request_id
    and walker_id = p_walker_id
    and rank = v_attempt.attempt_no;

  if v_candidate.id is null then
    perform public.log_dispatch_event(
      p_request_id,
      p_attempt_id,
      'dispatch_decline_rejected',
      jsonb_build_object(
        'current_attempt_rank', v_attempt.attempt_no,
        'walker_id', p_walker_id,
        'reason', 'walker_not_assigned_to_attempt'
      )
    );

    return query select false, 'Walker is not assigned to this attempt', null::uuid, null::integer;
    return;
  end if;

  -- A stale attempt (already expired, rejected, cancelled or accepted) never advances the
  -- booking: whoever ended that attempt already advanced or closed it.
  if v_attempt.status <> 'pending' then
    perform public.log_dispatch_event(
      p_request_id,
      p_attempt_id,
      'dispatch_decline_ignored',
      jsonb_build_object(
        'walker_id', p_walker_id,
        'current_attempt_rank', v_attempt.attempt_no,
        'attempt_status', v_attempt.status,
        'reason', 'attempt_not_pending'
      )
    );

    return query select true, 'Attempt no longer pending', null::uuid, null::integer;
    return;
  end if;

  -- Booking cancelled, completed or assigned: nothing to advance. The cron sweep cancels the
  -- leftover pending attempt once it expires.
  if v_request.status <> 'open' or v_request.walker_id is not null then
    perform public.log_dispatch_event(
      p_request_id,
      p_attempt_id,
      'dispatch_decline_ignored',
      jsonb_build_object(
        'walker_id', p_walker_id,
        'current_attempt_rank', v_attempt.attempt_no,
        'attempt_status', v_attempt.status,
        'request_status', v_request.status,
        'reason', 'request_not_open'
      )
    );

    return query select false, 'Request is not open', null::uuid, null::integer;
    return;
  end if;

  v_timed_out := v_attempt.expires_at <= now();

  if v_timed_out then
    -- The offer had already expired when the provider app reported it: a timeout, not a
    -- decline. advance_dispatch_request marks it expired.
    perform public.log_dispatch_event(
      p_request_id,
      p_attempt_id,
      'dispatch_timeout_reported',
      jsonb_build_object(
        'walker_id', p_walker_id,
        'current_attempt_rank', v_attempt.attempt_no,
        'expires_at', v_attempt.expires_at
      )
    );
  else
    update public.dispatch_attempts
    set status = 'rejected',
        responded_at = now(),
        response_note = 'declined by walker',
        updated_at = now()
    where id = p_attempt_id;

    perform public.log_dispatch_event(
      p_request_id,
      p_attempt_id,
      'dispatch_declined',
      jsonb_build_object(
        'walker_id', p_walker_id,
        'current_attempt_rank', v_attempt.attempt_no
      )
    );
  end if;

  select *
  into v_next
  from public.advance_dispatch_request(p_request_id, p_timeout_seconds)
  limit 1;

  perform public.log_dispatch_event(
    p_request_id,
    p_attempt_id,
    'dispatch_decline_advanced',
    jsonb_build_object(
      'current_attempt_rank', v_attempt.attempt_no,
      'next_candidate_rank', v_next.attempt_no,
      'next_attempt_id', v_next.attempt_id,
      'message', v_next.message,
      'ok', v_next.ok,
      'timed_out', v_timed_out
    )
  );

  return query
  select
    coalesce(v_next.ok, true),
    coalesce(v_next.message, 'Declined'),
    v_next.attempt_id,
    v_next.attempt_no;
end;
$function$;

-- ---------------------------------------------------------------------------------------
-- accept_dispatch_attempt: booking lock first, attempt locked and validated under the lock.
create or replace function public.accept_dispatch_attempt(
  p_request_id uuid,
  p_attempt_id uuid,
  p_walker_id uuid
)
returns table(ok boolean, message text)
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_request public.walk_requests%rowtype;
  v_attempt public.dispatch_attempts%rowtype;
  v_reason text;
begin
  -- Lock order shared by every dispatch writer: walk_requests row, then dispatch_attempts.
  select * into v_request
  from public.walk_requests
  where id = p_request_id
  for update;

  if v_request.id is null then
    return query select false, 'Request not found';
    return;
  end if;

  select * into v_attempt
  from public.dispatch_attempts
  where id = p_attempt_id
    and request_id = p_request_id
  for update;

  if v_attempt.id is null then
    v_reason := 'Attempt not found';
  elsif v_attempt.status <> 'pending' then
    v_reason := 'Attempt is not pending';
  elsif v_request.status <> 'open' then
    v_reason := 'Request is not open';
  elsif v_request.walker_id is not null then
    v_reason := 'Request already assigned';
  elsif v_attempt.expires_at <= now() then
    v_reason := 'Attempt expired';
  elsif not exists (
    select 1
    from public.dispatch_candidates dc
    where dc.request_id = p_request_id
      and dc.walker_id = p_walker_id
      and dc.rank = v_attempt.attempt_no
  ) then
    v_reason := 'Walker is not assigned to this attempt';
  end if;

  if v_reason is not null then
    perform public.log_dispatch_event(
      p_request_id,
      v_attempt.id,
      'dispatch_accept_rejected',
      jsonb_build_object(
        'walker_id', p_walker_id,
        'attempt_id', p_attempt_id,
        'attempt_status', v_attempt.status,
        'current_attempt_rank', v_attempt.attempt_no,
        'request_status', v_request.status,
        'reason', v_reason
      )
    );

    return query select false, v_reason;
    return;
  end if;

  update public.dispatch_attempts
  set status = 'accepted',
      accepted_by_walker_id = p_walker_id,
      responded_at = now()
  where id = p_attempt_id;

  update public.walk_requests
  set walker_id = p_walker_id,
      status = 'accepted'
  where id = p_request_id;

  update public.dispatch_attempts
  set status = 'cancelled',
      responded_at = now(),
      response_note = 'cancelled due to acceptance by another walker'
  where request_id = p_request_id
    and id <> p_attempt_id
    and status = 'pending';

  perform public.log_dispatch_event(
    p_request_id,
    p_attempt_id,
    'dispatch_accepted',
    jsonb_build_object(
      'walker_id', p_walker_id,
      'current_attempt_rank', v_attempt.attempt_no
    )
  );

  return query select true, 'Accepted successfully';
end;
$function$;

-- ---------------------------------------------------------------------------------------
-- process_expired_dispatch_attempts (cron job 33): one booking at a time, booking lock first
-- with SKIP LOCKED, every advance logged. Return shape unchanged (one row per advanced booking).
create or replace function public.process_expired_dispatch_attempts(
  p_limit integer default 100,
  p_timeout_seconds integer default 20
)
returns table(request_id uuid, ok boolean, message text, attempt_id uuid, attempt_no integer)
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_timeout_seconds integer;
  v_limit integer;
  v_request_id uuid;
  v_request public.walk_requests%rowtype;
  v_expired_attempt_id uuid;
  v_result record;
begin
  v_timeout_seconds := greatest(3, least(60, coalesce(p_timeout_seconds, 20)));
  v_limit := greatest(1, least(500, coalesce(p_limit, 100)));

  for v_request_id in
    select da.request_id
    from public.dispatch_attempts da
    where da.status = 'pending'
      and da.expires_at <= now()
    group by da.request_id
    order by min(da.expires_at), da.request_id
    limit v_limit
  loop
    begin
      -- Lock order shared by every dispatch writer: walk_requests row first. A booking that
      -- a concurrent accept, decline, cancellation or advance holds is skipped and retried
      -- on the next run instead of waiting (no lock waits, no deadlocks with app traffic).
      select * into v_request
      from public.walk_requests wr
      where wr.id = v_request_id
      for update skip locked;

      if v_request.id is null then
        continue;
      end if;

      if v_request.status <> 'open'
         or v_request.walker_id is not null
         or coalesce(v_request.smart_dispatch_state::text, '') in ('assigned', 'cancelled', 'exhausted') then
        update public.dispatch_attempts da
        set status = 'cancelled',
            responded_at = coalesce(da.responded_at, now()),
            response_note = coalesce(nullif(da.response_note, ''), 'cancelled during expired attempt cleanup'),
            updated_at = now()
        where da.request_id = v_request_id
          and da.status = 'pending'
          and da.expires_at <= now();
        continue;
      end if;

      select da.id
      into v_expired_attempt_id
      from public.dispatch_attempts da
      where da.request_id = v_request_id
        and da.status = 'pending'
        and da.expires_at <= now()
      order by da.attempt_no desc
      limit 1;

      select *
      into v_result
      from public.advance_dispatch_request(v_request_id, v_timeout_seconds)
      limit 1;

      perform public.log_dispatch_event(
        v_request_id,
        v_expired_attempt_id,
        'dispatch_timeout_advanced',
        jsonb_build_object(
          'ok', v_result.ok,
          'message', v_result.message,
          'next_attempt_id', v_result.attempt_id,
          'next_candidate_rank', v_result.attempt_no,
          'timeout_seconds', v_timeout_seconds
        )
      );

      return query
      select
        v_request_id,
        coalesce(v_result.ok, false),
        coalesce(v_result.message, 'advance returned no message'),
        v_result.attempt_id,
        v_result.attempt_no;
    exception
      when others then
        perform public.log_dispatch_event(
          v_request_id,
          null,
          'dispatch_timeout_advance_failed',
          jsonb_build_object(
            'error', sqlerrm,
            'timeout_seconds', v_timeout_seconds
          )
        );

        return query
        select
          v_request_id,
          false,
          'advance failed: ' || sqlerrm,
          null::uuid,
          null::integer;
    end;
  end loop;

  return;
end;
$function$;

-- ---------------------------------------------------------------------------------------
-- Postconditions: reviewed new definitions, advance_dispatch_request untouched, owner, ACL,
-- SECURITY DEFINER and search_path unchanged.
do $post$
declare
  v_expected constant jsonb := jsonb_build_object(
    'accept_dispatch_attempt(uuid,uuid,uuid)', 'f3654f3d799581bcc56edd17b79e3fe7',
    'advance_dispatch_request(uuid,integer)', '72a2875dd674bbcf183a7a640590b7ff',
    'decline_dispatch_attempt(uuid,uuid,uuid,integer)', '986be83d0dbd227f101725e40ce6581d',
    'process_expired_dispatch_attempts(integer,integer)', '9f8c6e152a872ae681c80e349b89b670'
  );
  v_sig text;
  v_oid oid;
begin
  for v_sig in select jsonb_object_keys(v_expected) loop
    v_oid := to_regprocedure('public.' || v_sig);
    if v_oid is null or md5(pg_get_functiondef(v_oid)) is distinct from v_expected ->> v_sig then
      raise exception 'dispatch lock ordering: postcondition failed: public.% is not the reviewed definition', v_sig;
    end if;
    if (select p.proowner::regrole::text from pg_proc p where p.oid = v_oid) is distinct from 'postgres'
       or (select p.proacl::text from pg_proc p where p.oid = v_oid) is distinct from '{postgres=X/postgres,service_role=X/postgres}'
       or (select p.prosecdef from pg_proc p where p.oid = v_oid) is not true
       or (select p.proconfig::text from pg_proc p where p.oid = v_oid) is distinct from '{"search_path=public, pg_temp"}' then
      raise exception 'dispatch lock ordering: postcondition failed: public.% owner/ACL/definer/search_path changed', v_sig;
    end if;
  end loop;
end
$post$;
