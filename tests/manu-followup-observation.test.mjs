import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import handler from '../netlify/functions/manu-followup-observation.mjs';
import { evaluateFollowup, followupStages } from '../netlify/functions/lib/manu-followup-policy.mjs';
import { readManuSendPulseFacts } from '../netlify/functions/lib/manu-sendpulse-facts.mjs';

const time = Date.parse;
const start = '2026-12-10T12:00:00Z';
const cutoff = time(start);
const snapshot = {
  botId: 'official-test-bot', channel: 'whatsapp', contactId: 'opaque-contact',
  inboundId: 'inbound-1', latestInboundId: 'inbound-1',
  conversationStartedAt: start, inboundAt: start, adSource: 'meta', adVerified: true,
  studioReplyAt: '2026-12-10T12:10:00Z', replyStatus: 'confirmed',
  humanState: 'clear', bookingState: 'no_booking', complaintState: 'clear',
  permissionState: 'allowed', conversationState: 'stalled', previousFollowupState: 'none',
  overlapState: 'clear', messageContextState: 'available'
};

test('uses inbound time, exact 24-hour cutoff, and Brasília hours without waiting', () => {
  const before = evaluateFollowup(snapshot, time('2026-12-10T14:59:59Z'), cutoff);
  assert.equal(before.nextReviewAt, time('2026-12-10T15:00:00Z'));
  assert.equal(evaluateFollowup(snapshot, time('2026-12-10T15:00:00Z'), cutoff).status, 'recorded');
  assert.equal(evaluateFollowup(snapshot, time('2026-12-11T12:00:00Z'), cutoff).reason, 'window_expired');

  const evening = { ...snapshot, inboundAt: '2026-12-10T19:00:00Z', studioReplyAt: '2026-12-10T19:05:00Z' };
  assert.equal(evaluateFollowup(evening, time('2026-12-10T22:00:00Z'), cutoff).nextReviewAt, time('2026-12-11T12:00:00Z'));
  const saturday = { ...evening, inboundAt: '2026-12-12T19:00:00Z', studioReplyAt: '2026-12-12T19:05:00Z' };
  assert.equal(evaluateFollowup(saturday, time('2026-12-12T22:00:00Z'), cutoff).reason, 'window_expired');
  const sunday = { ...evening, inboundAt: '2026-12-13T19:00:00Z', studioReplyAt: '2026-12-13T19:05:00Z' };
  assert.equal(evaluateFollowup(sunday, time('2026-12-13T22:00:00Z'), cutoff).nextReviewAt, time('2026-12-14T12:00:00Z'));
});

test('excludes historic and unverified paid sources and blocks each ineligible state', () => {
  const now = time('2026-12-10T15:00:00Z');
  const check = changes => evaluateFollowup({ ...snapshot, ...changes }, now, cutoff);
  assert.equal(check({ adSource: 'Tráfego' }), null);
  assert.equal(check({ adVerified: false }), null);
  assert.equal(check({ conversationStartedAt: '2026-12-09T12:00:00Z' }), null);
  assert.equal(check({ inboundAt: undefined }), null);
  assert.equal(check({ adSource: 'google' }).status, 'recorded');
  for (const [changes, reason] of [
    [{ latestInboundId: 'new-message' }, 'customer_replied'],
    [{ latestInboundId: null }, 'latest_inbound_unknown'],
    [{ replyStatus: 'pending' }, 'first_reply_pending'],
    [{ studioReplyAt: '2026-12-10T11:59:59Z' }, 'studio_reply_unverified'],
    [{ humanState: 'open' }, 'human_state'],
    [{ humanState: undefined }, 'human_state'],
    [{ bookingState: 'confirmed' }, 'booking'],
    [{ complaintState: 'open' }, 'complaint'],
    [{ permissionState: 'unknown' }, 'permission'],
    [{ permissionState: 'opted_out' }, 'opted_out'],
    [{ conversationState: 'refused' }, 'refused'],
    [{ previousFollowupState: 'sent' }, 'previous_followup'],
    [{ overlapState: 'unknown' }, 'automation_overlap'],
    [{ messageContextState: 'unknown' }, 'message_context']
  ]) assert.equal(check(changes).reason, reason);
  for (const stage of ['6h', '24h', '48h', 'monthly']) assert.equal(followupStages[stage].mode, 'disabled');
});

test('does not reschedule a review missed during business hours', () => {
  const evening = { ...snapshot, inboundAt: '2026-12-10T18:00:00Z', studioReplyAt: '2026-12-10T18:20:00Z' };
  const late = evaluateFollowup(evening, time('2026-12-10T23:00:00Z'), cutoff);
  assert.equal(late.reason, 'review_missed');
  assert.equal(late.nextReviewAt, null);
  assert.equal(evaluateFollowup(evening, time('2026-12-10T21:00:59Z'), cutoff).status, 'recorded');
  assert.equal(evaluateFollowup(evening, time('2026-12-10T21:01:00Z'), cutoff).reason, 'review_missed');
  assert.equal(evaluateFollowup({ ...evening, replyStatus: 'pending' }, time('2026-12-10T21:01:00Z'), cutoff).reason, 'first_reply_pending');
});

test('receiver fails closed, accepts only signed channel snapshots and writes minimum data', async t => {
  t.mock.method(Date, 'now', () => time('2026-12-10T15:00:00Z'));
  const settings = {
    MANU_FOLLOWUP_3H_MODE: 'record',
    MANU_FOLLOWUP_HMAC_SECRET: 'a'.repeat(32),
    MANU_FOLLOWUP_FINGERPRINT_SECRET: 'b'.repeat(32),
    MANU_FOLLOWUP_4292_BOT_ID: snapshot.botId,
    MANU_FOLLOWUP_NEW_CONVERSATIONS_FROM: start,
    SUPABASE_URL: 'https://dxfzuxybubvnjertiowf.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_synthetic'
  };
  const original = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, settings);

  const writes = [];
  let applied = true;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.match(url, /\/rest\/v1\/rpc\/record_manu_followup_snapshot$/);
    writes.push(JSON.parse(options.body));
    return Response.json(applied);
  });

  function request(event, { signed = true, at = new Date(Date.now()).toISOString() } = {}) {
    const body = JSON.stringify(event);
    const digest = createHmac('sha256', settings.MANU_FOLLOWUP_HMAC_SECRET).update(at + '.').update(body).digest('hex');
    const headers = { 'x-manu-observed-at': at };
    if (signed) headers['x-manu-signature'] = 'sha256=' + digest;
    return new Request('https://example.invalid/', { method: 'POST', headers, body });
  }

  assert.equal((await handler(request(snapshot, { signed: false }))).status, 401);
  assert.equal((await handler(request(snapshot, { at: '2026-12-10T14:58:59Z' }))).status, 401);
  assert.equal((await handler(request({ ...snapshot, botId: 'pilot-test-bot' }))).status, 400);
  assert.equal(writes.length, 0);
  const event = { ...snapshot, text: 'synthetic message', phone: 'synthetic phone' };
  assert.deepEqual(await (await handler(request(event))).json(), { status: 'recorded' });
  assert.deepEqual(Object.keys(writes[0]).sort(), [
    'p_contact_key', 'p_conversation_key', 'p_disposition', 'p_job_key', 'p_observed_at', 'p_reason', 'p_received_at', 'p_review_at'
  ]);
  assert.match(writes[0].p_job_key, /^[0-9a-f]{64}$/);
  applied = false;
  assert.deepEqual(await (await handler(request(event))).json(), { status: 'duplicate_or_stale' });
  assert.equal(writes[0].p_job_key, writes[1].p_job_key);
  process.env.MANU_FOLLOWUP_3H_MODE = 'off';
  assert.equal((await handler(request(snapshot))).status, 503);
  assert.equal(writes.length, 2);
});

test('SendPulse reader is read-only, verifies scope and treats ambiguous human status as unknown', async () => {
  const botId = 'a'.repeat(24);
  const contactId = 'b'.repeat(24);
  const contact = { id: contactId, bot_id: botId, is_chat_opened: false,
    automation_paused_until: '2026-01-01T10:00:00Z', referral_source: 'AD' };
  const row = { bot_id: botId, contact_id: contactId, type: 'text' };
  const messages = [
    { ...row, id: 'inbound', direction: 1, created_at: '2026-12-10T09:00:00-03:00' },
    { ...row, id: 'reply', direction: 2, status: 3, created_at: '2026-12-10T12:05:00Z' },
    { ...row, id: 'note', direction: 2, type: 'operator_note', status: 3, created_at: '2026-12-10T12:06:00Z' }
  ];
  const fetchImpl = async (url, options) => {
    assert.equal(options.method ?? 'GET', 'GET');
    assert.equal(url.origin, 'https://api.sendpulse.com');
    assert.equal(options.redirect, 'error');
    return Response.json({ success: true, data: url.pathname.endsWith('/contacts/get') ? contact : messages });
  };
  const params = { botId, contactId, apiKey: 'sp_apikey_test', fetchImpl };
  const facts = await readManuSendPulseFacts(params);
  assert.equal(facts.humanState, 'unknown');
  assert.equal(facts.inboundAt, '2026-12-10T12:00:00.000Z');
  assert.equal(facts.studioReplyAt, '2026-12-10T12:05:00.000Z');
  assert.equal(facts.referralKind, 'meta_candidate');
  contact.operator = null;
  contact.operator_group = null;
  assert.equal((await readManuSendPulseFacts(params)).humanState, 'clear');
  contact.operator = { user_id: 'operator' };
  assert.equal((await readManuSendPulseFacts(params)).humanState, 'open');
  await assert.rejects(readManuSendPulseFacts({ ...params, botId: 'c'.repeat(24) }), /scope_unverified/);
});
