/**
 * flagAwaitingHuman — leave the lead's request ready for a person to pick up.
 *
 * For tenants that can't book through the bot (see promptOverrides.bookingEnabled):
 * the bot gathers the request, then marks it so the owner finds it in GHL.
 *
 * Two things happen, and the split matters:
 *  - A configurable TAG on the GHL contact (`tenant_config.awaiting_human_tag`) —
 *    the operational signal. It's a per-tenant string, not a shared constant, so a
 *    tenant can name its own smart list and this never collides with `bot-off`.
 *  - `standby` on the conversation — stops follow-ups, but deliberately does NOT
 *    mute the bot.
 *  - The `summary`, as a NOTE on the GHL contact — the person who picks the tag up
 *    reads what was asked without scrolling the thread. Best-effort, like the tag.
 *
 * That second point is the whole design. Using `handed_off` here (as this flow first
 * did) mutes the bot permanently AND is the one status `app_reactivate_conversation`
 * refuses to revive — so the bot would ask "¿mañana o tarde?" and then go deaf to the
 * answer. With `standby` the lead can keep asking about prices and still get answers,
 * while the person owns the scheduling. A human replying in GHL still pauses the bot
 * on its own (the 5-min sliding takeover), and `bot-off` is still there for silence.
 */

import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { logBotEvent, updateConversationStatus } from '../../../db/queries.js';
import { GhlClient } from '../../../ghl/client.js';
import { resolveAgentContext } from './agent-context.js';
import { buildWaitlistTask } from './waitlist-task.js';

export const flagAwaitingHumanTool = createTool({
  id: 'flagAwaitingHuman',
  description:
    'Marca la conversación como "esperando atención de una persona del equipo" y deja la solicitud lista. ' +
    'Úsala cuando el lead pidió una cita y ya capturaste su preferencia: no agendas tú, la agenda una persona. ' +
    'Llámala SOLO en el turno en que le dices al lead que vas a revisar y confirmarle — nunca en un turno donde le haces una pregunta.',
  inputSchema: z.object({
    summary: z
      .string()
      .optional()
      .describe(
        'Resumen corto de lo que pidió el lead (servicio + preferencia de horario). Queda como nota en el contacto de GHL: es lo que lee la persona que lo atiende.',
      ),
    waitlistDate: z
      .string()
      .optional()
      .describe(
        'SOLO para lista de espera: la fecha que pidió el lead, en formato YYYY-MM-DD (calcúlala a partir de la fecha de hoy del prompt). ' +
          'Si dijo solo una semana, el lunes de esa semana. Crea una tarea con fecha para que una persona le escriba cuando esa fecha abra.',
      ),
  }),
  outputSchema: z.object({ ok: z.boolean() }),
  execute: async ({ summary, waitlistDate }, ctx) => {
    const { tenant, turn, config } = resolveAgentContext(ctx);

    // Demo roleplay: no real request is awaiting a real person — don't stop the real
    // follow-ups or tag the real contact. Pretend success; the prompt also forbids it.
    if (turn.activeRole === 'demo') {
      console.log(`[flagAwaitingHuman] demo no-op conv=${turn.ghlConversationId}`);
      return { ok: true };
    }

    // Stops follow-ups without muting the bot, and — unlike standby — a lead reply does
    // NOT re-arm them (app_reactivate_conversation excludes this status). That's the point:
    // we owe THEM an answer, so nudging them would be backwards. Questions still get
    // answered normally; only the automated reminders stay off, until the person clears
    // the tag in GHL.
    await updateConversationStatus(turn.ghlConversationId, 'awaiting_human');

    const tag = tenant.awaitingHumanTag?.trim();
    if (tag) {
      try {
        await new GhlClient(tenant.tenantId).addContactTags(turn.ghlContactId, [tag]);
      } catch (e) {
        // Best-effort, like every other tag write: never fail the turn over the mirror.
        console.error('[flagAwaitingHuman] tag write failed:', e instanceof Error ? e.message : String(e));
      }
    }

    let noted = false;
    const note = summary?.trim();
    if (note) {
      try {
        await new GhlClient(tenant.tenantId).addContactNote(turn.ghlContactId, `Solicitud para el equipo (bot): ${note}`);
        noted = true;
      } catch (e) {
        console.error('[flagAwaitingHuman] note write failed:', e instanceof Error ? e.message : String(e));
      }
    }

    // Waitlist: the tag is the state, the task is the dated reminder — due the day the
    // requested date enters the booking window. Best-effort like the tag: the lead is
    // already noted (status + event), a failed task write is logged, not surfaced.
    let waitlist: { date: string; dueDay: string; taskId: string | null } | null = null;
    if (waitlistDate) {
      const task = buildWaitlistTask(waitlistDate, {
        horizonDays: config.bookingHorizonDays,
        nowMs: Date.now(),
        timeZone: config.timezone,
        summary,
        businessName: config.businessName,
      });
      if (task) {
        waitlist = { date: waitlistDate, dueDay: task.dueDay, taskId: null };
        try {
          waitlist.taskId = await new GhlClient(tenant.tenantId).createContactTask(turn.ghlContactId, task);
        } catch (e) {
          console.error('[flagAwaitingHuman] waitlist task failed:', e instanceof Error ? e.message : String(e));
        }
      } else {
        console.warn(`[flagAwaitingHuman] waitlistDate is not YYYY-MM-DD, no task: ${waitlistDate}`);
      }
    }

    await logBotEvent(tenant.clientId, turn.ghlConversationId, 'awaiting_human', {
      tag: tag ?? null,
      summary: summary?.slice(0, 300) ?? null,
      noted,
      service: config.businessName,
      ...(waitlist ? { waitlist } : {}),
    });

    return { ok: true };
  },
});
