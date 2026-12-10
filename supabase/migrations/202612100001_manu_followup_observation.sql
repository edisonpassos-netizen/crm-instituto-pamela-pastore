begin;

create table public.manu_followup_observations (
  job_key text primary key check (job_key ~ '^[0-9a-f]{64}$'),
  contact_key text not null check (contact_key ~ '^[0-9a-f]{64}$'),
  received_at timestamptz not null,
  observed_at timestamptz not null check (observed_at >= received_at),
  review_at timestamptz,
  disposition text not null check (disposition in ('waiting', 'blocked', 'recorded')),
  reason text not null check (reason in (
    'window_expired', 'customer_replied', 'latest_inbound_unknown', 'first_reply_pending',
    'studio_reply_unverified', 'human_state', 'booking', 'complaint', 'permission',
    'conversation', 'previous_followup', 'automation_overlap', 'message_context',
    'opted_out', 'refused', 'review_required', 'eligible_without_send'
  )),
  check (disposition = case reason when 'review_required' then 'waiting'
    when 'eligible_without_send' then 'recorded' else 'blocked' end),
  check (case when disposition = 'waiting'
    then review_at is not null and review_at > observed_at
      and review_at < received_at + interval '24 hours'
    else review_at is null end)
);

alter table public.manu_followup_observations enable row level security;
revoke all on public.manu_followup_observations from public, anon, authenticated, service_role;
grant select on public.manu_followup_observations to service_role;
create index manu_followup_pending_review on public.manu_followup_observations (review_at)
  where disposition = 'waiting';

create function public.record_manu_followup_observation(
  p_job_key text, p_contact_key text, p_received_at timestamptz, p_observed_at timestamptz,
  p_review_at timestamptz, p_disposition text, p_reason text
) returns boolean
language plpgsql security definer set search_path = ''
as $$
begin
  insert into public.manu_followup_observations as current_job
    (job_key, contact_key, received_at, observed_at, review_at, disposition, reason)
  values
    (p_job_key, p_contact_key, p_received_at, p_observed_at, p_review_at, p_disposition, p_reason)
  on conflict (job_key) do update set
    observed_at = excluded.observed_at,
    review_at = excluded.review_at,
    disposition = excluded.disposition,
    reason = excluded.reason
  where current_job.contact_key = excluded.contact_key
    and current_job.received_at = excluded.received_at
    and current_job.observed_at < excluded.observed_at
    and current_job.reason not in ('customer_replied', 'window_expired', 'previous_followup', 'opted_out', 'refused');
  return found;
end;
$$;

revoke all on function public.record_manu_followup_observation(
  text, text, timestamptz, timestamptz, timestamptz, text, text
) from public, anon, authenticated, service_role;
grant execute on function public.record_manu_followup_observation(
  text, text, timestamptz, timestamptz, timestamptz, text, text
) to service_role;

commit;
