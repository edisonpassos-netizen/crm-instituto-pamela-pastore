begin;

alter table public.manu_followup_observations
  add column conversation_key text check (conversation_key ~ '^[0-9a-f]{64}$'),
  add column superseded_at timestamptz check (superseded_at > received_at),
  drop constraint manu_followup_observations_reason_check,
  add constraint manu_followup_observations_reason_check check (reason in (
    'window_expired', 'customer_replied', 'latest_inbound_unknown', 'first_reply_pending',
    'studio_reply_unverified', 'human_state', 'booking', 'complaint', 'permission',
    'conversation', 'previous_followup', 'automation_overlap', 'message_context',
    'opted_out', 'refused', 'review_required', 'eligible_without_send',
    'review_missed', 'inbound_order_unknown'
  ));

create index manu_followup_observation_order
  on public.manu_followup_observations (contact_key, received_at desc);

create table public.manu_followup_dispatches (
  conversation_key text primary key check (conversation_key ~ '^[0-9a-f]{64}$'),
  job_key text not null unique references public.manu_followup_observations (job_key),
  reserved_at timestamptz not null default now(),
  confirmed_at timestamptz,
  provider_message_id text unique check (length(provider_message_id) between 1 and 255),
  check ((confirmed_at is null) = (provider_message_id is null))
);
alter table public.manu_followup_dispatches enable row level security;
revoke all on public.manu_followup_dispatches from public, anon, authenticated, service_role;
grant select on public.manu_followup_dispatches to service_role;

create function public.record_manu_followup_snapshot(
  p_job_key text, p_contact_key text, p_conversation_key text,
  p_received_at timestamptz, p_observed_at timestamptz,
  p_review_at timestamptz, p_disposition text, p_reason text
) returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  v_last_received timestamptz;
  v_tied boolean;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_contact_key, 0));

  select max(greatest(received_at, superseded_at)) into v_last_received
    from public.manu_followup_observations where contact_key = p_contact_key;
  if p_received_at < v_last_received then
    return false;
  end if;

  select exists (
    select 1 from public.manu_followup_observations
    where contact_key = p_contact_key and received_at = p_received_at and job_key <> p_job_key
  ) into v_tied;

  update public.manu_followup_observations
    set observed_at = greatest(observed_at, p_observed_at), review_at = null,
      superseded_at = case when received_at < p_received_at then p_received_at else superseded_at end,
      disposition = 'blocked', reason = case when received_at < p_received_at
        then 'customer_replied' else 'inbound_order_unknown' end
    where contact_key = p_contact_key and job_key <> p_job_key
      and received_at <= p_received_at and disposition in ('waiting', 'recorded');

  if v_tied then
    p_review_at := null;
    p_disposition := 'blocked';
    p_reason := 'inbound_order_unknown';
  end if;

  insert into public.manu_followup_observations as current_job
    (job_key, contact_key, conversation_key, received_at, observed_at, review_at, disposition, reason)
  values
    (p_job_key, p_contact_key, p_conversation_key, p_received_at, p_observed_at,
      p_review_at, p_disposition, p_reason)
  on conflict (job_key) do update set
    observed_at = excluded.observed_at, review_at = excluded.review_at,
    disposition = excluded.disposition, reason = excluded.reason
  where current_job.contact_key = excluded.contact_key
    and current_job.conversation_key is not distinct from excluded.conversation_key
    and current_job.received_at = excluded.received_at
    and current_job.observed_at < excluded.observed_at
    and current_job.reason not in (
      'customer_replied', 'window_expired', 'previous_followup', 'opted_out', 'refused',
      'review_missed', 'inbound_order_unknown'
    );
  return found;
end;
$$;

create function public.cancel_manu_followup_on_new_inbound(
  p_contact_key text, p_received_at timestamptz, p_observed_at timestamptz
) returns boolean language plpgsql security definer set search_path = ''
as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_contact_key, 0));
  update public.manu_followup_observations
    set observed_at = greatest(observed_at, p_observed_at),
      superseded_at = p_received_at, review_at = null,
      disposition = 'blocked', reason = case when disposition in ('waiting', 'recorded')
        then 'customer_replied' else reason end
    where contact_key = p_contact_key and p_received_at <= p_observed_at
      and p_received_at > greatest(received_at, superseded_at);
  return found;
end;
$$;

create or replace function public.record_manu_followup_observation(
  p_job_key text, p_contact_key text, p_received_at timestamptz, p_observed_at timestamptz,
  p_review_at timestamptz, p_disposition text, p_reason text
) returns boolean
language sql security invoker set search_path = ''
as $$
  select public.record_manu_followup_snapshot(
    p_job_key, p_contact_key, null, p_received_at, p_observed_at, p_review_at, p_disposition, p_reason
  );
$$;

create function public.reserve_manu_followup_dispatch(p_job_key text, p_observed_at timestamptz)
returns boolean language plpgsql security definer set search_path = ''
as $$
declare
  v_contact_key text;
  v_now timestamptz;
  v_local timestamp;
begin
  select contact_key into v_contact_key from public.manu_followup_observations where job_key = p_job_key;
  if not found then return false; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_contact_key, 0));

  v_now := pg_catalog.clock_timestamp();
  v_local := v_now at time zone 'America/Sao_Paulo';
  if extract(isodow from v_local) = 7 or v_local::time < time '09:00'
      or v_local::time >= time '19:00' then return false; end if;

  insert into public.manu_followup_dispatches (conversation_key, job_key, reserved_at)
    select conversation_key, job_key, v_now from public.manu_followup_observations
    where job_key = p_job_key and conversation_key is not null and disposition = 'recorded'
      and observed_at = p_observed_at and observed_at <= v_now
      and observed_at > v_now - interval '15 seconds'
      and v_now >= received_at + interval '3 hours' and v_now < received_at + interval '24 hours'
    on conflict do nothing;
  return found;
end;
$$;

create function public.confirm_manu_followup_dispatch(p_job_key text, p_provider_message_id text)
returns boolean language plpgsql security definer set search_path = ''
as $$
begin
  update public.manu_followup_dispatches
    set confirmed_at = coalesce(confirmed_at, pg_catalog.clock_timestamp()),
      provider_message_id = p_provider_message_id
    where job_key = p_job_key and p_provider_message_id is not null
      and (provider_message_id is null or provider_message_id = p_provider_message_id);
  return found;
end;
$$;

revoke all on function public.record_manu_followup_snapshot(
  text, text, text, timestamptz, timestamptz, timestamptz, text, text
) from public, anon, authenticated, service_role;
revoke all on function public.reserve_manu_followup_dispatch(text, timestamptz),
  public.confirm_manu_followup_dispatch(text, text),
  public.cancel_manu_followup_on_new_inbound(text, timestamptz, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.record_manu_followup_snapshot(
  text, text, text, timestamptz, timestamptz, timestamptz, text, text
) to service_role;
grant execute on function public.reserve_manu_followup_dispatch(text, timestamptz),
  public.confirm_manu_followup_dispatch(text, text),
  public.cancel_manu_followup_on_new_inbound(text, timestamptz, timestamptz) to service_role;

commit;
