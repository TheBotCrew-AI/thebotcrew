/**
 * GHL tag ↔ bot-state mapping.
 *
 * `bot-off` is the human's manual kill-switch: a human adds it to a contact in
 * GHL to take a conversation over permanently; removing it hands control back.
 * Absence of the tag means the bot is on (no `bot-on` tag needed).
 *
 * The bot also writes tags when IT changes a conversation's state, so the state
 * is visible and stays in sync inside GHL.
 */

import type { ConversationStatus } from '../core/types.js';

/** Manual handoff tag. Present on a contact ⇒ bot stays silent (handed_off). */
export const BOT_OFF_TAG = 'bot-off';

/**
 * Opt-out tag. Written by the bot when the classifier reads a "stop", and since
 * 0045 also READ: removing it clears `opted_out` and lets the bot speak again.
 *
 * One-directional on purpose — adding it opts nobody out. The lead and the
 * classifier own that decision; the operator only owns undoing a wrong one.
 */
export const OPTED_OUT_TAG = 'bot-opted-out';

/**
 * Marketing opt-out (0051). The contact asked to stop receiving the GHL campaigns
 * we send OUTSIDE the bot — a different consent from `bot-opted-out` above, which
 * is about the conversation and mutes the bot. This one mutes nothing here: GHL
 * owns the campaigns and the tag, we only record the date on the conversation
 * (`marketing_opted_out_at`) so there's a track record of when consent was
 * withdrawn. Never written by the bot, only read.
 */
export const MARKETING_OPT_OUT_TAG = 'marketing-opt-out';

/**
 * Tags the bot applies to the GHL contact when it sets a conversation status.
 * Additive — kept for transparency so a human can see, in GHL, what the bot did.
 */
export const STATUS_TAGS: Partial<Record<ConversationStatus, string>> = {
  handed_off: BOT_OFF_TAG,
  completed: 'bot-completed',
  opted_out: OPTED_OUT_TAG,
  standby: 'bot-standby',
};

/**
 * The lead lives outside the area the business serves in person. Written by
 * `updateConversationStatus` when the model passes `motivo: 'fuera_de_zona'` —
 * a fixed value, so the tag never depends on how the model words its free-text
 * `reason`. The tenant's prompt defines the area. Never removed by the bot.
 */
export const OUT_OF_AREA_TAG = 'fuera-de-zona';

/**
 * The contact is not a lead: they wrote to reach the owner personally (a date, her number), not to
 * buy a service. Written by `updateConversationStatus` with `motivo: 'no_es_lead'`, always next to
 * `bot-off` (status `handed_off`) — the bot goes quiet for good. Also the key the Meta CAPI guard
 * reads (`wasFlaggedNotALead`): such a conversation never produces a conversion signal.
 * Never removed by the bot; removing `bot-off` is how a person reverses a false positive.
 */
export const NOT_A_LEAD_TAG = 'no-es-lead';

/**
 * Written when the FINAL reactivation round exhausts unanswered (0049): the lead
 * received every tapered pursuit they will ever get, including the farewell.
 * NOT a STATUS_TAGS entry — the conversation status written is still `standby`;
 * this is orthogonal round-state, applied only by the follow-up runner. Smart
 * lists / manual campaigns can key on it (the archive of politely-dropped leads).
 */
export const REACTIVATION_EXHAUSTED_TAG = 'reactivacion-agotada';

/**
 * Demo-session funnel tags (0038). Written on the GHL contact at each stage so
 * the funnel is visible in GHL: smart lists, and workflows can key on them
 * (e.g. "demo-iniciada 24h ago AND NOT demo-completada" → template nudge).
 * `completed` = the lead used the full message budget (a hot lead);
 * `incomplete` = the session expired or was closed early (retargeting pool).
 */
export const DEMO_SESSION_TAGS = {
  started: 'demo-iniciada',
  completed: 'demo-completada',
  incomplete: 'demo-incompleta',
} as const;

/** Map a session end reason to the funnel tag it earns. `booked` and `exhausted` both
 *  mean the lead saw the demo through; expiry/early close are the retargeting pool. */
export function demoEndTag(reason: 'exhausted' | 'expired' | 'closed' | 'booked'): string {
  return reason === 'exhausted' || reason === 'booked'
    ? DEMO_SESSION_TAGS.completed
    : DEMO_SESSION_TAGS.incomplete;
}

/**
 * Written on the contact when an appointment is CANCELLED — by the bot's cancelAppointment
 * tool or by staff through the appointment workflow webhook — and removed again the moment
 * the contact books (either path). Deterministic, no config, no LLM: it exists so a
 * cancellation is visible in GHL (smart list → a reactivation campaign) without changing
 * what the bot does. Orthogonal to STATUS_TAGS: the conversation status the model writes
 * after a cancel (usually `standby`) still carries its own tag.
 */
export const CANCELLED_APPOINTMENT_TAG = 'cita-cancelada';

/**
 * Interest tags (0058, `prefix:value` since 0073): `interes:<slug>` per configured service
 * the lead asked about, chosen by the classifier and validated against `services[].name`.
 * The slug is `services[].tagSlug` when the tenant set one (it must match the tag the
 * client created in GHL — "Láser CO₂ Fraccionado" is `interes:laser-co2` there), else the
 * name slugged: lowercase, accents stripped, subscript digits normalized ("CO₂" → "co2"),
 * anything else collapsed to a single dash. GHL lowercases tag names itself, so every tag
 * written here is already lowercase and reads back byte-identical.
 */
export const INTEREST_TAG_PREFIX = 'interes:';

const SUBSCRIPT_DIGITS: Record<string, string> = {
  '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4', '₅': '5', '₆': '6', '₇': '7', '₈': '8', '₉': '9',
};

/** A GHL-safe slug: what every `prefix:value` tag carries after the colon. */
export function tagSlug(value: string): string {
  return value
    .replace(/[₀-₉]/g, (d) => SUBSCRIPT_DIGITS[d] ?? d)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function interestTag(serviceName: string, slugOverride?: string): string {
  return `${INTEREST_TAG_PREFIX}${slugOverride?.trim() ? tagSlug(slugOverride) : tagSlug(serviceName)}`;
}

/**
 * Segment tags (0073): the zones the lead named and the objection they gave, from the
 * tenant's catalogs. Written by the classifier path only; `objecion:` is removed by the
 * client's GHL workflow when the lead books, `zona:` is never removed.
 */
export const ZONE_TAG_PREFIX = 'zona:';
export const OBJECTION_TAG_PREFIX = 'objecion:';

/**
 * `no-promos` (0073): the lead does not want promotions. Written alongside
 * `bot-opted-out` on every opt-out and on its own by the flagNoPromos tool (the lead
 * keeps talking, just no offers). Read back by the tag webhook into
 * `conversations.no_promos`, which the follow-up runner honours. Removing
 * `bot-opted-out` (the opt-out undo) leaves this one in place: that is a person's call.
 */
export const NO_PROMOS_TAG = 'no-promos';

/**
 * The funnel tags the client's own GHL workflows write and the bot only READS (0073):
 * `paciente:<servicio>` (already a patient of it), `cotizo:<servicio>` (was quoted),
 * `valorado` (had the valoración), `noshow:<…>`. Nothing in the Worker writes these —
 * see core/lead-memory.ts for how they reach the agent.
 */
export const PATIENT_TAG_PREFIX = 'paciente:';
export const QUOTED_TAG_PREFIX = 'cotizo:';
export const NOSHOW_TAG_PREFIX = 'noshow:';
export const EVALUATED_TAG = 'valorado';

/**
 * Paid confirmation (0062) — the hold's state, mirrored on the GHL contact so the
 * client's inbox and smart lists see it without opening our DB. Platform constants,
 * no config, no LLM, never written in demo. `pago-pendiente` is added at booking
 * and removed on every exit (paid, expired, cancelled); `pago-revisar` marks the
 * two cases a person must resolve (a payment that landed after the slot was
 * released, or a paid cita the lead then cancelled — refund or rebook).
 */
export const PAYMENT_PENDING_TAG = 'pago-pendiente';
export const PAID_APPOINTMENT_TAG = 'cita-pagada';
export const HOLD_EXPIRED_TAG = 'apartado-vencido';
export const PAYMENT_REVIEW_TAG = 'pago-revisar';

/**
 * Staff → "send this lead the payment link for their cita". The team adds it to a contact in
 * GHL; the tag webhook opens a hold for the contact's next cita, sends the link, leaves a note
 * and removes the tag (`worker/staff-pay-link.ts`). Never written by the bot.
 */
export const GENERATE_PAY_LINK_TAG = 'generar-liga';
