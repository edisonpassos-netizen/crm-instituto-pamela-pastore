create table public.manu_sendpulse_events (
  event_key text primary key check (event_key ~ '^[0-9a-f]{64}$'),
  contact_id text not null check (contact_id ~ '^[0-9a-f]{24}$'),
  event_type text not null check (event_type in ('incoming_message', 'outgoing_message', 'unsubscribe', 'bot_block')),
  occurred_at timestamptz not null,
  received_at timestamptz not null default now()
);
create index manu_sendpulse_events_contact_time
  on public.manu_sendpulse_events (contact_id, occurred_at desc);
alter table public.manu_sendpulse_events enable row level security;
revoke all on public.manu_sendpulse_events from public, anon, authenticated, service_role;
grant select on public.manu_sendpulse_events to service_role;

create function public.record_manu_sendpulse_events(p_events jsonb)
returns integer language plpgsql security definer set search_path = ''
as $$
declare
  event record;
  recorded integer := 0;
  observed_at timestamptz := pg_catalog.clock_timestamp();
begin
  for event in
    select * from pg_catalog.jsonb_to_recordset(p_events) as inputs(
      event_key text, contact_id text, contact_key text, event_type text, occurred_at timestamptz
    ) order by occurred_at, event_key
  loop
    if event.occurred_at > observed_at then continue; end if;
    insert into public.manu_sendpulse_events (event_key, contact_id, event_type, occurred_at)
    values (event.event_key, event.contact_id, event.event_type, event.occurred_at)
    on conflict (event_key) do nothing;
    if not found then continue; end if;
    recorded := recorded + 1;

    if event.event_type = 'incoming_message' then
      perform public.cancel_manu_followup_on_new_inbound(event.contact_key, event.occurred_at, observed_at);
    end if;

    if event.event_type in ('incoming_message', 'unsubscribe', 'bot_block') then
      update public.crm_automation_queue
      set status = 'cancelled', locked_at = null, updated_at = observed_at,
        last_error = case when event.event_type = 'incoming_message'
          then 'Cliente respondeu no WhatsApp.' else 'Contato bloqueado ou descadastrado.' end
      where status in ('pending', 'retry')
        and payload->>'delivery_provider' = 'sendpulse_manu_4292'
        and payload->>'sendpulse_contact_id' = event.contact_id
        and created_at <= event.occurred_at
        and (event.event_type <> 'incoming_message' or event_type = 'manu_lead_followup');
    end if;
  end loop;
  return recorded;
end;
$$;

revoke all on function public.record_manu_sendpulse_events(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.record_manu_sendpulse_events(jsonb) to service_role;
