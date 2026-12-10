import { readManuSendPulseFacts } from './manu-sendpulse-facts.mjs';

const apiBase = 'https://api.sendpulse.com/whatsapp/';
const idPattern = /^[a-f0-9]{24}$/i;
const templateNamePattern = /^[a-z0-9_]+$/;
const dayMs = 24 * 60 * 60 * 1000;
const brasilia = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/Sao_Paulo',
  weekday: 'short',
  hour: '2-digit',
  hourCycle: 'h23'
});

function reject(reason) {
  const error = new Error(reason);
  error.code = 'MANU_SEND_BLOCKED';
  throw error;
}

function unknownDelivery(cause) {
  const error = new Error('SendPulse: resultado de envio indeterminado. Conferir antes de repetir.');
  error.code = 'DELIVERY_UNKNOWN';
  error.cause = cause;
  return error;
}

function checkSendHours(now) {
  const parts = brasilia.formatToParts(now);
  const weekday = parts.find(part => part.type === 'weekday').value;
  const hour = Number(parts.find(part => part.type === 'hour').value);
  if (weekday === 'Sun' || hour < 9 || hour >= 19) reject('SendPulse: fora do horário de follow-up.');
}

export async function sendManuFollowup(job, env = process.env, fetchImpl = fetch) {
  const payload = job?.payload || {};
  const apiKey = env.SENDPULSE_API_KEY || '';
  const botId = env.MANU_FOLLOWUP_4292_BOT_ID || '';
  if (env.MANU_SENDPULSE_OUTBOUND_ENABLED !== 'true' || !idPattern.test(botId) ||
      !/^sp_apikey_[A-Za-z0-9_-]+$/.test(apiKey)) {
    reject('SendPulse: envio oficial da Manu não configurado.');
  }
  if (!idPattern.test(payload.sendpulse_contact_id || '') || !idPattern.test(payload.latest_inbound_id || '') ||
      payload.complaint_state !== 'clear' || payload.opt_out_state !== 'clear' ||
      payload.automation_overlap !== 'clear') {
    reject('SendPulse: elegibilidade atual não comprovada.');
  }

  async function sendPulse(path, { params, body } = {}) {
    const endpoint = new URL(path, apiBase);
    if (params) endpoint.search = new URLSearchParams(params).toString();
    const response = await fetchImpl(endpoint, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(5000)
    });
    const result = await response.json();
    if (!response.ok || result?.success !== true) throw new Error(`SendPulse HTTP ${response.status}.`);
    return result.data;
  }

  const template = payload.sendpulse_template;
  if (template) {
    if (typeof template.name !== 'string' || !templateNamePattern.test(template.name) ||
        template.language?.code !== 'pt_BR' || !['UTILITY', 'MARKETING'].includes(payload.template_category)) {
      reject('SendPulse: modelo do 4292 não identificado.');
    }
    if (payload.template_category === 'MARKETING' && payload.marketing_opt_in !== true) {
      reject('SendPulse: autorização de marketing ausente.');
    }
    const approved = await sendPulse('templates', { params: { bot_id: botId, name: template.name, locale: 'pt_BR', status: 'APPROVED' } });
    if (!Array.isArray(approved) || !approved.some(item => item.bot_id === botId &&
        item.name === template.name && item.language === 'pt_BR' &&
        item.status === 'APPROVED' && item.category === payload.template_category)) {
      reject('SendPulse: modelo aprovado não encontrado no 4292.');
    }
  } else if (typeof payload.followup_text !== 'string' || !payload.followup_text.trim() ||
      Array.from(payload.followup_text).length > 1024) {
    reject('SendPulse: texto de follow-up inválido.');
  }

  const facts = await readManuSendPulseFacts({ contactId: payload.sendpulse_contact_id, botId, apiKey, fetchImpl });
  const now = Date.now();
  checkSendHours(now);
  if (facts.humanState !== 'clear' || facts.explicitOptOut || facts.inboundId !== payload.latest_inbound_id) {
    reject('SendPulse: houve resposta, descadastro ou atendimento humano ativo.');
  }
  if (!template && !(now < Date.parse(facts.inboundAt) + dayMs)) {
    reject('SendPulse: a janela de mensagem livre terminou.');
  }

  const request = { contact_id: payload.sendpulse_contact_id };
  if (template) request.template = template;
  else request.message = { type: 'text', text: { body: payload.followup_text } };

  let message;
  try {
    message = await sendPulse(template ? 'contacts/sendTemplate' : 'contacts/send', { body: request });
  } catch (cause) {
    throw unknownDelivery(cause);
  }
  if (message?.bot_id !== botId || message.contact_id !== request.contact_id ||
      typeof message.data?.message_id !== 'string' || !message.data.message_id.trim()) {
    throw unknownDelivery();
  }
  return message.data.message_id;
}
