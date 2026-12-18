import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { TenantContext, TurnContext } from '../../../core/types.js';

const ghl = { addContactTags: vi.fn() };
vi.mock('../../../ghl/client.js', () => ({ GhlClient: vi.fn(() => ghl) }));
vi.mock('../../../db/queries.js');
vi.mock('../../../meta/capi.js');

import * as q from '../../../db/queries.js';
import { queueCapiStatusEvent } from '../../../meta/capi.js';
import { updateConversationStatusTool } from './update-conversation-status.js';

const tenant = { tenantId: 't1', clientId: 'client1', ghlLocationId: 'loc1', config: { businessName: 'X', timezone: 'America/Mexico_City' } } as unknown as TenantContext;
const turn = { ghlContactId: 'c1', ghlConversationId: 'conv1' } as TurnContext;
const ctx = { requestContext: { get: (k: string) => (k === 'tenant' ? tenant : k === 'turn' ? turn : undefined) } };
const run = (status: string, reason?: string, motivo?: string) =>
  (
    updateConversationStatusTool.execute as (
      i: { status: string; reason?: string; motivo?: string },
      c: typeof ctx,
    ) => Promise<{ ok: boolean }>
  )({ status, reason, motivo }, ctx);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(q.updateConversationStatus).mockResolvedValue(true);
  ghl.addContactTags.mockResolvedValue(undefined);
});

describe('updateConversationStatus tool', () => {
  it('updates status and mirrors the matching tag onto the contact', async () => {
    const res = await run('completed');
    expect(q.updateConversationStatus).toHaveBeenCalledWith('conv1', 'completed');
    expect(ghl.addContactTags).toHaveBeenCalledWith('c1', ['bot-completed']);
    expect(res).toEqual({ ok: true });
  });

  it('handed_off writes the bot-off kill-switch tag', async () => {
    await run('handed_off');
    expect(ghl.addContactTags).toHaveBeenCalledWith('c1', ['bot-off']);
  });

  it('opted_out writes bot-opted-out AND no-promos (0073): no more messages includes no offers', async () => {
    await run('opted_out');
    expect(ghl.addContactTags).toHaveBeenCalledWith('c1', ['bot-opted-out', 'no-promos']);
  });

  it('a stated reason is logged as lead_disqualified alongside the status change', async () => {
    await run('standby', 'no agenda citas');
    expect(q.logBotEvent).toHaveBeenCalledWith('client1', 'conv1', 'lead_disqualified', {
      status: 'standby',
      reason: 'no agenda citas',
    });
  });

  it('no reason means no event — an ordinary standby stays indistinguishable from before', async () => {
    await run('standby');
    expect(q.updateConversationStatus).toHaveBeenCalledWith('conv1', 'standby');
    expect(q.logBotEvent).not.toHaveBeenCalled();
  });

  it('a reason on `completed` is dropped — a booked lead is not a disqualification', async () => {
    await run('completed', 'Cita agendada');
    expect(q.updateConversationStatus).toHaveBeenCalledWith('conv1', 'completed');
    expect(q.logBotEvent).not.toHaveBeenCalledWith('client1', 'conv1', 'lead_disqualified', expect.anything());
  });

  it('the reason rides along on any status, not just standby', async () => {
    await run('handed_off', 'pidió hablar con una persona');
    expect(q.logBotEvent).toHaveBeenCalledWith('client1', 'conv1', 'lead_disqualified', {
      status: 'handed_off',
      reason: 'pidió hablar con una persona',
    });
  });

  it('a tag sync failure never fails the tool', async () => {
    ghl.addContactTags.mockRejectedValue(new Error('ghl 500'));
    const res = await run('standby');
    expect(q.updateConversationStatus).toHaveBeenCalledWith('conv1', 'standby');
    expect(res).toEqual({ ok: true });
  });

  it('an applied status change reaches the Meta CAPI hook (0048; helper filters to `completed`)', async () => {
    await run('completed');
    expect(queueCapiStatusEvent).toHaveBeenCalledWith(tenant, 'conv1', 'completed');
  });
});

describe('updateConversationStatus tool — motivo fuera_de_zona', () => {
  it('writes fuera-de-zona next to the status tag and logs the motivo', async () => {
    await run('standby', 'fuera de Chihuahua: Monterrey', 'fuera_de_zona');
    expect(ghl.addContactTags).toHaveBeenCalledWith('c1', ['fuera-de-zona']);
    expect(ghl.addContactTags).toHaveBeenCalledWith('c1', ['bot-standby']);
    expect(q.logBotEvent).toHaveBeenCalledWith('client1', 'conv1', 'lead_disqualified', {
      status: 'standby',
      reason: 'fuera de Chihuahua: Monterrey',
      motivo: 'fuera_de_zona',
    });
  });

  it('the tag never depends on the reason text: a reason that says "fuera" alone tags nothing', async () => {
    await run('standby', 'vive fuera de Chihuahua');
    expect(ghl.addContactTags).not.toHaveBeenCalledWith('c1', ['fuera-de-zona']);
  });

  it('tags even when the status change is refused (0044): where she lives is true either way', async () => {
    vi.mocked(q.updateConversationStatus).mockResolvedValue(false);
    await run('standby', 'fuera de Chihuahua: Torreón', 'fuera_de_zona');
    expect(ghl.addContactTags).toHaveBeenCalledTimes(1);
    expect(ghl.addContactTags).toHaveBeenCalledWith('c1', ['fuera-de-zona']);
  });

  it('a failed tag write never fails the tool or skips the status tag', async () => {
    ghl.addContactTags.mockRejectedValueOnce(new Error('ghl 500'));
    const res = await run('standby', 'fuera de Chihuahua: Juárez', 'fuera_de_zona');
    expect(res).toEqual({ ok: true });
    expect(ghl.addContactTags).toHaveBeenLastCalledWith('c1', ['bot-standby']);
  });

  it('rejects an unknown motivo at the schema', async () => {
    const parsed = await updateConversationStatusTool.inputSchema!['~standard'].validate({ status: 'standby', motivo: 'otro' });
    expect('issues' in parsed && parsed.issues).toBeTruthy();
  });
});

describe('updateConversationStatus tool — motivo no_es_lead', () => {
  it('writes no-es-lead next to bot-off and logs the event the Meta guard reads', async () => {
    await run('handed_off', 'busca salir con Nat', 'no_es_lead');
    expect(ghl.addContactTags).toHaveBeenCalledWith('c1', ['no-es-lead']);
    expect(ghl.addContactTags).toHaveBeenCalledWith('c1', ['bot-off']);
    expect(q.logBotEvent).toHaveBeenCalledWith('client1', 'conv1', 'lead_disqualified', {
      status: 'handed_off',
      reason: 'busca salir con Nat',
      motivo: 'no_es_lead',
    });
  });

  it('logs the event exactly once, and with a fallback reason when the model gave none', async () => {
    await run('handed_off', undefined, 'no_es_lead');
    const calls = vi.mocked(q.logBotEvent).mock.calls.filter((c) => c[2] === 'lead_disqualified');
    expect(calls).toEqual([['client1', 'conv1', 'lead_disqualified', { status: 'handed_off', reason: 'no es lead', motivo: 'no_es_lead' }]]);
  });

  it('a failed tag write never fails the tool, skips the event or the bot-off tag', async () => {
    ghl.addContactTags.mockRejectedValueOnce(new Error('ghl 500'));
    const res = await run('handed_off', 'busca salir con Nat', 'no_es_lead');
    expect(res).toEqual({ ok: true });
    expect(q.logBotEvent).toHaveBeenCalledWith('client1', 'conv1', 'lead_disqualified', expect.objectContaining({ motivo: 'no_es_lead' }));
    expect(ghl.addContactTags).toHaveBeenLastCalledWith('c1', ['bot-off']);
  });

  it('the tag never depends on the reason text', async () => {
    await run('handed_off', 'no es lead');
    expect(ghl.addContactTags).not.toHaveBeenCalledWith('c1', ['no-es-lead']);
  });
});

describe('updateConversationStatus tool — refused write (awaiting_human, 0044)', () => {
  // The RPC is the guard; these cover the half the DB can't: what the Worker does
  // with a `false`. Writing the tag anyway is the visible failure — GHL would show
  // `bot-standby` on a contact still tagged `esperando-agenda`.
  beforeEach(() => vi.mocked(q.updateConversationStatus).mockResolvedValue(false));

  it('does not mirror a status tag when the RPC refused the change', async () => {
    const res = await run('standby');
    expect(q.updateConversationStatus).toHaveBeenCalledWith('conv1', 'standby');
    expect(ghl.addContactTags).not.toHaveBeenCalled();
    expect(res).toEqual({ ok: true }); // the model closes its turn; retrying can't win
  });

  it('does not log lead_disqualified for a lead who was never actually parked', async () => {
    await run('standby', 'no agenda citas');
    expect(q.logBotEvent).not.toHaveBeenCalled();
  });

  it('a refused change signals nothing to Meta either (0048)', async () => {
    await run('completed');
    expect(queueCapiStatusEvent).not.toHaveBeenCalled();
  });
});

describe('updateConversationStatus tool — demo guard', () => {
  it('no-ops in demo mode: real status and real tags stay untouched', async () => {
    const demoTurn = { ...turn, activeRole: 'demo' };
    const demoCtx = { requestContext: { get: (k: string) => (k === 'tenant' ? tenant : k === 'turn' ? demoTurn : undefined) } };
    const res = await (
      updateConversationStatusTool.execute as (i: { status: string; reason?: string }, c: typeof demoCtx) => Promise<{ ok: boolean }>
    )({ status: 'opted_out', reason: 'el cliente del roleplay se molestó' }, demoCtx);
    expect(res).toEqual({ ok: true }); // pretend success so the model closes gracefully
    expect(q.updateConversationStatus).not.toHaveBeenCalled();
    expect(ghl.addContactTags).not.toHaveBeenCalled();
    // A roleplayed reason must not pollute the real funnel's disqualification stats.
    expect(q.logBotEvent).not.toHaveBeenCalled();
    // Nor does roleplay signal a conversion to Meta (0048).
    expect(queueCapiStatusEvent).not.toHaveBeenCalled();
  });
});
