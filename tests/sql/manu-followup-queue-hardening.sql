do $$
declare
  first_job text := repeat('c', 64);
  second_job text := repeat('d', 64);
  tied_job text := repeat('e', 64);
  contact text := repeat('f', 64);
  conversation text := repeat('0', 64);
  dispatch_contact text := repeat('1', 64);
  dispatch_conversation text := repeat('2', 64);
  dispatch_job text := repeat('3', 64);
  dispatch_next text := repeat('4', 64);
  cancelled_job text := repeat('5', 64);
  cancelled_contact text := repeat('6', 64);
  attempt_at timestamptz := clock_timestamp();
  attempt_local timestamp := attempt_at at time zone 'America/Sao_Paulo';
  received timestamptz := '2026-12-10 12:00Z';
  just_received timestamptz := attempt_at - interval '3 hours 10 seconds';
begin
  if has_table_privilege('anon', 'public.manu_followup_dispatches', 'SELECT')
      or has_function_privilege('authenticated', 'public.reserve_manu_followup_dispatch(text,timestamptz)', 'EXECUTE')
      or has_table_privilege('service_role', 'public.manu_followup_dispatches', 'INSERT') then
    raise exception 'Unexpected dispatch privileges';
  end if;
  set local role service_role;

  perform public.record_manu_followup_snapshot(first_job, contact, conversation, received,
    received + interval '5 minutes', received + interval '3 hours', 'waiting', 'review_required');
  perform public.record_manu_followup_snapshot(second_job, contact, conversation, received + interval '1 hour',
    received + interval '65 minutes', received + interval '4 hours', 'waiting', 'review_required');
  if (select reason from public.manu_followup_observations where job_key = first_job)
    is distinct from 'customer_replied' then raise exception 'Older job must be cancelled'; end if;
  if public.record_manu_followup_snapshot(first_job, contact, conversation, received,
      received + interval '3 hours', null, 'recorded', 'eligible_without_send') then
    raise exception 'An out-of-order snapshot revived the earlier job';
  end if;
  perform public.record_manu_followup_snapshot(tied_job, contact, conversation, received + interval '1 hour',
    received + interval '66 minutes', received + interval '4 hours', 'waiting', 'review_required');
  if (select count(*) from public.manu_followup_observations where job_key in (second_job, tied_job)
      and reason = 'inbound_order_unknown' and review_at is null) <> 2 then
    raise exception 'Both jobs must fail closed when message order is ambiguous';
  end if;
  perform public.record_manu_followup_snapshot(cancelled_job, cancelled_contact, conversation, received,
    received + interval '5 minutes', received + interval '3 hours', 'waiting', 'review_required');
  perform public.cancel_manu_followup_on_new_inbound(cancelled_contact, received + interval '20 minutes',
    received + interval '21 minutes');
  if (select reason from public.manu_followup_observations where job_key = cancelled_job)
    is distinct from 'customer_replied' then raise exception 'An ineligible inbound left a job pending'; end if;
  if public.record_manu_followup_snapshot(repeat('7', 64), cancelled_contact, conversation,
      received + interval '10 minutes', received + interval '4 hours', null, 'recorded', 'eligible_without_send') then
    raise exception 'An out-of-order job was accepted after cancellation by an ineligible inbound';
  end if;

  perform public.record_manu_followup_snapshot(dispatch_job, dispatch_contact, dispatch_conversation,
    just_received, attempt_at, null, 'recorded', 'eligible_without_send');
  if extract(isodow from attempt_local) = 7 or attempt_local::time < time '09:00'
      or attempt_local::time >= time '19:00' then
    if public.reserve_manu_followup_dispatch(dispatch_job, attempt_at) then
      raise exception 'Reservation must remain closed after hours';
    end if;
  else
    if not public.reserve_manu_followup_dispatch(dispatch_job, attempt_at) then
      raise exception 'Expected a fresh eligible job to be reserved';
    end if;
    if public.reserve_manu_followup_dispatch(dispatch_job, attempt_at) then
      raise exception 'Ambiguous attempt was reserved twice';
    end if;
    if not public.confirm_manu_followup_dispatch(dispatch_job, 'synthetic-provider-message')
      or not public.confirm_manu_followup_dispatch(dispatch_job, 'synthetic-provider-message')
      or public.confirm_manu_followup_dispatch(dispatch_job, 'other-provider-message') then
      raise exception 'Provider reconciliation must be idempotent';
    end if;
    perform public.record_manu_followup_snapshot(dispatch_next, dispatch_contact, dispatch_conversation,
      just_received + interval '1 second', attempt_at, null, 'recorded', 'eligible_without_send');
    if public.reserve_manu_followup_dispatch(dispatch_next, attempt_at) then
      raise exception 'A new inbound must not bypass the reservation for the same conversation';
    end if;
  end if;
end;
$$;
