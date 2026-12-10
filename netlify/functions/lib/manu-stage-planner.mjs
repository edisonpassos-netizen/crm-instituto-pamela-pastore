import { instant } from './manu-followup-policy.mjs';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const stages = Object.freeze(['3h', '6h', '24h', '48h', 'monthly']);
const hourByStage = Object.freeze({ '3h': 3, '6h': 6, '24h': 24, '48h': 48 });
const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/Sao_Paulo', weekday: 'short', hour: '2-digit', hourCycle: 'h23'
});
const block = reason => ({ eligible: false, reason });

function inHours(at) {
  const parts = Object.fromEntries(clock.formatToParts(at).map(x => [x.type, x.value]));
  return parts.weekday !== 'Sun' && Number(parts.hour) >= 9 && Number(parts.hour) < 19;
}

function nextOpening(at) {
  if (inHours(at)) return at;
  let t = Math.floor(at / HOUR) * HOUR + HOUR;
  while (!inHours(t)) t += HOUR;
  return t;
}

// Pure scheduling policy, to be called with current server-verified evidence only.
// It does not send, claim a job, or infer missing consent/attribution.
export function planManuLeadStage(stage, evidence, now) {
  if (!stages.includes(stage) || !Number.isFinite(now)) return block('invalid_stage');
  const e = evidence ?? {};
  const receivedAt = instant(e.inboundAt);
  const startedAt = instant(e.conversationStartedAt);
  const from = instant(e.rolloutStartedAt);
  const repliedAt = instant(e.studioReplyAt);
  if (!(from <= startedAt && startedAt <= receivedAt && receivedAt < repliedAt && repliedAt <= now) ||
      !e.inboundId || e.inboundId !== e.latestInboundId) return block('conversation_not_current');
  if (!['meta', 'google'].includes(e.adSource) || e.adVerified !== true) return block('ad_not_verified');
  if (e.studioReplyConfirmed !== true) return block('first_reply_not_confirmed');
  if (e.humanState !== 'clear' || e.bookingState !== 'no_booking' ||
      e.complaintState !== 'clear' || e.optOutState !== 'clear' ||
      e.overlapState !== 'clear' || e.conversationState !== 'stalled' ||
      e.permissionState !== 'allowed' || e.stageAlreadyHandled !== false) return block('unsafe_or_unknown');
  const needsTemplate = !['3h', '6h'].includes(stage);
  if (needsTemplate && (e.marketingOptIn !== true || e.approvedOfficialTemplate !== true ||
      e.authorizedCost !== true)) return block('marketing_not_cleared');
  if (stage === '6h' && (e.confirmed3hOnSameInbound !== true || e.commercialIntent !== true ||
      e.newUsefulContent !== true)) return block('6h_requirements');
  if (stage === '48h' && e.newUsefulContent !== true) return block('no_new_option');
  if (e.sameDayTouchCount !== 0 &&
      !(stage === '6h' && e.sameDayTouchCount === 1 && e.confirmed3hToday === true)) {
    return block('daily_cap');
  }
  let dueAt;
  if (stage === 'monthly') {
    const endedAt = instant(e.cadenceEndedAt);
    const sentAt = e.lastMonthlyAt == null ? endedAt : instant(e.lastMonthlyAt);
    if (!(receivedAt <= endedAt && endedAt <= sentAt && sentAt <= now) ||
        ![0, 1].includes(e.unansweredMonthlyCount) ||
        (e.unansweredMonthlyCount === 0 && e.lastMonthlyAt != null) ||
        (e.unansweredMonthlyCount === 1 && e.lastMonthlyAt == null) ||
        e.newUsefulContent !== true) return block('monthly_requirements');
    dueAt = sentAt + 30 * DAY;
  } else {
    dueAt = receivedAt + hourByStage[stage] * HOUR;
  }
  if (repliedAt > dueAt) return block('original_touch_missed');
  const scheduledAt = nextOpening(dueAt);
  if (!needsTemplate && scheduledAt >= receivedAt + DAY) return block('customer_window_closed');
  return {
    eligible: true, stage, scheduledAt: new Date(scheduledAt).toISOString(),
    requiresTemplate: needsTemplate, anchorInboundId: e.inboundId
  };
}

// Only confirmed status from the source agenda is accepted. D+3 is neutral;
// a rating or positive response is deliberately not an input.
export function planManuVisitStage(stage, evidence) {
  const e = evidence ?? {};
  const completed = instant(e.completedAt);
  if (!['satisfaction_d1', 'review_d3'].includes(stage)) return block('invalid_stage');
  if (!Number.isFinite(completed) || e.status !== 'attended' || e.sourceVerified !== true ||
      !e.appointmentId || !['pilates_1483', 'instituto_1465'].includes(e.unit) ||
      e.contactConsent !== true || e.humanState !== 'clear' || e.complaintState !== 'clear' ||
      e.optOutState !== 'clear' || e.overlapState !== 'clear' ||
      e.stageAlreadyHandled !== false || e.approvedOfficialTemplate !== true) return block('visit_not_cleared');
  const isReview = stage === 'review_d3';
  if (isReview && e.verifiedUnitReviewLink !== true) return block('unit_review_link_unverified');
  if (!isReview && e.isFirstCompletedVisit !== true) return block('first_visit_not_verified');
  // São Paulo has UTC-03 for this rollout. Format the local calendar date by named timezone.
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(completed);
  const value = key => Number(parts.find(p => p.type === key).value);
  const target = Date.UTC(value('year'), value('month') - 1, value('day') + (isReview ? 3 : 1), 12);
  return { eligible: true, stage, unit: e.unit, appointmentId: e.appointmentId,
    scheduledAt: new Date(nextOpening(target)).toISOString() };
}
