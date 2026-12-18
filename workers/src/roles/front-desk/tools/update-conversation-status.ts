/**
 * updateConversationStatus — mark the conversation as completed, opted_out,
 * standby, or handed_off. Atomically cancels any pending follow-ups.
 *
 * Front-desk only. Call this as the LAST action in a turn when the conversation
 * has reached a terminal or paused state — never in the middle of a flow.
 *
 * An optional `reason` records WHY. The RPC already logs `status_changed
 * {from,to}`, but a lead ruled out on purpose and a conversation that merely
 * ran its course both land in `standby` and look identical there — so a stated
 * reason is additionally logged as `lead_disqualified` (0042). It stays free
 * text: the reason worth catching is the one we didn't predict.
 *
 * `motivo` is the structured twin of `reason`, for the few reasons code acts on.
 * `fuera_de_zona` writes the `fuera-de-zona` tag — even when the status change is
 * refused (0044), since where the lead lives is true whatever the status.
 * `no_es_lead` writes `no-es-lead` and ALWAYS logs the `lead_disqualified` event (with a fallback
 * reason when the model gave none): that event is what keeps the conversation out of Meta CAPI.
 */

import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { logBotEvent, updateConversationStatus } from '../../../db/queries.js';
import { GhlClient } from '../../../ghl/client.js';
import { NO_PROMOS_TAG, NOT_A_LEAD_TAG, OUT_OF_AREA_TAG, STATUS_TAGS } from '../../../ghl/tags.js';
import { queueCapiStatusEvent } from '../../../meta/capi.js';
import { resolveAgentContext } from './agent-context.js';

/** Cap on the model-written reason: an event payload, not a place to narrate. */
const REASON_MAX_LENGTH = 200;

export const updateConversationStatusTool = createTool({
  id: 'updateConversationStatus',
  description:
    'Actualiza el estado de la conversación. Llámalo solo cuando la conversación llegue a un estado terminal o de pausa. ' +
    'completed = lead agendó o ya no necesita ayuda. ' +
    'opted_out = lead pidió no recibir más mensajes. ' +
    'standby = el bot terminó su flujo pero la conversación puede reactivarse. ' +
    'handed_off = traspasado a un agente humano.',
  inputSchema: z.object({
    status: z
      .enum(['completed', 'opted_out', 'standby', 'handed_off'])
      .describe('Estado destino de la conversación'),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(REASON_MAX_LENGTH)
      .optional()
      .describe(
        'Motivo breve, en tus palabras, de por qué descartas o pausas a este lead. ' +
          'Obligatorio cuando lo descalificas porque su negocio no encaja (ej. "no agenda citas"). ' +
          'Déjalo vacío cuando la conversación simplemente terminó su curso normal.',
      ),
    motivo: z
      .enum(['fuera_de_zona', 'no_es_lead'])
      .optional()
      .describe(
        'Motivo fijo, sólo cuando aplica: fuera_de_zona = el lead vive fuera de la zona que atiende el negocio ' +
          'y no piensa venir. no_es_lead = SÓLO cuando las instrucciones del negocio te piden usarlo, con el ' +
          'estado que ellas indican. Además del reason, no en lugar de él.',
      ),
  }),
  outputSchema: z.object({ ok: z.boolean() }),
  execute: async ({ status, reason, motivo }, ctx) => {
    const { tenant, turn } = resolveAgentContext(ctx);

    // Demo roleplay never mutates real state: a fake customer's "ya no me interesa"
    // must not opt the REAL lead out (or tag their real GHL contact). Pretend success
    // so the model closes the exchange naturally; the prompt also forbids the call.
    if (turn.activeRole === 'demo') {
      console.log(`[updateConversationStatus] demo no-op conv=${turn.ghlConversationId} status=${status}`);
      return { ok: true };
    }

    const applied = await updateConversationStatus(turn.ghlConversationId, status);

    if (motivo === 'fuera_de_zona') {
      try {
        await new GhlClient(tenant.tenantId).addContactTags(turn.ghlContactId, [OUT_OF_AREA_TAG]);
      } catch (e) {
        console.error('[updateConversationStatus] out-of-area tag failed:', e instanceof Error ? e.message : String(e));
      }
    }

    // Not a lead (the owner's personal contact, not a customer): tag + event are written whatever
    // the status did, and the event is unconditional — the Meta guard keys on it.
    if (motivo === 'no_es_lead') {
      try {
        await new GhlClient(tenant.tenantId).addContactTags(turn.ghlContactId, [NOT_A_LEAD_TAG]);
      } catch (e) {
        console.error('[updateConversationStatus] not-a-lead tag failed:', e instanceof Error ? e.message : String(e));
      }
      await logBotEvent(tenant.clientId, turn.ghlConversationId, 'lead_disqualified', {
        status,
        reason: reason ?? 'no es lead',
        motivo,
      });
    }

    // Refused (0044): the lead is `awaiting_human` and this is `standby`/`completed`.
    // Nothing changed, so nothing downstream should act as if it had — no tag on the
    // contact, no disqualification event. The RPC already logged `status_change_blocked`.
    // Still `ok: true`: the model must close its turn, not retry a call that can't win.
    if (!applied) {
      console.log(`[updateConversationStatus] refused conv=${turn.ghlConversationId} status=${status}`);
      return { ok: true };
    }

    // Meta CAPI (0048): `completed` is a conversion signal for tenants that opted the
    // kind in (defaults off). Applied-only — a refused change signals nothing. Never throws.
    await queueCapiStatusEvent(tenant, turn.ghlConversationId, status);

    // Why, not just what. Awaited (not fire-and-forget) for the same reason as every
    // other event write: the Worker can be killed the moment the response is sent.
    // logBotEvent swallows its own errors, so this can never fail the status change.
    // `completed` is the one status that is by definition NOT a disqualification (the lead
    // booked or was helped), and the model still narrates a reason there ("Cita agendada")
    // despite the argument's description — so it would pollute the 0042 audit
    // (`payload->>'reason' … group by`) with every booked lead. Dropped, not logged.
    if (reason && status !== 'completed' && motivo !== 'no_es_lead') {
      await logBotEvent(tenant.clientId, turn.ghlConversationId, 'lead_disqualified', {
        status,
        reason,
        ...(motivo ? { motivo } : {}),
      });
    }

    // Mirror the state onto the GHL contact as a tag (transparency / sync).
    // For handed_off this writes `bot-off`, which keeps the bot suppressed AND
    // is visible to the human in GHL. Best-effort — never fail the tool on it.
    // An opt-out also carries `no-promos` (0073): no more messages includes no offers, and
    // undoing the opt-out (removing `bot-opted-out`) deliberately leaves this one on.
    const tag = STATUS_TAGS[status as keyof typeof STATUS_TAGS];
    if (tag) {
      try {
        await new GhlClient(tenant.tenantId).addContactTags(
          turn.ghlContactId,
          status === 'opted_out' ? [tag, NO_PROMOS_TAG] : [tag],
        );
      } catch (e) {
        console.error('[updateConversationStatus] tag sync failed:', e instanceof Error ? e.message : String(e));
      }
    }
    return { ok: true };
  },
});
