/**
 * bookAppointment — create the appointment in GHL, then record it in our DB.
 * The agent must only confirm a booking AFTER this tool succeeds.
 */

import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { GhlClient } from '../../../ghl/client.js';
import { syncContactTimezone } from '../../../ghl/contact-timezone.js';
import { splitContactName } from '../../../core/contact-name.js';
import { CANCELLED_APPOINTMENT_TAG } from '../../../ghl/tags.js';
import { getActiveDemoSession, logAppointment, logBotEvent, logEvent, resetReactivationRound, setSimulatedBooking, wasPrimeTimeReleased } from '../../../db/queries.js';
import { queueCapiEvent } from '../../../meta/capi.js';
import { resolveAgentContext } from './agent-context.js';
import { buildAppointmentTitle } from './appointment-title.js';
import { earliestPayableStartMs, openBookingHold, payableNoticeLabel, type HoldOpened } from './booking-hold.js';
import { bookingQueryWindow, resolveBookableSlot } from './booking-time.js';
import { earliestBookableMs, latestBookableMs } from './booking-window.js';
import { isPrimeSlot, isRestrictedService } from './prime-time.js';
import { simSlotLabel, simulatedSlots } from './demo-sim.js';
import { slotLabel } from './slot-label.js';
import { normalizeLeadPhone, phoneRefusalNote } from '../../../core/phone.js';

export const bookAppointmentTool = createTool({
  id: 'bookAppointment',
  description:
    'Crea una cita real en el calendario para un servicio y horario. Úsala solo tras confirmar ' +
    'la disponibilidad con getAvailability. No confirmes la cita al cliente hasta que esta herramienta tenga éxito.',
  inputSchema: z.object({
    serviceName: z.string().describe('Nombre exacto del servicio'),
    startTime: z.string().describe('Fecha/hora de inicio en ISO 8601'),
    whatsappPhone: z
      .string()
      .optional()
      .describe(
        'Número de WhatsApp que el lead te DIO o CONFIRMÓ explícitamente en la conversación para ' +
          'recibir confirmación y recordatorios, tal como lo escribió (10 dígitos bastan: se asume México; ' +
          'si dijo que es de otro país, con su código, ej. +16195550100). Inclúyelo SOLO si el lead te lo ' +
          'dio/confirmó ahora; NUNCA lo extraigas del texto de un formulario ni lo inventes. Omítelo si el ' +
          'contacto ya tiene el número correcto.',
      ),
    contactName: z
      .string()
      .optional()
      .describe(
        'Nombre de la persona a cuyo nombre va la cita, tal como lo dijo el lead en la conversación ' +
          '(nombre y, si lo dio, apellido; ej. "Karla Mendoza"). Se guarda en el CRM al agendar, porque el ' +
          'nombre registrado suele ser el de su red social o su negocio. Si el lead no ha dicho su nombre, ' +
          'pregúntaselo antes de agendar; no lo inventes ni uses el que está registrado.',
      ),
    treatment: z
      .string()
      .optional()
      .describe(
        'Tratamiento o zona de interés tal como se habló en la conversación (ej. "Bótox frente y ' +
          'entrecejo", "Láser CO₂"). Se usa solo para el título del evento que ve el equipo en el ' +
          'calendario. Omítelo si no se habló de un tratamiento concreto.',
      ),
  }),
  outputSchema: z.object({
    booked: z.boolean(),
    ghlAppointmentId: z.string().optional(),
    /** Paid confirmation (0062): the SHORT payment link (0063) the lead must pay, and by when. */
    paymentUrl: z.string().optional(),
    paymentAmount: z.string().optional(),
    paymentDueLabel: z.string().optional(),
    message: z.string(),
  }),
  execute: async ({ serviceName, startTime, whatsappPhone, contactName, treatment }, ctx) => {
    const { config, tenant, turn, frameTz } = resolveAgentContext(ctx);

    // Demo mode: SIMULATED booking — same anti-hallucination guard as the real path
    // (only the exact slot string the sim returned can be "booked"), but no GHL call,
    // no appointments row, no reminder-number write. Stored on the session so
    // lookup/reschedule/cancel see it within the demo.
    if (turn.activeRole === 'demo') {
      const session = await getActiveDemoSession(turn.ghlConversationId).catch(() => null);
      const slots = simulatedSlots(turn.ghlConversationId, config.timezone, Date.now(), session?.simulatedBooking?.startTime);
      const resolved = resolveBookableSlot(slots, startTime, config.timezone);
      if (!resolved) {
        return {
          booked: false,
          message:
            'Ese horario no está disponible. Consulta de nuevo los horarios con getAvailability y ' +
            'ofrécele al lead ÚNICAMENTE uno de los slots que devuelva.',
        };
      }
      const label = simSlotLabel(resolved, config.timezone);
      if (session) {
        try {
          await setSimulatedBooking(session.id, { startTime: resolved, serviceName, label });
        } catch (e) {
          console.error('[bookAppointment] demo setSimulatedBooking failed (non-blocking):', e instanceof Error ? e.message : String(e));
        }
      }
      return { booked: true, message: `Cita confirmada: ${label}. Confírmala al lead con ese texto exacto.` };
    }

    const calendarId = config.calendars[serviceName];
    if (!calendarId) {
      return { booked: false, message: `No tengo un calendario para "${serviceName}".` };
    }

    const ghl = new GhlClient(tenant.tenantId);

    // The reminder number, saved ONLY as part of booking (never earlier) and ONLY when the
    // contact has NO phone yet (the FB/IG case). We NEVER overwrite an existing phone: changing
    // a WhatsApp contact's number breaks the 24h messaging window — GHL/Meta treat it as a new
    // number with no lead interaction, so the bot can no longer reply (templates only).
    // A bare 10-digit number is read as Mexican when its LADA is one (`core/phone.ts`); a number
    // that can't be read that way REFUSES the booking so the bot asks the lead which country it
    // is from — guessing would send the confirmation and reminders to a stranger. A GHL failure
    // while saving is logged and does NOT block the booking.
    if (whatsappPhone) {
      let current: string | null | undefined;
      let lookupFailed = false;
      try {
        current = await ghl.getContactPhone(turn.ghlContactId);
      } catch (err) {
        lookupFailed = true;
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[bookAppointment] phone lookup failed (non-blocking):', msg);
        await logBotEvent(tenant.clientId, turn.ghlConversationId, 'db_error', {
          stage: 'update_contact_phone',
          error: msg,
        });
      }
      if (!current && !lookupFailed) {
        const phone = normalizeLeadPhone(whatsappPhone);
        if (!phone.ok) {
          await logBotEvent(tenant.clientId, turn.ghlConversationId, 'booking_failed', {
            serviceName,
            calendarId,
            startTime,
            reason: 'phone_unclear',
            phoneReason: phone.reason,
          });
          return { booked: false, message: phoneRefusalNote(phone.reason) };
        }
        try {
          await ghl.updateContactPhone(turn.ghlContactId, phone.e164);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error('[bookAppointment] phone save failed (non-blocking):', msg);
          await logBotEvent(tenant.clientId, turn.ghlConversationId, 'db_error', {
            stage: 'update_contact_phone',
            error: msg,
          });
        }
      }
      // else: already has a number — leave it untouched (see comment above).
    }

    // Validate + normalize the requested time against REAL availability BEFORE anything else.
    // The model builds `startTime` and is not reliable at preserving the timezone offset (it
    // dropped the `-07:00`, which GHL read as UTC → booked 7h off: 5:15 p.m. became 10:15 a.m.).
    // So we never trust the raw string as an instant: we re-query availability and book the
    // exact, offset-correct slot string GHL returned that matches the wall-clock the lead picked.
    const now = Date.now();
    const { fromMs, toMs } = bookingQueryWindow(startTime, now);
    let canonicalStart: string;
    try {
      const slots = await ghl.getAvailability(
        calendarId,
        new Date(fromMs).toISOString(),
        new Date(toMs).toISOString(),
      );
      // Wall-clock matching happens in frameTz: the lead picked the hour off a label
      // rendered in THAT clock, so a dropped offset must be read back in the same one.
      const resolved = resolveBookableSlot(slots, startTime, frameTz);
      if (!resolved) {
        await logBotEvent(tenant.clientId, turn.ghlConversationId, 'booking_failed', {
          serviceName,
          calendarId,
          startTime,
          reason: 'slot_unavailable',
        });
        return {
          booked: false,
          message:
            'Ese horario ya no está disponible. Consulta de nuevo los horarios con getAvailability y ' +
            'ofrécele al lead ÚNICAMENTE uno de los slots que devuelva.',
        };
      }
      canonicalStart = resolved;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[bookAppointment] availability check failed:', msg);
      await logBotEvent(tenant.clientId, turn.ghlConversationId, 'booking_failed', {
        serviceName,
        calendarId,
        startTime,
        stage: 'validate_availability',
        error: msg,
      });
      return {
        booked: false,
        message: 'No pude verificar la disponibilidad en este momento. Intenta de nuevo en un momento.',
      };
    }

    // Prime time (0066): a restricted service may take a prime slot only after getAvailability
    // released them on the lead's refusal (the `prime_time_released` event). Mirrors the hold
    // in getAvailability, so a model that re-typed a hidden slot can't book it.
    if (config.primeTime && isRestrictedService(config.primeTime, serviceName) && isPrimeSlot(canonicalStart, config.primeTime, config.timezone)) {
      const released = await wasPrimeTimeReleased(turn.ghlConversationId);
      if (!released) {
        await logBotEvent(tenant.clientId, turn.ghlConversationId, 'booking_failed', {
          serviceName,
          calendarId,
          startTime: canonicalStart,
          reason: 'prime_time',
        });
        return {
          booked: false,
          message:
            'Ese horario está dentro del horario preferente y para este servicio se ofrecen primero los de fuera. ' +
            'Consulta getAvailability (sin includePrimeTime) y ofrécele al lead ÚNICAMENTE los horarios que devuelva; ' +
            'solo si dice que ninguno le funciona, vuelve a consultar con includePrimeTime: true y entonces sí agenda.',
        };
      }
    }

    // Minimum notice (business rule, per-tenant): never book before local midnight of
    // today + N, even if GHL has the slot free and the lead insists. Mirrors getAvailability.
    const minMs = earliestBookableMs(now, config.bookingMinNoticeDays, config.timezone);
    if (minMs != null && Date.parse(canonicalStart) < minMs) {
      await logBotEvent(tenant.clientId, turn.ghlConversationId, 'booking_failed', {
        serviceName,
        calendarId,
        startTime: canonicalStart,
        reason: 'too_soon',
        minNoticeDays: config.bookingMinNoticeDays,
      });
      return {
        booked: false,
        message:
          `Ese horario queda antes del aviso mínimo (${config.bookingMinNoticeDays} día(s) de anticipación), así que para hoy ya no hay espacio. ` +
          'Díselo al lead con calidez y en positivo, consulta getAvailability y ofrécele un horario a partir del primer día disponible.',
      };
    }

    // Paid confirmation (0063): a cita the lead can't pay for in time is refused HERE, before
    // the GHL booking — the alternative (book, fail to open the hold, undo) leaves a cancelled
    // event in the calendar and a "no pude" in the chat. Mirrors the floor in getAvailability.
    if (config.bookingPayment && Date.parse(canonicalStart) < earliestPayableStartMs(now, config.bookingPayment)) {
      const notice = payableNoticeLabel(config.bookingPayment);
      await logBotEvent(tenant.clientId, turn.ghlConversationId, 'booking_failed', {
        serviceName,
        calendarId,
        startTime: canonicalStart,
        reason: 'too_soon_to_pay',
        deadlineMarginHours: config.bookingPayment.deadlineMarginHours,
      });
      return {
        booked: false,
        message:
          `Ese horario ya está demasiado cerca para alcanzar a pagar el apartado (se necesitan al menos ${notice} de anticipación). ` +
          'Díselo al lead con calidez y en positivo, consulta getAvailability y ofrécele el siguiente horario que sí alcance.',
      };
    }

    // Deterministic booking horizon (business rule, per-tenant): never book past the end of the local day today + horizon,
    // even if GHL still offers the slot. Mirrors the clamp in getAvailability.
    const horizon = config.bookingHorizonDays ?? null;
    const horizonEndMs = latestBookableMs(now, horizon, config.timezone);
    if (horizon != null && horizonEndMs != null && Date.parse(canonicalStart) >= horizonEndMs) {
      await logBotEvent(tenant.clientId, turn.ghlConversationId, 'booking_failed', {
        serviceName,
        calendarId,
        startTime: canonicalStart,
        reason: 'out_of_horizon',
        horizonDays: horizon,
      });
      return {
        booked: false,
        message:
          `Ese horario queda fuera de la ventana de agendado (${horizon} días). ` +
          'Ofrécele al lead un horario más cercano.',
      };
    }

    // The name the lead gave, written BEFORE the booking POST for the same reason as the
    // timezone below: GHL's confirmation greets `{{contact.first_name}}` at that instant,
    // and the stored name is usually the lead's social handle. A failure is logged and
    // the booking proceeds — a confirmation to "fitgirl_88" beats no confirmation.
    const split = splitContactName(contactName);
    if (split) {
      try {
        await ghl.updateContactName(turn.ghlContactId, split);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[bookAppointment] contact name save failed (non-blocking):', msg);
        await logBotEvent(tenant.clientId, turn.ghlConversationId, 'db_error', {
          stage: 'update_contact_name',
          error: msg,
        });
      }
    }

    // GHL fires the tenant's confirmation workflow on this POST (`toNotify`), and renders
    // its `{{appointment.start_time}}` in the contact's Timezone field — so the field must
    // be right BEFORE the call. Re-done here (not only when the zone was learned) so a
    // failed earlier sync, or a zone learned before this shipped, can't cost the one
    // message the lead reads twice.
    if (config.leadTimezoneEnabled && turn.leadTimezone) {
      await syncContactTimezone(ghl, turn.ghlContactId, turn.leadTimezone, 'bookAppointment');
    }

    // Calendar event title for staff: "Nombre — Tratamiento — Jornada". The campaign
    // label is deterministic (the pinned variant's calendarLabel, config-owned); the
    // name/treatment are display-only strings. Falls back to the bare service name.
    const title = buildAppointmentTitle({
      contactName: contactName ?? turn.contactName,
      treatment,
      serviceName,
      campaignLabel: turn.promptVariant ? config.promptVariants?.[turn.promptVariant]?.calendarLabel : undefined,
    });

    let ghlAppointmentId: string | undefined;
    try {
      ({ ghlAppointmentId } = await ghl.bookAppointment({
        calendarId,
        locationId: tenant.ghlLocationId,
        contactId: turn.ghlContactId,
        startTime: canonicalStart,
        title,
        // "No confirmada" for a tenant whose GHL workflow asks the lead to confirm (0061),
        // or whose citas confirm by PAYMENT (0062): the Stripe webhook flips it.
        appointmentStatus: config.bookUnconfirmed || config.bookingPayment ? 'new' : 'confirmed',
      }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[bookAppointment] GHL call failed:', msg);
      // Persist the GHL rejection (status + body live in msg) so a failed booking is
      // diagnosable from bot_events instead of only ephemeral Cloudflare logs.
      await logBotEvent(tenant.clientId, turn.ghlConversationId, 'booking_failed', {
        serviceName,
        calendarId,
        startTime: canonicalStart,
        error: msg,
      });
      return { booked: false, message: 'No se pudo confirmar la cita en este momento. Intenta de nuevo o contacta al equipo.' };
    }

    // Paid confirmation (0062): the cita holds the slot only with a payment link attached.
    // No link → no hold: undo the booking rather than leave a free cita in the calendar.
    let hold: HoldOpened | undefined;
    if (config.bookingPayment) {
      const opened = await openBookingHold({
        tenant, turn, config, ghl, ghlAppointmentId: ghlAppointmentId ?? '', serviceName, startTime: canonicalStart, frameTz,
      });
      if ('error' in opened) {
        if (ghlAppointmentId) {
          await ghl.cancelAppointment(ghlAppointmentId).catch((e: unknown) =>
            console.error('[bookAppointment] undo after hold failure failed:', e instanceof Error ? e.message : String(e)),
          );
        }
        await logBotEvent(tenant.clientId, turn.ghlConversationId, 'booking_failed', {
          serviceName,
          calendarId,
          startTime: canonicalStart,
          reason: 'payment_link_failed',
          error: opened.error,
          ghlAppointmentId,
        });
        return {
          booked: false,
          message:
            'No pude generar la liga de pago, así que la cita NO quedó apartada. Intenta agendar de nuevo en un momento; ' +
            'si vuelve a fallar, dile al lead que una persona del equipo le manda la liga y llama flagAwaitingHuman.',
        };
      }
      hold = opened;
    }

    // Record to our stats/proof layer — fire-and-forget, don't fail the tool on log errors.
    logAppointment({
      p_client_id: tenant.clientId,
      p_ghl_contact_id: turn.ghlContactId,
      p_action: 'booked',
      p_appointment_datetime: canonicalStart,
      p_service_type: serviceName,
      p_source: 'front-desk',
      p_ghl_appointment_id: ghlAppointmentId ?? null,
    }).catch((e: unknown) => console.error('[bookAppointment] logAppointment failed:', e));
    logEvent({
      p_client_id: tenant.clientId,
      p_ghl_conversation_id: turn.ghlConversationId,
      p_event_type: 'lead_qualified',
      p_metadata: { service: serviceName, startTime: canonicalStart },
    }).catch((e: unknown) => console.error('[bookAppointment] logEvent failed:', e));
    // A real conversion wipes the ghost history (0049): while the appointment is
    // upcoming the gate keeps nudges off, and once it has passed a future silence
    // starts pursuit at round 0. A reschedule is NOT a new conversion and never resets.
    resetReactivationRound(turn.ghlConversationId).catch((e: unknown) =>
      console.error('[bookAppointment] round reset failed (non-blocking):', e instanceof Error ? e.message : String(e)),
    );
    // A new booking closes the cancellation: the contact leaves the `cita-cancelada` smart
    // list. Idempotent (removing an absent tag is a no-op in GHL) and non-blocking.
    ghl.removeContactTags(turn.ghlContactId, [CANCELLED_APPOINTMENT_TAG]).catch((e: unknown) =>
      console.error('[bookAppointment] tag removal failed (non-blocking):', e instanceof Error ? e.message : String(e)),
    );
    // Meta CAPI (0048): a real booking is the strongest lead-quality signal. Only the
    // real path reaches here (the demo short-circuit returned above) and the helper
    // no-ops for tenants without meta_capi or leads without a CTWA click id.
    void queueCapiEvent({
      tenant,
      ghlConversationId: turn.ghlConversationId,
      kind: 'appointment_booked',
      phone: turn.contactPhone ?? null,
    });

    // A label, not the ISO string: the model would otherwise re-render (and, for a lead
    // in another zone, re-convert) the instant itself — the one thing it must never do.
    const label = slotLabel(canonicalStart, frameTz, config.timezone);
    if (hold) {
      // The link is the LAST thing in the note, alone on its own line: on 2026-09-22 the
      // model pasted the link and then the instruction that followed it, word for word.
      return {
        booked: true,
        ghlAppointmentId,
        paymentUrl: hold.paymentUrl,
        paymentAmount: hold.amountLabel,
        paymentDueLabel: hold.dueLabel,
        paymentMethods: hold.methodsLabel,
        message:
          `Cita APARTADA (todavía NO confirmada): ${serviceName} el ${label}. Se confirma cuando el lead pague ${hold.amountLabel} ` +
          `antes del ${hold.dueLabel}. Tu mensaje lleva el día y la hora, el monto, el plazo y la liga de pago; di que el lugar queda apartado, ` +
          (hold.methodsLabel !== 'tarjeta' ? `y junto al plazo, en media línea, que la liga acepta ${hold.methodsLabel}. ` : '') +
          'no que la cita está confirmada. La liga va sola al final de tu mensaje, en su propio renglón, sin cambiarle ni agregarle nada. ' +
          `La liga de pago es la que sigue y nada más:\n${hold.paymentUrl}`,
      };
    }
    return {
      booked: true,
      ghlAppointmentId,
      message: `Cita agendada: ${serviceName} el ${label}. Confírmasela al lead usando EXACTAMENTE ese texto.`,
    };
  },
});
