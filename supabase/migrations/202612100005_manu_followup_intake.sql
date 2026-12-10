BEGIN;

CREATE VIEW public.manu_followup_intake
WITH (security_invoker = true, security_barrier = true) AS
WITH latest AS (
  SELECT contact_id,
         max(occurred_at) FILTER (WHERE event_type = 'incoming_message') AS latest_inbound_at,
         max(occurred_at) FILTER (WHERE event_type = 'outgoing_message') AS latest_outbound_at,
         max(received_at) AS latest_event_received_at,
         bool_or(event_type IN ('unsubscribe', 'bot_block')) AS stopped
    FROM public.manu_sendpulse_events
   GROUP BY contact_id
)
SELECT contact_id, latest_inbound_at, latest_outbound_at, latest_event_received_at,
       CASE
         WHEN stopped THEN 'blocked_opt_out'
         WHEN latest_inbound_at IS NULL THEN 'blocked_no_inbound'
         WHEN latest_outbound_at IS NULL OR latest_outbound_at < latest_inbound_at THEN 'first_reply_pending'
         WHEN latest_outbound_at = latest_inbound_at THEN 'blocked_event_order_unknown'
         ELSE 'needs_eligibility_evidence'
       END AS intake_status
  FROM latest;

REVOKE ALL ON public.manu_followup_intake FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.manu_followup_intake TO service_role;

COMMENT ON VIEW public.manu_followup_intake IS
'Read-only triage of real 4292 events. Outgoing event is not delivery confirmation. No row authorizes targeting, a queued send or activation.';

COMMIT;
