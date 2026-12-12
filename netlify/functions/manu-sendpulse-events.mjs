import { createHmac, timingSafeEqual } from 'node:crypto';
import { crmDatabaseConfig } from './lib/crm-database.mjs';

const idPattern = /^[a-f0-9]{24}$/;
const keyPattern = /^[a-f0-9]{64}$/;
const kinds = new Set(['incoming_message', 'outgoing_message', 'unsubscribe', 'bot_block']);
const json = (status, data) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

async function readEvents(request) {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > 256 * 1024) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  try {
    const events = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return Array.isArray(events) && events.length <= 50 ? events : null;
  } catch {
    return null;
  }
}

function eventDate(value) {
  if (!['number', 'string'].includes(typeof value) || !/^\d{10}(?:\d{3})?$/.test(String(value))) return NaN;
  return String(value).length === 10 ? Number(value) * 1000 : Number(value);
}

// Read only provider metadata on the inbound event. Do not trust message text,
// an AD label on the contact, or a reply-to an earlier ad. Do not store the
// click identifier, URLs, or any message contents. This is evidence capture
// only: it never implies opt-in, an owned ad, or eligibility to send.
function metaAdEvidence(message) {
  const referral = message?.channel_data?.message?.referral;
  if (referral?.source_type !== 'ad' ||
      typeof referral.source_id !== 'string' ||
      !/^\d{8,30}$/.test(referral.source_id) ||
      typeof referral.ctwa_clid !== 'string' ||
      !/^[A-Za-z0-9_+\/=-]{8,512}$/.test(referral.ctwa_clid)) return null;
  return referral.source_id;
}

function normalize(event, botId, fingerprint) {
  const contactId = event?.contact?.id;
  const kind = event?.title;
  if (event?.service !== 'whatsapp' || event.bot?.id !== botId ||
      !idPattern.test(contactId ?? '') || !kinds.has(kind)) return null;
  const isMessage = kind === 'incoming_message' || kind === 'outgoing_message';
  const message = event.info?.message;
  const occurredAt = eventDate(message?.channel_data?.message?.timestamp ?? event.date);
  if (!Number.isFinite(occurredAt) || occurredAt > Date.now()) return null;
  const sourceId = isMessage ? message?.id : String(occurredAt);
  if (typeof sourceId !== 'string' || !sourceId || sourceId.length > 255) return null;
  return {
    event_key: fingerprint([botId, contactId, kind, sourceId]),
    contact_id: contactId,
    contact_key: fingerprint([botId, contactId]),
    event_type: kind,
    meta_ad_id: kind === 'incoming_message' ? metaAdEvidence(message) : null,
    occurred_at: new Date(occurredAt).toISOString()
  };
}

export default async function handler(request) {
  if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  const token = process.env.MANU_SENDPULSE_WEBHOOK_TOKEN || '';
  const botId = process.env.MANU_FOLLOWUP_4292_BOT_ID || '';
  const fingerprintSecret = process.env.MANU_FOLLOWUP_FINGERPRINT_SECRET || '';
  if (!keyPattern.test(token) || !idPattern.test(botId) || fingerprintSecret.length < 32 ||
      fingerprintSecret === token) return json(503, { error: 'webhook_not_configured' });
  const provided = new URL(request.url).searchParams.get('token') || '';
  if (!keyPattern.test(provided) || !timingSafeEqual(Buffer.from(token, 'hex'), Buffer.from(provided, 'hex'))) {
    return json(401, { error: 'invalid_webhook_token' });
  }
  const incoming = await readEvents(request);
  if (!incoming) return json(400, { error: 'invalid_event_batch' });
  const fingerprint = value =>
    createHmac('sha256', fingerprintSecret).update(JSON.stringify(value)).digest('hex');
  const events = incoming.map(event => normalize(event, botId, fingerprint)).filter(Boolean);
  if (!events.length) return json(200, { received: incoming.length, recorded: 0 });
  try {
    const { url, key } = crmDatabaseConfig(process.env);
    const headers = { apikey: key, 'Content-Type': 'application/json' };
    if (!key.startsWith('sb_secret_')) headers.Authorization = `Bearer ${key}`;
    const response = await fetch(`${url}/rest/v1/rpc/record_manu_sendpulse_events`, {
      method: 'POST', headers, body: JSON.stringify({ p_events: events }),
      redirect: 'error', signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) return json(503, { error: 'event_storage_unavailable' });
    const recorded = await response.json();
    if (!Number.isInteger(recorded)) return json(503, { error: 'event_storage_unavailable' });
    return json(200, { received: incoming.length, recorded });
  } catch {
    return json(503, { error: 'event_storage_unavailable' });
  }
}
