const baseUrl = 'https://api.sendpulse.com/whatsapp/';
const messageTypes = new Set([
  'text', 'template', 'image', 'video', 'document', 'audio', 'voice',
  'sticker', 'userInput', 'button', 'interactive', 'location', 'contacts',
  'order', 'unknown', 'unsupported', 'ephemeral'
]);
const sentStatuses = new Set([2, 3, 4, 9]);

function timestamp(value) {
  if (typeof value !== 'string' || !/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function humanState(contact, observedAt) {
  const pausedUntil = timestamp(contact.automation_paused_until);
  if (contact.is_chat_opened === true || contact.operator?.user_id ||
      contact.operator_group?.id || (pausedUntil && pausedUntil > observedAt)) return 'open';
  if (contact.is_chat_opened === false && contact.operator === null && contact.operator_group === null &&
      (contact.automation_paused_until === null || (pausedUntil && pausedUntil <= observedAt))) return 'clear';
  return 'unknown';
}

export async function readManuSendPulseFacts({ contactId, botId, apiKey, fetchImpl = fetch }) {
  if (typeof apiKey !== 'string' || !apiKey.startsWith('sp_apikey_') ||
      typeof contactId !== 'string' || !/^[a-f0-9]{24}$/i.test(contactId) ||
      typeof botId !== 'string' || !/^[a-f0-9]{24}$/i.test(botId)) {
    throw new Error('sendpulse_read_configuration_missing');
  }

  async function get(path, params) {
    const url = new URL(path, baseUrl);
    url.search = new URLSearchParams(params);
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) throw new Error('sendpulse_read_failed');
    const payload = await response.json();
    if (payload?.success !== true) throw new Error('sendpulse_read_failed');
    return payload.data;
  }

  const [contact, messages] = await Promise.all([
    get('contacts/get', { id: contactId }),
    get('chats/messages', { contact_id: contactId, order: 'desc', size: '30' })
  ]);
  if (contact?.bot_id !== botId || contact.id !== contactId || !Array.isArray(messages) ||
      messages.some(message => message?.bot_id !== botId || message.contact_id !== contactId)) {
    throw new Error('sendpulse_scope_unverified');
  }

  const observedAt = new Date().toISOString();
  const history = messages.filter(message => messageTypes.has(message.type));
  if (history.some(message => !timestamp(message.created_at))) throw new Error('sendpulse_history_unverified');
  history.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const inbound = history.find(message => message.direction === 1);
  const inboundAt = timestamp(inbound?.created_at);
  if (inbound && typeof inbound.id !== 'string') throw new Error('sendpulse_history_unverified');
  const reply = inboundAt && history.find(message =>
    message.direction === 2 && sentStatuses.has(message.status) && timestamp(message.created_at) > inboundAt);

  return {
    observedAt,
    inboundId: inbound?.id ?? null,
    inboundAt,
    studioReplyAt: timestamp(reply?.created_at),
    replyStatus: reply ? 'confirmed' : 'unknown',
    humanState: humanState(contact, observedAt),
    explicitOptOut: Boolean(contact.is_banned === true || timestamp(contact.unsubscribed_at)),
    referralKind: contact.referral_source === 'AD' ? 'meta_candidate' : 'unknown'
  };
}
