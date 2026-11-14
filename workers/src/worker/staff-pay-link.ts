/**
 * Staff-requested payment link — the `generar-liga` tag.
 *
 * Someone on the team books a cita in GHL by hand, then adds `generar-liga` to the contact.
 * The tag webhook lands here and the cita goes through the same paid-hold path the bot's
 * bookings use (`openBookingHold`): Stripe session on the tenant's account, hold row, the
 * reminder, `pago-pendiente`, confirmation on payment and release by the expiry cron.
 *
 * Order matters:
 *   1. Remove the tag FIRST. Opening the hold adds `pago-pendiente`, and GHL fires this webhook
 *      again with the full tag list; with the tag still on, that second call would run again.
 *      If the removal fails, nothing else runs.
 *   2. The cita = the contact's soonest upcoming, not-cancelled appointment on ANY calendar. A
 *      calendar mapped in `calendars` gives its service (and a per-service deposit); any other
 *      pays the tenant amount, named after the GHL calendar.
 *   3. A cita that already has a pending hold gets its existing link again, not a second one —
 *      unless that hold is under two minutes old: GHL fires this webhook several times per tag
 *      change, each with the tag still in its payload, and those copies stand down silently
 *      (as do the ones that meet the first run mid-request at Stripe: `hold_in_progress`).
 *   4. Message to the lead with `requestedByStaff` (the team's own pause does not hold it back),
 *      and ALWAYS a note on the contact with the link or the reason there is none — the team's
 *      copy when the channel refuses the send (e.g. WhatsApp's 24-hour window).
 *
 * `only_variants` does not apply: the team asked for this cita to be paid.
 */

import { frameTimeZone } from '../core/lead-timezone.js';
import type { Channel, TenantContext } from '../core/types.js';
import { getBookingHold, getContactSendTarget, getConversationPersona, logBotEvent } from '../db/queries.js';
import { GhlClient } from '../ghl/client.js';
import { GENERATE_PAY_LINK_TAG } from '../ghl/tags.js';
import { buildHoldLinkMessage } from '../payments/hold-messages.js';
import { paymentLinkFor } from '../payments/pay-link.js';
import { parseFrontDeskConfig, type FrontDeskConfig } from '../roles/front-desk/config.js';
import { checkoutMethodsFor, formatHoldAmount, openBookingHold, paymentMethodsLabel } from '../roles/front-desk/tools/booking-hold.js';
import { slotLabel } from '../roles/front-desk/tools/slot-label.js';
import { sendSystemMessage, type SystemSendResult } from './system-message.js';

export type StaffPayLinkOutcome =
  | 'sent'
  | 'resent'
  | 'not_delivered'
  | 'tag_removal_failed'
  | 'payments_off'
  | 'no_conversation'
  | 'no_appointment'
  | 'already_paid'
  | 'hold_closed'
  | 'hold_failed'
  | 'concurrent';

/** GHL fires the tag webhook several times per change; a pending hold younger than this is that same burst. */
export const SAME_REQUEST_WINDOW_MS = 2 * 60 * 1000;

const INACTIVE_STATUSES = new Set(['cancelled', 'noshow', 'showed', 'invalid']);

export interface UpcomingCita {
  id: string;
  startTime: string;
  serviceName: string;
}

/**
 * The contact's soonest upcoming, not-cancelled cita on ANY calendar, or null. The service name
 * (amount + the Stripe product line) is the one mapped to that calendar in `calendars`, else the
 * calendar's own name in GHL, else "Cita".
 */
export function pickUpcomingCita(
  appointments: Array<{ id: string; startTime?: string; status?: string; calendarId?: string; deleted?: boolean }>,
  calendars: Record<string, string>,
  calendarNames: ReadonlyMap<string, string>,
  now: number,
): UpcomingCita | null {
  const serviceByCalendar = new Map<string, string>();
  for (const [service, calendarId] of Object.entries(calendars)) {
    if (!serviceByCalendar.has(calendarId)) serviceByCalendar.set(calendarId, service);
  }
  const first = appointments
    .filter((a) => !a.deleted && a.startTime)
    .filter((a) => !INACTIVE_STATUSES.has((a.status ?? '').toLowerCase()))
    .filter((a) => Date.parse(a.startTime as string) > now)
    .sort((a, b) => Date.parse(a.startTime as string) - Date.parse(b.startTime as string))[0];
  if (!first) return null;
  const calendarId = first.calendarId ?? '';
  const serviceName = serviceByCalendar.get(calendarId) ?? calendarNames.get(calendarId)?.trim() ?? 'Cita';
  return { id: first.id, startTime: first.startTime as string, serviceName: serviceName || 'Cita' };
}

async function leadFrameTz(tenant: TenantContext, ghlConversationId: string): Promise<string> {
  const tenantTz = tenant.config.timezone;
  if (!tenant.config.leadTimezoneEnabled) return tenantTz;
  try {
    const persona = await getConversationPersona(ghlConversationId);
    return frameTimeZone({ leadTimezoneEnabled: true, timezone: tenantTz }, { leadTimezone: persona.leadTimezone ?? undefined });
  } catch (e) {
    console.error('[staff-pay-link] lead timezone read failed, using tenant clock:', e instanceof Error ? e.message : String(e));
    return tenantTz;
  }
}

const noteFor = {
  payments_off: 'No se generó la liga de pago: este negocio no tiene pagos configurados.',
  no_conversation: 'No se generó la liga de pago: este contacto no tiene conversación con el bot, así que no hay a dónde mandarla.',
  no_appointment: 'No se generó la liga de pago: no encontré una cita próxima de este contacto (sin cancelar) en ningún calendario.',
  already_paid: 'No se generó la liga de pago: la próxima cita de este contacto ya está pagada.',
  hold_closed: 'No se generó la liga de pago: la liga de esa cita ya se cerró (venció o se canceló). Agenda una cita nueva y vuelve a poner el tag.',
} as const;

const failureReason: Record<string, string> = {
  too_soon_to_pay: 'la cita es demasiado pronto para pagarla a tiempo',
  no_amount: 'no hay monto configurado para ese servicio',
  stripe_not_configured: 'Stripe no está configurado',
};

export async function handleStaffPayLink(
  tenant: TenantContext,
  ghlContactId: string,
  now = Date.now(),
): Promise<StaffPayLinkOutcome> {
  const ghl = new GhlClient(tenant.tenantId);
  const tag = 'staff-pay-link';

  try {
    await ghl.removeContactTags(ghlContactId, [GENERATE_PAY_LINK_TAG]);
  } catch (e) {
    console.error(`[${tag}] tag removal failed, not generating contact=${ghlContactId}:`, e instanceof Error ? e.message : String(e));
    return 'tag_removal_failed';
  }

  const note = async (body: string) =>
    ghl.addContactNote(ghlContactId, body).catch((e: unknown) =>
      console.error(`[${tag}] note failed:`, e instanceof Error ? e.message : String(e)),
    );
  // Success is already on record (`hold_created` from openBookingHold); these are the cases a
  // person should be able to find.
  const logProblem = (ghlConversationId: string, outcome: StaffPayLinkOutcome, extra: Record<string, unknown> = {}) =>
    logBotEvent(tenant.clientId, ghlConversationId, 'payment_error', { stage: 'staff_pay_link', outcome, contactId: ghlContactId, ...extra }).catch(
      (e: unknown) => console.error(`[${tag}] logBotEvent failed:`, e instanceof Error ? e.message : String(e)),
    );

  let config: FrontDeskConfig;
  try {
    config = parseFrontDeskConfig(tenant.config);
  } catch (e) {
    console.error(`[${tag}] config parse failed:`, e instanceof Error ? e.message : String(e));
    await note(noteFor.payments_off);
    return 'payments_off';
  }
  if (!config.bookingPayment) {
    await note(noteFor.payments_off);
    return 'payments_off';
  }

  const target = await getContactSendTarget(tenant.clientId, ghlContactId);
  if (!target || !target.channel) {
    await note(noteFor.no_conversation);
    await logProblem('', 'no_conversation');
    return 'no_conversation';
  }

  const appointments = await ghl.getContactAppointments(ghlContactId, config.timezone);
  const unmapped = appointments.some((a) => a.calendarId && !Object.values(config.calendars).includes(a.calendarId));
  const calendarNames = new Map(
    unmapped ? (await ghl.listCalendars(tenant.ghlLocationId).catch(() => [])).map((c) => [c.id, c.name] as const) : [],
  );
  const cita = pickUpcomingCita(appointments, config.calendars, calendarNames, now);
  if (!cita) {
    await note(noteFor.no_appointment);
    await logProblem(target.ghlConversationId, 'no_appointment');
    return 'no_appointment';
  }

  const frameTz = await leadFrameTz(tenant, target.ghlConversationId);
  const citaText = slotLabel(cita.startTime, frameTz, config.timezone);
  const send = (text: string): Promise<SystemSendResult> =>
    sendSystemMessage({
      tenant,
      ghlConversationId: target.ghlConversationId,
      ghlContactId,
      channel: target.channel as string,
      contactPhone: target.contactPhone,
      text,
      tag,
      requestedByStaff: true,
    });

  const existing = await getBookingHold(cita.id);
  if (existing) {
    if (existing.status === 'paid') {
      await note(noteFor.already_paid);
      return 'already_paid';
    }
    if (existing.status === 'pending' && existing.createdAt && now - Date.parse(existing.createdAt) < SAME_REQUEST_WINDOW_MS) {
      return 'concurrent';
    }
    if (existing.status !== 'pending') {
      await note(noteFor.hold_closed);
      await logProblem(target.ghlConversationId, 'hold_closed', { ghlAppointmentId: cita.id, holdStatus: existing.status });
      return 'hold_closed';
    }
    const url = paymentLinkFor(existing);
    const deadline = slotLabel(existing.dueAt, frameTz, config.timezone);
    const sent = await send(
      buildHoldLinkMessage({
        citaLabel: citaText,
        businessName: config.businessName,
        amountLabel: formatHoldAmount(existing.amountCents, existing.currency),
        methodsLabel: paymentMethodsLabel(checkoutMethodsFor(config.bookingPayment.paymentMethods, now, Date.parse(cita.startTime))),
        deadlineLabel: deadline,
        policyNote: config.bookingPayment.policyNote,
        paymentUrl: url,
      }),
    );
    await note(`Liga de pago (reenviada${sent === 'sent' ? '' : ' — NO le llegó al lead, mándasela tú'}) para la cita del ${citaText}. Vence el ${deadline}.\n${url}`);
    if (sent !== 'sent') await logProblem(target.ghlConversationId, 'not_delivered', { ghlAppointmentId: cita.id, delivery: sent });
    console.log(`[${tag}] link resent appt=${cita.id} delivery=${sent}`);
    return sent === 'sent' ? 'resent' : 'not_delivered';
  }

  const opened = await openBookingHold({
    tenant,
    turn: {
      ghlConversationId: target.ghlConversationId,
      ghlContactId,
      contactPhone: target.contactPhone ?? undefined,
      channel: target.channel as Channel,
    },
    config,
    ghl,
    ghlAppointmentId: cita.id,
    serviceName: cita.serviceName,
    startTime: cita.startTime,
    frameTz,
    now,
  });
  if ('error' in opened) {
    // A second delivery of the same webhook: the first run stored the hold and sends the link.
    if (opened.error === 'hold_exists' || opened.error === 'hold_in_progress') return 'concurrent';
    const why = failureReason[opened.error] ?? `error al crear la liga (${opened.error})`;
    await note(`No se generó la liga de pago para la cita del ${citaText}: ${why}.`);
    await logProblem(target.ghlConversationId, 'hold_failed', { ghlAppointmentId: cita.id, error: opened.error });
    return 'hold_failed';
  }

  const sent = await send(
    buildHoldLinkMessage({
      citaLabel: citaText,
      businessName: config.businessName,
      amountLabel: opened.amountLabel,
      methodsLabel: opened.methodsLabel,
      deadlineLabel: opened.dueLabel,
      policyNote: config.bookingPayment.policyNote,
      paymentUrl: opened.paymentUrl,
    }),
  );
  await note(
    `Liga de pago${sent === 'sent' ? ' enviada' : ' creada — NO le llegó al lead, mándasela tú'} para la cita del ${citaText} ` +
      `(${opened.amountLabel}, ${opened.methodsLabel}). ` +
      `Si no se paga antes del ${opened.dueLabel}, la cita se cancela sola.\n${opened.paymentUrl}`,
  );
  if (sent !== 'sent') await logProblem(target.ghlConversationId, 'not_delivered', { ghlAppointmentId: cita.id, delivery: sent });
  console.log(`[${tag}] link opened appt=${cita.id} delivery=${sent}`);
  return sent === 'sent' ? 'sent' : 'not_delivered';
}
