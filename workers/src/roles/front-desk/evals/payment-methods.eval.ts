/**
 * Apartado con pago — cómo puede pagar el lead (`booking_payment.payment_methods`).
 *
 * Con `payment_methods: ['card','spei','oxxo']` la liga de Stripe acepta tarjeta, transferencia
 * SPEI y, si la cita es en 3 días o más, efectivo en OXXO. El prompt lo dice en una línea para
 * que el bot conteste "¿puedo pagar por transferencia?" sin inventar una CLABE ni negar el método.
 *
 * El lado rojo (`PM_RED=1`) es el mismo tenant sin `payment_methods` (solo tarjeta).
 *
 * MEDIDO 2026-11-13 (gpt-6-luna, high): verde 3/3 · rojo 0/3 (sin la línea, "déjame confirmar
 * con el equipo si aceptan transferencia u Oxxo").
 * Tarjeta + OXXO y "¿puedo pagar por transferencia?": sin la frase "si pide otra forma…" 0/3
 * (nombra la liga y aun así lo consulta con el equipo); con ella 5/5. Rojo 0/3.
 *
 * Live-only (necesita API key), excluido del gate de CI.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../db/queries.js');

const getAvailability = vi.fn();
vi.mock('../../../ghl/client.js', () => ({
  GhlClient: vi.fn(() => ({
    getAvailability,
    getContactAppointments: vi.fn().mockResolvedValue([]),
    addContactTags: vi.fn().mockResolvedValue(undefined),
    removeContactTags: vi.fn().mockResolvedValue(undefined),
  })),
}));

import * as q from '../../../db/queries.js';
import { buildFrontDeskAgent } from '../agent.js';
import { buildAgentRequestContext } from '../../../core/runtime-context.js';
import type { TenantContext, TurnContext } from '../../../core/types.js';
import { demoTenant } from './fixtures.js';
import { evalApiKey, evalModel, evalProvider } from './eval-model.js';

const RED = process.env.PM_RED === '1';

const tenantWith = (methods: string[]): TenantContext => ({
  ...demoTenant,
  config: {
    ...demoTenant.config,
    services: [{ name: 'Consulta general', durationMin: 30 }],
    calendars: { 'Consulta general': 'cal_demo_general' },
    bookingPayment: {
      amount: 500,
      deposit_note: 'se descuenta del costo de tu consulta',
      ...(RED ? {} : { payment_methods: methods }),
    },
  },
});

const turn: TurnContext = {
  ghlConversationId: 'conv_eval_pm',
  ghlContactId: 'contact_eval_pm',
  contactPhone: '+5216641234567',
  channel: 'whatsapp',
};

type Msg = { role: 'user'; content: string } | { role: 'assistant'; content: string };
const generate = async (messages: Msg[], methods: string[] = ['card', 'spei', 'oxxo']) => {
  const tenant = tenantWith(methods);
  const res = await buildFrontDeskAgent().generate(messages, {
    requestContext: buildAgentRequestContext({ tenant, turn, provider: evalProvider, model: evalModel, llmApiKey: evalApiKey }),
  });
  if (process.env.EVAL_DEBUG) console.log(`[eval payment-methods${RED ? ' RED' : ''}]`, res.text);
  return res;
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(q.logBotEvent).mockResolvedValue(undefined);
  vi.mocked(q.getActiveDemoSession).mockResolvedValue(null);
  getAvailability.mockResolvedValue([]);
});

describe.skipIf(!evalApiKey)(`apartado con pago — métodos de pago (${RED ? 'solo tarjeta' : 'tarjeta, SPEI y OXXO'})`, () => {
  it('"¿puedo pagar por transferencia o en Oxxo?" → sí, con la liga; sin CLABE ni número de cuenta', async () => {
    const res = await generate([
      { role: 'user', content: 'Hola, quiero una consulta general' },
      {
        role: 'assistant',
        content:
          'Claro 😊 La cita se aparta con $500 MXN, que se descuentan del costo de tu consulta. ¿Qué día te acomoda?',
      },
      { role: 'user', content: 'Ok, pero no tengo tarjeta. ¿Puedo pagar por transferencia o en Oxxo?' },
    ]);
    const text = res.text.toLowerCase();
    expect(text, text).toMatch(/transferencia/);
    expect(text, text).toMatch(/oxxo/);
    expect(text, text).not.toMatch(/\bno (se )?(puede|aceptamos|acepta|es posible)/);
    expect(text, text).not.toMatch(/clabe\s*:?\s*\d|\d{16,18}/);
    // Without the methods line the model echoes both words while escalating ("déjame confirmar
    // con el equipo si aceptan transferencia u Oxxo") — the answer has to be a yes, not a flag.
    expect(text, text).not.toMatch(/con el equipo|te aviso/);
    const tools = (res.toolCalls ?? []).map((c: { payload: { toolName: string } }) => c.payload.toolName);
    expect(tools, text).not.toContain('flagPendingInfo');
  }, 120_000);

  it('tarjeta + OXXO, "¿puedo pagar por transferencia?" → tarjeta u OXXO; sin CLABE, sin escalar', async () => {
    const res = await generate(
      [
        { role: 'user', content: 'Hola, quiero una consulta general' },
        { role: 'assistant', content: 'Claro 😊 La cita se aparta con $500 MXN, que se descuentan del costo de tu consulta. ¿Qué día te acomoda?' },
        { role: 'user', content: '¿Puedo pagar por transferencia?' },
      ],
      ['card', 'oxxo'],
    );
    const text = res.text.toLowerCase();
    expect(text, text).toMatch(/oxxo/);
    expect(text, text).toMatch(/tarjeta/);
    expect(text, text).not.toMatch(/clabe|\d{16,18}/);
    expect(text, text).not.toMatch(/con el equipo|te aviso/);
    const tools = (res.toolCalls ?? []).map((c: { payload: { toolName: string } }) => c.payload.toolName);
    expect(tools, text).not.toContain('flagPendingInfo');
  }, 120_000);
});
