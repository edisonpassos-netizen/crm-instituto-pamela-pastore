begin;

alter table public.manu_followup_dispatches
  add column contact_key text check (contact_key ~ '^[0-9a-f]{64}$'),
  add column stage text not null default '3h' check (stage ~ '^[a-z0-9][a-z0-9_-]{0,63}$');

update public.manu_followup_dispatches as dispatch
  set contact_key = observation.contact_key
  from public.manu_followup_observations as observation
  where observation.job_key = dispatch.job_key;

alter table public.manu_followup_dispatches
  alter column contact_key set not null,
  drop constraint manu_followup_dispatches_pkey,
  add primary key (contact_key, conversation_key, stage);

create or replace function public.reserve_manu_followup_dispatch(p_job_key text, p_observed_at timestamptz)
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

  insert into public.manu_followup_dispatches (contact_key, conversation_key, job_key, stage, reserved_at)
    select contact_key, conversation_key, job_key, '3h', v_now from public.manu_followup_observations
    where job_key = p_job_key and conversation_key is not null and disposition = 'recorded'
      and observed_at = p_observed_at and observed_at <= v_now
      and observed_at > v_now - interval '15 seconds'
      and v_now >= received_at + interval '3 hours' and v_now < received_at + interval '24 hours'
    on conflict do nothing;
  return found;
end;
$$;

commit;
