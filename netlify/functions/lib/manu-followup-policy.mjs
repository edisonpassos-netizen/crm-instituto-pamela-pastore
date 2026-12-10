const hour = 60 * 60 * 1000;
const reviewToleranceMs = 60 * 1000;
const brasilia = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/Sao_Paulo',
  weekday: 'short',
  hourCycle: 'h23',
  hour: '2-digit'
});

export const followupStages = Object.freeze({
  '3h': { elapsedHours: 3, mode: 'record_only' },
  '6h': { elapsedHours: 6, mode: 'disabled', requires: ['3h_sent', 'commercial_intent', 'new_content'] },
  '24h': { elapsedHours: 24, mode: 'disabled', requires: ['marketing_opt_in', 'approved_template', 'authorized_cost'] },
  '48h': { elapsedHours: 48, mode: 'disabled', requires: ['marketing_opt_in', 'approved_template', 'authorized_cost', 'new_useful_option'] },
  monthly: { elapsedHours: 30 * 24, mode: 'disabled', requires: ['marketing_opt_in', 'new_content'], pauseAfterUnanswered: 2 }
});

export function instant(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return NaN;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 19) !== value.slice(0, 19)) return NaN;
  return parsed;
}

function inFollowupHours(time) {
  const parts = Object.fromEntries(brasilia.formatToParts(time).map(({ type, value }) => [type, value]));
  return parts.weekday !== 'Sun' && Number(parts.hour) >= 9 && Number(parts.hour) < 19;
}

function openingAtOrAfter(time) {
  if (inFollowupHours(time)) return time;
  let candidate = Math.floor(time / hour) * hour + hour;
  while (!inFollowupHours(candidate)) candidate += hour;
  return candidate;
}

export function evaluateFollowup(snapshot, now, cutoff) {
  const received = instant(snapshot.inboundAt);
  const started = instant(snapshot.conversationStartedAt);
  if (!(started >= cutoff && received >= started && now >= received)) return null;
  if (!['meta', 'google'].includes(snapshot.adSource) || snapshot.adVerified !== true) return null;

  const due = received + followupStages['3h'].elapsedHours * hour;
  const expires = received + 24 * hour;
  const reviewAt = openingAtOrAfter(due);
  const result = (status, reason, nextReviewAt = null) => ({
    status, reason, nextReviewAt, received, expires
  });
  if (now >= expires || reviewAt >= expires) return result('blocked', 'window_expired');
  if (snapshot.latestInboundId !== snapshot.inboundId) {
    return result('blocked', snapshot.latestInboundId ? 'customer_replied' : 'latest_inbound_unknown');
  }
  if (snapshot.permissionState === 'opted_out') return result('blocked', 'opted_out');
  if (snapshot.conversationState === 'refused') return result('blocked', 'refused');
  if (snapshot.replyStatus === 'pending') return result('blocked', 'first_reply_pending');
  if (now >= reviewAt && (!inFollowupHours(now) || now >= reviewAt + reviewToleranceMs)) {
    return result('blocked', 'review_missed');
  }
  const answered = instant(snapshot.studioReplyAt);
  if (!(answered >= received && answered <= Math.min(now, reviewAt)) || snapshot.replyStatus !== 'confirmed') {
    return result('blocked', 'studio_reply_unverified');
  }

  const checks = {
    humanState: ['clear', 'human_state'],
    bookingState: ['no_booking', 'booking'],
    complaintState: ['clear', 'complaint'],
    permissionState: ['allowed', 'permission'],
    conversationState: ['stalled', 'conversation'],
    previousFollowupState: ['none', 'previous_followup'],
    overlapState: ['clear', 'automation_overlap'],
    messageContextState: ['available', 'message_context']
  };
  for (const [field, [required, reason]] of Object.entries(checks)) {
    if (snapshot[field] !== required) return result('blocked', reason);
  }
  if (now < reviewAt) return result('waiting', 'review_required', reviewAt);
  return result('recorded', 'eligible_without_send');
}
