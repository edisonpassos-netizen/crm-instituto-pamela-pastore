do $$
declare
  job text := repeat('a', 64);
  contact text := repeat('b', 64);
  received timestamptz := '2026-12-10 12:00Z';
  signature text := 'public.record_manu_followup_observation(text,text,timestamptz,timestamptz,timestamptz,text,text)';
begin
  if has_function_privilege('anon', signature, 'EXECUTE')
      or has_function_privilege('authenticated', signature, 'EXECUTE')
      or has_table_privilege('anon', 'public.manu_followup_observations', 'SELECT')
      or has_table_privilege('authenticated', 'public.manu_followup_observations', 'SELECT')
      or has_table_privilege('service_role', 'public.manu_followup_observations', 'INSERT') then
    raise exception 'Unexpected privileges for the observation queue';
  end if;

  set local role service_role;
  if not public.record_manu_followup_observation(job, contact, received,
      received + interval '2 hours', received + interval '3 hours', 'waiting', 'review_required') then
    raise exception 'Expected first observation to be recorded';
  end if;
  if public.record_manu_followup_observation(job, contact, received,
      received + interval '2 hours', received + interval '3 hours', 'waiting', 'review_required') then
    raise exception 'Duplicate observation was accepted';
  end if;
  if not public.record_manu_followup_observation(job, contact, received,
      received + interval '2 hours 1 minute', null, 'blocked', 'customer_replied') then
    raise exception 'Expected a customer reply to cancel the waiting job';
  end if;
  if public.record_manu_followup_observation(job, contact, received,
      received + interval '3 hours', null, 'recorded', 'eligible_without_send') then
    raise exception 'Later observation reopened a cancelled job';
  end if;
  if (select count(*) from public.manu_followup_observations
      where job_key = job and reason = 'customer_replied' and review_at is null) <> 1 then
    raise exception 'Expected one cancelled job';
  end if;
end;
$$;
