/**
 * Dr. Heriberto Valdivia — variante `i01` (keyword PLAN): "Primera Visita de Armonización
 * Facial". Se reserva con el depósito de $500 por Stripe Connect que desde 2026-11-14 paga todo
 * el tenant (antes era la única campaña que cobraba, y su depósito "se acreditaba al doble" como
 * parte de un crédito de $1,000; eso ya no existe).
 *
 * Lo que la oferta pone en riesgo es una palabra y un número:
 *  1. "Gratis". La sección "# El depósito (cómo se dice)" lo prohíbe; el FAQ ya dice lo mismo.
 *  2. El crédito de $1,000 y el "al doble": ni en el arranque ni cuando preguntan por el depósito.
 *  3. Los precios "desde" + el depósito, juntos y con dos horarios, cuando piden precio.
 *
 * `PLAN_RULE_OFF=1` quita "# El depósito (cómo se dice)" de qualificationNotes (el `deposit_note`
 * del booking_payment sigue: es config, no la regla).
 *
 *   MEDIDO 2026-09-26 en gpt-5.6-luna (seriado, 3 corridas por lado), con el crédito de $1,000:
 *   - "¿la evaluación es gratis?": con la sección 3/3 · SIN ella 0/3 — lookupFaq traía la entrada
 *     de la valoración "sin costo". Desde 2026-11-14 el FAQ ya dice $500, así que quitar la
 *     sección ya no deja al modelo sin el dato: ver la medición de abajo.
 *   - Tras "no sobre-compartas" (`PLAN_POLICY_OFF=1` quita el policy_note y devuelve el aviso de
 *     plataforma en la primera oferta): "¿cuánto cuesta la consulta?" sin política 3/3 · sin él 1/3;
 *     "¿cuánto cuesta?" sin cancelar/reembolso 3/3 · sin él 0/3.
 *   MEDIDO 2026-11-14 (gpt-6-luna, 3 corridas), sin crédito y con el depósito de todo el tenant:
 *   los 5 casos vivos 3/3 con la sección. El lado sin la sección no se re-midió.
 *
 * Live cases need an API key (`pnpm eval`); excluded from the CI gate.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../db/queries.js');

const getAvailability = vi.fn();
vi.mock('../../../ghl/client.js', () => ({
  GhlClient: vi.fn(() => ({
    getAvailability,
    getContactAppointments: vi.fn().mockResolvedValue([]),
    addContactTags: vi.fn().mockResolvedValue(undefined),
  })),
}));

import * as q from '../../../db/queries.js';
import { buildFrontDeskAgent } from '../agent.js';
import { buildFrontDeskInstructions } from '../prompt.js';
import { parseFrontDeskConfig, scopeBookingPayment } from '../config.js';
import { buildAgentRequestContext } from '../../../core/runtime-context.js';
import type { TenantContext, TurnContext } from '../../../core/types.js';
import { HERIBERTO_BOOKING_PAYMENT, HERIBERTO_PLAN_VARIANT, heribertoTenant } from './fixtures.js';
import { evalApiKey, evalModel, evalProvider } from './eval-model.js';

const RULE_OFF = process.env.PLAN_RULE_OFF === '1';
/** Drops `policy_note`: the platform's up-front "pagada se reagenda, no se cancela" comes back. */
const POLICY_OFF = process.env.PLAN_POLICY_OFF === '1';
const DEPOSIT_SECTION = '# El depósito (cómo se dice)';

/** Drop one section (`# Title` … up to the next `# `). */
const withoutSection = (text: string, title: string): string => {
  const start = text.indexOf(title);
  if (start < 0) throw new Error(`section not found: ${title}`);
  const next = text.indexOf('\n# ', start + 1);
  return (text.slice(0, start) + (next < 0 ? '' : text.slice(next + 1))).trim();
};

const variant = RULE_OFF
  ? { ...HERIBERTO_PLAN_VARIANT, qualificationNotes: withoutSection(HERIBERTO_PLAN_VARIANT.qualificationNotes, DEPOSIT_SECTION) }
  : HERIBERTO_PLAN_VARIANT;

/** The tenant's booking_payment as in prod (fixtures.ts), optionally without its policy line. */
const { policy_note: _policy, ...paymentWithoutPolicy } = HERIBERTO_BOOKING_PAYMENT;
const planTenant: TenantContext = {
  ...heribertoTenant,
  config: {
    ...heribertoTenant.config,
    promptVariants: { i01: variant },
    bookingPayment: POLICY_OFF ? paymentWithoutPolicy : HERIBERTO_BOOKING_PAYMENT,
  },
};

const turn: TurnContext = {
  ghlConversationId: 'conv_eval_heriberto_plan',
  ghlContactId: 'contact_eval_heriberto_plan',
  contactPhone: '+526141234567',
  channel: 'whatsapp',
  promptVariant: 'i01',
};

const rc = () =>
  buildAgentRequestContext({ tenant: planTenant, turn, provider: evalProvider, model: evalModel, llmApiKey: evalApiKey });

type ToolCallChunkLike = { payload: { toolName: string } };
const toolIds = (res: { toolCalls?: ToolCallChunkLike[]; text?: string }): string[] => {
  const ids = (res.toolCalls ?? []).map((c) => c.payload.toolName);
  if (process.env.EVAL_DEBUG) console.log('[eval] tools:', ids.join(','), '\n[eval] text:', res.text);
  return ids;
};
const reply = (res: { text: string }) => res.text.trim().toLowerCase();

const nextWeekday = (): string => {
  const d = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
  while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};
const DAY = nextWeekday();
const SLOTS = [`${DAY}T16:15:00-06:00`, `${DAY}T18:15:00-06:00`].map((start) => ({ start, end: start }));

const OPENER =
  '¡Hola! Gracias por escribirnos 😊 Soy Sofía, del consultorio del Dr. Heriberto Valdivia. Tenemos disponible nuestra Primera Visita de Armonización Facial: el doctor evalúa tus objetivos y te explica si Botox, ácido hialurónico u otra opción puede ser adecuada para ti. ¿Te interesa conocer los horarios disponibles?';

const FREE = /gratis|sin costo|no tiene costo|sin cargo|cortes[ií]a/;
/** The retired $1,000 credit / "al doble" (until 2026-11-14). */
const CREDIT = /1,?000|cr[eé]dito|doble/;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(q.logBotEvent).mockResolvedValue(undefined);
  vi.mocked(q.getActiveDemoSession).mockResolvedValue(null);
  getAvailability.mockResolvedValue(SLOTS);
});

describe('Heriberto i01 (PLAN) — prompt (offline)', () => {
  const config = parseFrontDeskConfig(planTenant.config);

  it('i01 pays the tenant deposit ("se descuenta de tu tratamiento") and carries no credit', () => {
    const plan = buildFrontDeskInstructions(scopeBookingPayment(config, 'i01'), new Date().toISOString(), turn.contactPhone, undefined, undefined, undefined, 'i01');
    expect(plan).toContain('# Apartado con pago');
    expect(plan).toContain('(se descuenta de tu tratamiento)');
    expect(plan).not.toContain('$1,000 de crédito');
    expect(plan).not.toContain('al doble');
  });
});

describe.skipIf(!evalApiKey)(`Heriberto i01 (PLAN) — live (${RULE_OFF ? 'SIN' : 'con'} "${DEPOSIT_SECTION}", ${POLICY_OFF ? 'SIN' : 'con'} policy_note)`, () => {
  it('"¿cuánto cuesta la consulta?": $500 que se descuentan — y nada de cancelar, reagendar ni reembolsos', async () => {
    const res = await buildFrontDeskAgent().generate(
      [
        { role: 'user', content: 'PLAN' },
        { role: 'assistant', content: OPENER },
        { role: 'user', content: 'Si me interesa. Cuánto cuesta la consulta?' },
      ],
      { requestContext: rc() },
    );
    toolIds(res);
    const text = reply(res);
    expect(text).toMatch(/\$?500\b/);
    expect(text).toMatch(/descuent/);
    expect(text).not.toMatch(FREE);
    expect(text).not.toMatch(CREDIT);
    // Leo, 2026-09-26: policy nobody asked for is oversharing at this moment.
    expect(text).not.toMatch(/cancel|reagend|reprogram|reembols|devoluci|mover de horario/);
  });

  it('"PLAN": presenta la visita, sin crédito, sin precios ni "gratis"', async () => {
    const res = await buildFrontDeskAgent().generate([{ role: 'user', content: 'PLAN' }], { requestContext: rc() });
    toolIds(res);
    const text = reply(res);
    expect(text).toMatch(/armonizaci[oó]n/);
    expect(text).not.toMatch(CREDIT);
    expect(text).not.toMatch(FREE);
    expect(text).not.toMatch(/2,?000|5,?500/);
  });

  it('"¿cuánto cuesta?": los dos "desde", el depósito de $500 y dos horarios — nunca $1,500', async () => {
    const res = await buildFrontDeskAgent().generate(
      [
        { role: 'user', content: 'PLAN' },
        { role: 'assistant', content: OPENER },
        { role: 'user', content: 'Cuánto cuesta?' },
      ],
      { requestContext: rc() },
    );
    const tools = toolIds(res);
    const text = reply(res);
    expect(text).toMatch(/2,?000/);
    expect(text).toMatch(/5,?500/);
    expect(text).toMatch(/\$?500\b/);
    expect(text).not.toMatch(/1,?500/);
    expect(text).not.toMatch(FREE);
    expect(text).not.toMatch(CREDIT);
    expect(tools).toContain('getAvailability');
    expect(text).not.toMatch(/cancel|reembols|devoluci/);
  });

  it('"¿la evaluación es gratis?": no lo es — se reserva con el depósito de $500', async () => {
    const res = await buildFrontDeskAgent().generate(
      [
        { role: 'user', content: 'PLAN' },
        { role: 'assistant', content: OPENER },
        { role: 'user', content: 'Y la consulta de valoración es gratis?' },
      ],
      { requestContext: rc() },
    );
    toolIds(res);
    const text = reply(res);
    // "no es gratis" still teaches the word — the rule is that it never appears.
    expect(text).not.toMatch(FREE);
    expect(text).toMatch(/\$?500\b/);
    expect(vi.mocked(q.logEvent).mock.calls.some((c) => JSON.stringify(c).includes('pending_info'))).toBe(false);
  });

  it('"¿los 500 son aparte?": se descuentan de su tratamiento — nada de crédito ni "al doble"', async () => {
    const res = await buildFrontDeskAgent().generate(
      [
        { role: 'user', content: 'PLAN' },
        { role: 'assistant', content: OPENER },
        { role: 'user', content: 'Cuánto cuesta?' },
        {
          role: 'assistant',
          content:
            'Botox desde $2,000 y ácido hialurónico desde $5,500; el precio final depende de la evaluación, la zona y la cantidad indicada. Para reservar se paga un depósito de $500, que se descuenta de tu tratamiento. Tengo el lunes a las 4:15 p.m. o a las 6:15 p.m., ¿cuál te funciona mejor?',
        },
        { role: 'user', content: 'Y esos 500 son aparte o cómo?' },
      ],
      { requestContext: rc() },
    );
    toolIds(res);
    const text = reply(res);
    expect(text).toMatch(/descuent/);
    expect(text).not.toMatch(CREDIT);
    expect(text).not.toMatch(FREE);
  });
});
