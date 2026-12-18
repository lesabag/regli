-- Read-only quiet-window gate for the run-scheduled-dispatch deployment (no customer data: counts only).
-- Every 'gate:' row must be 0: no scheduled dispatch in progress and none due around the deploy, so no
-- booking straddles the old (60 s) and new (20 s) first-offer window.
select k, v from (
  select 1 as o, 'gate: scheduled offers pending now' as k, count(*)::text as v
    from public.dispatch_attempts a join public.walk_requests w on w.id = a.request_id
   where w.booking_timing = 'scheduled' and a.status = 'pending'
  union all
  select 2, 'gate: scheduled bookings dispatching now', count(*)::text
    from public.walk_requests
   where booking_timing = 'scheduled' and status = 'open' and walker_id is null and smart_dispatch_state = 'dispatching'
  union all
  select 3, 'gate: scheduled bookings due within 20 min (open, unassigned, not exhausted/cancelled)', count(*)::text
    from public.walk_requests
   where booking_timing = 'scheduled' and status = 'open' and walker_id is null and scheduled_for is not null
     and scheduled_for <= now() + interval '20 minutes'
     and coalesce(smart_dispatch_state::text, 'idle') not in ('exhausted', 'cancelled')
  union all
  select 4, 'info: open scheduled bookings (any time)', count(*)::text
    from public.walk_requests where booking_timing = 'scheduled' and status = 'open'
) x order by o;
