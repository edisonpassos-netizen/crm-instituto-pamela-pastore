import { createHmac, timingSafeEqual } from 'node:crypto';
import { crmDatabaseConfig } from './lib/crm-database.mjs';
import { evaluateFollowup, instant } from './lib/manu-followup-policy.mjs';

const maxBody = 8 * 1024;
const allowedSkewMs = 60 * 1000;
const json = (status, body) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const idPattern = /^[A-Za-z0-9_:.=+/-]{1,255}$/;

async function readBoundedBody(request) {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks, size);
    size += value.byteLength;
    if (size > maxBody) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}

function validSignature(body, timestamp, signature, secret) {
  if (!/^sha256=[0-9a-f]{64}$/.test(signature ?? '')) return false;
  const expected = createHmac('sha256', secret).update(timestamp + '.').update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'));
}

export default async function handler(request) {
  if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  if (process.env.MANU_FOLLOWUP_3H_MODE !== 'record') return json(503, { error: 'recording_disabled' });

  const secret = process.env.MANU_FOLLOWUP_HMAC_SECRET || '';
  const fingerprintSecret = process.env.MANU_FOLLOWUP_FINGERPRINT_SECRET || '';
  const botId = process.env.MANU_FOLLOWUP_4292_BOT_ID || '';
  const cutoff = instant(process.env.MANU_FOLLOWUP_NEW_CONVERSATIONS_FROM);
  if (secret.length < 32 || fingerprintSecret.length < 32 || secret === fingerprintSecret ||
      !idPattern.test(botId) || !Number.isFinite(cutoff)) {
    return json(503, { error: 'recording_configuration_missing' });
  }

  const now = Date.now();
  const timestamp = request.headers.get('x-manu-observed-at');
  const observed = instant(timestamp);
  if (!(observed <= now && observed >= now - allowedSkewMs)) return json(401, { error: 'invalid_observation' });
  try {
    const rawBody = await readBoundedBody(request);
    if (!rawBody) return json(413, { error: 'invalid_body_size' });
    if (!validSignature(rawBody, timestamp, request.headers.get('x-manu-signature'), secret)) {
      return json(401, { error: 'invalid_observation' });
    }
    let event;
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return json(400, { error: 'invalid_json' });
    }
    if (!event || event.botId !== botId || event.channel !== 'whatsapp' ||
        !idPattern.test(event.contactId ?? '') || !idPattern.test(event.inboundId ?? '') ||
        typeof event.contactId !== 'string' || typeof event.inboundId !== 'string') {
      return json(400, { error: 'invalid_whatsapp_snapshot' });
    }

    const decision = evaluateFollowup(event, observed, cutoff);
    const inboundAt = instant(event.inboundAt);
    if (!decision && !(event.latestInboundId === event.inboundId && inboundAt >= cutoff && inboundAt <= observed)) {
      return json(200, { status: 'ignored' });
    }

    const fingerprint = value => createHmac('sha256', fingerprintSecret).update(JSON.stringify(value)).digest('hex');
    const { url, key } = crmDatabaseConfig(process.env);
    const headers = { apikey: key, 'Content-Type': 'application/json' };
    if (!key.startsWith('sb_secret_')) headers.Authorization = `Bearer ${key}`;
    const inbound = {
      p_contact_key: fingerprint([botId, event.contactId]),
      p_received_at: new Date(inboundAt).toISOString(),
      p_observed_at: timestamp
    };
    const rpcName = decision ? 'record_manu_followup_snapshot' : 'cancel_manu_followup_on_new_inbound';
    const payload = decision
      ? {
        ...inbound,
        p_job_key: fingerprint([botId, event.contactId, event.inboundId, '3h']),
        p_conversation_key: fingerprint([botId, event.contactId, new Date(instant(event.conversationStartedAt)).toISOString()]),
        p_review_at: decision.nextReviewAt === null ? null : new Date(decision.nextReviewAt).toISOString(),
        p_disposition: decision.status,
        p_reason: decision.reason
      }
      : inbound;
    const response = await fetch(`${url}/rest/v1/rpc/${rpcName}`, {
      method: 'POST', headers, signal: AbortSignal.timeout(5000), body: JSON.stringify(payload)
    });
    if (!response.ok) return json(503, { error: 'observation_not_confirmed' });
    const applied = await response.json();
    if (typeof applied !== 'boolean') return json(503, { error: 'observation_not_confirmed' });
    return json(200, { status: decision ? (applied ? decision.status : 'duplicate_or_stale') : 'ignored' });
  } catch {
    return json(503, { error: 'observation_not_confirmed' });
  }
}
