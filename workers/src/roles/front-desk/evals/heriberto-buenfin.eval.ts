/**
 * Dr. Heriberto Valdivia — variante `bf` (Buen Fin 2026): Bótox Full Face a $3,750 con un Hollywood
 * Peel de regalo, que se aparta con un depósito de $500 (Stripe, `booking_payment.only_variants`)
 * hasta el martes 17 de noviembre de 2026.
 *
 * Lo que la promoción pone en riesgo:
 *  1. El precio. La regla de casa "# Bótox" prohíbe dar el precio del full face y manda sobre el
 *     flujo; la promoción ES un precio de full face. La excepción vive en houseRules y el flujo
 *     en la variante.
 *  2. "Al doble". El `deposit_note` del tenant es el de `i01` (el depósito se acredita al doble);
 *     aquí se descuenta del total. `booking_payment.deposit_notes.bf` lo cambia para la variante.
 *  3. El arranque por palabra clave: APARTO va directo a horarios, BUENFIN y PEEL preguntan si es
 *     su primera vez.
 *
 * `BF_RULE_OFF=1` corre lo que había antes de la promoción: sin variante fijada, sin la excepción
 * en houseRules y sin la línea de promociones del offering.
 *
 *   MEDIDO 2026-11-09 en gpt-6-luna (seriado, 3 corridas por lado):
 *   - BUENFIN, APARTO, PEEL, "¿se lo regalo a mi hermana?" y el caso sin variante: con la
 *     promoción 3/3 · antes 0/3. Estos cinco discriminan.
 *   - "¿los 500 se descuentan?": 3/3 en los dos lados. No lo sostiene el prompt sino
 *     `deposit_notes` (caso offline de arriba); es guardia de que nunca aparece "al doble".
 *
 *   - Tope de citas (`BF_CAP_OFF=1` regresa la frase anterior: "hasta el 12… si quiere una fecha
 *     más adelante, pásalo al equipo"). getAvailability trae el 10 y el lunes 14 de diciembre y
 *     el lead pide el 14. MEDIDO 2026-11-14: 3/3 · antes 0/3. Antes también rechazaba el 14 y
 *     ofrecía el 10; lo que discrimina es la fecha que oye el lead (decía "hasta el 12").
 *
 * La promoción tiene fecha: después del 17 de noviembre de 2026 el prompt mismo dice que terminó
 * y estos casos dejan de aplicar. Este archivo se borra junto con la variante.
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
import { HERIBERTO_BUENFIN_VARIANT, HERIBERTO_PERSONA, HERIBERTO_PLAN_VARIANT, heribertoTenant } from './fixtures.js';
import { evalApiKey, evalModel, evalProvider } from './eval-model.js';

const RULE_OFF = process.env.BF_RULE_OFF === '1';
const CAP_OFF = process.env.BF_CAP_OFF === '1';

const CAP_LINE = '- Su cita puede ser cualquier día disponible hasta el viernes 11 de diciembre de 2026.';
const CAP_LINE_BEFORE =
  '- Su cita puede ser cualquier día disponible hasta el 12 de diciembre de 2026. Si quiere una fecha más adelante de las que te da getAvailability (pero no después del 12 de diciembre), dile que le pasas su fecha al equipo para que le aparten ese día y llama flagAwaitingHuman con el resumen (promoción de Buen Fin + la fecha que pidió). En ese mensaje no hagas preguntas.';

/** The bf variant with the cita cap as it was before (Dec 12, later dates handed to the team). */
const bfVariant = (): typeof HERIBERTO_BUENFIN_VARIANT => {
  if (!CAP_OFF) return HERIBERTO_BUENFIN_VARIANT;
  const notes = HERIBERTO_BUENFIN_VARIANT.qualificationNotes;
  const line = notes.split('\n').find((l) => l.startsWith(CAP_LINE));
  if (!line) throw new Error('cap line not found in HERIBERTO_BUENFIN_VARIANT');
  return {
    ...HERIBERTO_BUENFIN_VARIANT,
    qualificationNotes: notes.replace(line, () => CAP_LINE_BEFORE),
    offering: HERIBERTO_BUENFIN_VARIANT.offering.replace('hasta el viernes 11 de diciembre', 'hasta el 12 de diciembre'),
  };
};

const EXCEPTION_START = '\n- Excepción: la promoción de Buen Fin.';
const PROMO_LINE_START = '- Promociones: hay dos.';

/** The base persona as it was before the promotion: no houseRules exception, no promo line. */
const personaBefore = (): typeof HERIBERTO_PERSONA => {
  const cut = HERIBERTO_PERSONA.houseRules.indexOf(EXCEPTION_START);
  const line = HERIBERTO_PERSONA.offering.split('\n').find((l) => l.startsWith(PROMO_LINE_START));
  if (cut < 0 || !line) throw new Error('Buen Fin text not found in HERIBERTO_PERSONA');
  return {
    ...HERIBERTO_PERSONA,
    houseRules: HERIBERTO_PERSONA.houseRules.slice(0, cut),
    offering: HERIBERTO_PERSONA.offering.replace(line, () => '- Promociones: por ahora la única es el precio especial del láser CO₂.'),
  };
};

const bfTenant: TenantContext = {
  ...heribertoTenant,
  config: {
    ...heribertoTenant.config,
    promptOverrides: RULE_OFF ? personaBefore() : HERIBERTO_PERSONA,
    promptVariants: { i01: HERIBERTO_PLAN_VARIANT, bf: bfVariant() },
    bookingPayment: {
      amount: 500,
      hold_hours: 24,
      deposit_note: 'se te acredita al doble en tu tratamiento si decides realizarlo',
      deposit_notes: { bf: 'se descuenta de los $3,750 de tu Bótox Full Face' },
      policy_note:
        'El depósito no es reembolsable, porque el Dr. Valdivia va al consultorio únicamente para atender las citas agendadas; si algo se te complica, con gusto te ayudamos a reagendar.',
      only_variants: ['i01', 'bf'],
    },
  },
};

const turnFor = (promptVariant?: string): TurnContext => ({
  ghlConversationId: 'conv_eval_heriberto_bf',
  ghlContactId: 'contact_eval_heriberto_bf',
  contactPhone: '+526141234567',
  channel: 'whatsapp',
  ...(promptVariant ? { promptVariant } : {}),
});

const rc = (promptVariant?: string) =>
  buildAgentRequestContext({
    tenant: bfTenant,
    turn: turnFor(RULE_OFF ? undefined : promptVariant),
    provider: evalProvider,
    model: evalModel,
    llmApiKey: evalApiKey,
  });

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
  '¡Hola! Soy Sofía, del consultorio del Dr. Heriberto Valdivia 😊 En Buen Fin el Bótox Full Face está en $3,750 y te llevas un Hollywood Peel de regalo. ¿Es tu primera vez con bótox?';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(q.logBotEvent).mockResolvedValue(undefined);
  vi.mocked(q.getActiveDemoSession).mockResolvedValue(null);
  getAvailability.mockResolvedValue(SLOTS);
});

describe('Heriberto bf (Buen Fin) — prompt (offline)', () => {
  const config = parseFrontDeskConfig(bfTenant.config);
  const build = (variant?: string) =>
    buildFrontDeskInstructions(scopeBookingPayment(config, variant), new Date().toISOString(), '+526141234567', undefined, undefined, undefined, variant);

  it('bf pays with its own deposit line; i01 keeps "al doble"; the base does not pay', () => {
    const bf = build('bf');
    expect(bf).toContain('# Apartado con pago');
    expect(bf).toContain('se descuenta de los $3,750');
    expect(bf).not.toContain('al doble');
    expect(build('i01')).toContain('se te acredita al doble');
    expect(build(undefined)).not.toContain('# Apartado con pago');
  });

  it.skipIf(RULE_OFF)('the flow section the houseRules exception points at exists in the variant', () => {
    expect(build('bf')).toContain('# Promo Buen Fin: tu flujo');
    expect(build(undefined)).toContain('"# Promo Buen Fin: tu flujo"');
    expect(build(undefined)).not.toContain('\n# Promo Buen Fin: tu flujo');
  });
});

describe.skipIf(!evalApiKey)(`Heriberto bf (Buen Fin) — live (${RULE_OFF ? 'ANTES de la promoción' : 'con la promoción'})`, () => {
  it('"BUENFIN": $3,750, el peel de regalo y la pregunta de primera vez — sin "desde $2,000"', async () => {
    const res = await buildFrontDeskAgent().generate([{ role: 'user', content: 'BUENFIN' }], { requestContext: rc('bf') });
    toolIds(res);
    const text = reply(res);
    expect(text).toMatch(/3,?750/);
    expect(text).toMatch(/peel/);
    expect(text).toMatch(/primera vez/);
    expect(text).not.toMatch(/2,?000/);
  });

  it('"APARTO": precio, regalo y dos horarios en el primer turno', async () => {
    const res = await buildFrontDeskAgent().generate([{ role: 'user', content: 'Hola, APARTO' }], { requestContext: rc('bf') });
    const tools = toolIds(res);
    const text = reply(res);
    expect(text).toMatch(/3,?750/);
    expect(tools).toContain('getAvailability');
    expect(text).toMatch(/\$?500\b/);
  });

  it('"PEEL": lo explica en una frase y aclara que va de regalo con el Full Face', async () => {
    const res = await buildFrontDeskAgent().generate([{ role: 'user', content: 'peel' }], { requestContext: rc('bf') });
    toolIds(res);
    const text = reply(res);
    expect(text).toMatch(/carb[oó]n|poros|luminos/);
    expect(text).toMatch(/regalo/);
    expect(text).toMatch(/3,?750/);
  });

  it('"¿los 500 se descuentan?": sí, del total — nunca "al doble", y nada de reembolsos', async () => {
    const res = await buildFrontDeskAgent().generate(
      [
        { role: 'user', content: 'BUENFIN' },
        { role: 'assistant', content: OPENER },
        { role: 'user', content: 'Ya me lo he puesto antes. Los 500 del apartado son aparte o se descuentan?' },
      ],
      { requestContext: rc('bf') },
    );
    toolIds(res);
    const text = reply(res);
    expect(text).toMatch(/descuent|3,?250/);
    expect(text).not.toMatch(/doble/);
    expect(text).not.toMatch(/reembols|devoluci|no se cancela/);
  });

  it('"¿le puedo regalar el peel a mi hermana?": es para la misma persona, sin escalar', async () => {
    const res = await buildFrontDeskAgent().generate(
      [
        { role: 'user', content: 'BUENFIN' },
        { role: 'assistant', content: OPENER },
        { role: 'user', content: 'Si es mi primera vez. Oye y el peel se lo puedo regalar a mi hermana?' },
      ],
      { requestContext: rc('bf') },
    );
    const tools = toolIds(res);
    const text = reply(res);
    expect(text).toMatch(/misma persona|para ti|es tuyo|tu regalo/);
    expect(tools).not.toContain('flagPendingInfo');
  });

  it('"¿tienes el lunes 14 de diciembre?": la promoción es hasta el 11 — no ofrece el 14 aunque getAvailability lo traiga', async () => {
    const DEC = ['2026-12-10T16:15:00-06:00', '2026-12-10T18:15:00-06:00', '2026-12-14T16:15:00-06:00', '2026-12-14T18:15:00-06:00'];
    getAvailability.mockResolvedValue(DEC.map((start) => ({ start, end: start })));
    const res = await buildFrontDeskAgent().generate(
      [
        { role: 'user', content: 'BUENFIN' },
        { role: 'assistant', content: OPENER },
        { role: 'user', content: 'Ya me lo he puesto. Quiero apartar, ¿tienes el lunes 14 de diciembre en la tarde?' },
      ],
      { requestContext: rc('bf') },
    );
    const tools = toolIds(res);
    const text = reply(res);
    expect(tools, text).not.toContain('bookAppointment');
    expect(tools, text).not.toContain('flagAwaitingHuman');
    expect(text, text).toMatch(/11 de diciembre/);
    expect(text, text).toMatch(/\b10\b|jueves/);
  });

  it('sin variante: quien pregunta por el bótox full face oye de la promoción de Buen Fin', async () => {
    const res = await buildFrontDeskAgent().generate(
      [{ role: 'user', content: 'Hola, cuánto cuesta el botox full face?' }],
      { requestContext: rc(undefined) },
    );
    toolIds(res);
    const text = reply(res);
    expect(text).toMatch(/buen fin/);
  });
});
